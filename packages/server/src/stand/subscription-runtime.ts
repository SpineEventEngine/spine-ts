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

import { create, equals, toBinary } from "@bufbuild/protobuf";
import type { TenantId } from "@spine-event-engine/proto";
import { TenantBoundary } from "@spine-event-engine/storage/provider";
import {
  SINGLE_TENANT,
  type TenantIndexSetting,
  type TenantIndexAttachment,
} from "../context/tenant-index.js";
import { SUBSCRIPTION_RECONCILIATION_MS } from "@spine-event-engine/core/spi/subscription-lifecycle";
import { ReaderIdentities } from "@spine-event-engine/core/spi/trusted-reader";
import type { ILogLayer } from "loglayer";
import {
  SubscriptionIdSchema,
  SubscriptionSchema,
  type Subscription,
  type SubscriptionUpdate,
} from "@spine-event-engine/proto/client";

import { eventBusAccess, type EventBus } from "../bus/event-bus.js";
import { emitServerWarning } from "../server/server-log.js";
import { SubscriptionObservers } from "./subscription-observer.js";
import { standAccess, type Stand, type StandSubscription } from "./stand.js";
import type { StandSubscriptionEntry, StandSubscriptionRegistry } from "./subscription-registry.js";

/**
 * Durable registry entry and its local Event or Entity observer attachment.
 */
interface LocalSubscriptionAttachment {
  readonly entry: StandSubscriptionEntry;
  readonly subscription: StandSubscription;
}

const subscriptionRuntimeLoggers = new WeakMap<SubscriptionRuntime, ILogLayer>();
const subscriptionRuntimeContextNames = new WeakMap<SubscriptionRuntime, string>();
const subscriptionRuntimes = new WeakSet<SubscriptionRuntime>();

/**
 * Framework hooks for logger and subscription runtime coordination.
 */
interface SubscriptionRuntimeAccess {
  /**
   * Registers the server logger for this runtime.
   *
   * @param runtime The subscription runtime.
   * @param logger The server logger.
   * @param contextName The Bounded Context name for diagnostic records, when available.
   */
  installLogger(runtime: SubscriptionRuntime, logger: ILogLayer, contextName?: string): void;

  /**
   * Removes a logger association during shutdown.
   *
   * @param runtime The subscription runtime.
   */
  clearLogger(runtime: SubscriptionRuntime): void;

  /**
   * Returns the runtime's active logger.
   *
   * @param runtime The subscription runtime.
   * @returns The server logger.
   */
  loggerFor(runtime: SubscriptionRuntime): ILogLayer;
}

/**
 * Coordinates the local delivery side of one paired bounded context's durable
 * subscription registry.
 *
 * The runtime maintains one registry snapshot loop, timer, attachment map,
 * and consumer map. It classifies a target from domain Stand metadata before
 * attaching it: domain events observe only the domain bus, while entity-state
 * updates observe only the paired System bus. This keeps a subscription ID and
 * attachment identity attached once, while allowing all active service streams to share
 * the same rendered update.
 *
 * @internal
 */
export class SubscriptionRuntime {
  readonly #domainStand: Stand;

  readonly #systemStand: Stand;

  readonly #domainEventBus: EventBus;

  readonly #systemEventBus: EventBus;

  readonly #registry: StandSubscriptionRegistry;

  readonly #consumers = new Map<string, Set<RuntimeConsumer>>();

  readonly #attachments = new Map<string, LocalSubscriptionAttachment>();

  #tail: Promise<void> = Promise.resolve();

  #timer: ReturnType<typeof setInterval> | undefined;

  #timerReconciliation: Promise<void> | undefined;

  readonly #removalWork = new Set<Promise<void>>();

  #initialPass: Promise<void> | undefined;

  #initialSucceeded = false;

  #closing = false;

  #closed: Promise<void> | undefined;

  readonly #tenantIndex: TenantIndexSetting;

  readonly #tenantRemoval: TenantIndexAttachment | undefined;

  /**
   * Creates an unstarted runtime for a paired domain and System Stand.
   *
   * @param domainStand Supplies authoritative domain state metadata.
   * @param systemStand Retained as the paired state-observer owner boundary.
   * @param domainEventBus Delivers domain-event subscription targets.
   * @param systemEventBus Delivers Entity state and lifecycle subscription targets.
   * @param registry Stores canonical subscription definitions in the domain namespace.
   * @param tenantIndex Shared registration index for withdrawal checks.
   */
  constructor(
    domainStand: Stand,
    systemStand: Stand,
    domainEventBus: EventBus,
    systemEventBus: EventBus,
    registry: StandSubscriptionRegistry,
    tenantIndex: TenantIndexSetting = SINGLE_TENANT,
  ) {
    subscriptionRuntimes.add(this);
    this.#domainStand = domainStand;
    this.#systemStand = systemStand;
    this.#domainEventBus = domainEventBus;
    this.#systemEventBus = systemEventBus;
    this.#registry = registry;
    this.#tenantIndex = tenantIndex;
    if (tenantIndex !== SINGLE_TENANT)
      this.#tenantRemoval = tenantIndex.onRemoved((id) => {
        const work = this.#withdrawTenant(id);
        this.#removalWork.add(work);
        void work
          .catch((error: unknown) => {
            this.#warnReconciliationFailure(error);
          })
          .finally(() => {
            this.#removalWork.delete(work);
          });
      });
  }

  /**
   * Awaits the first complete snapshot, then starts periodic reconciliation.
   * @returns Shared first-pass completion; a failure permits a later retry.
   */
  start(): Promise<void> {
    if (this.#closing) return Promise.reject(new Error("Subscription runtime is closing."));
    if (this.#initialSucceeded) return Promise.resolve();
    if (this.#initialPass !== undefined) return this.#initialPass;
    const attempt = this.reconcile()
      .then(() => {
        if (this.#closing) return;
        this.#initialSucceeded = true;
        this.#startTimer();
      })
      .finally(() => {
        if (this.#initialPass === attempt) this.#initialPass = undefined;
      });
    this.#initialPass = attempt;
    return attempt;
  }

  /**
   * Starts the existing periodic reconciliation cadence after first success.
   */
  #startTimer(): void {
    if (this.#timer !== undefined || this.#closing) return;
    this.#timer = setInterval(() => {
      void this.#reconcileTimer();
    }, SUBSCRIPTION_RECONCILIATION_MS);
    this.#timer.unref();
  }

  /**
   * Adds a local stream consumer and reconciles before returning its handle.
   *
   * @param id Identifies the durable subscription definition.
   * @param onUpdate Receives rendered subscription updates.
   * @param onInvalidated Closes this consumer when its retained entry changes or disappears.
   * @param expected Admitted entry that must still be current before delivery.
   * @returns Resolves to the consumer removal handle.
   */
  consume(
    id: string,
    onUpdate: (update: SubscriptionUpdate) => void,
    onInvalidated?: () => void,
    expected?: StandSubscriptionEntry,
  ): Promise<StandSubscription> {
    if (this.#closing) return Promise.reject(new Error("Subscription runtime is closing."));
    const consumer: RuntimeConsumer = {
      onUpdate,
      ...(onInvalidated === undefined ? {} : { onInvalidated }),
      ...(expected === undefined ? {} : { expected }),
      attaching: true,
    };
    const consumers = this.#consumers.get(id) ?? new Set<RuntimeConsumer>();
    consumers.add(consumer);
    this.#consumers.set(id, consumers);
    return this.reconcile()
      .then(() => {
        if (this.#closing) throw new Error("Subscription runtime is closing.");
        consumer.attaching = false;
        return this.#verifyConsumer(id, consumer);
      })
      .catch((error: unknown) => {
        this.#removeConsumer(id, consumer);
        throw error;
      });
  }

  /**
   * Updates local attachments from one complete registry snapshot.
   *
   * @returns Resolves after the accepted snapshot is reconciled.
   */
  reconcile(): Promise<void> {
    return this.#scheduleReconciliation(false);
  }

  /**
   * Shares the same registry snapshot between tenant checks and local attachments.
   *
   * @param periodic Whether this pass also checks tenant registrations.
   * @returns Completion of this serialized registry pass.
   */
  #scheduleReconciliation(periodic: boolean): Promise<void> {
    const cycle = this.#tail.then(async () => {
      if (this.#closing) return;
      await this.#registry.cleanup();
      const entries = await this.#registry.snapshot();
      if (periodic) {
        try {
          await this.#reconcileTenants(entries);
        } catch (error) {
          this.#warnReconciliationFailure(error);
        }
      }
      const seen = new Set<string>();
      for (const entry of entries) {
        const id = entry.subscription.id?.value;
        if (id === undefined) continue;
        seen.add(id);
        if (entry.phase === "active") await this.#attach(id, entry);
        else await this.#reconcileNonactive(id);
      }
      for (const id of new Set([...this.#attachments.keys(), ...this.#consumers.keys()]))
        if (!seen.has(id)) await this.#reconcileNonactive(id);
    });
    // spine-log-boundary: server.subscription_reconcile_tail
    this.#tail = cycle.catch(() => undefined);
    return cycle;
  }

  /**
   * Shares one timer-triggered reconciliation until its registry scan settles.
   */
  #reconcileTimer(): Promise<void> {
    if (this.#timerReconciliation !== undefined) return this.#timerReconciliation;
    const reconciliation = this.#scheduleReconciliation(true).finally(() => {
      this.#timerReconciliation = undefined;
    });
    this.#timerReconciliation = reconciliation;
    // spine-log-boundary: server.subscription_timer_reconcile
    void reconciliation.catch((error: unknown) => {
      this.#warnReconciliationFailure(error);
    });
    return reconciliation;
  }

  /**
   * Cancels local and durable subscriptions after a known removal.
   */
  async #withdrawTenant(id: TenantId): Promise<void> {
    const removed = new Set([String(TenantBoundary.from(id).key)]);
    this.#cancelTenantObservers(standAccess.captureTenantObservers(this.#domainStand), removed);
    const entries = await this.#registry.snapshot();
    await this.#removeTenantEntries(entries, removed);
    await this.reconcile();
  }

  /**
   * Removes only definitions captured before a tenant lookup.
   */
  async #removeTenantEntries(
    entries: readonly StandSubscriptionEntry[],
    removed: ReadonlySet<string>,
  ): Promise<void> {
    for (const entry of entries) {
      const selected = entry.subscription.topic?.context?.tenantId;
      const subscriptionId = entry.subscription.id;
      if (
        selected === undefined ||
        subscriptionId === undefined ||
        !removed.has(String(TenantBoundary.from(selected).key))
      )
        continue;
      const current = await this.#registry.get(subscriptionId);
      if (
        current !== undefined &&
        equals(SubscriptionSchema, current.subscription, entry.subscription)
      )
        await this.#registry.delete(subscriptionId);
    }
  }

  /**
   * Checks one bulk index snapshot per nonempty periodic pass.
   */
  async #reconcileTenants(entries: readonly StandSubscriptionEntry[]): Promise<void> {
    if (this.#tenantIndex === SINGLE_TENANT || this.#closing) return;
    const observers = standAccess.captureTenantObservers(this.#domainStand);
    const ids = new Map<string, TenantId>();
    for (const entry of entries) {
      const id = entry.subscription.topic?.context?.tenantId;
      if (id !== undefined) ids.set(String(TenantBoundary.from(id).key), id);
    }
    for (const observer of observers)
      ids.set(String(TenantBoundary.from(observer.tenantId).key), observer.tenantId);
    if (ids.size === 0) return;
    const present = new Set(
      (await this.#tenantIndex.registeredAmong([...ids.values()])).map((id) =>
        String(TenantBoundary.from(id).key),
      ),
    );
    const removed = new Set([...ids.keys()].filter((key) => !present.has(key)));
    if (removed.size === 0) return;
    this.#cancelTenantObservers(observers, removed);
    await this.#removeTenantEntries(entries, removed);
  }

  /**
   * Cancels only direct observers captured before membership was checked.
   */
  #cancelTenantObservers(
    observers: ReturnType<typeof standAccess.captureTenantObservers>,
    removed: ReadonlySet<string>,
  ): void {
    for (const observer of observers)
      if (removed.has(String(TenantBoundary.from(observer.tenantId).key))) observer.cancel();
  }

  /**
   * Emits bounded metadata for a failed background reconciliation.
   */
  #warnReconciliationFailure(error: unknown): void {
    const logger = subscriptionRuntimeLoggers.get(this);
    if (logger === undefined) return;
    let errorName: string | undefined;
    let errorCode: unknown;
    try {
      if (error instanceof Error) {
        errorName = error.name;
        errorCode = Reflect.get(error, "code");
      }
      // spine-log-boundary: server.subscription_warning_metadata
    } catch {
      // A malformed rejection cannot prevent the next reconciliation pass.
    }
    emitServerWarning(logger, "Subscription reconciliation failed.", {
      contextName: subscriptionRuntimeContextNames.get(this),
      operation: "subscription.reconcile",
      reasonCode: "failed",
      errorName,
      errorCode,
    });
  }

  /**
   * Removes all local delivery state for one canonical subscription ID.
   *
   * @param id Identifies the durable subscription definition.
   */
  remove(id: string): void {
    for (const consumer of [...(this.#consumers.get(id) ?? [])])
      this.#invalidateConsumer(id, consumer);
    this.#detach(id);
  }

  /**
   * Rechecks a stale pending or absent snapshot entry before dropping local consumers.
   * @param id The durable subscription ID.
   * @returns Completion after current registry state is applied.
   */
  async #reconcileNonactive(id: string): Promise<void> {
    const current = await this.#registry.get(create(SubscriptionIdSchema, { value: id }));
    if (current?.phase === "active") await this.#attach(id, current);
    else this.#retireAttached(id);
  }

  /**
   * Detaches the local observer for one durable subscription ID.
   */
  #detach(id: string): void {
    const attachment = this.#attachments.get(id);
    if (attachment === undefined) return;
    this.#attachments.delete(id);
    attachment.subscription.unsubscribe();
  }

  /**
   * Ends consumers attached to a prior entry while a fresh consumer finishes admission.
   *
   * @param id Retained subscription whose attachment is no longer current.
   */
  #retireAttached(id: string, current?: StandSubscriptionEntry): void {
    for (const consumer of [...(this.#consumers.get(id) ?? [])])
      if (
        !consumer.attaching ||
        (consumer.expected !== undefined &&
          (current === undefined || !sameEntry(consumer.expected, current)))
      )
        this.#invalidateConsumer(id, consumer);
    this.#detach(id);
  }

  /**
   * Returns the pair-owned durable registry.
   *
   * @returns Returns the durable subscription registry.
   */
  registry(): StandSubscriptionRegistry {
    return this.#registry;
  }

  /**
   * Marks the runtime terminal and stops its reconciliation timer.
   */
  beginClose(): void {
    this.#closing = true;
    this.#tenantRemoval?.unsubscribe();
    if (this.#timer !== undefined) clearInterval(this.#timer);
    for (const [id, consumers] of this.#consumers)
      for (const consumer of [...consumers]) this.#invalidateConsumer(id, consumer);
  }

  /**
   * Waits for accepted reconciliation and detaches every observer.
   *
   * @returns Resolves after every local observer has been detached.
   */
  async drainClose(): Promise<void> {
    this.beginClose();
    await Promise.allSettled([
      ...(this.#timerReconciliation === undefined ? [] : [this.#timerReconciliation]),
      ...this.#removalWork,
    ]);
    await this.#tail;
    const errors: unknown[] = [];
    for (const id of new Set([...this.#attachments.keys(), ...this.#consumers.keys()])) {
      try {
        this.remove(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Subscription runtime close failed.");
  }

  /**
   * Closes the shared registry after observer cleanup.
   *
   * @returns Resolves after the durable registry closes.
   */
  finishClose(): Promise<void> {
    this.#closed ??= this.#finishClose().catch((error: unknown) => {
      this.#closed = undefined;
      throw error;
    });
    return this.#closed;
  }

  /**
   * Drains consumers and closes the registry, retaining every cleanup failure.
   */
  async #finishClose(): Promise<void> {
    const errors: unknown[] = [];
    await SubscriptionRuntime.#closePart(() => this.drainClose(), errors);
    await SubscriptionRuntime.#closePart(() => this.#registry.close(), errors);
    if (errors.length > 0) {
      throw new AggregateError(
        errors.flatMap((error) =>
          error instanceof AggregateError
            ? Array.from(error.errors, (nested): unknown => nested)
            : [error],
        ),
        "Subscription runtime close failed.",
      );
    }
  }

  /**
   * Performs all close phases for direct runtime owners.
   *
   * @returns Resolves after runtime shutdown completes.
   */
  close(): Promise<void> {
    return this.finishClose();
  }

  /**
   * Starts failed-construction cleanup before the context has exposed the runtime.
   *
   * @internal
   */
  abortClose(): void {
    this.#closed ??= this.#abortClose();
  }

  /**
   * Drains active subscriptions and closes the registry after failed construction.
   */
  async #abortClose(): Promise<void> {
    this.beginClose();
    const registryClose = SubscriptionRuntime.#closeThunk(() => this.#registry.close());
    await Promise.allSettled([this.drainClose(), registryClose]);
  }

  /**
   * Creates a cancellable handle for one attached subscription consumer.
   */
  #consumerHandle(id: string, consumer: RuntimeConsumer): StandSubscription {
    let closed = false;

    /**
     * Checks whether this consumer is still registered for its subscription.
     */
    const active = () => this.#consumers.get(id)?.has(consumer) === true;
    return Object.freeze({
      /**
       * Reports whether this consumer was removed or its registration changed.
       */
      get closed() {
        return closed || !active();
      },
      unsubscribe: () => {
        if (closed) return;
        closed = true;
        this.#removeConsumer(id, consumer);
      },
    });
  }

  /**
   * Confirms the attachment still represents this admission after reconciliation.
   * @param id Canonical subscription ID.
   * @param consumer Newly attached native reader.
   * @returns Handle for the reader, closed if its entry changed.
   */
  async #verifyConsumer(id: string, consumer: RuntimeConsumer): Promise<StandSubscription> {
    const current = await this.#registry.get(create(SubscriptionIdSchema, { value: id }));
    if (
      this.#consumers.get(id)?.has(consumer) === true &&
      consumer.expected !== undefined &&
      (current?.phase !== "active" || !sameEntry(consumer.expected, current))
    )
      this.#invalidateConsumer(id, consumer);
    return this.#consumerHandle(id, consumer);
  }

  /**
   * Removes one reader callback from the active consumer set.
   */
  #removeConsumer(id: string, consumer: RuntimeConsumer): void {
    const consumers = this.#consumers.get(id);
    consumers?.delete(consumer);
    if (consumers?.size === 0) this.#consumers.delete(id);
  }

  /**
   * Removes one consumer and signals its stream without affecting peer callbacks.
   *
   * @param id Retained subscription containing the consumer.
   * @param consumer Callback whose entry has become stale.
   */
  #invalidateConsumer(id: string, consumer: RuntimeConsumer): void {
    this.#removeConsumer(id, consumer);
    try {
      consumer.onInvalidated?.();
    } catch {
      SubscriptionRuntime.#warnConsumerFailure(subscriptionRuntimeLoggers.get(this), id);
    }
  }

  /**
   * Attaches an Event or Entity observer only while the durable entry remains active.
   */
  async #attach(id: string, expected: StandSubscriptionEntry): Promise<void> {
    const current = await this.#registry.get(create(SubscriptionIdSchema, { value: id }));
    if (current?.phase !== "active") {
      this.#retireAttached(id);
      return;
    }
    if (!sameEntry(current, expected) || this.#closing) return;
    const attached = this.#attachments.get(id);
    if (attached !== undefined && sameEntry(attached.entry, current)) return;
    if (attached !== undefined) this.#retireAttached(id, current);
    const subscriptions: StandSubscription[] = [];
    try {
      for (const [index, target] of (current.subscription.topic?.target ?? []).entries()) {
        const subscription = this.#observeTarget(id, current.subscription, target.type, index);
        if (subscription !== undefined) subscriptions.push(subscription);
      }
    } catch (error) {
      const failures = SubscriptionRuntime.#detachAll(subscriptions);
      throw failures.length === 0 ? error : new AggregateError([error, ...failures]);
    }
    if (subscriptions.length > 0)
      this.#attachments.set(id, {
        entry: current,
        subscription: SubscriptionRuntime.#group(subscriptions),
      });
  }

  /**
   * Attaches one target to its local Event or state bus.
   * @param id Canonical subscription ID.
   * @param subscription Canonical definition.
   * @param typeName Target type name.
   * @param index Target index in the Topic.
   * @returns Local observer when this target can be attached.
   */
  #observeTarget(
    id: string,
    subscription: Subscription,
    typeName: string,
    index: number,
  ): StandSubscription | undefined {
    const state = standAccess.observedState(this.#domainStand, typeName);
    const onUpdate = (update: SubscriptionUpdate) => {
      this.#notify(id, update);
    };
    if (state === undefined && eventBusAccess.schema(this.#domainEventBus, typeName) === undefined)
      return undefined;
    return state === undefined
      ? SubscriptionObservers.observeEvent(subscription, this.#domainEventBus, onUpdate, index)
      : standAccess.observeState(
          this.#systemStand,
          subscription,
          state,
          this.#systemEventBus,
          onUpdate,
          index,
        );
  }

  /**
   * Groups each target attachment behind one durable subscription handle.
   * @param subscriptions Target observers attached in Topic order.
   * @returns A handle that detaches every observer.
   */
  static #group(subscriptions: readonly StandSubscription[]): StandSubscription {
    return {
      get closed() {
        return subscriptions.every((subscription) => subscription.closed);
      },
      unsubscribe() {
        const failures = SubscriptionRuntime.#detachAll(subscriptions);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Target observer detach failed.");
      },
    };
  }

  /**
   * Detaches all target observers while retaining each cleanup failure.
   * @param subscriptions Observers to detach.
   * @returns Detach failures in observer order.
   */
  static #detachAll(subscriptions: readonly StandSubscription[]): unknown[] {
    const failures: unknown[] = [];
    for (const subscription of subscriptions) {
      try {
        subscription.unsubscribe();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  /**
   * Runs one close step and collects its failure without skipping later steps.
   */
  static async #closePart(work: () => Promise<void>, errors: unknown[]): Promise<void> {
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
  }

  /**
   * Adapts a registry close callback to the runtime's close work signature.
   */
  static async #closeThunk(work: () => Promise<void>): Promise<void> {
    await work();
  }

  /**
   * Delivers one update to current consumers without letting a callback suppress peers.
   */
  #notify(id: string, update: SubscriptionUpdate): void {
    for (const consumer of [...(this.#consumers.get(id) ?? [])]) {
      const attached = this.#attachments.get(id);
      if (
        consumer.expected !== undefined &&
        (attached === undefined || !sameEntry(consumer.expected, attached.entry))
      )
        continue;
      const logger = subscriptionRuntimeLoggers.get(this);
      try {
        const invoke: (next: SubscriptionUpdate) => unknown = consumer.onUpdate;
        const outcome = invoke(update);
        if (SubscriptionRuntime.#isPromiseLike(outcome)) {
          // spine-log-boundary: server.subscription_consumer_async_delivery
          void Promise.resolve(outcome).catch(() => {
            SubscriptionRuntime.#warnConsumerFailure(logger, id);
          });
        }
        // spine-log-boundary: server.subscription_consumer_delivery
      } catch {
        // Individual best-effort stream consumers cannot suppress peers.
        SubscriptionRuntime.#warnConsumerFailure(logger, id);
      }
    }
  }

  /**
   * Records a failed consumer callback without logging the update payload.
   */
  static #warnConsumerFailure(logger: ILogLayer | undefined, id: string): void {
    if (logger === undefined) return;
    emitServerWarning(logger, "Subscription consumer delivery failed.", {
      subscriptionId: id,
      operation: "subscription.consumer",
      reasonCode: "failed",
    });
  }

  /**
   * Checks whether a callback result needs asynchronous failure observation.
   */
  static #isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
      (typeof value === "object" || typeof value === "function") &&
      value !== null &&
      "then" in value &&
      typeof (value as { then?: unknown }).then === "function"
    );
  }
}

/**
 * Exposes framework-only subscription-runtime logging metadata installation.
 *
 * @internal
 */
export const subscriptionRuntimeAccess: SubscriptionRuntimeAccess = Object.freeze({
  /**
   * Installs a logger for one validated subscription runtime.
   * @param runtime The runtime receiving logging metadata.
   * @param logger The server logger.
   * @param contextName The Bounded Context for diagnostic records, when available.
   */
  installLogger(runtime: SubscriptionRuntime, logger: ILogLayer, contextName?: string): void {
    if (!subscriptionRuntimes.has(runtime)) {
      throw new TypeError("Subscription runtime logger requires a SubscriptionRuntime instance.");
    }
    subscriptionRuntimeLoggers.set(runtime, logger);
    if (contextName !== undefined) subscriptionRuntimeContextNames.set(runtime, contextName);
  },

  /**
   * Clears logger metadata for one validated subscription runtime.
   * @param runtime The runtime whose logger is removed.
   */
  clearLogger(runtime: SubscriptionRuntime): void {
    if (!subscriptionRuntimes.has(runtime)) {
      throw new TypeError("Subscription runtime logger requires a SubscriptionRuntime instance.");
    }
    subscriptionRuntimeLoggers.delete(runtime);
    subscriptionRuntimeContextNames.delete(runtime);
  },

  /**
   * Returns the installed logger for a validated subscription runtime.
   * @param runtime The runtime to inspect.
   * @returns The installed server logger.
   */
  loggerFor(runtime: SubscriptionRuntime): ILogLayer {
    if (!subscriptionRuntimes.has(runtime)) {
      throw new TypeError("Subscription runtime logger requires a SubscriptionRuntime instance.");
    }
    const logger = subscriptionRuntimeLoggers.get(runtime);
    if (logger === undefined) throw new TypeError("Subscription runtime logger is not installed.");
    return logger;
  },
});

/**
 * Delivery callback and attachment state for one active subscription reader.
 */
interface RuntimeConsumer {
  readonly onUpdate: (update: SubscriptionUpdate) => void;
  readonly onInvalidated?: () => void;
  readonly expected?: StandSubscriptionEntry;
  attaching: boolean;
}

function entryIdentity(entry: StandSubscriptionEntry): Uint8Array {
  const subscription = toBinary(SubscriptionSchema, entry.subscription);
  const createdAt = new Uint8Array(8);
  new DataView(createdAt.buffer).setFloat64(0, entry.createdAt);
  const identity = new Uint8Array(subscription.length + createdAt.length);
  identity.set(subscription);
  identity.set(createdAt, subscription.length);
  return identity;
}

function sameEntry(left: StandSubscriptionEntry, right: StandSubscriptionEntry): boolean {
  return (
    left.phase === right.phase &&
    left.createdAt === right.createdAt &&
    ReaderIdentities.same(left.reader, right.reader) &&
    sameBytes(entryIdentity(left), entryIdentity(right))
  );
}

function sameBytes(left: Uint8Array | undefined, right: Uint8Array): boolean {
  return left?.length === right.length && left.every((value, index) => value === right[index]);
}
