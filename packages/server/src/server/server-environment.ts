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

import { InMemoryStorageFactory, type StorageFactory } from "@spine-event-engine/storage";
import { LogLayer, StructuredTransport, type ILogLayer } from "loglayer";
import { InMemoryTransportFactory, type TransportFactory } from "@spine-event-engine/transport";
import { spineCoreRegistry, type TypeRegistryLookup } from "@spine-event-engine/core";
import type { AiRegistry } from "@spine-event-engine/ai";

import { CloseErrors, RetryableCloseGroup } from "./retryable-close.js";
import { Delivery as CoreDelivery } from "../delivery/delivery.js";
import { deliveryControls, deliveryStrategyAccess } from "../delivery/delivery-builder.js";
import {
  ApplicationWorkObserver,
  type ApplicationWorkSource,
} from "../delivery/application-work-observer.js";
import type { InboxMessage } from "../delivery/inbox.js";
import { deliveryTenant } from "../delivery/delivery-tenant.js";
import type {
  ApplicationDelivery as PublicDelivery,
  DeliveryStrategy,
} from "../delivery/delivery-builder.js";
import { emitServerInfo, emitServerWarning } from "./server-log.js";
import { managedDeliveryGate } from "./managed-delivery-gate.js";
import { boundedContextAccess, type BoundedContext } from "../context/bounded-context.js";
import type { EnvironmentDeliveryPorts } from "../context/local-inbox-handoff.js";
import type { DeliveryInbox, DeliveryWorkRegistry } from "../delivery/delivery-ports.js";
import { Environment, EnvironmentType } from "./environment.js";
import { deliveryPortAccess } from "../delivery/delivery-port-access.js";

/**
 * Common closeable facility owned by a server environment.
 */
export interface ServerEnvironmentCloseable {
  // prettier-ignore

  /**
   * Closes the facility.
   *
   * @returns An optional asynchronous close operation.
   */
  close(): unknown;
}

/**
 * A closeable environment facility that opens before shared Delivery setup.
 */
export interface ServerEnvironmentDelivery extends ServerEnvironmentCloseable {
  // prettier-ignore

  /**
   * Opens the facility before the environment starts shared Delivery.
   *
   * @returns An optional asynchronous open operation.
   */
  open(): unknown;

  /**
   * Returns framework ports through the internal delivery SPI.
   *
   * @returns Inbox and shard registry ports after the facility opens.
   */
  [deliveryPortAccess]?(): {
    readonly inbox: DeliveryInbox;
    readonly workRegistry: DeliveryWorkRegistry;
    readonly pageSize?: number;
  };

  /**
   * Application-managed Inbox provider port, when supplied directly.
   */
  readonly inbox?: DeliveryInbox;

  /**
   * Application-managed shard registry port, when supplied directly.
   */
  readonly workRegistry?: DeliveryWorkRegistry;

  /**
   * Supplies the built-in remote stream for available shard work.
   */
  readonly source?: ApplicationWorkSource;

  /**
   * Selects built-in work notices or the application's custom observer.
   */
  readonly notifications?: DeliveryNotifications;

  /**
   * Identifies the endpoint in work-stream diagnostics.
   */
  readonly endpoint?: string;

  /**
   * Marks application storage ports whose writes are observed locally.
   */
  readonly local?: true;

  /**
   * Supplies application storage when a local delivery facility selects it.
   */
  readonly storageFactory?: StorageFactory;
}

/**
 * Selects one application-wide way to initiate remote shard delivery.
 */
export type DeliveryNotifications =
  | {
      /**
       * Reads available shards from the Delivery server.
       */
      readonly kind: "delivery-server";

      /**
       * Bounds simultaneous distinct shard runs only when explicitly configured.
       */
      readonly maxConcurrentDeliveries?: number;
    }
  | {
      /**
       * Uses an application observer to initiate work.
       */
      readonly kind: "custom";

      /**
       * Receives complete persisted rows after a write or normal release.
       */
      readonly shardObserver: DeliveryShardObserver;
    };

/**
 * Receives one complete persisted Inbox row after a custom observation.
 */
export interface DeliveryShardObserver {
  /**
   * Observes the original persisted row without controlling write success.
   *
   * @param message Supplies the full durable Inbox row.
   * @returns Optional asynchronous application observation.
   */
  onMessage(message: InboxMessage): unknown;
}

/**
 * Facilities configured for one Node environment type.
 */
export interface ServerEnvironmentSettings {
  // prettier-ignore

  /**
   * Waiting updates per subscription beyond one active update; defaults to 100.
   */
  readonly subscriptionQueueCapacity?: number;

  /**
   * Default AI registry for Bounded Contexts without a local override.
   */
  readonly ai?: AiRegistry;

  /**
   * Storage facility selected for the Application's Bounded Context assembly.
   */
  readonly storageFactory?: StorageFactory;

  /**
   * Optional message-channel factory for private Bounded Context integration brokers.
   *
   * When omitted, this environment creates one `InMemoryTransportFactory` shared
   * by its local brokers and closes it with the environment.
   */
  readonly integrationChannelFactory?: TransportFactory;

  /**
   * Complete generated application schema lookup used for ThirdParty event encoding.
   * Production requires it; local/test environments fall back to `spineCoreRegistry` only.
   */
  readonly typeRegistry?: TypeRegistryLookup;

  /**
   * Optional closeable Delivery port facility supplied during environment setup.
   * A remote facility may also provide `open`, `inbox`, `workRegistry`, and `source`.
   * The environment constructs its shared public Delivery separately.
   */
  readonly delivery?: ServerEnvironmentCloseable | ServerEnvironmentDelivery;

  /**
   * Maps targets to shards for every context in this environment.
   */
  readonly deliveryStrategy?: DeliveryStrategy;

  /**
   * Application-owned logger used by this environment and its attached runtime parts.
   * The caller retains transport flush and close ownership.
   */
  readonly logger?: ILogLayer;
}

/**
 * Independent server facilities selected for one Application.
 */
export class ServerEnvironment implements ServerEnvironmentCloseable {
  // prettier-ignore

  /**
   * The environment whose settings resolved these facilities.
   */
  readonly environment: Environment;

  /**
   * Stable identity shared by this Application's facilities.
   */
  readonly nodeId: string;

  /**
   * Storage facility selected for Application Bounded Context assembly.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Waiting updates per subscription beyond one active update.
   */
  readonly subscriptionQueueCapacity: number;

  /**
   * Default AI registry selected for Bounded Context assembly, when configured.
   */
  readonly ai: AiRegistry | undefined;

  /**
   * Message-channel factory selected for private Bounded Context integration.
   *
   * This is either the configured override or one environment-scoped
   * `InMemoryTransportFactory` shared by this environment's local brokers and
   * closed once with the environment.
   */
  readonly integrationChannelFactory: TransportFactory;

  /**
   * Read-only application schema lookup used by private integration boundaries.
   */
  readonly typeRegistry: TypeRegistryLookup;

  /**
   * Optional closeable remote delivery facility selected for this environment.
   */
  readonly #remoteDelivery: ServerEnvironmentCloseable | undefined;

  /**
   * Returns the actual shared Delivery after explicit environment setup.
   * @returns The one public Delivery facade for this environment.
   */
  get delivery(): PublicDelivery {
    if (this.#publicDelivery === undefined)
      throw new Error("Build the Application before using environment Delivery.");
    return this.#publicDelivery;
  }

  /**
   * Optional tracing factory selected for this environment.
   */
  readonly #ownedCloseables: readonly unknown[];

  readonly #closeGroup: RetryableCloseGroup;

  readonly #deliveryCloseGroup: RetryableCloseGroup;

  readonly #deliveryStrategy: DeliveryStrategy | undefined;

  #delivery: CoreDelivery | undefined;

  #publicDelivery: PublicDelivery | undefined;

  #workObserver: ApplicationWorkObserver | undefined;

  #workObserverStart: Promise<void> | undefined;

  #close: Promise<void> | undefined;

  #deliveryOpen: Promise<void> | undefined;

  #deliveryOpened = false;

  #closing = false;

  #fatal:
    | {
        readonly originals: unknown[];
        readonly cleanupErrors: unknown[];
        readonly cleanup: Promise<void>;
      }
    | undefined;

  #fatalCloseObserved = false;

  /**
   * Initializes resolved environment facilities.
   *
   * @param environment Selected process environment.
   * @param settings Resolved facilities and settings.
   */
  private constructor(environment: Environment, settings: RequiredFacilities) {
    this.environment = environment;
    this.nodeId = crypto.randomUUID();
    this.storageFactory = settings.storageFactory;
    this.subscriptionQueueCapacity = settings.subscriptionQueueCapacity;
    this.ai = settings.ai;
    this.integrationChannelFactory = settings.integrationChannelFactory;
    if (settings.privateIntegrationTransport) privateIntegrationTransports.add(this);
    this.typeRegistry = settings.typeRegistry;
    this.#remoteDelivery = settings.delivery;
    this.#deliveryStrategy = settings.deliveryStrategy;
    this.#registerRuntimeHooks(settings.logger);
    environmentInitializers.set(this, () => this.#setup());
    this.#deliveryCloseGroup = new RetryableCloseGroup(
      [
        { close: () => this.#workObserver?.close() },
        { close: () => this.#delivery?.close() },
        this.#remoteDelivery,
      ],
      "Environment Delivery close failed.",
    );
    this.#ownedCloseables = ServerEnvironmentValues.facilitiesToClose(
      settings,
      this.#deliveryCloseGroup,
    );
    this.#closeGroup = new RetryableCloseGroup(
      this.#ownedCloseables,
      "ServerEnvironment close failed.",
    );
    Object.freeze(this);
  }

  /**
   * Starts configuration of an independent environment for one Application.
   *
   * @returns A builder that resolves the selected process profile synchronously.
   */
  static newBuilder(): ServerEnvironmentBuilder {
    return constructEnvironmentBuilder(
      (settings) =>
        new ServerEnvironment(
          Environment.instance(),
          ServerEnvironmentValues.resolveFacilities(Environment.instance().type, settings),
        ),
    );
  }

  /**
   * Registers package-local callbacks for this environment's runtime.
   * @param logger Receives diagnostics from these callbacks.
   */
  #registerRuntimeHooks(logger: ILogLayer): void {
    environmentLoggers.set(this, logger);
    environmentContexts.set(this, new EnvironmentContextRegistrations());
    startupControls.set(this, {
      fail: (cause) => {
        this.#failStartup(cause);
      },
      awaitFailure: () => this.#awaitStartupFailure(),
      retryCleanup: () => this.#retryFatalResources(),
      available: () => {
        if (this.#closing) throw new Error("ServerEnvironment is closed.");
      },
      failed: () => this.#fatal !== undefined,
      recordCleanup: (error) => {
        if (this.#fatal !== undefined) CloseErrors.collect(error, this.#fatal.cleanupErrors);
      },
    });
    warnedVolatileRegistries.set(this, new WeakSet());
    workObserverStarters.set(this, () => this.#startWorkObserver());
    deliveryNotifiers.set(this, (shard) => {
      this.#notifyDelivery(shard);
    });
    deliveryIdlers.set(this, () => this.#whenDeliveryIdle());
  }

  /**
   * Checks shared storage and initializes transport and Delivery before context startup.
   *
   * @returns The coalesced setup attempt for this environment lifetime.
   */
  #setup(): Promise<void> {
    if (this.#closing) return Promise.reject(new Error("ServerEnvironment is closed."));
    const current = environmentSetups.get(this);
    if (current !== undefined) return current;
    const started = this.#completeSetup();
    environmentSetups.set(this, started);
    return started;
  }

  /**
   * Opens configured facilities, validates shared storage, and initializes shared Delivery before context startup.
   */
  async #completeSetup(): Promise<void> {
    try {
      if (typeof this.integrationChannelFactory.initialize !== "function")
        throw new TypeError("TransportFactory.initialize is required.");
      await this.storageFactory.checkConnection();
      emitServerInfo(
        ServerEnvironmentValues.loggerFor(this),
        "Environment storage connection checked.",
        { operation: "server.setup_storage" },
      );
      await this.integrationChannelFactory.initialize();
      emitServerInfo(
        ServerEnvironmentValues.loggerFor(this),
        "Environment transport initialized.",
        { operation: "server.setup_transport" },
      );
      await this.#openDelivery();
      if (this.#closing) throw new Error("ServerEnvironment closed during setup.");
      emitServerInfo(ServerEnvironmentValues.loggerFor(this), "Environment Delivery initialized.", {
        operation: "server.setup_delivery",
      });
    } catch (error) {
      this.#closing = true;
      const cleanup = await Promise.allSettled([this.#closeGroup.close()]);
      const failures = cleanup.flatMap((result) => {
        if (result.status !== "rejected") return [];
        return result.reason instanceof AggregateError
          ? (result.reason.errors as unknown[])
          : [result.reason as unknown];
      });
      if (failures.length)
        throw new AggregateError([error, ...failures], "Environment setup failed.");
      throw error;
    }
  }

  /**
   * Closes this environment after all Bounded Contexts close.
   *
   * A healthy environment with active contexts rejects without teardown. After
   * required startup failure, this joins automatic cleanup and rejects with the
   * original cause and any cleanup failures. Successful closure prevents reuse;
   * failed facility closes during an ordinary close remain retryable.
   *
   * @returns Completion after facilities close or a rejection reporting failures.
   */
  close(): Promise<void> {
    if (this.#fatal !== undefined) {
      if (!this.#fatalCloseObserved) {
        this.#fatalCloseObserved = true;
        return this.#awaitStartupFailure();
      }
      this.#close ??= this.#retryFatalClose().catch((error: unknown) => {
        this.#close = undefined;
        throw error;
      });
      return this.#close;
    }
    if (EnvironmentContextRegistrations.forEnvironment(this).active)
      return Promise.reject(
        new Error("Cannot close ServerEnvironment with active Bounded Contexts."),
      );
    this.#closing = true;
    this.#delivery?.beginClose();
    this.#close ??= Promise.resolve()
      .then(async () => {
        const setup = environmentSetups.get(this);
        if (setup !== undefined) await Promise.allSettled([setup]);
      })
      .then(() => this.#closeGroup.close())
      .catch((error: unknown) => {
        this.#close = undefined;
        throw error;
      });
    return this.#close;
  }

  /**
   * Fences a failed required startup phase and starts one automatic cleanup.
   * @param cause Original required-phase failure.
   */
  #failStartup(cause: unknown): void {
    if (this.#fatal !== undefined) {
      this.#fatal.originals.push(cause);
      return;
    }
    this.#closing = true;
    const contexts = EnvironmentContextRegistrations.forEnvironment(this);
    const cleanupErrors: unknown[] = [];
    const cleanup = Promise.resolve().then(() => this.#cleanupStartup(contexts, cleanupErrors));
    this.#fatal = { originals: [cause], cleanupErrors, cleanup };
    for (const context of contexts.allContexts()) {
      try {
        boundedContextAccess.beginClose(context);
      } catch (error) {
        CloseErrors.collect(error, cleanupErrors);
      }
    }
    this.#delivery?.beginStartupDrain();
  }

  /**
   * Waits for local rollbacks, then closes contexts and shared facilities.
   * @param contexts Context registrations for this environment.
   * @param cleanupErrors Mutable cleanup failures.
   * @returns Completion after every cleanup attempt.
   */
  async #cleanupStartup(
    contexts: EnvironmentContextRegistrations,
    cleanupErrors: unknown[],
  ): Promise<void> {
    const started = new Set(contexts.openContexts());
    const observe = (context: BoundedContext): Promise<PromiseSettledResult<void>> =>
      Promise.resolve()
        .then(() => context.close())
        .then(
          (): PromiseFulfilledResult<void> => ({ status: "fulfilled", value: undefined }),
          (reason: unknown): PromiseRejectedResult => ({ status: "rejected", reason }),
        );
    const completed = [...started].map(observe);
    await contexts.whenBuildsIdle();
    const remaining = contexts
      .allContexts()
      .filter((context) => !started.has(context))
      .map(observe);
    for (const result of await Promise.all([...completed, ...remaining]))
      if (result.status === "rejected") CloseErrors.collect(result.reason, cleanupErrors);
    if (cleanupErrors.length > 0) return;
    this.#delivery?.beginClose();
    try {
      await this.#closeGroup.close();
    } catch (error) {
      CloseErrors.collect(error, cleanupErrors);
    }
  }

  /**
   * Retries unfinished failed-start cleanup without repeating successful facility closes.
   *
   * @returns Rejection with the startup cause after resources settle.
   */
  async #retryFatalClose(): Promise<never> {
    const fatal = this.#fatal;
    if (fatal === undefined) throw new Error("No startup failure was recorded.");
    try {
      await this.#retryFatalResources();
    } catch (error) {
      const errors: unknown[] = [];
      CloseErrors.collect(error, errors);
      throw new AggregateError(
        [...fatal.originals, ...errors],
        "Required environment initialization failed.",
      );
    }
    if (fatal.originals.length === 1) throw fatal.originals[0];
    throw new AggregateError(fatal.originals, "Required environment initialization failed.");
  }

  /**
   * Retries resources left after automatic required-startup cleanup.
   *
   * @returns Completion once failed Bounded Contexts and facilities close.
   */
  async #retryFatalResources(): Promise<void> {
    const fatal = this.#fatal;
    if (fatal === undefined) throw new Error("No startup failure was recorded.");
    await fatal.cleanup;
    const contexts = EnvironmentContextRegistrations.forEnvironment(this).allContexts();
    const settled = await Promise.allSettled(contexts.map((context) => context.close()));
    const errors: unknown[] = [];
    for (const result of settled)
      if (result.status === "rejected") CloseErrors.collect(result.reason, errors);
    if (errors.length === 0) {
      this.#delivery?.beginClose();
      try {
        await this.#closeGroup.close();
      } catch (error) {
        CloseErrors.collect(error, errors);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Environment retry cleanup failed.");
  }

  /**
   * Reports all original and cleanup errors after automatic cleanup settles.
   * @returns Rejection preserving the original failure when it is the only error.
   */
  async #awaitStartupFailure(): Promise<never> {
    const fatal = this.#fatal;
    if (fatal === undefined) throw new Error("No startup failure was recorded.");
    await fatal.cleanup;
    const failures = [...fatal.originals, ...fatal.cleanupErrors];
    if (failures.length === 1) throw failures[0];
    throw new AggregateError(failures, "Required environment initialization failed.");
  }

  /**
   * Opens the configured delivery facility once and records successful opening for later cleanup.
   */
  #openDelivery(): Promise<void> {
    if (this.#deliveryOpened) return Promise.resolve();
    const opening = (this.#deliveryOpen ??= Promise.resolve()
      .then(async () => {
        const remote = ServerEnvironmentValues.openableDelivery(this.#remoteDelivery);
        if (remote !== undefined) await remote.open();
        if (this.#closing) throw new Error("ServerEnvironment closed during Delivery setup.");
        this.#constructDelivery(ServerEnvironmentValues.ports(this.#remoteDelivery));
      })
      .then(() => {
        this.#deliveryOpened = true;
      }));
    // spine-log-boundary: server.delivery_open_reset
    void opening.catch(() => {
      if (this.#deliveryOpen === opening) this.#deliveryOpen = undefined;
    });
    return opening;
  }

  /**
   * Constructs the one environment Delivery after configured ports open.
   * @param ports Open remote ports when configured.
   */
  #constructDelivery(ports?: EnvironmentDeliveryPorts): void {
    const delivery = new CoreDelivery({
      context: { name: "__System_Delivery__", multitenant: false },
      storageFactory: this.storageFactory,
      node: this.nodeId,
      logger: ServerEnvironmentValues.loggerFor(this),
      ...(this.#deliveryStrategy === undefined
        ? {}
        : { strategy: deliveryStrategyAccess.snapshot(this.#deliveryStrategy) }),
      ...(ports ?? {}),
    });
    delivery.setDispatcher(
      (message) => this.#deliverMessage(message),
      (message) => this.#acceptsMessage(message),
    );
    const notifications = ports?.notifications;
    const observer = notifications?.kind === "custom" ? notifications.shardObserver : undefined;
    delivery.setShardObserver(observer?.onMessage.bind(observer));
    if (observer !== undefined)
      environmentCustomObservers.set(this, (message) => {
        delivery.observePersisted(message);
      });
    this.#delivery = delivery;
    environmentDeliveryCores.set(this, delivery);
    this.#publicDelivery = deliveryControls.managed(delivery);
    if (ports?.source !== undefined && observer === undefined) {
      remoteObservedEnvironments.add(this);
      this.#installWorkObserver(this.#publicDelivery, ports.source, ports.endpoint ?? "");
    }
  }

  /**
   * Checks whether a Delivery inbox message targets an Entity or Projection currently served by this environment.
   */
  #acceptsMessage(message: InboxMessage): boolean {
    return (
      EnvironmentContextRegistrations.forEnvironment(this).recipient(
        message.inboxId.targetTypeUrl,
      ) !== undefined
    );
  }

  /**
   * Opens one built-in remote work reader for the shared Delivery.
   */
  #installWorkObserver(
    delivery: PublicDelivery,
    source: ApplicationWorkSource,
    endpoint: string,
  ): void {
    const remote = ServerEnvironmentValues.openableDelivery(this.#remoteDelivery);
    const max =
      remote?.notifications?.kind === "delivery-server"
        ? remote.notifications.maxConcurrentDeliveries
        : undefined;
    this.#workObserver = new ApplicationWorkObserver(
      source,
      delivery,
      endpoint,
      ServerEnvironmentValues.loggerFor(this),
      max,
    );
  }

  /**
   * Starts built-in remote observation without waiting for its first work notice.
   */
  #startWorkObserver(): Promise<void> {
    const observer = this.#workObserver;
    return observer === undefined
      ? Promise.resolve()
      : managedDeliveryGate.start(() => (this.#workObserverStart ??= observer.start()));
  }

  /**
   * Notifies local Delivery that work for a shard may now be available.
   */
  #notifyDelivery(shard: import("../delivery/shard-index.js").ShardIndex): void {
    if (this.#workObserver === undefined && !environmentCustomObservers.has(this)) {
      this.#delivery?.wake(shard);
    }
  }

  /**
   * Waits until the environment’s managed Delivery has no active work.
   */
  async #whenDeliveryIdle(): Promise<void> {
    const settled = await Promise.allSettled([
      this.#workObserver?.whenIdle(),
      this.#delivery?.whenIdle(),
    ]);
    const failures = settled.flatMap((result): unknown[] =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw new AggregateError(failures, "Environment Delivery idle wait failed.");
  }

  /**
   * Delivers a persisted Inbox message through the matching context recipient and signals
   * completion or failure.
   */
  async #deliverMessage(message: InboxMessage): Promise<void> {
    const context = EnvironmentContextRegistrations.forEnvironment(this).recipient(
      message.inboxId.targetTypeUrl,
    );
    if (context === undefined) throw new Error("No open Bounded Context serves the Inbox target.");
    await boundedContextAccess.trackDelivery(context, () =>
      boundedContextAccess.delivery(context).deliver(message, deliveryTenant(message)),
    );
  }
}

let constructEnvironmentBuilder: (
  create: (settings: ServerEnvironmentSettings) => ServerEnvironment,
) => ServerEnvironmentBuilder;

/**
 * Configures facilities by process profile before constructing an independent environment.
 */
export class ServerEnvironmentBuilder {
  static {
    constructEnvironmentBuilder = (create) => new ServerEnvironmentBuilder(create);
  }

  readonly #settings = new Map<EnvironmentType, ServerEnvironmentSettings>();

  readonly #create: (settings: ServerEnvironmentSettings) => ServerEnvironment;

  #built = false;

  /**
   * Captures construction of an environment for the selected process profile.
   *
   * @param create Constructs the selected environment without connecting facilities.
   */
  private constructor(create: (settings: ServerEnvironmentSettings) => ServerEnvironment) {
    this.#create = create;
  }

  /**
   * Records named facility settings to apply when this profile is active.
   *
   * @param type Process profile to configure.
   * @param onConfigure Applies settings through the profile configurator.
   * @returns This builder.
   */
  under(
    type: EnvironmentType,
    onConfigure: (setting: { use(settings: ServerEnvironmentSettings): void }) => void,
  ): this {
    if (this.#built) throw new Error("ServerEnvironment builder is already used.");
    const configure: (setting: { use(settings: ServerEnvironmentSettings): void }) => unknown =
      onConfigure;
    const configured = configure({
      use: (settings) => {
        if (this.#built) throw new Error("ServerEnvironment builder is already used.");
        this.#settings.set(type, { ...this.#settings.get(type), ...settings });
      },
    });
    if (
      configured !== null &&
      (typeof configured === "object" || typeof configured === "function")
    ) {
      const then: unknown = Reflect.get(configured, "then");
      if (typeof then === "function") {
        this.#built = true;
        // spine-log-boundary: server.profile_async_configuration_observer
        void Promise.resolve(configured).catch(() => undefined);
        throw new TypeError("ServerEnvironment profile configuration must be synchronous.");
      }
    }
    return this;
  }

  /**
   * Resolves settings into a distinct environment without opening storage or transport.
   *
   * @returns The new environment.
   */
  build(): ServerEnvironment {
    if (this.#built) throw new Error("ServerEnvironment builder is already used.");
    this.#built = true;
    return this.#create(this.#settings.get(Environment.instance().type) ?? {});
  }
}

/**
 * Contains normalized server facilities after defaults and environment-specific requirements are applied.
 */
interface RequiredFacilities {
  readonly storageFactory: StorageFactory;
  readonly subscriptionQueueCapacity: number;
  readonly ai: AiRegistry | undefined;
  readonly integrationChannelFactory: TransportFactory;
  readonly privateIntegrationTransport: boolean;
  readonly typeRegistry: TypeRegistryLookup;
  readonly delivery: ServerEnvironmentCloseable | undefined;
  readonly deliveryStrategy: DeliveryStrategy | undefined;
  readonly logger: ILogLayer;
}

/**
 * Groups package-private lifecycle, delivery, context-registration, and startup-failure operations.
 */
interface ServerEnvironmentAccess {
  /**
   * Opens shared facilities during Application build.
   *
   * @param environment Claimed environment to initialize.
   * @returns Coalesced setup completion.
   */
  setup(environment: ServerEnvironment): Promise<void>;

  /**
   * Returns the retained runtime behind the public Delivery facade.
   * @param environment Resolved environment after explicit setup.
   * @returns The one shared Delivery core.
   */
  coreDelivery(environment: ServerEnvironment): CoreDelivery;

  /**
   * Returns whether setup installed a remote Delivery work stream.
   * @param environment Resolved environment after setup.
   * @returns True only for a remote work stream.
   */
  remoteObserved(environment: ServerEnvironment): boolean;

  /**
   * Returns the configured callback for one complete persisted Inbox row.
   *
   * @param environment Resolved environment after setup.
   * @returns The custom callback, when selected.
   */
  shardObserver(environment: ServerEnvironment): ((message: InboxMessage) => void) | undefined;

  /**
   * Waits for admitted environment Delivery work without closing the facility.
   * @param environment Resolved environment.
   * @returns Completion after active shard runs settle.
   */
  whenDeliveryIdle(environment: ServerEnvironment): Promise<void>;

  /**
   * Notifies the single environment Delivery about a newly eligible shard.
   * @param environment Resolved environment.
   * @param shard Physical shared shard.
   */
  notifyDelivery(
    environment: ServerEnvironment,
    shard: import("../delivery/shard-index.js").ShardIndex,
  ): void;

  /**
   * Waits for explicitly started shared setup before a context assembles.
   * @param environment Resolved environment.
   * @returns Shared setup completion or a missing-setup error.
   */
  awaitSetup(environment: ServerEnvironment): Promise<void>;

  /**
   * Records a build before asynchronous model discovery.
   *
   * @param environment Resolved environment.
   * @returns Callback that marks this build settled.
   */
  beginContextBuild(environment: ServerEnvironment): () => void;

  /**
   * Marks the environment unavailable after a required startup failure.
   *
   * @param environment Environment whose required phase failed.
   * @param cause Original provider, monitor, or transport error.
   */
  failStartup(environment: ServerEnvironment, cause: unknown): void;

  /**
   * Waits for the automatic cleanup and reports original and cleanup failures.
   * @param environment Failed environment.
   * @returns Rejection after cleanup settles.
   */
  awaitStartupFailure(environment: ServerEnvironment): Promise<never>;

  /**
   * Retries unfinished required-startup resource cleanup without rethrowing the original failure.
   *
   * @param environment Environment whose required startup failed.
   * @returns Completion after its retained resources close.
   */
  retryStartupCleanup(environment: ServerEnvironment): Promise<void>;

  /**
   * Checks whether a required startup phase already failed.
   * @param environment Resolved environment.
   * @returns Whether automatic fatal cleanup is active.
   */
  hasStartupFailure(environment: ServerEnvironment): boolean;

  /**
   * Records a local rollback error without treating it as a new startup cause.
   * @param environment Failed environment.
   * @param error Local rollback failure.
   */
  recordStartupCleanup(environment: ServerEnvironment, error: unknown): void;

  /**
   * Checks the synchronous startup admission fence.
   * @param environment Resolved environment.
   */
  requireAvailable(environment: ServerEnvironment): void;

  /**
   * Records a constructed context, including an empty one.
   *
   * @param environment Resolved environment.
   * @param context Constructed context.
   */
  addContext(environment: ServerEnvironment, context: BoundedContext): void;

  /**
   * Marks a constructed context ready after integration opens.
   *
   * @param environment Resolved environment.
   * @param context Ready context.
   * @returns Completion after recipient registration and work observer start.
   */
  completeContext(environment: ServerEnvironment, context: BoundedContext): Promise<void>;

  /**
   * Registers a state type and returns a conflicting domain context, if any.
   *
   * @param environment Resolved environment.
   * @param context Context declaring the state.
   * @param typeUrl Full Entity state type URL.
   * @returns A conflicting context, if one exists.
   */
  reserveState(
    environment: ServerEnvironment,
    context: BoundedContext,
    typeUrl: string,
  ): BoundedContext | undefined;

  /**
   * Stops only this context's fresh shared-recipient selection.
   * @param environment Environment registering recipients.
   * @param context Context entering close.
   */
  stopRecipients(environment: ServerEnvironment, context: BoundedContext): void;

  /**
   * Removes a context after its recipients have stopped.
   *
   * @param environment Resolved environment.
   * @param context Closed context.
   */
  removeContext(environment: ServerEnvironment, context: BoundedContext): void;

  /**
   * Returns zero or one domain context names serving a state type.
   *
   * @param environment Resolved environment.
   * @param typeUrl Full Entity state type URL.
   * @returns Matching context names.
   */
  contextsServing(environment: ServerEnvironment, typeUrl: string): readonly string[];

  /**
   * Lists actual open contexts for explicit test cleanup and internal inspection.
   *
   * @param environment Resolved environment.
   * @returns Current context references.
   */
  openContexts(environment: ServerEnvironment): readonly BoundedContext[];

  /**
   * Returns the environment logger.
   *
   * @param environment Resolved server environment.
   * @returns Its configured logger.
   */
  loggerFor(environment: ServerEnvironment): ILogLayer;

  /**
   * Returns whether this Application alone can provide integration messages.
   * @param environment Resolved server environment.
   * @returns True for the default private in-memory transport.
   */
  privateIntegrationTransport(environment: ServerEnvironment): boolean;

  /**
   * Records a warning when a production context uses a volatile registry.
   *
   * @param environment Resolved server environment.
   * @param context Context whose registry is inspected.
   */
  warnVolatileRegistry(environment: ServerEnvironment, context: BoundedContext): void;
}

const environmentSetups = new WeakMap<ServerEnvironment, Promise<void>>();
const privateIntegrationTransports = new WeakSet<ServerEnvironment>();
const environmentInitializers = new WeakMap<ServerEnvironment, () => Promise<void>>();
const startupControls = new WeakMap<
  ServerEnvironment,
  {
    readonly fail: (cause: unknown) => void;
    readonly awaitFailure: () => Promise<never>;
    readonly retryCleanup: () => Promise<void>;
    readonly available: () => void;
    readonly failed: () => boolean;
    readonly recordCleanup: (error: unknown) => void;
  }
>();
const environmentDeliveryCores = new WeakMap<ServerEnvironment, CoreDelivery>();
const environmentCustomObservers = new WeakMap<
  ServerEnvironment,
  (message: InboxMessage) => void
>();
const remoteObservedEnvironments = new WeakSet<ServerEnvironment>();
const environmentLoggers = new WeakMap<ServerEnvironment, ILogLayer>();
const workObserverStarters = new WeakMap<ServerEnvironment, () => Promise<void>>();
const deliveryNotifiers = new WeakMap<
  ServerEnvironment,
  (shard: import("../delivery/shard-index.js").ShardIndex) => void
>();
const deliveryIdlers = new WeakMap<ServerEnvironment, () => Promise<void>>();
const warnedVolatileRegistries = new WeakMap<ServerEnvironment, WeakSet<BoundedContext>>();
const environmentContexts = new WeakMap<ServerEnvironment, EnvironmentContextRegistrations>();

/**
 * Records live domain contexts separately from build-phase reservations.
 */
class EnvironmentContextRegistrations {
  readonly #contexts = new Set<BoundedContext>();

  readonly #completed = new Set<BoundedContext>();

  readonly #states = new Map<string, BoundedContext>();

  readonly #recipients = new Map<string, BoundedContext>();

  #builds = 0;

  #buildsIdle: PromiseWithResolvers<undefined> | undefined;

  /**
   * Finds the registrations attached to one resolved environment.
   *
   * @param environment Resolved environment.
   * @returns Its context registrations.
   */
  static forEnvironment(environment: ServerEnvironment): EnvironmentContextRegistrations {
    const contexts = environmentContexts.get(environment);
    if (contexts === undefined)
      throw new TypeError("Context registration requires an environment.");
    return contexts;
  }

  /**
   * Checks whether a full singleton reset would discard context state.
   *
   * @returns Whether a context or build remains active.
   */
  get active(): boolean {
    return this.#builds > 0 || this.#contexts.size > 0;
  }

  /**
   * Records a build until asynchronous assembly settles.
   *
   * @returns A callback that finishes this build exactly once.
   */
  beginBuild(): () => void {
    if (this.#builds === 0) this.#buildsIdle = Promise.withResolvers<undefined>();
    this.#builds++;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.#builds--;
      if (this.#builds === 0) this.#buildsIdle?.resolve(undefined);
    };
  }

  /**
   * Waits until every admitted build releases its local assembly ticket.
   * @returns Completion when no build remains.
   */
  whenBuildsIdle(): Promise<void> {
    return this.#buildsIdle?.promise ?? Promise.resolve();
  }

  /**
   * Lists constructed contexts, including incomplete registrations.
   * @returns Snapshot of all constructed contexts.
   */
  allContexts(): readonly BoundedContext[] {
    return [...this.#contexts];
  }

  /**
   * Records an open or partly constructed context.
   *
   * @param context Context to track.
   */
  add(context: BoundedContext): void {
    this.#contexts.add(context);
  }

  /**
   * Marks a tracked context ready for public cleanup enumeration.
   *
   * @param context Context whose integration opened successfully.
   */
  complete(context: BoundedContext): void {
    if (!this.#contexts.has(context)) throw new Error("Context completed after cleanup.");
    this.#completed.add(context);
    for (const endpoint of boundedContextAccess.delivery(context).endpoints())
      this.#recipients.set(endpoint.targetTypeUrl, context);
  }

  /**
   * Finds the completed context registered for a delivery target.
   * @param typeUrl Identifies the target message type.
   * @returns The matching context, if one completed registration.
   */
  recipient(typeUrl: string): BoundedContext | undefined {
    return this.#recipients.get(typeUrl);
  }

  /**
   * Registers one state type without overwriting a different context.
   *
   * @param context Context registering the state.
   * @param typeUrl Full wire type URL of the state.
   * @returns The conflicting context, if another context registered it.
   */
  reserve(context: BoundedContext, typeUrl: string): BoundedContext | undefined {
    const prior = this.#states.get(typeUrl);
    if (prior !== undefined) return prior === context ? undefined : prior;
    this.#states.set(typeUrl, context);
    return undefined;
  }

  /**
   * Removes only registrations made by the selected context.
   *
   * @param context Context that completed shutdown.
   */
  remove(context: BoundedContext): void {
    this.#contexts.delete(context);
    this.#completed.delete(context);
    this.stopRecipients(context);
    for (const [typeUrl, registered] of this.#states) {
      if (registered === context) this.#states.delete(typeUrl);
    }
  }

  /**
   * Removes fresh delivery endpoints while retaining state reservations.
   * @param context Context entering close.
   */
  stopRecipients(context: BoundedContext): void {
    for (const [typeUrl, recipient] of this.#recipients)
      if (recipient === context) this.#recipients.delete(typeUrl);
  }

  /**
   * Lists the context currently serving a state type.
   *
   * @param typeUrl Full wire type URL of the state.
   * @returns Zero or one context names.
   */
  serving(typeUrl: string): readonly string[] {
    const context = this.#states.get(typeUrl);
    return context === undefined ? [] : [context.name.value];
  }

  /**
   * Returns completed context references without releasing them.
   *
   * @returns References to integrated open contexts.
   */
  openContexts(): readonly BoundedContext[] {
    return [...this.#completed];
  }
}

/**
 * Provides package-only environment delivery attachment access for server lifecycle owners.
 *
 * @internal
 */
export const serverEnvironmentAccess: ServerEnvironmentAccess = Object.freeze({
  /**
   * Opens shared facilities during Application build.
   */
  setup(environment: ServerEnvironment): Promise<void> {
    const initialize = environmentInitializers.get(environment);
    if (initialize === undefined) throw new TypeError("Expected ServerEnvironment instance.");
    return initialize();
  },

  /**
   * Returns the initialized internal Delivery engine, failing before environment setup completes.
   */
  coreDelivery(environment: ServerEnvironment): CoreDelivery {
    const core = environmentDeliveryCores.get(environment);
    if (core === undefined)
      throw new Error("Build the Application before using environment Delivery.");
    return core;
  },

  /**
   * Returns whether this environment uses remote Delivery ports.
   */
  remoteObserved(environment: ServerEnvironment): boolean {
    return remoteObservedEnvironments.has(environment);
  },

  shardObserver(environment: ServerEnvironment): ((message: InboxMessage) => void) | undefined {
    return environmentCustomObservers.get(environment);
  },

  /**
   * Waits for managed Delivery work to become idle.
   */
  whenDeliveryIdle(environment: ServerEnvironment): Promise<void> {
    return deliveryIdlers.get(environment)?.() ?? Promise.resolve();
  },

  /**
   * Signals that the supplied shard may have Delivery work ready.
   */
  notifyDelivery(
    environment: ServerEnvironment,
    shard: import("../delivery/shard-index.js").ShardIndex,
  ): void {
    deliveryNotifiers.get(environment)?.(shard);
  },

  /**
   * Requires an available environment and waits for its shared setup promise.
   */
  awaitSetup(environment: ServerEnvironment) {
    this.requireAvailable(environment);
    return (
      environmentSetups.get(environment) ??
      Promise.reject(
        new Error("Application setup must finish before activating a Bounded Context."),
      )
    ).then(() => {
      this.requireAvailable(environment);
    });
  },

  /**
   * Starts tracking an in-progress context build in the environment lifecycle registry.
   */
  beginContextBuild(environment: ServerEnvironment): () => void {
    this.requireAvailable(environment);
    return EnvironmentContextRegistrations.forEnvironment(environment).beginBuild();
  },

  /**
   * Starts automatic cleanup after a required startup failure.
   *
   * @param environment Failed environment.
   * @param cause Original required-phase error.
   */
  failStartup(environment: ServerEnvironment, cause: unknown): void {
    startupControls.get(environment)?.fail(cause);
  },

  /**
   * Waits for the environment’s fatal startup failure, rejecting if the environment is unknown.
   */
  awaitStartupFailure(environment: ServerEnvironment): Promise<never> {
    const control = startupControls.get(environment);
    if (control === undefined) return Promise.reject(new Error("Unknown ServerEnvironment."));
    return control.awaitFailure();
  },

  /**
   * Retries unfinished resources after a required startup failure.
   */
  retryStartupCleanup(environment: ServerEnvironment): Promise<void> {
    const control = startupControls.get(environment);
    if (!control?.failed())
      return Promise.reject(new Error("ServerEnvironment has no failed startup cleanup."));
    return control.retryCleanup();
  },

  /**
   * Returns whether a required environment startup phase has failed.
   */
  hasStartupFailure(environment: ServerEnvironment): boolean {
    return startupControls.get(environment)?.failed() ?? false;
  },

  /**
   * Adds an independent partial-context rollback failure to the fatal result.
   *
   * @param environment Failed environment.
   * @param error Local rollback failure.
   */
  recordStartupCleanup(environment: ServerEnvironment, error: unknown): void {
    startupControls.get(environment)?.recordCleanup(error);
  },

  /**
   * Throws when the environment is closing or unavailable after startup failure.
   */
  requireAvailable(environment: ServerEnvironment): void {
    startupControls.get(environment)?.available();
  },
  addContext: (environment: ServerEnvironment, context: BoundedContext) => {
    serverEnvironmentAccess.requireAvailable(environment);
    EnvironmentContextRegistrations.forEnvironment(environment).add(context);
  },
  completeContext: async (environment: ServerEnvironment, context: BoundedContext) => {
    serverEnvironmentAccess.requireAvailable(environment);
    EnvironmentContextRegistrations.forEnvironment(environment).complete(context);
    const endpoints = boundedContextAccess.delivery(context).endpoints();
    if (endpoints.length > 0) await workObserverStarters.get(environment)?.();
    serverEnvironmentAccess.requireAvailable(environment);
    for (const endpoint of endpoints) deliveryNotifiers.get(environment)?.(endpoint.shard);
  },
  reserveState: (environment: ServerEnvironment, context: BoundedContext, typeUrl: string) =>
    EnvironmentContextRegistrations.forEnvironment(environment).reserve(context, typeUrl),
  stopRecipients: (environment: ServerEnvironment, context: BoundedContext) => {
    EnvironmentContextRegistrations.forEnvironment(environment).stopRecipients(context);
  },
  removeContext: (environment: ServerEnvironment, context: BoundedContext) => {
    EnvironmentContextRegistrations.forEnvironment(environment).remove(context);
  },
  contextsServing: (environment: ServerEnvironment, typeUrl: string) =>
    EnvironmentContextRegistrations.forEnvironment(environment).serving(typeUrl),
  openContexts: (environment: ServerEnvironment) =>
    EnvironmentContextRegistrations.forEnvironment(environment).openContexts(),

  /**
   * Returns the logger configured for this server environment.
   */
  loggerFor(environment: ServerEnvironment): ILogLayer {
    return ServerEnvironmentValues.loggerFor(environment);
  },

  /**
   * Distinguishes the default private integration bus from a caller-selected transport.
   */
  privateIntegrationTransport(environment: ServerEnvironment): boolean {
    return privateIntegrationTransports.has(environment);
  },

  /**
   * Emits one production warning when a context uses a non-persistent subscription registry.
   */
  warnVolatileRegistry(environment: ServerEnvironment, context: BoundedContext) {
    if (environment.environment.type !== EnvironmentType.Production) return;
    if (boundedContextAccess.subscriptionRegistry(context).persistent) return;
    const warned = warnedVolatileRegistries.get(environment);
    if (warned === undefined) {
      throw new TypeError("Registry warning requires a ServerEnvironment instance.");
    }
    if (warned.has(context)) return;
    warned.add(context);
    // spine-log-boundary: server.volatile_subscription_registry
    emitServerWarning(
      ServerEnvironmentValues.loggerFor(environment),
      "Stand subscription registry is not persistent.",
      { contextName: context.name.value, operation: "stand.registry", reasonCode: "volatile" },
    );
  },
});

/**
 *
 * @internal Groups private facility-assembly operations for each environment.
 */
const ServerEnvironmentValues = Object.freeze({
  /**
   * Returns the installed environment logger.
   *
   * @param environment Resolved server environment.
   * @returns Its logger.
   */
  loggerFor(environment: ServerEnvironment): ILogLayer {
    const logger = environmentLoggers.get(environment);
    if (logger === undefined) throw new TypeError("ServerEnvironment logger is not available.");
    return logger;
  },

  /**
   * Gets an openable delivery facility when configured.
   *
   * @param delivery Configured delivery facility.
   * @returns Openable delivery or undefined.
   */
  openableDelivery(
    delivery: ServerEnvironmentCloseable | undefined,
  ): ServerEnvironmentDelivery | undefined {
    if (delivery === undefined) return undefined;
    const candidate = delivery as Partial<ServerEnvironmentDelivery>;
    if (typeof candidate.open !== "function") return undefined;
    if (
      typeof candidate.close !== "function" ||
      (typeof candidate[deliveryPortAccess] !== "function" &&
        (!("inbox" in candidate) || !("workRegistry" in candidate)))
    ) {
      throw new TypeError("ServerEnvironmentDelivery requires inbox and workRegistry ports.");
    }
    return candidate as ServerEnvironmentDelivery;
  },

  /**
   * Rejects an ambiguous delivery notice mode supplied by JavaScript callers.
   *
   * @param value Supplies the configured notification selector.
   */
  validateNotifications(value: unknown): void {
    if (value === undefined) return;
    if (typeof value !== "object" || value === null)
      throw new TypeError("Delivery notification kind must be delivery-server or custom.");
    const mode = value as Record<string, unknown>;
    if (mode.kind === "delivery-server") {
      if ("shardObserver" in mode)
        throw new TypeError("shardObserver requires custom delivery notifications.");
      const count = mode.maxConcurrentDeliveries;
      if (count !== undefined && (!Number.isSafeInteger(count) || Number(count) <= 0))
        throw new TypeError("maxConcurrentDeliveries must be a positive safe integer.");
      return;
    }
    const observer = mode.shardObserver;
    if (
      mode.kind === "custom" &&
      typeof observer === "object" &&
      observer !== null &&
      typeof (observer as { onMessage?: unknown }).onMessage === "function" &&
      !("maxConcurrentDeliveries" in mode)
    )
      return;
    throw new TypeError("Delivery notification kind must be delivery-server or custom.");
  },

  /**
   * Rejects competing delivery and application storage configuration.
   *
   * @param settings Supplies the configured facilities.
   * @param delivery Supplies configured delivery fields before facility opening.
   */
  validateDeliveryStorage(
    settings: ServerEnvironmentSettings,
    delivery: Partial<ServerEnvironmentDelivery> | undefined,
  ): void {
    if ("shardObserver" in settings)
      throw new TypeError(
        "Configure a custom observer through DeliveryBuilder.local or application-managed delivery storage.",
      );
    ServerEnvironmentValues.validateNotifications(delivery?.notifications);
    if (
      delivery?.local === true &&
      settings.storageFactory !== undefined &&
      delivery.storageFactory !== settings.storageFactory
    )
      throw new TypeError("Local Delivery and application must use the same storage factory.");
  },

  /**
   * Maps delivery to its environment ports.
   *
   * @param delivery Configured delivery facility.
   * @returns Ports when delivery is openable.
   */
  ports(delivery: ServerEnvironmentCloseable | undefined): EnvironmentDeliveryPorts | undefined {
    const remote = ServerEnvironmentValues.openableDelivery(delivery);
    if (remote === undefined) return undefined;
    const internal = remote[deliveryPortAccess]?.();
    const inbox = internal?.inbox ?? remote.inbox;
    const workRegistry = internal?.workRegistry ?? remote.workRegistry;
    if (inbox === undefined || workRegistry === undefined)
      throw new TypeError("ServerEnvironmentDelivery requires inbox and workRegistry ports.");
    const source = remote.source;
    const notifications = remote.notifications;
    if (remote.local === true && source !== undefined)
      throw new TypeError("Local Delivery cannot provide a remote work source.");
    if (notifications?.kind === "delivery-server" && source === undefined)
      throw new TypeError("Delivery-server notifications require a source.");
    if (notifications?.kind === "custom" && source !== undefined)
      throw new TypeError("A remote work source cannot use a custom observer.");
    return {
      inbox,
      workRegistry,
      ...(internal?.pageSize === undefined ? {} : { pageSize: internal.pageSize }),
      ...(source === undefined ? {} : { source }),
      ...(notifications === undefined ? {} : { notifications }),
      ...(remote.endpoint === undefined ? {} : { endpoint: remote.endpoint }),
      ...(remote.local === undefined ? {} : { local: remote.local }),
    };
  },

  /**
   * Lists facilities closed by the environment.
   *
   * @param options Resolved facilities.
   * @param deliveryCloseGroup Closes the shared Delivery before other facilities.
   * @returns Facilities in shutdown order.
   */
  facilitiesToClose(
    options: RequiredFacilities,
    deliveryCloseGroup: RetryableCloseGroup,
  ): readonly unknown[] {
    return Object.freeze([
      deliveryCloseGroup,
      options.integrationChannelFactory,
      options.storageFactory,
    ]);
  },

  /**
   * Creates a default logger when none was supplied.
   *
   * @param logger Optional application logger.
   * @returns Logger child for this environment.
   */
  logger(logger: ILogLayer | undefined): ILogLayer {
    return (
      logger ??
      new LogLayer({
        transport: new StructuredTransport({
          logger: console,
          level: "warn",
          stringify: true,
          messageField: "message",
          dateField: "timestamp",
          levelField: "severity",
          levelFn: (level) => level.toUpperCase(),
        }),
      })
    ).child();
  },

  /**
   * Resolves configured facilities with local defaults where supported.
   *
   * @param type Selected environment type.
   * @param settings Configured facilities.
   * @returns Complete resolved facilities.
   */
  resolveFacilities(
    type: EnvironmentType,
    settings: ServerEnvironmentSettings,
  ): RequiredFacilities {
    const delivery = settings.delivery as Partial<ServerEnvironmentDelivery> | undefined;
    ServerEnvironmentValues.validateDeliveryStorage(settings, delivery);
    const configuredCapacity = settings.subscriptionQueueCapacity;
    if (
      configuredCapacity !== undefined &&
      (!Number.isSafeInteger(configuredCapacity) || configuredCapacity < 0)
    )
      throw new RangeError(
        "ServerEnvironment subscriptionQueueCapacity must be a nonnegative safe integer.",
      );
    const capacity = configuredCapacity ?? 100;
    if (type === EnvironmentType.Production && settings.typeRegistry === undefined)
      throw new Error("Production ServerEnvironment requires typeRegistry.");
    return {
      subscriptionQueueCapacity: capacity,
      storageFactory:
        settings.storageFactory ??
        (typeof delivery?.open === "function" ? delivery.storageFactory : undefined) ??
        new InMemoryStorageFactory(),
      ai: settings.ai,
      integrationChannelFactory:
        settings.integrationChannelFactory ?? new InMemoryTransportFactory(),
      privateIntegrationTransport: settings.integrationChannelFactory === undefined,
      typeRegistry: settings.typeRegistry ?? spineCoreRegistry,
      delivery: settings.delivery,
      deliveryStrategy: settings.deliveryStrategy,
      logger: ServerEnvironmentValues.logger(settings.logger),
    };
  },
});
