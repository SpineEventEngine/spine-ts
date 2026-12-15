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

import { clone, create, fromBinary, ScalarType, toBinary } from "@bufbuild/protobuf";
import { timestampFromMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  GatewayAuthenticatedSubscriptionSchema,
  type GatewayAuthenticatedSubscription,
} from "@spine-event-engine/proto/auth";
import {
  SubscriptionIdSchema,
  SubscriptionSchema,
  TopicSchema,
  type SubscriptionId,
} from "@spine-event-engine/proto/client";
import { TenantIdSchema, type ActorContext } from "@spine-event-engine/proto";
import { ReaderIdentities, type ReaderIdentity } from "@spine-event-engine/core/spi/trusted-reader";
import { SubscriptionCleanupRetry } from "@spine-event-engine/core/spi/subscription-lifecycle";
import type {
  OnSubscriptionDefinition,
  PublicSubscriptionWire,
  SubscriptionTopicWire,
  SubscriptionBindingTransition,
  SubscriptionBindings,
  SubscriptionGatewayLimits,
} from "@spine-event-engine/auth";
import {
  ColumnTypes,
  RecordColumn,
  RecordSpec,
  type RecordStorage,
  type StorageFactory,
} from "@spine-event-engine/storage";
import { SubscriptionReaderBindings } from "../stand/subscription-reader-binding.js";

/**
 * Original cleanup callback and its installed durable-store delegate.
 */
interface DurableCleanupState {
  readonly caller: OnSubscriptionDefinition;
  backend: OnSubscriptionDefinition | undefined;
}
const durableCleanupStates = new WeakMap<DurableSubscriptionBindings, DurableCleanupState>();

/**
 * Configures one durable authenticated subscription store.
 */
export interface DurableSubscriptionBindingsOptions {
  // prettier-ignore

  /**
   * Stores approved authenticated subscription records.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Names the Gateway storage context.
   */
  readonly namespace: string;

  /**
   * Returns the next public subscription identifier.
   *
   * @returns A unique Subscription ID value.
   */
  readonly nextId: () => string;

  /**
   * Removes one backend subscription during expiry or close.
   */
  readonly cleanup: OnSubscriptionDefinition;

  /**
   * Configures optional limits for local operations.
   */
  readonly limits?: Pick<
    SubscriptionGatewayLimits,
    "pendingOperationLimit" | "operationTimeoutMs" | "shutdownTimeoutMs"
  >;
}

/**
 * Captures the recovery time and the callback for each live subscription.
 */
interface Recovery {
  readonly nowMs: number;
  readonly onDefinition: (definition: PublicSubscriptionWire, whenExpires: number) => Promise<void>;
}

/**
 * Persists the approved authenticated subscription message directly.
 *
 * This handle serializes only operations for a single ID in this Gateway
 * process. It intentionally does not coordinate multiple Gateway processes.
 */
export class DurableSubscriptionBindings implements SubscriptionBindings {
  // prettier-ignore

  /**
   * Names the Gateway storage context.
   */
  readonly namespace: string;

  readonly #storage: RecordStorage<SubscriptionId, GatewayAuthenticatedSubscription>;

  readonly #nextId: () => string;

  readonly #pending = new Map<string, Promise<unknown>>();

  readonly #active = new Map<string, AbortController>();

  readonly #activeReaders = new Map<string, ReaderIdentity>();

  readonly #limits: Pick<
    SubscriptionGatewayLimits,
    "pendingOperationLimit" | "operationTimeoutMs" | "shutdownTimeoutMs"
  >;

  readonly #queued = new Map<string, number>();

  readonly #running = new Set<Promise<unknown>>();

  readonly #expiryRetry: SubscriptionCleanupRetry;

  #purgeHorizon: number | undefined;

  #activePurgeHorizon: number | undefined;

  #purging: Promise<void> | undefined;

  #purgeWake: (() => void) | undefined;

  #closed = false;

  #closing: Promise<void> | undefined;

  /**
   * Opens a durable store without taking ownership of the supplied factory.
   *
   * @param options Supplies storage, identity allocation, and backend cleanup.
   */
  constructor(options: DurableSubscriptionBindingsOptions) {
    if (options.namespace.trim().length === 0)
      throw new Error("Gateway namespace must be non-blank.");
    this.namespace = options.namespace;
    durableCleanupStates.set(this, { caller: options.cleanup, backend: undefined });
    this.#limits = { ...options.limits };
    for (const limit of Object.values(this.#limits))
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new Error("subscription limits must be positive safe integers");
    this.#nextId = options.nextId;
    this.#expiryRetry = new SubscriptionCleanupRetry((cutoff) => this.#requestPurge(cutoff, true));
    this.#storage = options.storageFactory.createRecordStorage(
      { name: `spine.auth.${options.namespace}`, multitenant: false },
      new RecordSpec({
        recordType: GatewayAuthenticatedSubscriptionSchema,
        idSchema: SubscriptionIdSchema,
        extractId: (record) => {
          if (record.id === undefined) throw new Error("Authenticated subscription has no ID.");
          return record.id;
        },
        columns: [whenExpires],
      }),
    );
    if (!this.#storage.atomicCompareAndSet) {
      this.#storage.close();
      throw new Error("Authenticated subscription storage requires atomic compare-and-set.");
    }
  }

  /**
   * Creates one inactive authenticated subscription from a trusted topic.
   *
   * @param input Supplies the trusted topic and expiry.
   * @returns The stored public subscription definition.
   */
  create(input: {
    readonly topic: SubscriptionTopicWire;
    readonly whenExpires: number;
    readonly reader: ReaderIdentity;
  }): Promise<PublicSubscriptionWire> {
    return this.#admit(() => this.#create(input));
  }

  /**
   * Persists a new reader-bound subscription definition.
   *
   * @param input Durable operation parameters and verified reader state.
   * @returns The created durable subscription.
   */ async #create(input: {
    readonly topic: SubscriptionTopicWire;
    readonly whenExpires: number;
    readonly reader: ReaderIdentity;
  }): Promise<PublicSubscriptionWire> {
    const id = this.#nextId();
    if (id.trim().length === 0) throw new Error("subscription ID must be non-blank");
    const topic = fromBinary(TopicSchema, input.topic.bytes);
    if (topic.context === undefined)
      throw new Error("Authenticated subscription topic has no trusted context.");
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: id }),
      topic,
    });
    const record = create(GatewayAuthenticatedSubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: id }),
      subscription: clone(SubscriptionSchema, subscription),
      whenExpires: timestampFromMs(input.whenExpires),
      reader: SubscriptionReaderBindings.write(input.reader),
    });
    return this.#storeCreated(record);
  }

  /**
   * Persists a prepared reader-bound definition with ambiguous-write recovery.
   *
   * @param record The durable subscription record.
   * @returns The stored reader-bound definition.
   */
  async #storeCreated(record: GatewayAuthenticatedSubscription): Promise<PublicSubscriptionWire> {
    DurableSubscriptionValues.validate(record);
    const recordId = record.id;
    if (recordId === undefined) throw new Error("Authenticated subscription has no ID.");
    let applied: boolean;
    try {
      applied = await this.#storage.compareAndSet(recordId, undefined, record);
    } catch (error) {
      const current = await this.#storage.read(recordId);
      if (current !== undefined && DurableSubscriptionValues.same(current, record))
        return DurableSubscriptionValues.wire(record);
      throw error;
    }
    if (!applied) {
      const current = await this.#storage.read(recordId);
      if (current === undefined || !DurableSubscriptionValues.same(current, record))
        throw new Error("subscription ID must be unique");
    }
    return DurableSubscriptionValues.wire(record);
  }

  /**
   * Activates a retained definition after checking its exact authenticated context.
   *
   * @param input Supplies the retained ID, authenticated context, clock, callback, and cancellation signal.
   * @returns The activation outcome.
   */
  activate(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;
    readonly signal: AbortSignal;
  }): Promise<SubscriptionBindingTransition> {
    return this.#forId(input.id, async () => {
      if (input.signal.aborted) return { kind: "denied" };
      const record = await this.#read(input.id);
      if (
        record === undefined ||
        this.#expired(record, input.nowMs) ||
        !DurableSubscriptionValues.owns(record, input.context, input.reader)
      )
        return { kind: "denied" };
      await this.#callbackForId(
        input.id,
        input.onDefinition,
        DurableSubscriptionValues.wire(record),
        input.signal,
        true,
        input.reader,
      );
      return { kind: "activated" };
    });
  }

  /**
   * Removes a retained definition only after backend cleanup succeeds.
   *
   * @param input Supplies the retained ID, authenticated context, clock, and cleanup callback.
   * @returns The cancellation outcome.
   */
  cancel(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;
  }): Promise<SubscriptionBindingTransition> {
    const activeReader = this.#activeReaders.get(input.id);
    if (activeReader !== undefined && !ReaderIdentities.matches(activeReader, input.reader))
      return Promise.resolve({ kind: "denied" });
    const observed = this.#read(input.id);
    void observed.then(
      (record) => {
        if (
          record === undefined ||
          !DurableSubscriptionValues.owns(record, input.context, input.reader)
        )
          return;
        const activeReader = this.#activeReaders.get(input.id);
        if (activeReader === undefined || ReaderIdentities.matches(activeReader, input.reader))
          this.#active.get(input.id)?.abort();
      },
      () => undefined,
    );
    return this.#forId(input.id, () => this.#cancelAdmitted(input, observed));
  }

  /**
   * Verifies current identity before aborting an active stream or queuing deletion.
   *
   * @param input Authenticated cancellation request.
   * @returns Denial or completed cleanup.
   * @param observation Current activation observation.
   */
  async #cancelAdmitted(
    input: {
      readonly id: string;
      readonly context: ActorContext;
      readonly reader: ReaderIdentity;
      readonly nowMs: number;
      readonly onDefinition: OnSubscriptionDefinition;
    },
    observation: Promise<GatewayAuthenticatedSubscription | undefined>,
  ): Promise<SubscriptionBindingTransition> {
    const observed = await observation;
    if (observed === undefined) return { kind: "closed" };
    if (!DurableSubscriptionValues.owns(observed, input.context, input.reader))
      return { kind: "denied" };
    return (async () => {
      const record = await this.#read(input.id);
      if (record === undefined) return { kind: "closed" };
      if (
        this.#expired(record, input.nowMs) ||
        !DurableSubscriptionValues.owns(record, input.context, input.reader)
      )
        return { kind: "denied" };
      await this.#callbackForId(
        input.id,
        input.onDefinition,
        DurableSubscriptionValues.wire(record),
      );
      const recordId = record.id;
      if (recordId === undefined) throw new Error("Authenticated subscription has no ID.");
      if (await this.#storage.compareAndSet(recordId, record, undefined)) return { kind: "closed" };
      return (await this.#storage.read(recordId)) === undefined
        ? { kind: "closed" }
        : { kind: "denied" };
    })();
  }

  /**
   * Removes expired definitions at the supplied time.
   *
   * @param nowMs Supplies the current epoch milliseconds.
   * @returns A completion result after the cleanup pass.
   */
  purgeExpired(nowMs: number): Promise<void> {
    return this.#requestPurge(nowMs, false);
  }

  /**
   * Joins duplicate purges but schedules an explicit retry even at an active cutoff.
   *
   * @param nowMs Requested expiry cutoff.
   * @param retry Whether a failed cleanup requested another scan.
   * @returns Completion after the joined purge work settles.
   */
  #requestPurge(nowMs: number, retry: boolean): Promise<void> {
    try {
      this.#open();
    } catch {
      return Promise.reject(new Error("authenticated subscription store is closed"));
    }
    if (this.#purging !== undefined) {
      const coveredHorizon = Math.max(
        this.#activePurgeHorizon ?? Number.NEGATIVE_INFINITY,
        this.#purgeHorizon ?? Number.NEGATIVE_INFINITY,
      );
      if (retry || nowMs > coveredHorizon) {
        this.#purgeHorizon = Math.max(nowMs, coveredHorizon);
        this.#purgeWake?.();
      }
      return this.#purging;
    }
    this.#purgeHorizon = Math.max(this.#purgeHorizon ?? nowMs, nowMs);
    const task = this.#drainPurges();
    this.#purging = task;
    this.#track(task);
    return task;
  }

  /**
   * Serializes queued expiry purges through the storage boundary.
   *
   * @returns Completion after the operation settles.
   */ async #drainPurges(): Promise<void> {
    const pending = new Set<string>();
    let failure: Error | undefined;
    const onFailure = (reason: unknown) => {
      failure ??=
        reason instanceof Error
          ? reason
          : new Error("Subscription purge failed.", { cause: reason });
    };
    try {
      while (this.#purgeHorizon !== undefined || pending.size > 0) {
        const horizon = this.#purgeHorizon;
        if (horizon === undefined) {
          await new Promise<void>((resolve) => {
            this.#purgeWake = resolve;
          });
          this.#purgeWake = undefined;
          continue;
        }
        this.#purgeHorizon = undefined;
        this.#activePurgeHorizon = horizon;
        await this.#scanExpired(horizon, pending, onFailure).catch(onFailure);
      }
    } finally {
      this.#activePurgeHorizon = undefined;
      this.#purging = undefined;
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * Starts cleanup once per expired ID while allowing a later scan to proceed.
   *
   * @param horizon Latest expiry in epoch milliseconds to include.
   * @param pending IDs being cleaned up across overlapping scans.
   * @param onFailure Records a failure for the caller after all pending work settles.
   * @returns Completion of the storage scan.
   */
  async #scanExpired(
    horizon: number,
    pending: Set<string>,
    onFailure: (reason: unknown) => void,
  ): Promise<void> {
    const query = this.#storage.recordSpec
      .queryBuilder()
      .where(whenExpires)
      .isLessThan(horizon + 1);
    const records = await this.#storage.queryEntries(query.build());
    for (const { id, record } of records) {
      if (pending.has(id.value)) continue;
      pending.add(id.value);
      void this.#purgeOne(id, record, horizon)
        .catch(onFailure)
        .finally(() => {
          pending.delete(id.value);
          if (pending.size === 0) this.#purgeWake?.();
        });
    }
  }

  /**
   * Stops delivery for an expired binding and rechecks it under per-ID serialization.
   *
   * @param slotId Subscription identifier from storage.
   * @param record Stored binding selected by the expiry scan.
   * @param nowMs Cutoff in epoch milliseconds.
   * @returns Completion of this binding's cleanup.
   */
  async #purgeOne(
    slotId: SubscriptionId,
    record: GatewayAuthenticatedSubscription,
    nowMs: number,
  ): Promise<void> {
    DurableSubscriptionValues.validate(record, slotId);
    if (!this.#expired(record, nowMs)) return;
    const id = slotId.value;
    this.#active.get(id)?.abort();
    await this.#forId(
      id,
      async () => {
        const current = await this.#read(id);
        if (current !== undefined && this.#expired(current, nowMs))
          await this.#removeExpired(current);
      },
      true,
    );
  }

  /**
   * Restores every unexpired durable definition and removes expired rows.
   *
   * @param input Supplies the current epoch milliseconds and rehydration callback.
   * @returns A completion result after recovery.
   */
  recoverActive(input: Recovery): Promise<void> {
    return this.#admit(() => this.#recoverActive(input));
  }

  /**
   * Reloads active durable definitions and resumes their callbacks.
   *
   * @param input Durable operation parameters and verified reader state.
   * @returns Completion after the operation settles.
   */ async #recoverActive(input: Recovery): Promise<void> {
    const records = await this.#storage.queryEntries();
    for (const { id, record } of records) DurableSubscriptionValues.validate(record, id);
    for (const { id } of records) {
      // Expired cleanup stays serialized by ID and tracked by close. It need not delay startup.
      const expired = Promise.withResolvers<undefined>();
      const recovery = this.#forId(
        id.value,
        async () => {
          const current = await this.#read(id.value);
          if (
            current === undefined ||
            SubscriptionReaderBindings.read(current.reader) === undefined
          )
            return;
          if (this.#expired(current, input.nowMs)) {
            expired.resolve(undefined);
            await this.#removeExpired(current);
            return;
          }
          await input.onDefinition(
            DurableSubscriptionValues.wire(current),
            DurableSubscriptionValues.expiryMs(current.whenExpires),
          );
        },
        true,
      );
      await Promise.race([recovery, expired.promise]);
    }
  }

  /**
   * Stops local operations while leaving durable rows for the next Gateway.
   *
   * @returns A completion result after local operations settle and storage closes.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  /**
   * Stops accepting work and drains the active lifecycle.
   *
   * @returns Completion after the operation settles.
   */ async #close(): Promise<void> {
    this.#closed = true;
    this.#expiryRetry.close();
    for (const controller of this.#active.values()) controller.abort();
    const controller = new AbortController();
    try {
      await this.#waitFor(
        this.#drainRunning(controller.signal),
        this.#limits.shutdownTimeoutMs,
        "shutdown",
        controller,
      );
    } finally {
      this.#storage.close();
    }
  }

  /**
   * Waits for tracked work, including child cleanup started by an accepted recovery.
   *
   * @param signal Stops the drain when the configured shutdown deadline expires.
   */
  async #drainRunning(signal: AbortSignal): Promise<void> {
    const stopped = new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });
    while (!signal.aborted && this.#running.size > 0)
      await Promise.race([Promise.allSettled([...this.#running]), stopped]);
  }

  /**
   * Waits for accepted work, installing a deadline only when the application supplies one.
   *
   * @param work Pending operation or shutdown.
   * @param timeoutMs Application deadline in milliseconds.
   * @param phase Operation to identify in a timeout error.
   * @param controller Cancellation handle for the current callback.
   */
  async #waitFor(
    work: Promise<unknown>,
    timeoutMs: number | undefined,
    phase: "operation" | "shutdown",
    controller?: AbortController,
  ): Promise<void> {
    if (timeoutMs === undefined) {
      await work;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new Error(`subscription ${phase} timed out`));
      }, timeoutMs);
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Removes one expired durable record without claiming another reader.
   *
   * @param record The durable subscription record.
   * @returns Completion after the operation settles.
   */ async #removeExpired(record: GatewayAuthenticatedSubscription): Promise<void> {
    try {
      const slotId = record.id;
      if (slotId === undefined) throw new Error("Authenticated subscription has no ID.");
      await this.#callbackForId(
        slotId.value,
        durableCleanupFor(this),
        DurableSubscriptionValues.wire(record),
      );
      await this.#storage.compareAndSet(slotId, record, undefined);
    } catch {
      this.#expiryRetry.retry(DurableSubscriptionValues.expiryMs(record.whenExpires));
    }
  }

  /**
   * Routes a validated read request to its registered Entity state source.
   *
   * @param id The stable identifier for this record.
   * @returns The read response.
   */ async #read(id: string): Promise<GatewayAuthenticatedSubscription | undefined> {
    if (id.length === 0) return undefined;
    const record = await this.#storage.read(create(SubscriptionIdSchema, { value: id }));
    if (record !== undefined)
      DurableSubscriptionValues.validate(record, create(SubscriptionIdSchema, { value: id }));
    return record;
  }

  /**
   * Checks whether a durable record has passed its stored expiry.
   *
   * @param record The durable subscription record.
   * @param nowMs The current time in milliseconds.
   * @returns Whether the record has expired.
   */ #expired(record: GatewayAuthenticatedSubscription, nowMs: number): boolean {
    DurableSubscriptionValues.validate(record);
    return DurableSubscriptionValues.expiryMs(record.whenExpires) <= nowMs;
  }

  /**
   * Runs a serialized durable operation for one subscription ID.
   *
   * @param id The stable identifier for this record.
   * @param operation Accepted asynchronous operation.
   * @param admitted Verified reader and request state.
   * @returns The operation result for that ID.
   * @typeParam T Result type of the admitted operation.
   */ async #forId<T>(id: string, operation: () => Promise<T>, admitted = false): Promise<T> {
    if (!admitted) this.#open();
    const previous = this.#pending.get(id) ?? Promise.resolve();
    const queued = this.#queued.get(id) ?? 0;
    const waits = this.#pending.has(id);
    if (
      waits &&
      this.#limits.pendingOperationLimit !== undefined &&
      queued >= this.#limits.pendingOperationLimit
    )
      throw new Error("binding-busy");
    if (waits) this.#queued.set(id, queued + 1);
    const start = () => {
      if (waits) {
        const remaining = (this.#queued.get(id) ?? 1) - 1;
        if (remaining === 0) this.#queued.delete(id);
        else this.#queued.set(id, remaining);
      }
      return operation();
    };
    const task = previous.then(start, start);
    this.#pending.set(id, task);
    this.#track(task);
    try {
      return await task;
    } finally {
      if (this.#pending.get(id) === task) this.#pending.delete(id);
    }
  }

  /**
   * Rejects new durable work after close and tracks accepted operations.
   *
   * @param operation Asynchronous storage operation to admit.
   * @returns Tracked operation result.
   * @typeParam T Result of the admitted storage operation.
   */ #admit<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.#open();
    } catch {
      return Promise.reject(new Error("authenticated subscription store is closed"));
    }
    const task = operation();
    this.#track(task);
    return task;
  }

  /**
   * Keeps an accepted storage operation visible to close until settled.
   *
   * @param task Accepted operation promise.
   */ #track(task: Promise<unknown>): void {
    this.#running.add(task);
    void task.then(
      () => {
        this.#running.delete(task);
      },
      () => {
        this.#running.delete(task);
      },
    );
  }

  /**
   * Requires the durable store to remain open for new operations.
   */ #open(): void {
    if (this.#closed) throw new Error("authenticated subscription store is closed");
  }

  /**
   * Invokes a retained subscription callback after reader admission.
   *
   * @param callback Definition or lifecycle callback.
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns Completion after the operation settles.
   */ async #callback(
    callback: OnSubscriptionDefinition,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    await this.#waitFor(
      callback(wire, controller.signal),
      this.#limits.operationTimeoutMs,
      "operation",
      controller,
    );
  }

  /**
   * Finds the retained definition and invokes its callback by ID.
   *
   * @param id The stable identifier for this record.
   * @param callback Definition or lifecycle callback.
   * @param wire Canonical serialized subscription bytes.
   * @param signal The cancellation signal for this operation.
   * @param active Active retained binding state.
   * @param reader The verified reader facts for this operation.
   * @returns Completion after the operation settles.
   */ async #callbackForId(
    id: string,
    callback: OnSubscriptionDefinition,
    wire: PublicSubscriptionWire,
    signal?: AbortSignal,
    active = false,
    reader?: ReaderIdentity,
  ): Promise<void> {
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    this.#active.set(id, controller);
    if (reader !== undefined) this.#activeReaders.set(id, reader);
    try {
      if (active) await this.#runActiveCallback(callback, wire, controller);
      else await this.#callback(callback, wire, controller);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.#active.get(id) === controller) this.#active.delete(id);
      if (this.#activeReaders.get(id) === reader) this.#activeReaders.delete(id);
    }
  }

  /**
   * Invokes an active durable definition callback with cancellation tracking.
   *
   * @param callback Definition or lifecycle callback.
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns Completion after the operation settles.
   */ async #runActiveCallback(
    callback: OnSubscriptionDefinition,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    let observeAbort = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      observeAbort = () => {
        resolve("aborted");
      };
      controller.signal.addEventListener("abort", observeAbort, { once: true });
    });
    try {
      if (controller.signal.aborted) return;
      const effect = callback(wire, controller.signal);
      const result = await Promise.race([effect.then(() => "settled" as const), aborted]);
      if (result === "settled") return;
    } finally {
      controller.signal.removeEventListener("abort", observeAbort);
    }
  }
}

/**
 * Checks whether bindings use the direct durable authenticated subscription implementation.
 *
 * @param bindings Supplies bindings to check.
 * @returns Whether the bindings are durable authenticated subscription bindings.
 */
export function isDurableSubscriptionBindings(
  bindings: SubscriptionBindings | undefined,
): bindings is DurableSubscriptionBindings {
  return bindings instanceof DurableSubscriptionBindings;
}

/**
 * Attaches BrowserServer cancellation alongside the caller cleanup.
 *
 * @internal
 * @param bindings Durable bindings receiving the internal cancellation effect.
 * @param cleanup BrowserServer backend cancellation callback.
 */
export function attachDurableSubscriptionCleanup(
  bindings: DurableSubscriptionBindings,
  cleanup: OnSubscriptionDefinition,
): void {
  const state = durableCleanupStates.get(bindings);
  if (state === undefined)
    throw new Error("Authenticated subscription cleanup state is unavailable.");
  if (state.backend !== undefined)
    throw new Error("Authenticated subscription cleanup is already attached.");
  state.backend = cleanup;
}

/**
 * Returns the cleanup state associated with a durable binding instance.
 *
 * @param bindings The durable subscription binding port.
 * @returns The durable cleanup state.
 */ function durableCleanupFor(bindings: DurableSubscriptionBindings): OnSubscriptionDefinition {
  const state = durableCleanupStates.get(bindings);
  if (state === undefined)
    throw new Error("Authenticated subscription cleanup state is unavailable.");
  return async (definition, signal) => {
    if (state.backend !== undefined) await state.backend(definition, signal);
    await state.caller(definition, signal);
  };
}

const DurableSubscriptionValues = Object.freeze({
  /**
   * Converts a Proto expiry timestamp to milliseconds.
   *
   * @param timestamp Stored Proto timestamp.
   * @returns The expiry time in milliseconds.
   */ expiryMs(timestamp: Timestamp | undefined): number {
    if (timestamp === undefined) return Number.NEGATIVE_INFINITY;
    const seconds = Number(timestamp.seconds);
    const nanos = timestamp.nanos;
    const milliseconds = seconds * 1_000 + Math.floor(nanos / 1_000_000);
    return Number.isSafeInteger(seconds) &&
      Number.isInteger(nanos) &&
      nanos >= 0 &&
      nanos < 1_000_000_000 &&
      Number.isSafeInteger(milliseconds)
      ? milliseconds
      : Number.NEGATIVE_INFINITY;
  },

  /**
   * Serializes a retained subscription to canonical wire bytes.
   *
   * @param record The durable subscription record.
   * @returns The serialized subscription bytes.
   */ wire(record: GatewayAuthenticatedSubscription): PublicSubscriptionWire {
    if (record.subscription === undefined)
      throw new Error("Authenticated subscription has no definition.");
    const binding = SubscriptionReaderBindings.read(record.reader);
    return {
      kind: "public-subscription",
      bytes: toBinary(SubscriptionSchema, record.subscription),
      ...(binding === undefined
        ? {}
        : {
            reader: binding.kind === "anonymous" ? {} : { principal: { id: binding.id } },
          }),
    };
  },

  /**
   * Compares retained subscription records including reader binding.
   *
   * @param left First value being compared.
   * @param right Second value being compared.
   * @returns Whether the records match.
   */ same(
    left: GatewayAuthenticatedSubscription,
    right: GatewayAuthenticatedSubscription,
  ): boolean {
    const first = toBinary(GatewayAuthenticatedSubscriptionSchema, left);
    const second = toBinary(GatewayAuthenticatedSubscriptionSchema, right);
    return (
      first.byteLength === second.byteLength &&
      first.every((value, index) => value === second[index])
    );
  },

  /**
   * Checks whether a durable record matches the admitted reader.
   *
   * @param record The durable subscription record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @returns Whether the reader matches the stored binding.
   */ owns(
    record: GatewayAuthenticatedSubscription,
    context: ActorContext,
    reader: ReaderIdentity,
  ): boolean {
    const retained = record.subscription?.topic?.context;
    return (
      retained !== undefined &&
      ReaderIdentities.matches(SubscriptionReaderBindings.read(record.reader), reader) &&
      retained.actor?.value === context.actor?.value &&
      DurableSubscriptionValues.tenantsEqual(retained.tenantId, context.tenantId)
    );
  },

  /**
   * Compares two optional tenant identifiers.
   *
   * @param left First value being compared.
   * @param right Second value being compared.
   * @returns Whether the tenant identifiers match.
   */ tenantsEqual(left: ActorContext["tenantId"], right: ActorContext["tenantId"]): boolean {
    if (left === undefined || right === undefined) return left === right;
    const first = toBinary(TenantIdSchema, left);
    const second = toBinary(TenantIdSchema, right);
    return (
      first.byteLength === second.byteLength &&
      first.every((value, index) => value === second[index])
    );
  },

  /**
   * Checks a retained subscription record before use.
   *
   * @param record The durable subscription record.
   * @param slotId Subscription slot ID.
   */ validate(record: GatewayAuthenticatedSubscription, slotId?: SubscriptionId): void {
    const id = record.id?.value;
    const nestedId = record.subscription?.id?.value;
    const context = record.subscription?.topic?.context;
    const expires = record.whenExpires;
    SubscriptionReaderBindings.read(record.reader);
    if (
      id === undefined ||
      id.length === 0 ||
      (slotId !== undefined && slotId.value !== id) ||
      nestedId !== id ||
      context?.actor?.value === undefined ||
      DurableSubscriptionValues.expiryMs(expires) === Number.NEGATIVE_INFINITY
    )
      throw new Error("Authenticated subscription record is invalid.");
  },
});

const whenExpires = new RecordColumn<GatewayAuthenticatedSubscription, number>(
  "when_expires",
  ColumnTypes.scalar(ScalarType.INT64),
  (record) => DurableSubscriptionValues.expiryMs(record.whenExpires),
);
