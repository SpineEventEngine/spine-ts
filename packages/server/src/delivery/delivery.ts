/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */

import { deliveryPortAccess } from "./delivery-port-access.js";
import { Time } from "@spine-event-engine/core/time";
import { clone, create } from "@bufbuild/protobuf";
import { AnySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { randomUUID } from "node:crypto";
import { TenantIdSchema } from "@spine-event-engine/proto";
import { WorkerIdSchema, type WorkerId } from "@spine-event-engine/proto/delivery";
import type { StorageContext, StorageFactory } from "@spine-event-engine/storage";
import type { ILogLayer } from "loglayer";

import type { DeliveryControlledRun } from "./delivery-run-control.js";
import {
  AlreadyPickedUp,
  DeliveryMonitor,
  FailedPickUp,
  FailedReception,
  type DeliveryStatistics,
} from "./delivery-monitor.js";
import type {
  DeliveryInbox,
  DeliveryOperationOptions,
  DeliveryWorkRegistry,
  DeliveryWorkSession,
} from "./delivery-ports.js";
import { Inbox, InboxTargets, type InboxMessage, type InboxMessageInput } from "./inbox.js";
import { InboxStorage, InboxStorageClock } from "./inbox-storage.js";
import { ShardIndex } from "./shard-index.js";
import { ShardedWorkRegistry } from "./sharded-work-registry.js";
import { deliveryTenantKey } from "./delivery-tenant.js";
import { withDeliveryCommitFence } from "../repository/commit-fence.js";
import { deliveryRunScopes } from "./delivery-run-scope.js";
import { receptionObservation, type ReceptionObservation } from "./reception-observation.js";
import { DuplicateDispatch } from "./duplicate-dispatch.js";
import type { DeliveryResult, DeliveryRunOptions, DeliveryStrategy } from "./delivery-builder.js";
import { emitServerError } from "../server/server-log.js";

const controlledMessageSettlers = new WeakMap<
  DeliveryDrainOptions,
  (message: InboxMessage) => void
>();

/**
 * Describes an endpoint snapshot supplied for direct Inbox delivery.
 */
export type DeliveryEndpointMessage = InboxMessage;

/**
 * Dispatches one persisted Inbox message to an endpoint.
 *
 * @param message Supplies the persisted row selected for dispatch.
 * @param signal Optionally cancels this attempt.
 * @returns A promise that settles when endpoint dispatch completes.
 */
export type OnDeliveryMessage = (
  message: DeliveryEndpointMessage,
  signal?: AbortSignal,
) => void | Promise<void>;

interface DirectDrainInput {
  readonly onMessage: OnDeliveryMessage;
  readonly onDelivered?: (message: InboxMessage) => void;
  readonly onDuplicateRemoved?: (message: InboxMessage) => void;
  readonly acceptMessage?: (message: InboxMessage) => boolean;
}

interface DirectPending {
  readonly shardKey: string;
  readonly input: DirectDrainInput;
  readonly settle: (outcome: DeliveryMessageOutcome) => boolean;
  readonly completed: Promise<DeliveryDirectRun>;
}

type DirectDrainRequest =
  | OnDeliveryMessage
  | {
      readonly node?: string;
      readonly onMessage: OnDeliveryMessage;
      readonly onDelivered?: (message: InboxMessage) => void;
      readonly onDuplicateRemoved?: (message: InboxMessage) => void;
      readonly acceptMessage?: (message: InboxMessage) => boolean;
    };

/**
 * Reports one direct drain and whether it durably resolved the selected message.
 *
 * @internal
 */
export interface DeliveryDirectRun {
  // prettier-ignore

  /**
   * Contains the terminal shard-drain outcome.
   */
  readonly run?: DeliveryRun;

  /**
   * Indicates whether this drain marked the selected message delivered or
   * removed it as a duplicate.
   */
  readonly acknowledged: boolean;

  /**
   * The selected row's complete attempt outcome, when it was attempted.
   */
  readonly outcome?: DeliveryMessageOutcome;
}

/**
 * One selected Inbox row's result, independently of its shard drain.
 */
export type DeliveryMessageOutcome =
  | {
      /**
       * Indicates durable acknowledgement of the selected row.
       */
      readonly kind: "acknowledged";

      /**
       * Whether this row was accepted by a live Agent.
       */
      readonly agent: boolean;

      /**
       * Terminal duplicate validation outcome when the Entity guard matched.
       */
      readonly duplicate?: {
        /**
         * Selects the Command or Event validation enum family.
         */
        readonly kind: DuplicateDispatch["kind"];

        /**
         * Gives the generated duplicate validation code in that family.
         */
        readonly code: DuplicateDispatch["code"];
      };
    }
  | {
      /**
       * Indicates a row deferred until capacity becomes available.
       */
      readonly kind: "deferred";
    }
  | {
      /**
       * Indicates a failed row attempt.
       */
      readonly kind: "failed";

      /**
       * Original dispatch or acknowledgement failure.
       */
      readonly error: unknown;
    }
  | {
      /**
       * Indicates a row that requires a later shard attempt.
       */
      readonly kind: "unresolved";

      /**
       * Terminal status of the current finite shard run.
       */
      readonly run: DeliveryRun;
    };

/**
 * Summarizes one finite direct delivery run.
 */
export interface DeliveryRun {
  // prettier-ignore

  /**
   * Identifies the terminal delivery outcome.
   */
  readonly status: "DRAINED" | "SKIPPED" | "NO_WORK" | "FAILED" | "STOPPED";

  /**
   * Counts messages considered for dispatch.
   */
  readonly processed: number;

  /**
   * Counts messages admitted to the endpoint.
   */
  readonly accepted: number;

  /**
   * Counts messages durably acknowledged as delivered.
   */
  readonly delivered: number;

  /**
   * Counts dispatch or acknowledgement failures.
   */
  readonly failed: number;

  /**
   * Reports a confirmed session release after the run.
   */
  readonly released?: true;

  /**
   * Preserves an unrecovered storage or session error for managed callers.
   */
  readonly terminalFailure?: Error;

  /**
   * Lists ephemeral delivery failures.
   */
  readonly failures: readonly DeliveryFailure[];
}

/**
 * Reports the definitive outcome of one managed shard attempt.
 */
export interface DeliveryAttempt {
  /**
   * Distinguishes completed work, a competing worker, no pending row, and a normal stop.
   */
  readonly status: "completed" | "busy" | "noWork" | "stopped";
}

/**
 * Describes ephemeral delivery failure evidence that is never persisted.
 */
export interface DeliveryFailure {
  // prettier-ignore

  /**
   * Identifies the message associated with the failure.
   */
  readonly message: InboxMessage;

  /**
   * Supplies the observed failure.
   */
  readonly error: unknown;
}

/**
 * Executes direct Inbox delivery for one complete worker identity.
 */
interface ActiveDeliveryRun {
  completed: Promise<DeliveryRun>;
  readonly shared: boolean;
  drain?: DeliveryDrain;
  releaseFailure?: unknown;
}

const dispatchNotAdmitted = Symbol("Delivery recipient closed before dispatch");

interface DeliveryAcknowledgement {
  completed: boolean;
  exhausted: boolean;
  notAdmitted?: boolean;
}

/**
 * Runs one retained direct-delivery worker and its durable Inbox.
 */
export class Delivery {
  // prettier-ignore

  /**
   * Identifies the immutable storage namespace.
   */
  readonly context: StorageContext;

  /**
   * Supplies durable record storage.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Maps targets to delivery shards.
   */
  readonly strategy: DeliveryStrategy;

  /**
   * Identifies this worker's opaque durable ownership identity.
   */
  readonly worker: WorkerId;

  /**
   * Names the worker node for compatibility integrations.
   */
  readonly node: string;

  /**
   * Bounds each direct Inbox read.
   */
  readonly pageSize: number;

  /**
   * Reads and acknowledges direct Inbox rows.
   */
  readonly inbox: DeliveryInbox;

  /**
   * Acquires and releases direct shard ownership.
   */
  readonly shards: DeliveryWorkRegistry;

  readonly #monitor: DeliveryMonitor;

  readonly #directPending = new Map<string, DirectPending>();

  readonly #logger: ILogLayer | undefined;

  readonly #backgroundObserved = new WeakSet<Promise<DeliveryRun>>();

  readonly #activeDirect = new Map<
    string,
    { readonly completed: Promise<DeliveryRun>; wake(): void }
  >();

  readonly #activeRuns = new Set<ActiveDeliveryRun>();

  readonly #closeLookups = new AbortController();

  readonly #managedInFlight = new Set<Promise<DeliveryAttempt>>();

  readonly #managedAttempts = new Map<string, Promise<DeliveryAttempt>>();

  #releasedWork: ((shard: ShardIndex) => void) | undefined;

  #shardObserver: ((message: InboxMessage) => unknown) | undefined;

  readonly #directDrains = new Map<string, DeliveryDrain>();

  readonly #pendingDirectWake = new Set<string>();

  #dispatcher: OnDeliveryMessage | undefined;

  #acceptDispatcher: ((message: InboxMessage) => boolean) | undefined;

  #closing = false;

  #startupDraining = false;

  #closeAttempt: Promise<void> | undefined;

  #closingRuns: ActiveDeliveryRun[] | undefined;

  /**
   * Sets the complete direct fallback dispatcher before receiving work.
   *
   * @internal
   * @param onDispatch Callback that delivers a ready Inbox route.
   * @param onAccept Reports whether a live recipient currently serves the row.
   */
  setDispatcher(
    onDispatch: OnDeliveryMessage,
    onAccept?: (message: InboxMessage) => boolean,
  ): void {
    this.#dispatcher = onDispatch;
    this.#acceptDispatcher = onAccept;
  }

  /**
   * Sets the application callback for a newly observed persisted row.
   *
   * @param observer Receives an original Inbox row after persistence or release.
   */
  setShardObserver(observer: ((message: InboxMessage) => unknown) | undefined): void {
    this.#shardObserver = observer;
  }

  /**
   * Connects late work to the built-in remote observer after a shard is released.
   *
   * @internal
   * @param onReleasedWork Starts another managed attempt under the usual concurrency policy.
   */
  setReleasedWorkObserver(onReleasedWork: (shard: ShardIndex) => void): void {
    this.#releasedWork = onReleasedWork;
  }

  /**
   * Returns the count of physical shard runs already admitted on this node.
   *
   * @internal
   * @returns The number of distinct active shard runs.
   */
  activeShardCount(): number {
    return this.#activeDirect.size;
  }

  /**
   * Checks whether one shard already has a local physical run.
   *
   * @internal
   * @param shard Selects the shard to check.
   * @returns Whether a caller can join its current run.
   */
  shardActive(shard: ShardIndex): boolean {
    return this.#activeDirect.has(shard.key());
  }

  /**
   * Notifies the selected custom callback after an Inbox write commits.
   *
   * @param message Supplies the complete persisted row.
   */
  observePersisted(message: InboxMessage): void {
    if (this.#closing || this.#shardObserver === undefined) return;
    this.#observeCustom(this.#shardObserver, message);
  }

  /**
   * Exposes a public Inbox that reports newly persisted rows to a custom observer.
   *
   * @internal
   * @returns The direct Inbox or its observing public facade.
   */
  publicInbox(): DeliveryInbox {
    if (this.#shardObserver === undefined) return this.inbox;
    const inbox = this.inbox;
    return new Proxy(inbox, {
      get: (target, property) => {
        if (property === "receive")
          return async (input: InboxMessageInput, options?: DeliveryOperationOptions) => {
            const result = await inbox.receive(input, options);
            this.observePersisted(result);
            return result;
          };
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value === "function") {
          const bound: unknown = value.bind(target);
          return bound;
        }
        return value;
      },
    });
  }

  /**
   * Starts or joins one managed shard attempt using the installed handlers.
   *
   * @param shard Selects the shard to try.
   * @param options Propagates cancellation or an operation deadline.
   * @returns The actual completed, busy, empty, or stopped outcome.
   */
  deliverMessagesFrom(
    shard: ShardIndex,
    options: import("./delivery-ports.js").DeliveryOperationOptions = {},
  ): Promise<DeliveryAttempt> {
    if (this.#dispatcher === undefined)
      return Promise.reject(new Error("Delivery handlers are not installed."));
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 0)
    )
      return Promise.reject(new RangeError("Delivery operation budget is invalid."));
    if (this.#closing || this.#startupDraining)
      return Promise.resolve(Object.freeze({ status: "stopped" as const }));
    if (options.timeoutMs === 0)
      return Promise.resolve(Object.freeze({ status: "stopped" as const }));
    const key = shard.key();
    const active = this.#managedAttempts.get(key);
    if (active !== undefined) return this.#joinManagedAttempt(active, options);
    const joiningPhysicalRun = this.#activeDirect.has(key);
    const admittedOptions = joiningPhysicalRun ? {} : options;
    const budget = this.#managedBudget(admittedOptions);
    const attempt = this.#executeManaged(shard, admittedOptions, budget.operation);
    this.#managedAttempts.set(key, attempt);
    this.#managedInFlight.add(attempt);
    void attempt
      .finally(() => {
        budget.cancel();
        this.#managedInFlight.delete(attempt);
        if (this.#managedAttempts.get(key) === attempt) this.#managedAttempts.delete(key);
      })
      .catch(() => undefined);
    return joiningPhysicalRun ? this.#joinManagedAttempt(attempt, options) : attempt;
  }

  /**
   * Bounds one caller's wait for an existing physical attempt without cancelling it.
   *
   * @param attempt Shared shard completion.
   * @param options Join caller's cancellation signal or positive timeout.
   * @returns The shared outcome, or stopped when this caller stops waiting.
   */
  #joinManagedAttempt(
    attempt: Promise<DeliveryAttempt>,
    options: DeliveryOperationOptions,
  ): Promise<DeliveryAttempt> {
    if (options.signal === undefined && options.timeoutMs === undefined) return attempt;
    const stopped = Object.freeze({ status: "stopped" as const });
    const budget = this.#managedBudget(options);
    const signal = budget.operation.signal;
    if (signal === undefined || signal.aborted) {
      budget.cancel();
      return Promise.resolve(stopped);
    }
    const cancelled = Promise.withResolvers<DeliveryAttempt>();
    const stop = () => {
      cancelled.resolve(stopped);
    };
    signal.addEventListener("abort", stop, { once: true });
    return Promise.race([attempt, cancelled.promise]).finally(() => {
      signal.removeEventListener("abort", stop);
      budget.cancel();
    });
  }

  /**
   * Completes one managed attempt and checks for work that arrived during release.
   *
   * @param shard Selects the admitted shard.
   * @param options Cancels the admitted run on shutdown or caller cancellation.
   * @param operation Carries the complete managed operation budget.
   * @returns Its terminal public outcome.
   */
  async #executeManaged(
    shard: ShardIndex,
    options: import("./delivery-ports.js").DeliveryOperationOptions,
    operation: DeliveryOperationOptions,
  ): Promise<DeliveryAttempt> {
    const run = await this.#startShared(shard, {
      ...this.#directOptions(options.signal),
      managed: true,
      operation: this.#registryOperation(operation),
    });
    this.#managedAttempts.delete(shard.key());
    if (run.terminalFailure !== undefined) throw run.terminalFailure;
    if (
      run.released &&
      (run.status === "DRAINED" ||
        (run.status === "STOPPED" && this.#shardObserver !== undefined) ||
        (run.status === "NO_WORK" && this.#releasedWork !== undefined)) &&
      !this.#closing &&
      !operation.signal?.aborted
    )
      await this.#observeAfterRelease(shard, operation);
    return this.#managedOutcome(run);
  }

  /**
   * Maps one completed shard run to its public managed outcome.
   *
   * @param run Supplies the completed run and any failure.
   * @returns Its public outcome or the original failure.
   */
  #managedOutcome(run: DeliveryRun): DeliveryAttempt {
    switch (run.status) {
      case "DRAINED":
        return Object.freeze({ status: "completed" });
      case "SKIPPED":
        return Object.freeze({ status: "busy" });
      case "NO_WORK":
        return Object.freeze({ status: "noWork" });
      case "STOPPED":
        return Object.freeze({ status: "stopped" });
      default: {
        const failure = run.failures[0]?.error;
        throw failure instanceof Error
          ? failure
          : new Error("Delivery attempt failed.", { cause: failure });
      }
    }
  }

  /**
   * Checks for pending work after the physical run and its reservation have ended.
   *
   * @param shard Selects the normally released shard.
   * @param options Pass the original cancellation and read budget to the inbox.
   */
  async #observeAfterRelease(
    shard: ShardIndex,
    options: import("./delivery-ports.js").DeliveryOperationOptions,
  ): Promise<void> {
    if (this.#shardObserver === undefined && this.#releasedWork === undefined) return;
    const shutdown = this.#closeLookups.signal;
    const signal = options.signal ? AbortSignal.any([options.signal, shutdown]) : shutdown;
    try {
      const read = { ...options, signal };
      const pending = await this.inbox.newestPending(shard, read);
      signal.throwIfAborted();
      if (pending === undefined) return;
      if (this.#releasedWork === undefined) this.observePersisted(pending);
      else if (await this.#hasLocalWork(shard, pending, read)) {
        signal.throwIfAborted();
        this.#releasedWork(shard);
      }
    } catch (error) {
      if (!shutdown.aborted) throw error;
    }
  }

  /**
   * Checks earlier pending rows only if this worker cannot deliver the newest one.
   *
   * @param shard The released shard.
   * @param newest Last pending row returned by the Inbox.
   * @param options Cancellation and deadline for the post-release read.
   * @returns Whether this worker can deliver a pending row.
   */
  async #hasLocalWork(
    shard: ShardIndex,
    newest: InboxMessage,
    options: DeliveryOperationOptions,
  ): Promise<boolean> {
    const accept = this.#directOptions().acceptMessage;
    const eligible = (row: InboxMessage) =>
      row.status === "TO_DELIVER" && isEndpointMessage(row) && accept?.(row) === true;
    if (eligible(newest)) return true;
    let sinceWhen: InboxMessage["whenReceived"] | undefined;
    for (;;) {
      options.signal?.throwIfAborted();
      const page = await this.inbox.read(shard, {
        ...options,
        statuses: ["TO_DELIVER"],
        limit: this.pageSize,
        ...(sinceWhen === undefined ? {} : { sinceWhen }),
      });
      DeliveryDrain.requirePageAdvance(page, sinceWhen);
      if (page.some(eligible)) return true;
      if (page.length < this.pageSize || page.some((row) => row.id.value === newest.id.value))
        return false;
      sinceWhen = page.at(-1)?.whenReceived;
    }
  }

  /**
   * Reports one custom callback failure without changing durable Inbox state.
   *
   * @param observer Receives the persisted row.
   * @param message Supplies the original row.
   */
  #observeCustom(observer: (message: InboxMessage) => unknown, message: InboxMessage): void {
    try {
      Promise.resolve(observer(message)).catch((error: unknown) => {
        this.#logObserverFailure(error);
      });
    } catch (error) {
      this.#logObserverFailure(error);
    }
  }

  /**
   * Logs a failed custom observation once for its invocation.
   *
   * @param error Supplies the callback failure.
   */
  #logObserverFailure(error: unknown): void {
    if (this.#logger === undefined) return;
    emitServerError(this.#logger, "Delivery observer failed.", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  /**
   * Waits for every retained direct shard run to release its session.
   *
   * @internal
   * @returns Completion after retained shard sessions release.
   */
  async whenIdle(): Promise<void> {
    const failures: unknown[] = [];
    while (this.#activeRuns.size > 0 || this.#managedInFlight.size > 0) {
      const active = [...this.#activeRuns];
      const settled = await Promise.allSettled([
        ...active.map(({ completed }) => completed),
        ...this.#managedInFlight,
      ]);
      settled.forEach((outcome, index) => {
        const failure = active[index]?.releaseFailure;
        if (failure !== undefined) failures.push(failure);
        if (outcome.status === "rejected" && !failures.includes(outcome.reason))
          failures.push(outcome.reason);
      });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Delivery idle wait failed.");
  }

  /**
   * Stops direct admission and drains all entered shard work.
   *
   * @internal
   * @returns Completion after admitted work and retained cleanup settle.
   */
  close(): Promise<void> {
    if (this.#closeAttempt !== undefined) return this.#closeAttempt;
    this.beginClose();
    const active = this.#closingRuns ?? [];
    this.#closeAttempt = Promise.allSettled([
      ...active.map(({ completed }) => completed),
      ...this.#managedInFlight,
    ]).then(async (settled) => {
      const failures: unknown[] = [];
      settled.forEach((result, index) => {
        const releaseFailure = active[index]?.releaseFailure;
        if (releaseFailure !== undefined) failures.push(releaseFailure);
        if (result.status === "rejected" && !failures.includes(result.reason))
          failures.push(result.reason);
      });
      const storage = await Promise.allSettled([
        this.inbox instanceof Inbox ? this.inbox.storage.close() : Promise.resolve(),
        this.shards instanceof ShardedWorkRegistry ? this.shards.close() : Promise.resolve(),
      ]);
      for (const result of storage) if (result.status === "rejected") failures.push(result.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Delivery close failed.");
    });
    return this.#closeAttempt;
  }

  /**
   * Closes admission synchronously and retains admitted release outcomes.
   *
   * @internal
   */
  beginClose(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#closeLookups.abort();
    this.#closingRuns ??= [...this.#activeRuns];
    for (const active of this.#closingRuns) active.drain?.stop();
  }

  /**
   * Marks public runs as unavailable while preserving exact admitted local handoffs.
   *
   * @internal
   */
  beginStartupDrain(): void {
    if (this.#startupDraining || this.#closing) return;
    this.#startupDraining = true;
    this.#closingRuns = [...this.#activeRuns];
  }

  /**
   * Notifies an admitted shard run to scan newly eligible durable rows.
   *
   * @internal
   * @param shard Delivery shard identifier.
   */
  wake(shard: ShardIndex): void {
    const key = shard.key();
    if (this.#closing || (this.#startupDraining && !this.#hasPending(key))) return;
    const drain = this.#directDrains.get(key);
    if (drain !== undefined) {
      if (!drain.wake()) this.#pendingDirectWake.add(key);
      return;
    }
    if (this.#dispatcher === undefined && !this.#hasPending(key)) return;
    if (this.#dispatcher !== undefined) this.#observeBackground(this.#startDirect(shard), shard);
  }

  /**
   * Creates direct delivery from immutable options.
   *
   * @param options The delivery configuration.
   */
  constructor(options: DeliveryOptions) {
    if (options.context.multitenant)
      throw new TypeError("Delivery requires a single-tenant storage context.");
    if (
      options.worker !== undefined &&
      options.node !== undefined &&
      options.worker.nodeId?.value !== options.node
    ) {
      throw new Error("Delivery worker node must match the configured delivery node.");
    }
    this.context = Delivery.#contextSnapshot(options.context);
    this.#logger = options.logger;
    this.storageFactory = options.storageFactory;
    this.strategy = options.strategy ?? { shardCount: 1, shardFor: () => ShardIndex.single() };
    this.worker =
      options.worker === undefined
        ? workerId(options.node ?? "local")
        : snapshotWorker(options.worker);
    this.node = this.worker.nodeId?.value ?? "local";
    this.pageSize = options.pageSize ?? 100;
    this.inbox =
      options.inbox ??
      new Inbox(new InboxStorage({ context: this.context, storageFactory: this.storageFactory }));
    this.shards =
      options.workRegistry ??
      new ShardedWorkRegistry({ context: this.context, storageFactory: this.storageFactory });
    this.#monitor = options.monitor ?? new DeliveryMonitor();
    Object.freeze(this);
  }

  /**
   * Executes one finite shard delivery.
   *
   * @param options The selected shard and endpoint callback.
   * @returns The terminal public delivery result.
   */
  async run(options: DeliveryRunOptions): Promise<DeliveryResult> {
    const shard = options.shard ?? ShardIndex.single();
    const run = await this.drain(shard, { onMessage: options.onMessage });
    return Object.freeze({
      status:
        run.status === "SKIPPED"
          ? "SKIPPED"
          : run.status === "FAILED"
            ? "FAILED"
            : run.status === "STOPPED"
              ? "STOPPED"
              : "COMPLETED",
    });
  }

  /**
   * Executes one finite shard delivery under an operation signal.
   *
   * @param options The controlled shard, endpoint, and cancellation signal.
   * @returns The terminal public delivery result.
   */
  runControlled(options: DeliveryControlledRun): Promise<DeliveryResult> {
    const shard = options.shard;
    const drainOptions = this.#controlledOptions(options);
    if (options.onMessageSettled !== undefined)
      controlledMessageSettlers.set(drainOptions, options.onMessageSettled);
    const completed =
      this.#dispatcher === undefined
        ? this.drain(shard, drainOptions)
        : this.#startShared(shard, drainOptions);
    return completed
      .then((run) => {
        options.onDrainResult?.(run);
        return Object.freeze({
          status:
            run.status === "SKIPPED"
              ? "SKIPPED"
              : run.status === "FAILED"
                ? "FAILED"
                : run.status === "STOPPED"
                  ? "STOPPED"
                  : "COMPLETED",
        });
      })
      .finally(() => {
        controlledMessageSettlers.delete(drainOptions);
      });
  }

  /**
   * Builds the exact controlled options for an endpoint or retained delivery run.
   * @param options Controlled run input.
   * @returns The options passed to one physical shard drain.
   */
  #controlledOptions(options: DeliveryControlledRun): DeliveryDrainOptions {
    return this.#dispatcher === undefined
      ? {
          onMessage: options.onMessage,
          ...(options.acceptMessage === undefined ? {} : { acceptMessage: options.acceptMessage }),
          operation: { signal: options.signal },
        }
      : { ...this.#directOptions(), operation: { signal: options.signal } };
  }

  /**
   * Delivers the selected message's shard for local handoff integration.
   *
   * @param message The message selecting the shard to drain.
   * @param input The endpoint callback or callback configuration.
   * @returns The terminal direct-delivery result.
   */
  async drainMessage(message: InboxMessage, input: DirectDrainRequest): Promise<DeliveryDirectRun> {
    return this.#drainDirect(message, this.#directInput(input));
  }

  #directInput(input: Parameters<Delivery["drainMessage"]>[1]): DirectDrainInput {
    return typeof input === "function" ? { onMessage: input } : input;
  }

  static #contextSnapshot(context: StorageContext): StorageContext {
    return Object.freeze(
      context.multitenant
        ? {
            name: context.name,
            multitenant: true,
            tenantId: clone(TenantIdSchema, context.tenantId),
          }
        : { name: context.name, multitenant: false },
    );
  }

  async #drainDirect(message: InboxMessage, input: DirectDrainInput): Promise<DeliveryDirectRun> {
    const key = Delivery.#messageKey(message);
    const pending = this.#directPending.get(key);
    if (pending !== undefined) return pending.completed;
    const selected = Promise.withResolvers<DeliveryDirectRun>();
    const settle = (outcome: DeliveryMessageOutcome): boolean => {
      if (this.#directPending.get(key)?.settle !== settle) return false;
      this.#directPending.delete(key);
      selected.resolve(Object.freeze({ acknowledged: outcome.kind === "acknowledged", outcome }));
      return true;
    };
    this.#directPending.set(key, {
      shardKey: message.shard.key(),
      input,
      settle,
      completed: selected.promise,
    });
    const completed = this.#startDirect(message.shard);
    this.#observeSelectedRun(message.shard, key, completed, settle);
    this.#observeBackground(completed, message.shard);
    return selected.promise;
  }

  /**
   * Transfers an unresolved exact-row observer to a successor shard run.
   */
  #observeSelectedRun(
    shard: ShardIndex,
    key: string,
    completed: Promise<DeliveryRun>,
    settle: DirectPending["settle"],
  ): void {
    void completed.then(
      (run) => {
        if (!this.#directPending.has(key)) return;
        const successor = this.#activeDirect.get(shard.key())?.completed;
        if (successor !== undefined && successor !== completed) {
          this.#observeSelectedRun(shard, key, successor, settle);
        } else settle({ kind: "unresolved", run });
      },
      (error: unknown) => {
        settle({ kind: "failed", error });
      },
    );
  }

  static #messageKey(message: InboxMessage): string {
    return JSON.stringify([
      deliveryTenantKey(message),
      message.id.value,
      message.id.shard.index,
      message.id.shard.ofTotal,
    ]);
  }

  /**
   * Starts or wakes the retained direct run for one shard.
   */
  #startDirect(shard: ShardIndex): Promise<DeliveryRun> {
    if (this.#closing || (this.#startupDraining && !this.#hasPending(shard.key())))
      return Promise.resolve(result("STOPPED"));
    return this.#startShared(shard, this.#directOptions());
  }

  /**
   * Checks whether an exact accepted handoff needs this shard.
   * @param shardKey Canonical shard key.
   * @returns Whether an exact pending observer remains.
   */
  #hasPending(shardKey: string): boolean {
    return [...this.#directPending.values()].some((pending) => pending.shardKey === shardKey);
  }

  /**
   * Starts or joins the one retained shard run used by local posts and direct callers.
   *
   * @param shard Shard selected by the accepted message or direct caller.
   * @param options Complete drain callbacks for a newly admitted run.
   * @returns The terminal run shared by compatible entry paths.
   */
  #startShared(shard: ShardIndex, options: DeliveryDrainOptions): Promise<DeliveryRun> {
    const key = shard.key();
    if (this.#startupDraining && !this.#hasPending(key)) return Promise.resolve(result("STOPPED"));
    const active = this.#activeDirect.get(key);
    if (active !== undefined) {
      active.wake();
      return active.completed;
    }
    const reservation = Promise.withResolvers<DeliveryRun>();
    this.#activeDirect.set(key, {
      completed: reservation.promise,
      wake: () => {
        const drain = this.#directDrains.get(key);
        if (drain === undefined) this.#pendingDirectWake.add(key);
        else if (!drain.wake()) this.#pendingDirectWake.add(key);
      },
    });
    const completed = this.#trackDrain(shard, options, true);
    void completed.then(reservation.resolve, reservation.reject);
    void reservation.promise
      .finally(() => {
        this.#activeDirect.delete(key);
        this.#directDrains.delete(key);
        if (
          this.#pendingDirectWake.delete(key) &&
          !this.#closing &&
          (this.#dispatcher !== undefined || this.#hasPending(key))
        )
          this.#observeBackground(this.#startDirect(shard), shard);
      })
      .catch(() => undefined);
    return reservation.promise;
  }

  /**
   * Reports a detached local shard failure without changing its result.
   * @param completed Detached shard run.
   * @param shard Failed shard.
   */
  #observeBackground(completed: Promise<DeliveryRun>, shard: ShardIndex): void {
    if (this.#backgroundObserved.has(completed)) return;
    this.#backgroundObserved.add(completed);
    const report = (error: unknown): void => {
      if (this.#closing || this.#logger === undefined) return;
      emitServerError(this.#logger, "Background Delivery failed.", {
        shardId: shard.key(),
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    };
    void completed.then(
      (run) => {
        if (run.failed > 0 || run.status === "FAILED") report(run.failures[0]?.error);
      },
      async (error: unknown) => {
        // Give exact-row observers of this rejection a chance to settle first.
        await Promise.resolve();
        report(error);
      },
    );
  }

  /**
   * Dispatches each selected direct row through its registered endpoint.
   */
  #directOptions(signal?: AbortSignal): DeliveryDrainOptions {
    const request = (message: InboxMessage) =>
      this.#directPending.get(Delivery.#messageKey(message));
    return {
      onMessage: (message) => {
        const selected = request(message);
        return selected === undefined
          ? this.#dispatcher?.(message, signal)
          : selected.input.onMessage(message);
      },
      acceptMessage: (message) => {
        const selected = request(message);
        return selected === undefined
          ? !this.#startupDraining &&
              this.#dispatcher !== undefined &&
              (this.#acceptDispatcher?.(message) ?? true)
          : (selected.input.acceptMessage?.(message) ?? true);
      },
      onDelivered: (message) => request(message)?.input.onDelivered?.(message),
      onDuplicateRemoved: (message) => request(message)?.input.onDuplicateRemoved?.(message),
      onMessageOutcome: (message, outcome) => request(message)?.settle(outcome),
    };
  }

  /**
   * Executes one shard drain while containing monitor and endpoint failures.
   * A competing direct caller receives `SKIPPED` without replacing the active callback.
   *
   * @param shard The shard to acquire and drain.
   * @param options The endpoint and optional operation signal.
   * @returns The terminal direct-delivery result.
   */
  drain(shard: ShardIndex, options: DeliveryDrainOptions): Promise<DeliveryRun> {
    if (this.#closing || this.#startupDraining || options.operation?.signal?.aborted === true)
      return Promise.resolve(result("STOPPED"));
    if (this.#activeDirect.has(shard.key())) return Promise.resolve(result("SKIPPED"));
    const sharedOptions = this.#directOptionsWithFallback(options);
    const onMessageSettled = controlledMessageSettlers.get(options);
    if (onMessageSettled !== undefined)
      controlledMessageSettlers.set(sharedOptions, onMessageSettled);
    return this.#startShared(shard, sharedOptions);
  }

  /**
   * Keeps a direct caller's callback while exact local handoffs join its shard run.
   *
   * @param fallback Original direct callbacks and operation.
   * @returns Callbacks that select an exact handoff before the direct fallback.
   */
  #directOptionsWithFallback(fallback: DeliveryDrainOptions): DeliveryDrainOptions {
    const selected = this.#directOptions();
    const pending = (message: InboxMessage) =>
      this.#directPending.has(Delivery.#messageKey(message));
    return {
      onMessage: (message) =>
        pending(message) ? selected.onMessage(message) : fallback.onMessage(message),
      acceptMessage: (message) =>
        pending(message)
          ? (selected.acceptMessage?.(message) ?? true)
          : (fallback.acceptMessage?.(message) ?? true),
      onDelivered: (message) =>
        pending(message) ? selected.onDelivered?.(message) : fallback.onDelivered?.(message),
      onDuplicateRemoved: (message) =>
        pending(message)
          ? selected.onDuplicateRemoved?.(message)
          : fallback.onDuplicateRemoved?.(message),
      onMessageOutcome: (message, outcome) =>
        pending(message)
          ? selected.onMessageOutcome?.(message, outcome)
          : fallback.onMessageOutcome?.(message, outcome),
      ...(fallback.operation === undefined ? {} : { operation: fallback.operation }),
    };
  }

  /**
   * Tracks one complete physical drain before opening its shard session.
   * @param shard Selected shard.
   * @param options Complete drain callbacks.
   * @param shared Whether the run serves the shared delivery route.
   * @returns Completion after shard release.
   */
  #trackDrain(
    shard: ShardIndex,
    options: DeliveryDrainOptions,
    shared: boolean,
  ): Promise<DeliveryRun> {
    if (this.#closing || (this.#startupDraining && (!shared || !this.#hasPending(shard.key()))))
      return Promise.resolve(result("STOPPED"));
    const completion = Promise.withResolvers<DeliveryRun>();
    const active: ActiveDeliveryRun = { completed: completion.promise, shared };
    this.#activeRuns.add(active);
    if (this.#startupDraining) this.#closingRuns?.push(active);
    void this.#drainAdmitted(shard, options, active).then((run) => {
      if (options.managed && active.releaseFailure !== undefined)
        completion.reject(active.releaseFailure);
      else completion.resolve(run);
    }, completion.reject);
    void active.completed.finally(() => this.#activeRuns.delete(active)).catch(() => undefined);
    return active.completed;
  }

  /**
   * Completes shard acquisition, callbacks, and release for an admitted run.
   * @param shard Selected shard.
   * @param options Complete drain callbacks.
   * @param active Admitted run record.
   * @returns Terminal result after release.
   */
  async #drainAdmitted(
    shard: ShardIndex,
    options: DeliveryDrainOptions,
    active: ActiveDeliveryRun,
  ): Promise<DeliveryRun> {
    if (this.#shouldStop(options)) return result("STOPPED");
    let session: DeliveryWorkSession | undefined;
    try {
      const worker = this.shards.workerForRun?.(this.worker) ?? this.worker;
      const operation = this.#registryOperation(options.operation);
      if (
        options.managed &&
        this.shards.sessionKind !== "EXCLUSIVE" &&
        (await this.inbox.newestPending(shard, options.operation)) === undefined
      )
        return result("NO_WORK");
      session = await this.shards.pickUp(shard, worker, operation);
    } catch (error) {
      if (this.#shouldStop(options)) return result("STOPPED");
      return this.#pickupFailed(shard, error, options.managed === true);
    }
    if (session === undefined) {
      await safely(async () =>
        (await this.#monitor.onShardAlreadyPicked(new AlreadyPickedUp(shard))).execute(),
      );
      return result("SKIPPED");
    }
    if (this.#shouldStop(options)) return this.#releaseStoppedSession(session, active);
    return this.#runSession(shard, options, session, active);
  }

  /**
   * Combines caller cancellation with delivery shutdown for registry work.
   *
   * @param operation Supplies caller cancellation and deadline settings.
   * @returns Settings observing both cancellation signals.
   */
  #registryOperation(operation?: DeliveryOperationOptions): DeliveryOperationOptions {
    const shutdown = this.#closeLookups.signal;
    return {
      ...operation,
      signal:
        operation?.signal === undefined ? shutdown : AbortSignal.any([operation.signal, shutdown]),
    };
  }

  /**
   * Links a caller budget to one managed attempt without changing handler completion.
   *
   * @param options Supplies the caller's operation settings.
   * @returns The bounded port settings and timer cleanup.
   */
  #managedBudget(options: DeliveryOperationOptions): {
    operation: DeliveryOperationOptions;
    cancel: () => void;
  } {
    if (options.timeoutMs === undefined) return { operation: options, cancel: () => undefined };
    const controller = new AbortController();
    const signal =
      options.signal === undefined
        ? controller.signal
        : AbortSignal.any([options.signal, controller.signal]);
    return {
      operation: { ...options, signal },
      cancel: this.#scheduleBudget(options.timeoutMs, () => {
        controller.abort();
      }),
    };
  }

  /**
   * Schedules a caller budget across Node timer slots without shortening a long duration.
   *
   * @param milliseconds Supplies the full operation budget.
   * @param onExpire Cancels work after the budget.
   * @returns A function that clears the active timer slot.
   */
  #scheduleBudget(milliseconds: number, onExpire: () => void): () => void {
    let remaining = milliseconds;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const slot = Math.min(remaining, 0x7fff_ffff);
      remaining -= slot;
      timer = setTimeout(remaining > 0 ? arm : onExpire, slot);
      timer.unref();
    };
    arm();
    return () => {
      clearTimeout(timer);
    };
  }

  /**
   * Reports an acquisition failure to the configured monitor.
   *
   * @param shard Identifies the refused shard.
   * @param error Supplies the original acquisition error.
   * @param managed Propagates the error to a managed caller.
   * @returns A failed direct result, or rejection for managed delivery.
   */
  async #pickupFailed(shard: ShardIndex, error: unknown, managed: boolean): Promise<DeliveryRun> {
    const report = async () =>
      (await this.#monitor.onShardPickUpFailure(new FailedPickUp(shard, error))).execute();
    if (managed) {
      await report();
      throw error;
    }
    await safely(report);
    return result("FAILED");
  }

  /**
   * Releases a session acquired after direct admission closed.
   *
   * @param session The acquired session to release.
   * @param active The admitted run retaining release failure.
   * @returns The stopped or failed direct-delivery result.
   */
  async #releaseStoppedSession(
    session: DeliveryWorkSession,
    active: ActiveDeliveryRun,
  ): Promise<DeliveryRun> {
    try {
      const released = await this.shards.release(
        session,
        this.shards instanceof ShardedWorkRegistry
          ? { signal: this.#closeLookups.signal }
          : undefined,
      );
      if (!released) active.releaseFailure = new Error("Shard release was not confirmed.");
      return result(released ? "STOPPED" : "FAILED");
    } catch (error) {
      active.releaseFailure =
        error instanceof Error ? error : new Error("Shard release failed.", { cause: error });
      return result("FAILED");
    }
  }

  /**
   * Reads current admission fences after asynchronous shard acquisition.
   */
  #shouldStop(options: DeliveryDrainOptions): boolean {
    return this.#closing || options.operation?.signal?.aborted === true;
  }

  /**
   * Tracks an admitted direct session through its complete drain.
   */
  #runSession(
    shard: ShardIndex,
    options: DeliveryDrainOptions,
    session: DeliveryWorkSession,
    active: ActiveDeliveryRun,
  ): Promise<DeliveryRun> {
    const drain = new DeliveryDrain({
      inbox: this.inbox,
      monitor: this.#monitor,
      options,
      pageSize: this.pageSize,
      session,
      shards: this.shards,
      shard,
      registryShutdown: this.#closeLookups.signal,
    });
    active.drain = drain;
    if (active.shared) {
      this.#directDrains.set(shard.key(), drain);
      if (this.#pendingDirectWake.delete(shard.key())) drain.wake();
    }
    const completed = drain.run().finally(() => {
      active.releaseFailure = drain.releaseFailure;
    });
    void completed
      .finally(() => {
        if (active.shared && this.#directDrains.get(shard.key()) === drain)
          this.#directDrains.delete(shard.key());
      })
      .catch(() => undefined);
    return completed;
  }
}

/**
 * Processes inbox pages while retaining one shard session.
 */
class DeliveryDrain {
  readonly #statistics = counts();

  readonly #failures: DeliveryFailure[] = [];

  readonly #deduplication: DeliveryDeduplication;

  readonly #blockedTargets = new Set<string>();

  readonly #settledInPage: InboxMessage[] = [];

  readonly #deliveredInPage: { original: InboxMessage; completed: InboxMessage }[] = [];

  readonly #duplicatesInPage: InboxMessage[] = [];

  readonly #reportedInPage: InboxMessage[] = [];

  readonly #messageOutcomes = new WeakMap<InboxMessage, DeliveryMessageOutcome>();

  #wakeGeneration = 0;

  #wakeGate = Promise.withResolvers<undefined>();

  #sessionSerial: Promise<void> = Promise.resolve();

  #current: DeliveryWorkSession;

  #ownershipLost = false;

  #confirmedLost = false;

  #terminalFailure: Error | undefined;

  #stopped = false;

  #reading = true;

  #releaseFailure: unknown;

  /**
   * Returns a failed session release to an active direct close.
   *
   * @returns The original shard-release failure, if one occurred.
   */
  get releaseFailure(): unknown {
    return this.#releaseFailure;
  }

  /**
   * Creates a drain for one acquired shard session.
   *
   * @param input Supplies the inbox, callbacks, and shard session.
   */
  constructor(private readonly input: DeliveryDrainInputState) {
    this.#current = input.session;
    this.#deduplication = new DeliveryDeduplication(input.inbox);
  }

  /**
   * Notifies a fresh durable scan without starting a second shard session.
   *
   * @returns Whether the wake was recorded for a live shard run.
   */
  wake(): boolean {
    if (!this.#reading) return false;
    this.#wakeGeneration += 1;
    this.#wakeGate.resolve(undefined);
    this.#wakeGate = Promise.withResolvers<undefined>();
    return true;
  }

  /**
   * Stops new work during explicit shutdown.
   */
  stop(): void {
    this.#stopped = true;
    this.wake();
  }

  /**
   * Serializes validation, renewal, and release against one current session snapshot.
   * @typeParam T Result of the admitted shard operation.
   * @param onOperation Current-session operation serialized with renewal and release.
   * @returns Result of the admitted session operation.
   */
  #sessionOperation<T>(onOperation: () => Promise<T>): Promise<T> {
    const attempt = this.#sessionSerial.then(onOperation);
    this.#sessionSerial = attempt.then(
      () => undefined,
      () => undefined,
    );
    return attempt;
  }

  /**
   * Executes delivery and releases the shard session.
   *
   * @returns The terminal delivery outcome and counts.
   */
  async run(): Promise<DeliveryRun> {
    return deliveryRunScopes.run(() => this.#runScoped());
  }

  /**
   * Processes pages under one stable drain identity.
   *
   * @returns The terminal delivery outcome and counts.
   */
  async #runScoped(): Promise<DeliveryRun> {
    let run: DeliveryRun;
    try {
      run = (await this.#canStart()) ? await this.#readPages() : this.#complete("STOPPED");
    } catch (error) {
      this.#reading = false;
      this.stop();
      await this.#release();
      throw error;
    }
    this.#reading = false;
    const released = await this.#release();
    return Object.freeze({
      ...(released ? run : this.#complete("FAILED")),
      ...(released && !this.#confirmedLost ? { released: true as const } : {}),
      ...(this.#terminalFailure !== undefined ? { terminalFailure: this.#terminalFailure } : {}),
    });
  }

  /**
   * Removes the session and reports completion when release succeeds.
   *
   * @returns Whether the session was released.
   */
  async #release(): Promise<boolean> {
    if (this.#confirmedLost) {
      await safely(() => this.#completeMonitoring());
      return true;
    }
    let released = false;
    try {
      released = await this.#sessionOperation(() =>
        this.input.shards.release(
          this.#current,
          this.input.shards instanceof ShardedWorkRegistry
            ? { signal: this.input.registryShutdown }
            : undefined,
        ),
      );
    } catch (error) {
      this.#releaseFailure =
        error instanceof Error ? error : new Error("Shard release failed.", { cause: error });
    }
    if (!released && this.#releaseFailure === undefined)
      this.#releaseFailure = new Error("Shard release was not confirmed.");
    if (released) await safely(() => this.#completeMonitoring());
    return released;
  }

  /**
   * Checks whether monitoring permits this drain to start.
   *
   * @returns Whether page processing may start.
   */
  async #canStart(): Promise<boolean> {
    if (!(await safelyBoolean(() => this.input.monitor.shouldContinueAfter("DELIVERY"))))
      return false;
    return safely(() => this.input.monitor.onDeliveryStarted(this.input.shard));
  }

  /**
   * Reads and processes inbox pages until the shard is drained or stopped.
   *
   * @returns The terminal delivery outcome.
   */
  async #readPages(): Promise<DeliveryRun> {
    await this.#cleanupExpired();
    let sinceWhen: import("@bufbuild/protobuf/wkt").Timestamp | undefined;
    let deliveredInScan = false;
    let sawPending = false;
    let scanGeneration = this.#wakeGeneration;
    for (;;) {
      if (this.#stopped || this.#ownershipLost || this.input.options.operation?.signal?.aborted)
        return this.#complete("STOPPED");
      const messages = await this.#readPage(sinceWhen);
      DeliveryDrain.requirePageAdvance(messages, sinceWhen);
      sawPending ||= messages.some((message) => message.status === "TO_DELIVER");
      if (messages.length === 0) {
        if (this.#emptyPageDrained(deliveredInScan, scanGeneration))
          return this.#complete(this.#drainedStatus(sawPending));
        sinceWhen = undefined;
        deliveredInScan = false;
        scanGeneration = this.#wakeGeneration;
        continue;
      }
      const deliveredBefore = this.#statistics.delivered;
      if (!(await this.#processPage(messages))) return this.#complete("STOPPED");
      deliveredInScan ||= this.#statistics.delivered !== deliveredBefore;
      if (messages.length < this.input.pageSize) {
        if (this.#shortPageDrained(deliveredInScan, scanGeneration))
          return this.#complete(this.#drainedStatus(sawPending));
        sinceWhen = undefined;
        deliveredInScan = false;
        scanGeneration = this.#wakeGeneration;
        continue;
      }
      sinceWhen = messages.at(-1)?.whenReceived;
    }
  }

  /**
   * Checks that the next page starts after the previous receive time.
   *
   * @param messages Page returned by the inbox.
   * @param sinceWhen Previous page boundary, when present.
   */
  static requirePageAdvance(
    messages: readonly InboxMessage[],
    sinceWhen: import("@bufbuild/protobuf/wkt").Timestamp | undefined,
  ): void {
    const first = messages[0]?.whenReceived;
    if (
      sinceWhen !== undefined &&
      first !== undefined &&
      (first.seconds < sinceWhen.seconds ||
        (first.seconds === sinceWhen.seconds && first.nanos <= sinceWhen.nanos))
    )
      throw new Error("Delivery Inbox page did not advance beyond the receive time.");
  }

  /**
   * Returns no work after a remote managed scan found no pending row.
   *
   * @param sawPending Whether a page contained pending work.
   * @returns The completed scan status.
   */
  #drainedStatus(sawPending: boolean): "DRAINED" | "NO_WORK" {
    return this.input.options.managed &&
      this.input.shards.sessionKind === "EXCLUSIVE" &&
      !sawPending
      ? "NO_WORK"
      : "DRAINED";
  }

  /**
   * Determines whether an empty Inbox page ends the current scan.
   *
   * @param deliveredInScan Whether the scan delivered a row.
   * @param generation Wake generation captured before the read.
   * @returns Whether the scan is drained.
   */
  #emptyPageDrained(deliveredInScan: boolean, generation: number): boolean {
    return generation === this.#wakeGeneration && !deliveredInScan && this.#endScan(generation);
  }

  /**
   * Determines whether a short Inbox page ends the current scan.
   *
   * @param deliveredInScan Whether the scan delivered a row.
   * @param generation Wake generation captured before the read.
   * @returns Whether the scan is drained.
   */
  #shortPageDrained(deliveredInScan: boolean, generation: number): boolean {
    return !deliveredInScan && generation === this.#wakeGeneration && this.#endScan(generation);
  }

  /**
   * Checks the terminal scan decision against a concurrent durable wake.
   *
   * @param generation Wake generation captured before reading the page.
   * @returns Whether this scan may finish without losing a notification.
   */
  #endScan(generation: number): boolean {
    if (generation !== this.#wakeGeneration) return false;
    this.#reading = false;
    return true;
  }

  /**
   * Reads the next inbox page after an optional receive time.
   *
   * @param sinceWhen Supplies the prior page's last receive time, when present.
   * @returns The ordered inbox messages in the next page.
   */
  #readPage(sinceWhen: import("@bufbuild/protobuf/wkt").Timestamp | undefined) {
    return this.input.inbox.read(this.input.shard, {
      limit: this.input.pageSize,
      ...(sinceWhen === undefined ? {} : { sinceWhen }),
      ...(this.input.options.operation ?? {}),
    });
  }

  /**
   * Processes every message in one page.
   *
   * @param messages Supplies the inbox page to process.
   * @returns Whether page processing may continue.
   */
  async #processPage(messages: readonly InboxMessage[]): Promise<boolean> {
    this.#resetPageResults();
    const now = this.#retentionTime();
    const process = async (
      isRecent: (message: InboxMessage) => boolean = (message) =>
        message.keepUntil !== undefined && message.keepUntil.getTime() > now.getTime(),
    ) => {
      const page = this.#deduplication.page(messages, isRecent);
      for (const message of messages) {
        if (!(await this.#processMessage(message, page))) return false;
      }
      return true;
    };
    try {
      const continued = await this.#runPage(messages, process);
      if (!continued) {
        this.#failUnflushed(new Error("Delivery page stopped before storage completed."));
        return false;
      }
      this.#commitPageWrites();
      this.#commitPageRemovals();
      return true;
    } catch (error) {
      this.#failUnflushed(error);
      throw error;
    }
  }

  /**
   * Clears observations from the preceding page.
   */
  #resetPageResults(): void {
    this.#settledInPage.length = 0;
    this.#deliveredInPage.length = 0;
    this.#duplicatesInPage.length = 0;
    this.#reportedInPage.length = 0;
  }

  /**
   * Processes a local page or the remote batch operation.
   *
   * @param messages Supplies the inbox page.
   * @param process Dispatches its messages.
   * @returns Whether processing continued through the page.
   */
  #runPage(
    messages: readonly InboxMessage[],
    process: (isRecent?: (message: InboxMessage) => boolean) => Promise<boolean>,
  ): Promise<boolean> {
    const remote = this.input.inbox as DeliveryInbox & {
      [deliveryPortAccess]?: (
        messages: readonly InboxMessage[],
        session: DeliveryWorkSession,
        options: DeliveryOperationOptions | undefined,
        process: (isRecent?: (message: InboxMessage) => boolean) => Promise<boolean>,
        onWritesStored: (deadlineNs: (message: InboxMessage) => bigint | undefined) => void,
      ) => Promise<boolean>;
    };
    if (remote[deliveryPortAccess] === undefined) return process();
    return remote[deliveryPortAccess](
      messages,
      this.#current,
      this.input.options.operation,
      process,
      (deadlineNs) => {
        this.#commitPageWrites(deadlineNs);
      },
    );
  }

  /**
   * Completes stored removals and remaining outcomes after the batch succeeds.
   */
  #commitPageRemovals(): void {
    for (const message of this.#duplicatesInPage) {
      try {
        this.input.options.onDuplicateRemoved?.(message);
      } catch {
        /* Storage already succeeded. */
      }
    }
    this.#notifyPageOutcomes(this.#reportedInPage);
    this.#settlePageMessages(this.#settledInPage);
    this.#settledInPage.length = 0;
  }

  /**
   * Commits durable completion writes to delivery observers before removals.
   *
   * @param deadlineNs Reads exact stored deadlines for remote completions.
   */
  #commitPageWrites(deadlineNs?: (message: InboxMessage) => bigint | undefined): void {
    const written = new Set(this.#deliveredInPage.map(({ original }) => original));
    for (const { completed } of this.#deliveredInPage) {
      this.#deduplication.recordDelivered(completed, deadlineNs?.(completed));
      this.#statistics.delivered += 1;
      try {
        this.input.options.onDelivered?.(completed);
      } catch {
        /* Storage already succeeded. */
      }
    }
    this.#notifyPageOutcomes(this.#reportedInPage.filter((message) => written.has(message)));
    this.#settlePageMessages(this.#settledInPage.filter((message) => written.has(message)));
    this.#reportedInPage.splice(
      0,
      this.#reportedInPage.length,
      ...this.#reportedInPage.filter((message) => !written.has(message)),
    );
    this.#settledInPage.splice(
      0,
      this.#settledInPage.length,
      ...this.#settledInPage.filter((message) => !written.has(message)),
    );
    this.#deliveredInPage.length = 0;
  }

  /**
   * Notifies observers after the corresponding storage operation succeeds.
   *
   * @param messages Supplies the inbox messages whose outcomes are durable.
   */
  #notifyPageOutcomes(messages: readonly InboxMessage[]): void {
    for (const message of messages) {
      const outcome = this.#messageOutcomes.get(message);
      if (outcome !== undefined) {
        try {
          this.input.options.onMessageOutcome?.(message, outcome);
        } catch {
          /* Storage already succeeded. */
        }
      }
    }
  }

  /**
   * Completes controlled callers after their corresponding storage operation succeeds.
   *
   * @param messages Supplies the inbox messages whose storage operation is complete.
   */
  #settlePageMessages(messages: readonly InboxMessage[]): void {
    for (const message of messages) {
      try {
        controlledMessageSettlers.get(this.input.options)?.(message);
      } catch {
        /* Storage already succeeded. */
      }
    }
  }

  /**
   * Checks whether this Inbox applies one remote mutation batch per page.
   *
   * @returns Whether the internal page operation is present.
   */
  #usesRemotePage(): boolean {
    return deliveryPortAccess in this.input.inbox;
  }

  /**
   * Records unflushed page results as failures to controlled callers.
   *
   * @param error Supplies the page failure.
   */
  #failUnflushed(error: unknown): void {
    for (const message of this.#settledInPage) {
      if (this.#messageOutcomes.get(message)?.kind === "acknowledged") {
        this.#messageOutcomes.delete(message);
        this.#recordFailure(message, error);
      }
      controlledMessageSettlers.get(this.input.options)?.(message);
    }
    for (const message of this.#reportedInPage) {
      const outcome = this.#messageOutcomes.get(message);
      if (outcome !== undefined) this.input.options.onMessageOutcome?.(message, outcome);
    }
    this.#settledInPage.length = 0;
    this.#deliveredInPage.length = 0;
    this.#duplicatesInPage.length = 0;
    this.#reportedInPage.length = 0;
  }

  /**
   * Processes one message unless it is skipped or its target is blocked.
   *
   * @param message Supplies the inbox message.
   * @param page Provides duplicate checks for this page.
   * @returns Whether processing may continue.
   */
  async #processMessage(message: InboxMessage, page: ReturnType<DeliveryDeduplication["page"]>) {
    if (this.#stopped || this.input.options.operation?.signal?.aborted) return false;
    if (this.#shouldSkip(message)) return true;
    try {
      const target = this.#targetKey(message);
      if (this.#blockedTargets.has(target)) return true;
      this.#statistics.processed += 1;
      if (!(await this.#mayProcess())) return false;
      if (page.isDuplicate(message)) {
        const continued = await this.#removeDuplicate(message, target);
        this.#reportOutcome(message);
        return continued;
      }
      return await this.#deliver(message, target);
    } finally {
      if (!this.#usesRemotePage()) controlledMessageSettlers.get(this.input.options)?.(message);
      else this.#settledInPage.push(message);
    }
  }

  /**
   * Determines whether an inbox message is ineligible for endpoint delivery.
   *
   * @param message Supplies the message to check.
   * @returns Whether the message should be skipped.
   */
  #shouldSkip(message: InboxMessage): boolean {
    return (
      message.status !== "TO_DELIVER" ||
      !isEndpointMessage(message) ||
      (this.input.options.acceptMessage !== undefined && !this.input.options.acceptMessage(message))
    );
  }

  /**
   * Builds the key used to block further messages for one target.
   *
   * @param message Supplies the inbox message.
   * @returns The target type and ID key.
   */
  #targetKey(message: InboxMessage): string {
    return JSON.stringify([
      deliveryTenantKey(message),
      message.inboxId.targetTypeName,
      InboxTargets.key(message.inboxId.targetId),
    ]);
  }

  /**
   * Checks monitoring and verifies that the shard session remains current.
   *
   * @returns Whether this message may be processed.
   */
  async #mayProcess(): Promise<boolean> {
    return (
      (await safelyBoolean(() => this.input.monitor.shouldContinueAfter("PAGE"))) &&
      (await this.#validate())
    );
  }

  /**
   * Removes a duplicate message and records a failure if removal fails.
   *
   * @param message Supplies the duplicate message.
   * @param target Identifies the target to block after a failure.
   * @returns Whether processing may continue.
   */
  async #removeDuplicate(message: InboxMessage, target: string): Promise<boolean> {
    try {
      if (
        !(await this.input.inbox.removeDuplicate(
          message,
          this.input.options.operation,
          this.#current,
        ))
      )
        throw new Error("Inbox duplicate was not removed.");
      this.#messageOutcomes.set(message, { kind: "acknowledged", agent: false });
      if (!this.#usesRemotePage()) this.input.options.onDuplicateRemoved?.(message);
      else this.#duplicatesInPage.push(message);
    } catch (error) {
      this.#recordStorageFailure(message, error);
      this.#blockedTargets.add(target);
    }
    return true;
  }

  /**
   * Delivers one message and records its outcome.
   *
   * @param message Supplies the inbox message.
   * @param target Identifies the message target.
   * @returns Whether processing may continue.
   */
  async #deliver(message: InboxMessage, target: string): Promise<boolean> {
    const acknowledgement: DeliveryAcknowledgement = { completed: false, exhausted: false };
    await this.#processAttempt(message, target, acknowledgement);
    this.#reportOutcome(message);
    return !this.#ownershipLost && !this.input.options.operation?.signal?.aborted;
  }

  /**
   * Records one selected row after its endpoint and monitor policy settle.
   * @param message Inbox row whose settled outcome is reported.
   */
  #reportOutcome(message: InboxMessage): void {
    const outcome = this.#messageOutcomes.get(message);
    if (outcome === undefined) return;
    if (this.#usesRemotePage()) this.#reportedInPage.push(message);
    else this.input.options.onMessageOutcome?.(message, outcome);
  }

  /**
   * Executes one dispatch attempt and the monitor-selected response to a receptor failure.
   *
   * @param message The persisted Inbox message.
   * @param target The target key used to isolate acknowledgement failure.
   * @param acknowledgement Shared status across immediate repeats.
   * @returns Completion of the attempt and its selected action.
   */
  async #processAttempt(
    message: InboxMessage,
    target: string,
    acknowledgement: DeliveryAcknowledgement,
  ): Promise<void> {
    const observation = receptionObservation.create();
    let duplicate:
      | { readonly kind: DuplicateDispatch["kind"]; readonly code: DuplicateDispatch["code"] }
      | undefined;
    try {
      const admitted = await this.#dispatch(message, observation);
      if (admitted === dispatchNotAdmitted) {
        acknowledgement.notAdmitted = true;
        return;
      }
      this.#statistics.accepted += 1;
    } catch (error) {
      if (error instanceof DuplicateDispatch) {
        duplicate = { kind: error.kind, code: error.code };
        this.#statistics.accepted += 1;
      } else {
        await this.#handleReceptionFailure(message, target, acknowledgement, observation, error);
        if (this.#ownershipLost || this.input.options.operation?.signal?.aborted) return;
      }
    }
    await this.#completeAttempt(message, target, acknowledgement);
    if (duplicate !== undefined && acknowledgement.completed)
      this.#messageOutcomes.set(message, { kind: "acknowledged", agent: false, duplicate });
  }

  /**
   * Applies the original receptor monitor only to an actual receptor failure.
   * @param acknowledgement Status shared with repeated attempts.
   * @param error Original reception failure.
   * @param message Inbox row whose receptor failed.
   * @param observation Whether the receptor callback was entered.
   * @param target Canonical target key for acknowledgement.
   * @returns Completion of the monitor-selected failure action.
   */
  async #handleReceptionFailure(
    message: InboxMessage,
    target: string,
    acknowledgement: DeliveryAcknowledgement,
    observation: ReceptionObservation,
    error: unknown,
  ): Promise<void> {
    if (this.#ownershipLost || this.input.options.operation?.signal?.aborted) {
      this.#recordFailure(message, error);
      return;
    }
    if (!receptionObservation.isReceptorFailure(observation, error)) throw error;
    this.#recordFailure(message, error);
    const reception = new FailedReception(
      message,
      error,
      () => this.#acknowledgeOnce(message, acknowledgement),
      () => this.#processAttempt(message, target, acknowledgement),
    );
    const action = await this.input.monitor.onReceptionFailure(reception);
    await action.execute();
  }

  /**
   * Marks completed processing once, including nested repeat recovery.
   *
   * @param message The processed Inbox message.
   * @param target The target key used to isolate acknowledgement failure.
   * @param acknowledgement Shared status across immediate repeats.
   * @returns Completion after acknowledgement or exhausted retry containment.
   */
  async #completeAttempt(
    message: InboxMessage,
    target: string,
    acknowledgement: DeliveryAcknowledgement,
  ): Promise<void> {
    if (
      acknowledgement.completed ||
      acknowledgement.exhausted ||
      acknowledgement.notAdmitted ||
      this.input.options.operation?.signal?.aborted
    )
      return;
    try {
      await this.#acknowledgeWithRetry(message, acknowledgement);
    } catch (error) {
      if (this.#ownershipLost) return;
      acknowledgement.exhausted = true;
      this.#recordStorageFailure(message, error);
      this.#blockedTargets.add(target);
    }
  }

  /**
   * Retries only durable acknowledgement after processing has completed.
   *
   * @param message Supplies the successfully processed message.
   * @param acknowledgement Shared status across immediate repeats.
   * @returns Completion after acknowledgement.
   */
  async #acknowledgeWithRetry(
    message: InboxMessage,
    acknowledgement: DeliveryAcknowledgement,
  ): Promise<void> {
    let firstError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.#acknowledgeOnce(message, acknowledgement);
        return;
      } catch (error) {
        firstError ??= error;
        if (this.#ownershipLost || this.input.options.operation?.signal?.aborted) break;
      }
    }
    throw firstError;
  }

  /**
   * Marks a message delivered after checking the shard session.
   *
   * @param message Supplies the inbox message to acknowledge.
   * @returns Completion after the message is marked delivered.
   */
  async #acknowledge(message: InboxMessage): Promise<void> {
    if (!(await this.#validate())) throw new Error("Shard ownership was lost.");
    await this.#markDelivered(message);
  }

  /**
   * Marks a message delivered once across nested monitor-selected repeats.
   *
   * @param message The message to mark delivered.
   * @param acknowledgement Shared status across immediate repeats.
   * @returns Completion after acknowledgement.
   */
  async #acknowledgeOnce(
    message: InboxMessage,
    acknowledgement: DeliveryAcknowledgement,
  ): Promise<void> {
    if (acknowledgement.completed) return;
    await this.#acknowledge(message);
    acknowledgement.completed = true;
  }

  /**
   * Dispatches a message under ordinary shard and commit-fence validation.
   *
   * @param message Inbox message for the endpoint.
   * @param observation Records failure origin for this attempt.
   * @returns Admission outcome after the receptor settles.
   */
  async #dispatch(
    message: InboxMessage,
    observation: ReceptionObservation,
  ): Promise<typeof dispatchNotAdmitted | undefined> {
    const admission = { rejected: false };
    await receptionObservation.run(observation, () =>
      withDeliveryCommitFence(
        async () => {
          if (!(await this.#validate())) throw new Error("Shard ownership was lost.");
        },
        async () => {
          if (this.input.options.acceptMessage?.(message) === false) {
            admission.rejected = true;
            return;
          }
          observation.entered = true;
          await this.input.options.onMessage(message);
        },
      ),
    );
    return admission.rejected ? dispatchNotAdmitted : undefined;
  }

  /**
   * Marks a message delivered and uses the stored completion for local observers.
   *
   * @param message Supplies the inbox message to acknowledge.
   * @returns Completion after durable acknowledgement.
   */
  async #markDelivered(message: InboxMessage): Promise<void> {
    const completed = await this.input.inbox.markDelivered(
      message,
      this.input.options.operation,
      this.#current,
    );
    if (completed === undefined) throw new Error("Inbox message was not marked delivered.");
    if (!this.#usesRemotePage()) {
      this.#deduplication.recordDelivered(completed);
      this.#statistics.delivered += 1;
    }
    this.#messageOutcomes.set(message, { kind: "acknowledged", agent: false });
    if (this.#usesRemotePage()) this.#deliveredInPage.push({ original: message, completed });
    else
      try {
        this.input.options.onDelivered?.(completed);
      } catch {
        // A post-ack observer cannot undo durable delivery or repeat processing.
      }
  }

  /**
   * Applies one shard-wide expired-delivery predicate before page reads.
   *
   * Providers without a single-operation predicate leave retained completions
   * for later maintenance while pending delivery continues.
   *
   * @returns Completion after the cleanup attempt.
   */
  async #cleanupExpired(): Promise<void> {
    if (this.input.inbox.removeExpiredDelivered === undefined) return;
    if (!(await this.#validate())) return;
    await this.input.inbox.removeExpiredDelivered(
      this.input.shard,
      this.input.options.operation,
      this.#current,
    );
  }

  /**
   * Reads the inbox retention clock or the current time.
   *
   * @returns The time used to evaluate message retention.
   */
  #retentionTime(): Date {
    return this.input.inbox instanceof Inbox
      ? InboxStorageClock.read(this.input.inbox.storage)
      : new Date(Time.currentTimeMillis());
  }

  /**
   * Checks the shard session and records when it is lost.
   *
   * @returns Whether the shard session remains valid.
   */
  async #validate(): Promise<boolean> {
    return this.#sessionOperation(async () => {
      if (this.#stopped || this.#ownershipLost) return false;
      let current: DeliveryWorkSession | undefined;
      try {
        current = await this.input.shards.validateOwnership(this.#current, {
          ...this.input.options.operation,
          signal:
            this.input.options.operation?.signal === undefined
              ? this.input.registryShutdown
              : AbortSignal.any([this.input.options.operation.signal, this.input.registryShutdown]),
        });
      } catch (error) {
        this.#terminalFailure ??=
          error instanceof Error ? error : new Error("Shard validation failed.", { cause: error });
        this.#ownershipLost = true;
        this.stop();
        return false;
      }
      if (current === undefined) {
        this.#terminalFailure ??= new Error("The delivery session expired or was replaced.");
        this.#ownershipLost = true;
        this.#confirmedLost = true;
        this.stop();
      } else this.#current = current;
      return current !== undefined;
    });
  }

  /**
   * Marks the run with the error from an unsuccessful inbox update.
   *
   * @param message Identifies the row that could not be changed.
   * @param error Supplies the storage failure for the caller.
   */
  #recordStorageFailure(message: InboxMessage, error: unknown): void {
    this.#terminalFailure ??=
      error instanceof Error
        ? error
        : new Error("Delivery storage operation failed.", { cause: error });
    this.#recordFailure(message, error);
  }

  /**
   * Records the failed row and its error for this run.
   *
   * @param message Supplies the failed inbox message.
   * @param error Supplies the observed failure.
   */
  #recordFailure(message: InboxMessage, error: unknown): void {
    this.#statistics.failed += 1;
    if (this.#messageOutcomes.get(message)?.kind !== "acknowledged")
      this.#messageOutcomes.set(message, { kind: "failed", error });
    this.#failures.push(Object.freeze({ message: snapshot(message), error }));
  }

  /**
   * Creates a terminal result from the current counters and failures.
   *
   * @param status Identifies the terminal delivery outcome.
   * @returns The immutable delivery result.
   */
  #complete(status: DeliveryRun["status"]): DeliveryRun {
    this.#reading = false;
    return result(status, this.#statistics, this.#failures);
  }

  /**
   * Sends delivery completion to the monitor.
   *
   * @returns Completion after the monitor callback settles.
   */
  #completeMonitoring(): Promise<void> {
    return Promise.resolve(
      this.input.monitor.onDeliveryCompleted(
        Object.freeze({
          processed: this.#statistics.processed,
          delivered: this.#statistics.delivered,
          failed: this.#statistics.failed,
        } satisfies DeliveryStatistics),
      ),
    );
  }
}

interface DeliveryDrainInputState {
  readonly inbox: DeliveryInbox;
  readonly monitor: DeliveryMonitor;
  readonly options: DeliveryDrainOptions;
  readonly pageSize: number;
  readonly session: DeliveryWorkSession;
  readonly shard: ShardIndex;
  readonly registryShutdown: AbortSignal;
  readonly shards: DeliveryWorkRegistry;
}

/**
 * Configures one direct delivery owner.
 */
export interface DeliveryOptions {
  // prettier-ignore

  /**
   * Identifies the storage namespace.
   */
  readonly context: StorageContext;

  /**
   * Supplies durable record storage.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Receives contained diagnostics for detached local shard runs.
   */
  readonly logger?: ILogLayer;

  /**
   * Supplies direct shard ownership when customized.
   */
  readonly workRegistry?: DeliveryWorkRegistry;

  /**
   * Supplies direct Inbox access when customized.
   */
  readonly inbox?: DeliveryInbox;

  /**
   * Maps targets to shards when customized.
   */
  readonly strategy?: DeliveryStrategy;

  /**
   * Supplies delivery lifecycle and failure policy hooks.
   */
  readonly monitor?: DeliveryMonitor;

  /**
   * Supplies a complete opaque worker identity.
   */
  readonly worker?: WorkerId;

  /**
   * Names the node used to derive a default worker identity.
   */
  readonly node?: string;

  /**
   * Bounds each direct Inbox read.
   */
  readonly pageSize?: number;
}

/**
 * Configures one direct shard drain.
 */
export interface DeliveryDrainOptions {
  // prettier-ignore

  /**
   * Dispatches supported Inbox messages.
   */
  readonly onMessage: OnDeliveryMessage;

  /**
   * Observes a selected row only after its full attempt policy settles.
   *
   * @param message Inbox row with a settled outcome.
   * @param outcome Acknowledged, deferred, or failed result for that row.
   * @internal
   */
  readonly onMessageOutcome?: (message: InboxMessage, outcome: DeliveryMessageOutcome) => void;

  /**
   * Observes a durable delivered transition.
   *
   * @param message Contains the acknowledged Inbox message.
   * @internal
   */
  readonly onDelivered?: (message: InboxMessage) => void;

  /**
   * Observes successful removal of a duplicate Inbox message.
   *
   * @param message Contains the removed duplicate.
   * @internal
   */
  readonly onDuplicateRemoved?: (message: InboxMessage) => void;

  /**
   * Determines whether this drain callback owns a message.
   *
   * @param message Contains a pending Inbox message.
   * @returns `true` when the callback owns the message.
   * @internal
   */
  readonly acceptMessage?: (message: InboxMessage) => boolean;

  /**
   * Propagates cancellation through the drain.
   */
  readonly operation?: import("./delivery-ports.js").DeliveryOperationOptions;

  /**
   * Uses work-aware pickup and propagates infrastructure failures to the caller.
   */
  readonly managed?: boolean;
}
function workerId(node: string): WorkerId {
  return create(WorkerIdSchema, { nodeId: { value: node }, value: randomUUID() });
}
function snapshotWorker(worker: WorkerId): WorkerId {
  return Object.freeze({
    nodeId: Object.freeze({ value: worker.nodeId?.value ?? "" }),
    value: worker.value,
  }) as WorkerId;
}
function counts() {
  return { processed: 0, accepted: 0, delivered: 0, failed: 0 };
}
function result(
  status: DeliveryRun["status"],
  value = counts(),
  failures: readonly DeliveryFailure[] = [],
): DeliveryRun {
  return Object.freeze({ status, ...value, failures: Object.freeze(failures) });
}
function snapshot(message: InboxMessage): InboxMessage {
  return Object.freeze({
    ...message,
    id: Object.freeze({
      ...message.id,
      shard: new ShardIndex(message.id.shard.index, message.id.shard.ofTotal),
    }),
    inboxId: Object.freeze({ ...message.inboxId }),
    ...(message.signal === undefined ? {} : { signal: clone(AnySchema, message.signal) }),
    shard: new ShardIndex(message.shard.index, message.shard.ofTotal),
    whenReceived: clone(TimestampSchema, message.whenReceived),
    ...(message.keepUntil === undefined ? {} : { keepUntil: new Date(message.keepUntil) }),
  });
}
async function safely(action: () => void | Promise<void>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}
async function safelyBoolean(action: () => boolean | Promise<boolean>): Promise<boolean> {
  try {
    return await action();
  } catch {
    return false;
  }
}

function isEndpointMessage(message: InboxMessage): boolean {
  return (
    message.label === "HANDLE_COMMAND" ||
    message.label === "UPDATE_SUBSCRIBER" ||
    message.label === "REACT_UPON_EVENT"
  );
}

/**
 * Tracks recently delivered messages for one inbox.
 */
class DeliveryDeduplication {
  readonly #recent: RecentDeliveries;

  /**
   * Creates or reuses recent delivery state for the supplied inbox.
   *
   * @param inbox Supplies the inbox used as the deduplication key.
   */
  constructor(inbox: DeliveryInbox) {
    const current = recentDeliveries.get(inbox);
    this.#recent =
      current ??
      new RecentDeliveries(
        inbox instanceof Inbox
          ? () => BigInt(InboxStorageClock.read(inbox.storage).getTime()) * 1_000_000n
          : () => {
              const now = Time.currentTime();
              return now.seconds * 1_000_000_000n + BigInt(now.nanos);
            },
      );
    if (current === undefined) recentDeliveries.set(inbox, this.#recent);
  }

  /**
   * Creates duplicate checks for one page and retention time.
   *
   * @param messages Supplies the messages in the page.
   * @param isRecent Checks a retained deadline against the current time.
   * @returns Duplicate checks for the page.
   */
  page(
    messages: readonly InboxMessage[],
    isRecent: (message: InboxMessage) => boolean,
  ): DeliveryPageDeduplication {
    return new DeliveryPageDeduplication(messages, this.#recent, isRecent);
  }

  /**
   * Records a message as recently delivered.
   *
   * @param message Supplies the delivered message.
   * @param deadlineNs Supplies an exact remote wire deadline when available.
   */
  recordDelivered(message: InboxMessage, deadlineNs?: bigint): void {
    this.#recent.add(message, deadlineNs);
  }
}

/**
 * Checks duplicates within a page and the recent-delivery cache.
 */
class DeliveryPageDeduplication {
  readonly #identities: Set<string>;

  /**
   * Creates duplicate checks from retained messages in one page.
   *
   * @param messages Supplies the inbox page.
   * @param recent Provides recently delivered message identities.
   * @param isRecent Checks a retained deadline against the current time.
   */
  constructor(
    messages: readonly InboxMessage[],
    private readonly recent: RecentDeliveries,
    isRecent: (message: InboxMessage) => boolean,
  ) {
    this.#identities = new Set(
      messages
        .filter((message) => message.status === "DELIVERED" && isRecent(message))
        .map((message) => RecentDeliveries.key(message)),
    );
  }

  /**
   * Checks whether a message appeared earlier in the page or cache.
   *
   * @param message Supplies the message to check.
   * @returns Whether this message is a duplicate.
   */
  isDuplicate(message: InboxMessage): boolean {
    const identity = RecentDeliveries.key(message);
    if (this.#identities.has(identity) || this.recent.has(identity)) return true;
    this.#identities.add(identity);
    return false;
  }
}

/**
 * Keeps recently acknowledged identities for the inbox retention interval.
 */
class RecentDeliveries {
  readonly #identities = new Map<string, bigint>();

  /**
   * Creates a cache using the Inbox storage clock for its expiry checks.
   *
   * @param now Reads the relevant storage clock in nanoseconds.
   */
  constructor(private readonly now: () => bigint) {}

  /**
   * Checks whether an identity is in the recent-delivery set.
   *
   * @param identity Supplies the encoded message identity.
   * @returns Whether that identity is present.
   */
  has(identity: string): boolean {
    const deadline = this.#identities.get(identity);
    if (deadline === undefined) return false;
    if (deadline > this.now()) return true;
    this.#identities.delete(identity);
    return false;
  }

  /**
   * Adds a delivered identity with its local expiration time.
   *
   * @param message Supplies the delivered message.
   * @param deadlineNs Supplies an exact remote wire deadline when available.
   */
  add(message: InboxMessage, deadlineNs?: bigint): void {
    if (message.keepUntil === undefined) return;
    const identity = RecentDeliveries.key(message);
    const now = this.now();
    this.#prune(now);
    this.#identities.delete(identity);
    const deadline = deadlineNs ?? BigInt(message.keepUntil.getTime()) * 1_000_000n;
    if (deadline > now) this.#identities.set(identity, deadline);
  }

  /**
   * Removes expired leading identities in amortized insertion order.
   *
   * @param now Current wall-clock time in nanoseconds.
   */
  #prune(now: bigint): void {
    for (const [identity, deadline] of this.#identities) {
      if (deadline > now) break;
      this.#identities.delete(identity);
    }
  }

  /**
   * Creates the identity key used for recent-delivery checks.
   *
   * @param message Supplies the message to identify.
   * @returns The serialized message identity.
   */
  static key(message: InboxMessage): string {
    return JSON.stringify([
      deliveryTenantKey(message),
      message.label === "HANDLE_COMMAND" ? "command" : "event",
      message.signalId,
      message.inboxId.targetTypeName,
      InboxTargets.key(message.inboxId.targetId),
    ]);
  }
}

const recentDeliveries = new WeakMap<DeliveryInbox, RecentDeliveries>();
