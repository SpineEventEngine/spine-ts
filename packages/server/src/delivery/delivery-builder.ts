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

import { AnyPacker } from "@spine-event-engine/core";
import type { Any } from "@bufbuild/protobuf/wkt";
import type { StorageContext, StorageFactory } from "@spine-event-engine/storage";
import type { WorkerId } from "@spine-event-engine/proto/delivery";
import { randomUUID } from "node:crypto";

import {
  Delivery as CoreDelivery,
  type DeliveryAttempt,
  type OnDeliveryMessage,
} from "./delivery.js";
import { DeliveryMonitor } from "./delivery-monitor.js";
import { Inbox, InboxTargets } from "./inbox.js";
import { InboxStorage } from "./inbox-storage.js";
import type { DeliveryInbox, DeliveryWorkRegistry } from "./delivery-ports.js";
import type { DeliveryControlledRun } from "./delivery-run-control.js";
import { ShardIndex } from "./shard-index.js";
import { ShardedWorkRegistry, shardedWorkRegistryAccess } from "./sharded-work-registry.js";
import { deliveryPortAccess } from "./delivery-port-access.js";

const defaultContext: StorageContext = Object.freeze({
  name: "__System_Delivery__",
  multitenant: false,
});
const defaultPageSize = 100;
const controlledDeliveryRunners = new WeakMap<
  PublicDelivery,
  (options: DeliveryControlledRun) => Promise<DeliveryResult>
>();
const controlledDeliveryWakers = new WeakMap<PublicDelivery, (shard: ShardIndex) => void>();
const activeCounts = new WeakMap<PublicDelivery, () => number>();
const activeShards = new WeakMap<PublicDelivery, (shard: ShardIndex) => boolean>();

/**
 * Provides package-local controls for builder-created deliveries.
 */
export interface DeliveryControls {
  // prettier-ignore

  /**
   * Finds controlled execution for one builder-created delivery.
   *
   * @param delivery The builder-created delivery.
   * @returns Its controlled runner, if present.
   */
  runner(
    delivery: PublicDelivery,
  ): ((options: DeliveryControlledRun) => Promise<DeliveryResult>) | undefined;

  /**
   * Finds the active-run wake callback for a builder-created delivery.
   *
   * @param delivery Retained Delivery instance.
   * @returns The active Delivery wake callback, if one is registered.
   */
  waker(delivery: PublicDelivery): ((shard: ShardIndex) => void) | undefined;

  /**
   * Registers the environment's single retained core for managed runs.
   * @param core Actual retained Delivery runtime.
   * @returns The controlled facade for that same runtime.
   */
  managed(core: CoreDelivery): ApplicationDelivery;

  /**
   * Returns the count of physical shard runs admitted through this delivery.
   *
   * @param delivery Selects the node-local delivery.
   * @returns The count of active distinct shard runs.
   */
  activeRunCount(delivery: PublicDelivery): number;

  /**
   * Checks whether a shard already has a joinable local run.
   *
   * @param delivery Selects the node-local delivery.
   * @param shard Selects the candidate shard.
   * @returns Whether that shard has an active run.
   */
  isShardActive(delivery: PublicDelivery, shard: ShardIndex): boolean;
}

/**
 * Exposes package-local controls for builder-created deliveries.
 */
export const deliveryControls: DeliveryControls = Object.freeze({
  // prettier-ignore

  /**
   * Finds controlled execution for a builder-created delivery.
   */
  runner(
    delivery: PublicDelivery,
  ): ((options: DeliveryControlledRun) => Promise<DeliveryResult>) | undefined {
    return controlledDeliveryRunners.get(delivery);
  },
  waker(delivery: PublicDelivery): ((shard: ShardIndex) => void) | undefined {
    return controlledDeliveryWakers.get(delivery);
  },
  managed(core: CoreDelivery): ApplicationDelivery {
    return new BoundApplicationDelivery(core);
  },
  activeRunCount(delivery: PublicDelivery): number {
    return activeCounts.get(delivery)?.() ?? 0;
  },
  isShardActive(delivery: PublicDelivery, shard: ShardIndex): boolean {
    return activeShards.get(delivery)?.(shard) ?? false;
  },
});

/**
 * Assigns Aggregate, Process Manager, and Projection receivers to delivery shards.
 */
export interface DeliveryStrategy {
  // prettier-ignore

  /**
   * Positive number of shards addressable by this strategy.
   */
  readonly shardCount: number;

  /**
   * Returns the shard for one routed receiver ID and its Entity state type.
   *
   * The supplied `Any` contains the typed ID's type name and bytes. Treat it as
   * immutable typed identity, not as a display string. `targetType` is the
   * receiver state message's type name, rather than the incoming signal type.
   *
   * @param targetId The routed receiver identity.
   * @param targetType The receiver Entity state type name.
   * @returns The durable shard for the target.
   */
  shardFor(targetId: Any, targetType: string): ShardIndex;
}

/**
 * Places every target in one local shard.
 */
export class UniformAcrossAllShards implements DeliveryStrategy {
  static readonly #single = new UniformAcrossAllShards(1);

  /**
   * Returns a strategy with the requested positive number of shards.
   *
   * @param shards The number of addressable shards.
   * @returns A uniform shard strategy.
   */
  static forNumber(shards: number): UniformAcrossAllShards {
    return new UniformAcrossAllShards(shards);
  }

  /**
   * Returns the shared single-shard strategy.
   *
   * @returns The shared single-shard strategy.
   */
  static singleShard(): UniformAcrossAllShards {
    return this.#single;
  }

  /**
   * Number of uniformly distributed shards.
   */
  readonly shardCount: number;

  /**
   * Creates a fixed uniform shard strategy.
   *
   * @param shards Positive shard count.
   */
  private constructor(shards: number) {
    if (!Number.isSafeInteger(shards) || shards <= 0) {
      throw new Error("Delivery shard count must be a positive safe integer.");
    }
    this.shardCount = shards;
    Object.freeze(this);
  }

  /**
   * Determines a stable shard from a target identity.
   *
   * @param targetId The routed receiver identity.
   * @param targetType The receiver Entity state type name.
   * @returns The stable shard for the target.
   */
  shardFor(targetId: Any, targetType: string): ShardIndex {
    if (AnyPacker.typeName(targetId).length === 0) {
      throw new Error("Delivery target ID must be a non-default Any.");
    }
    if (typeof targetType !== "string" || AnyPacker.typeNameFrom(targetType).length === 0) {
      throw new Error("Delivery target type must be a non-empty string.");
    }
    return new ShardIndex(
      DeliveryValues.hash(
        `${AnyPacker.typeNameFrom(targetType)}:${InboxTargets.shardKey(targetId)}`,
      ) % this.shardCount,
      this.shardCount,
    );
  }
}

export { DeliveryMonitor, type DeliveryStatistics } from "./delivery-monitor.js";

/**
 * Immutable outcome of one finite local delivery run.
 */
export interface DeliveryResult {
  // prettier-ignore

  /**
   * Terminal reason for this local run.
   */
  readonly status: "COMPLETED" | "SKIPPED" | "STOPPED" | "FAILED";
}

/**
 * Options for one finite local delivery run.
 */
export interface DeliveryRunOptions {
  // prettier-ignore

  /**
   * Framework endpoint invoked for each available inbox row.
   */
  readonly onMessage: OnDeliveryMessage;

  /**
   * Shard to process; defaults to the strategy's only shard when applicable.
   * An explicit shard's `ofTotal` must equal the strategy's resolved `shardCount`.
   */
  readonly shard?: ShardIndex;
}

/**
 * Builder-owned public delivery view.
 */
export interface Delivery {
  // prettier-ignore

  /**
   * Immutable storage namespace selected for this delivery.
   */
  readonly context: StorageContext;

  /**
   * Storage factory selected for durable delivery records.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Target-to-shard strategy selected for inbox writes and runs.
   */
  readonly strategy: DeliveryStrategy;

  /**
   * Node identity used for exclusive shard pickup.
   */
  readonly node: string;

  /**
   * Identifies the complete opaque worker used for shard ownership.
   */
  readonly worker: WorkerId;

  /**
   * Maximum accepted work per internal delivery page, selected by the caller.
   */
  readonly pageSize: number;

  /**
   * Durable inbox facade.
   */
  readonly inbox: DeliveryInbox;

  /**
   * Executes one finite local shard delivery.
   *
   * @param options The shard and endpoint callback.
   * @returns The terminal finite-run result.
   */
  run(options: DeliveryRunOptions): Promise<DeliveryResult>;
}

/**
 * Runs deliveries using the handlers registered in an Application.
 */
export interface ApplicationDelivery extends PublicDelivery {
  /**
   * Starts or joins delivery from one shard using registered application handlers.
   *
   * @param shard Selects the shard to try.
   * @param options Cancels the run on caller request or shutdown.
   * @returns Its completed, busy, no-work, or stopped result.
   */
  deliverMessagesFrom(
    shard: ShardIndex,
    options?: import("./delivery-ports.js").DeliveryOperationOptions,
  ): Promise<DeliveryAttempt>;
}

/**
 * Application-facing delivery controls without direct Inbox reception.
 */
export type PublicDelivery = Omit<Delivery, "inbox">;

/**
 * Configures and snapshots one public {@link Delivery}.
 */
export class DeliveryBuilder {
  /**
   * Creates shared application storage ports with a custom persisted-row observer.
   *
   * @param config Selects storage and the observer that initiates delivery.
   * @returns A facility installable as `ServerEnvironmentSettings.delivery`.
   */
  static local(config: LocalDeliveryConfig): LocalDeliveryFacility {
    return new LocalDeliveryFacility(config);
  }

  #context: StorageContext | undefined;

  #storageFactory: StorageFactory | undefined;

  #workRegistry: DeliveryWorkRegistry | undefined;

  #inbox: DeliveryInbox | undefined;

  #strategy: DeliveryStrategy | undefined;

  #monitor: DeliveryMonitor | undefined;

  #pageSize: number | undefined;

  #node: string | undefined;

  #worker: WorkerId | undefined;

  /**
   * Sets the storage namespace for Inbox and shard records.
   *
   * @param context The delivery storage namespace.
   * @returns This builder.
   */
  withContext(context: StorageContext): this {
    if (context.multitenant)
      throw new TypeError("Delivery requires a single-tenant storage context.");
    this.#context = DeliveryValues.snapshotContext(context);
    return this;
  }

  /**
   * Sets the storage factory.
   *
   * @param storageFactory The durable storage factory.
   * @returns This builder.
   */
  withStorageFactory(storageFactory: StorageFactory): this {
    this.#storageFactory = storageFactory;
    return this;
  }

  /**
   * Sets the registry used for exclusive shard pickup.
   *
   * @param workRegistry The shard work registry.
   * @returns This builder.
   */
  withWorkRegistry(workRegistry: DeliveryWorkRegistry): this {
    this.#workRegistry = workRegistry;
    return this;
  }

  /**
   * Sets an inbox port instead of the local durable inbox default.
   *
   * @param inbox The inbox port.
   * @returns This builder.
   */
  withInbox(inbox: DeliveryInbox): this {
    this.#inbox = inbox;
    return this;
  }

  /**
   * Sets the target-to-shard strategy.
   *
   * @param strategy The target strategy.
   * @returns This builder.
   */
  withStrategy(strategy: DeliveryStrategy): this {
    this.#strategy = DeliveryValues.requireStrategy(strategy);
    return this;
  }

  /**
   * Sets finite-run observation and cancellation.
   *
   * @param monitor The run monitor.
   * @returns This builder.
   */
  withMonitor(monitor: DeliveryMonitor): this {
    this.#monitor = monitor;
    return this;
  }

  /**
   * Sets the positive accepted-work bound for one page.
   *
   * @param pageSize The positive page size.
   * @returns This builder.
   */
  withPageSize(pageSize: number): this {
    this.#pageSize = DeliveryValues.positive("Delivery page size", pageSize);
    return this;
  }

  /**
   * Sets the node identity used for shard pickup.
   *
   * @param node The non-empty node identity.
   * @returns This builder.
   */
  withNode(node: string): this {
    if (typeof node !== "string" || node.length === 0) {
      throw new Error("Delivery node must be a non-empty string.");
    }
    if (this.#worker?.nodeId?.value !== undefined && this.#worker.nodeId.value !== node) {
      throw new Error("Delivery node must match the configured worker node.");
    }
    this.#node = node;
    return this;
  }

  /**
   * Sets the complete opaque worker identity used for shard ownership.
   *
   * @param worker The generated worker identity for this delivery lifetime.
   * @returns This builder.
   */
  withWorker(worker: WorkerId): this {
    if (
      worker.nodeId === undefined ||
      worker.nodeId.value.trim() === "" ||
      worker.value.trim() === ""
    ) {
      throw new Error("Delivery worker must contain non-blank node and value.");
    }
    if (this.#node !== undefined && this.#node !== worker.nodeId.value) {
      throw new Error("Delivery worker node must match the configured delivery node.");
    }
    this.#worker = DeliveryValues.snapshotWorker(worker);
    return this;
  }

  /**
   * Creates one immutable delivery from the current builder configuration.
   *
   * @returns The configured delivery.
   */
  build(): PublicDelivery {
    const context = this.#context ?? defaultContext;
    const strategy = DeliveryValues.snapshotStrategy(
      this.#strategy ?? UniformAcrossAllShards.singleShard(),
    );
    const storageFactory = this.#storageFactory;
    if (storageFactory === undefined)
      throw new Error("Delivery requires an explicit storage factory.");
    const node = this.#node ?? this.#worker?.nodeId?.value ?? randomUUID();
    if (
      this.#workRegistry instanceof ShardedWorkRegistry &&
      !shardedWorkRegistryAccess.matches(this.#workRegistry, context, storageFactory)
    ) {
      throw new Error("Delivery work registry must use the delivery storage context and factory.");
    }
    const workRegistry = this.#workRegistry ?? new ShardedWorkRegistry({ context, storageFactory });
    const inboxSessionKind = this.#inbox?.sessionKind ?? "LEASED";
    if (inboxSessionKind !== workRegistry.sessionKind)
      throw new Error("Delivery inbox and work registry session kinds must match.");
    const core = new CoreDelivery({
      context,
      storageFactory,
      workRegistry,
      ...(this.#inbox === undefined ? {} : { inbox: this.#inbox }),
      strategy,
      ...(this.#monitor === undefined ? {} : { monitor: this.#monitor }),
      pageSize: this.#pageSize ?? defaultPageSize,
      node,
      ...(this.#worker === undefined ? {} : { worker: this.#worker }),
    });
    return new BuiltDelivery(core);
  }
}

/**
 * Selects application storage and observation for local delivery.
 */
export interface LocalDeliveryConfig {
  /**
   * Stores both application and delivery records.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Receives full persisted Inbox rows after writes and normal releases.
   */
  readonly shardObserver: import("../server/server-environment.js").DeliveryShardObserver;
}

/**
 * Supplies shared local Inbox and session ports to one server environment.
 */
export class LocalDeliveryFacility {
  /**
   * Marks these ports as using application storage.
   */
  readonly local = true as const;

  /**
   * Supplies shared Entity and delivery storage.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Selects the custom persisted-row observer.
   */
  readonly notifications: import("../server/server-environment.js").DeliveryNotifications;

  /**
   * Stores and reads local Inbox rows.
   */
  readonly #inbox: Inbox;

  /**
   * Coordinates local shard sessions.
   */
  readonly #workRegistry: ShardedWorkRegistry;

  /**
   * Prepares local ports for one application environment.
   *
   * @param config Selects shared storage and a custom observer.
   */
  constructor(config: LocalDeliveryConfig) {
    const input = config as Partial<LocalDeliveryConfig>;
    if (input.storageFactory === undefined)
      throw new TypeError("Local delivery requires a storage factory.");
    if (typeof input.shardObserver?.onMessage !== "function")
      throw new TypeError("Local delivery requires a shard observer.");
    if ("maxConcurrentDeliveries" in config || "notifications" in config)
      throw new TypeError("Delivery concurrency applies only to built-in remote notices.");
    const context = defaultContext;
    this.storageFactory = config.storageFactory;
    this.notifications = { kind: "custom", shardObserver: config.shardObserver };
    this.#inbox = new Inbox(new InboxStorage({ context, storageFactory: config.storageFactory }));
    this.#workRegistry = new ShardedWorkRegistry({
      context,
      storageFactory: config.storageFactory,
    });
    Object.defineProperty(this, deliveryPortAccess, {
      value: () => ({ inbox: this.#inbox, workRegistry: this.#workRegistry }),
    });
  }

  /**
   * Opens local ports without remote connection work.
   *
   * @returns Completion after local ports become available.
   */
  open(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Closes local delivery records after application drains finish.
   *
   * @returns Completion after local records close.
   */
  async close(): Promise<void> {
    await Promise.all([this.#inbox.storage.close(), this.#workRegistry.close()]);
  }
}

/**
 * Exposes one configured Delivery through the public facade.
 */
class BuiltDelivery implements PublicDelivery {
  readonly context: StorageContext;

  readonly storageFactory: StorageFactory;

  readonly strategy: DeliveryStrategy;

  readonly node: string;

  readonly worker: WorkerId;

  readonly pageSize: number;

  readonly #core: CoreDelivery;

  /**
   * Captures the configured core without changing its run lifetime.
   *
   * @param core Complete configured Delivery core.
   */
  constructor(core: CoreDelivery) {
    this.#core = core;
    this.context = core.context;
    this.storageFactory = core.storageFactory;
    this.strategy = core.strategy;
    this.node = core.node;
    this.worker = core.worker;
    this.pageSize = core.pageSize;
    controlledDeliveryRunners.set(this, (options) => core.runControlled(options));
    controlledDeliveryWakers.set(this, (shard) => {
      core.wake(shard);
    });
    activeCounts.set(this, () => core.activeShardCount());
    activeShards.set(this, (shard) => core.shardActive(shard));
    Object.freeze(this);
  }

  /**
   * Executes one finite shard delivery through the configured core.
   *
   * @param options Shard and endpoint callback for this run.
   * @returns Terminal finite-run result.
   */
  run(options: DeliveryRunOptions): Promise<DeliveryResult> {
    return this.#core.run(options);
  }
}

/**
 * Provides the shard entry point after the environment installs its handlers.
 */
class BoundApplicationDelivery extends BuiltDelivery implements ApplicationDelivery {
  readonly #deliver: CoreDelivery["deliverMessagesFrom"];

  /**
   * Creates the application facade over the runtime with registered handlers.
   *
   * @param core Holds the application's installed dispatchers.
   */
  constructor(core: CoreDelivery) {
    super(core);
    this.#deliver = core.deliverMessagesFrom.bind(core);
  }

  /**
   * Starts or joins a managed shard attempt using this delivery's handlers.
   *
   * @param shard Selects the shard to try.
   * @param options Cancels the run on caller request or shutdown.
   * @returns Its definitive managed outcome.
   */
  deliverMessagesFrom(
    shard: ShardIndex,
    options?: import("./delivery-ports.js").DeliveryOperationOptions,
  ): Promise<DeliveryAttempt> {
    return this.#deliver(shard, options);
  }
}

/**
 * Groups immutable delivery configuration operations.
 */
const DeliveryValues = Object.freeze({
  /**
   * Validates the physical shard count of a configured strategy.
   *
   * @param strategy Strategy to validate.
   * @returns The validated strategy.
   */
  requireStrategy(strategy: DeliveryStrategy): DeliveryStrategy {
    if (!Number.isSafeInteger(strategy.shardCount) || strategy.shardCount <= 0) {
      throw new Error("Delivery strategy shard count must be a positive safe integer.");
    }
    return strategy;
  },

  /**
   * Captures a strategy while preserving its shard decision.
   *
   * @param strategy Strategy to snapshot.
   * @returns Detached uniform strategy snapshot.
   */
  snapshotStrategy(strategy: DeliveryStrategy): DeliveryStrategy {
    const shardCount = this.requireStrategy(strategy).shardCount;
    return Object.freeze({
      shardCount,

      /**
       * Maps a typed target to its configured shard.
       *
       * @param targetId Typed delivery target identifier.
       * @param targetType Declared target type name.
       * @returns Stable shard selected by the original strategy.
       */
      shardFor(targetId: Any, targetType: string): ShardIndex {
        const shard = strategy.shardFor(InboxTargets.clone(targetId), targetType);
        if (shard.ofTotal !== shardCount) {
          throw new Error("Delivery strategy shard total must equal its resolved shard count.");
        }
        return shard;
      },
    });
  },

  /**
   * Calculates a stable unsigned hash for a target key.
   *
   * @param value Canonical target key.
   * @returns Stable unsigned hash.
   */
  hash(value: string): number {
    let result = 0;
    for (const character of value) {
      result = (result * 31 + character.charCodeAt(0)) >>> 0;
    }
    return result;
  },

  /**
   * Checks one positive bounded configuration value.
   *
   * @param name Name reported for invalid configuration.
   * @param value Supplied configuration value.
   * @returns The validated positive value.
   */
  positive(name: string, value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive safe integer.`);
    }
    return value;
  },

  /**
   * Captures a valid storage context without caller mutation.
   *
   * @param context Storage context to validate.
   * @returns Detached storage context.
   */
  snapshotContext(context: StorageContext): StorageContext {
    if (typeof context.name !== "string" || context.name.length === 0) {
      throw new Error("Delivery storage context name must be a non-empty string.");
    }
    return Object.freeze({ ...context });
  },

  /**
   * Captures a worker with its required node identifier.
   *
   * @param worker Delivery worker to validate.
   * @returns Detached worker identifier.
   */
  snapshotWorker(worker: WorkerId): WorkerId {
    const nodeId = worker.nodeId;
    if (nodeId === undefined) throw new Error("Delivery worker must include a node identifier.");
    return Object.freeze({
      nodeId: Object.freeze({ value: nodeId.value }),
      value: worker.value,
    }) as WorkerId;
  },
});

/**
 * Package-local validated strategy snapshot for the environment Delivery.
 */
export const deliveryStrategyAccess: Readonly<{
  snapshot(strategy: DeliveryStrategy): DeliveryStrategy;
}> = Object.freeze({
  /**
   * Captures one environment strategy before any context routes targets.
   * @param strategy Configured strategy.
   * @returns Detached target-safe strategy.
   */
  snapshot(strategy: DeliveryStrategy): DeliveryStrategy {
    return DeliveryValues.snapshotStrategy(strategy);
  },
});
