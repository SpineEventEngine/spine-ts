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

import { Time } from "@spine-event-engine/core/time";
import type { HistoryPage, HistoryRead } from "@spine-event-engine/ai";
import { clone, create, type Message, type MessageShape } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  Client as NodeClient,
  type ClientKernel,
  type ClientOperationOptions,
  type CommandAcknowledgement,
  type ClientRequest,
  type Subscription,
  type ObservationHandle,
  type ObservationOptions,
  type PostAndObserveResult,
  type PostAndObserveOptions,
  type Receptor,
  type CreateSubscriptionOptions,
  type PostAndSubscribeOptions,
  type PostAndSubscribeResult,
  type SubscriptionActivationOptions,
} from "@spine-event-engine/client-node";
import { SignalEnvelopes } from "@spine-event-engine/core";
import type { AppQueryResponseFor } from "@spine-event-engine/core";
import type { AppQueryClientResponse } from "@spine-event-engine/client-node";
import {
  ActorContextSchema,
  CommandSchema,
  EventContextSchema,
  EventSchema,
  TenantIdSchema,
  UserIdSchema,
  ZoneIdSchema,
  type TenantId,
  type ZoneId,
  type Command,
  type Event,
  type EventId,
} from "@spine-event-engine/proto";
import type { Query, Topic } from "@spine-event-engine/proto/client";
import {
  BoundedContext,
  Application,
  type ApplicationBuilder,
  EnvironmentType,
  Agent,
  Repository,
  type BoundedContextBuilder,
  type TenantIndex,
  type ConcreteRepositoryEntityType,
  type RepositoryEntityId,
  type RepositoryEntityType,
  type RepositoryStateSchema,
  type RepositoryView,
  Server,
  ServerEnvironment,
  type RunningServer,
} from "@spine-event-engine/server";
import type { StorageFactory } from "@spine-event-engine/storage";
import {
  observeProducedSignals,
  postExternalEvent,
  agentHistoryView,
  readSystemEvents as readStoredSystemEvents,
} from "@spine-event-engine/server/testing";
import type { AgentHistoryEntry } from "@spine-event-engine/proto/agent";

/**
 * Fixed configuration for one runner-neutral BlackBox session.
 */
export interface BlackBoxOptions {
  // prettier-ignore

  /**
   * Fixed tenant for this BlackBox; required only by multitenant contexts.
   */
  readonly tenant?: string | TenantId;

  /**
   * Fixed IANA time zone for every operation in this BlackBox.
   */
  readonly zoneId?: string | ZoneId;

  /**
   * Maximum time an eventual read may wait, as a positive integer. Defaults to 500 milliseconds.
   */
  readonly timeoutMs?: number;

  /**
   * Delay between eventual read attempts, as a positive integer. Defaults to 5 milliseconds.
   */
  readonly intervalMs?: number;

  /**
   * Supplies domain storage for this test Application.
   */
  readonly storageFactory?: StorageFactory;

  /**
   * Supplies a separate tenant directory for this test Application.
   */
  readonly tenantIndex?: TenantIndex;
}

/**
 * Stable error thrown when an eventual read cannot satisfy its predicate.
 */
export class BlackBoxTimeoutError extends Error {
  // prettier-ignore

  /**
   * Creates a timeout error.
   *
   * @param timeoutMs The elapsed wait limit in milliseconds.
   */
  constructor(timeoutMs: number) {
    super(`BlackBox eventually timed out after ${timeoutMs.toString()} milliseconds.`);
    this.name = "BlackBoxTimeoutError";
  }
}

/**
 * Stable error thrown when an operation is attempted after BlackBox close begins.
 */
export class BlackBoxClosedError extends Error {
  // prettier-ignore

  /**
   * Creates a closed error.
   */
  constructor() {
    super("BlackBox is closed.");
    this.name = "BlackBoxClosedError";
  }
}

/**
 * One immutable actor scope within a BlackBox.
 */
export interface BlackBoxScope extends ClientRequest {
  // prettier-ignore

  /**
   * Posts a direct domain event through this actor scope.
   *
   * @param schema The schema of the event message.
   * @param message The event message to post.
   * @returns A promise that resolves after the event is posted.
   * @typeParam Schema The domain schema that determines the accepted message shape.
   */
  postEvent<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void>;

  /**
   * Posts an Event through this scope's external-event intake path.
   *
   * @param schema The schema of the external event message.
   * @param message The external event message.
   * @returns A promise that resolves after external event admission.
   * @typeParam Schema The domain schema that determines the accepted message shape.
   */
  postExternalEvent<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void>;
}

/**
 * Provides lifecycle and signal operations to the scoped test facade.
 */
interface BlackBoxInternal {
  /**
   * Rejects test operations after cleanup begins.
   */
  assertOpen(): void;

  /**
   * Posts a direct domain event with this test actor and occurrence time.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param actor The actor identifier recorded in signal contexts.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after the direct event is posted.
   */
  postEvent<Schema extends GenMessage<Message>>(
    actor: string,
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void>;

  /**
   * Posts an external event through the test context intake path.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param actor The actor identifier recorded in signal contexts.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after external event admission.
   */
  postExternalEvent<Schema extends GenMessage<Message>>(
    actor: string,
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void>;

  /**
   * Registers a cancelable handle for BlackBox cleanup.
   *
   * @typeParam Handle The cancelable handle type retained when tracking it.
   * @param handle The cancelable handle to track.
   * @returns The registered cancelable handle.
   */
  track<
    Handle extends {
      /**
       * Cancels this handle during BlackBox cleanup.
       *
       * @returns Completion after cancellation.
       */
      cancel(): Promise<void>;
    },
  >(
    handle: Handle,
  ): Handle;

  /**
   * Removes a completed handle from cleanup tracking.
   *
   * @param handle The cancelable handle to track.
   */
  onRelease(handle: {
    /**
     * Cancels this handle during BlackBox cleanup.
     *
     * @returns Completion after cancellation.
     */
    cancel(): Promise<void>;
  }): void;
}

/**
 * A runner-neutral public-client test facade over one local bounded context.
 */
export class BlackBox {
  readonly #context: BoundedContext;

  readonly #application: Pick<Application, "close"> | undefined;

  readonly #server: RunningServer;

  readonly #client: ClientKernel;

  readonly #tenant: TenantId | undefined;

  readonly #zoneId: ZoneId;

  readonly #timeoutMs: number;

  readonly #intervalMs: number;

  readonly #waits = new AbortController();

  readonly #subscriptions = new Set<{
    /**
     * Cancels this tracked test subscription.
     */
    cancel(): Promise<void>;
  }>();

  readonly #commands: Command[] = [];

  readonly #events: Event[] = [];

  readonly #observation: { readonly close: () => void };

  #admitting = true;

  #closing: Promise<void> | undefined;

  /**
   * Captures the server, client, test options, and produced-signal observation.
   *
   * @param context The bounded context under test.
   * @param server The started local server.
   * @param client The client connected to that server.
   * @param options The validated tenant, zone, and wait settings.
   * @param observation The optional produced-signal observer.
   * @param application The Application assembled for this test session.
   */
  private constructor(
    context: BoundedContext,
    server: RunningServer,
    client: ClientKernel,
    options: NormalizedBlackBoxOptions,
    observation?: { readonly close: () => void },
    application?: Pick<Application, "close">,
  ) {
    this.#context = context;
    this.#application = application;
    this.#server = server;
    this.#client = client;
    this.#tenant = BlackBoxOptionsValues.cloneTenant(options.tenant);
    this.#zoneId = clone(ZoneIdSchema, options.zoneId);
    this.#timeoutMs = options.timeoutMs;
    this.#intervalMs = options.intervalMs;
    this.#observation =
      observation ??
      observeProducedSignals(context, {
        onCommand: (command) => this.#commands.push(clone(CommandSchema, command)),
        onEvent: (event) => this.#events.push(clone(EventSchema, event)),
      });
    BlackBoxAccess.set(this, {
      assertOpen: () => {
        this.#assertOpen();
      },
      postEvent: (actor, schema, message) => this.#postEvent(actor, schema, message),
      postExternalEvent: (actor, schema, message) =>
        this.#postExternalEvent(actor, schema, message),
      track: (handle) => this.#track(handle),
      onRelease: (handle) => {
        this.#release(handle);
      },
    });
  }

  /**
   * Starts a fresh Application, local endpoint, and public client for a builder.
   *
   * @param builder The Bounded Context builder to exercise.
   * @param options The tenant, zone, and eventual-wait options.
   * @returns A ready BlackBox.
   */
  static async from(
    builder: BoundedContextBuilder,
    options: BlackBoxOptions = {},
  ): Promise<BlackBox> {
    const normalized = BlackBoxOptionsValues.normalize(builder, options);
    const application = await BlackBoxApplication.create(builder, options, normalized.tenant);
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    return BlackBoxLifecycle.open(
      context,
      normalized,
      () => Server.atPort(0).setApplication(application).start(),
      (server) =>
        NodeClient.connectTo(server.baseUrl, {
          ...(normalized.tenant === undefined ? {} : { tenant: normalized.tenant }),
          zoneId: normalized.zoneId,
        }),
      application,
    );
  }

  /**
   * Creates the guest scope.
   *
   * @returns An immutable guest request scope.
   */
  asGuest(): BlackBoxScope {
    this.#assertOpen();
    return new Request(this, this.#client.asGuest(), "guest");
  }

  /**
   * Creates an immutable scope for one actor.
   *
   * @param actor The actor identifier for requests and direct events.
   * @returns An immutable actor request scope.
   */
  onBehalfOf(actor: string): BlackBoxScope {
    this.#assertOpen();
    return new Request(this, this.#client.onBehalfOf(actor), actor);
  }

  /**
   * Returns cloned snapshots of produced Commands in admission order.
   *
   * @returns The Commands produced by this context.
   */
  assertCommands(): readonly Command[] {
    this.#assertOpen();
    return Object.freeze(this.#commands.map((command) => clone(CommandSchema, command)));
  }

  /**
   * Returns cloned snapshots of committed produced Events in admission order.
   *
   * @returns The Events produced by this context.
   */
  assertEvents(): readonly Event[] {
    this.#assertOpen();
    return Object.freeze(this.#events.map((event) => clone(EventSchema, event)));
  }

  /**
   * Reads complete retained Agent history through its opaque full-history cursor.
   *
   * @typeParam EntityType Generated Agent class registered in this Bounded Context.
   * @param target Exact typed Agent repository or its generated class.
   * @param entityId Typed Agent identifier.
   * @param request Positive page size and optional prior cursor.
   * @returns Provider-backed entries newest first, with an older-page cursor when present.
   */
  readAgentHistory<
    EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
  >(
    target: (Repository<EntityType> | EntityType) &
      (EntityType["prototype"] extends Agent<
        RepositoryEntityId<EntityType>,
        RepositoryStateSchema<EntityType>
      >
        ? unknown
        : never),
    entityId: NoInfer<RepositoryEntityId<EntityType>>,
    request: HistoryRead,
  ): Promise<HistoryPage<AgentHistoryEntry>>;

  /**
   * Reads registered Agent history after resolving the typed target.
   *
   * @param target Typed repository or generated Agent class.
   * @param entityId Agent identifier paired with the target.
   * @param request Page size and optional prior cursor.
   * @returns Provider-backed retained entries with an older-page cursor when present.
   */
  readAgentHistory(
    target: RepositoryView | RepositoryEntityType,
    entityId: unknown,
    request: HistoryRead,
  ): Promise<HistoryPage<AgentHistoryEntry>> {
    this.#assertOpen();
    if (typeof target === "function") {
      const repository = this.#context
        .registeredRepositories()
        .find((view) => view.entityType === target);
      if (repository === undefined)
        throw new TypeError(
          "Agent audit target is not registered in this BlackBox Bounded Context.",
        );
      return agentHistoryView(this.#context, repository, entityId, request, this.#tenant);
    }
    return agentHistoryView(this.#context, target, entityId, request, this.#tenant);
  }

  /**
   * Reads original persisted System Event envelopes by exact IDs, in requested order.
   * Missing IDs are omitted; repeated IDs return independent copies.
   *
   * @param ids Exact System Event IDs from retained Agent history.
   * @returns Stored envelopes for this Bounded Context and fixed tenant.
   */
  readSystemEvents(ids: readonly EventId[]): Promise<readonly Event[]> {
    this.#assertOpen();
    return readStoredSystemEvents(this.#context, ids, this.#tenant);
  }

  /**
   * Reads repeatedly until the predicate accepts or the bounded wait expires.
   *
   * @param read The value-producing operation to retry.
   * @param accept The predicate that accepts a produced value.
   * @param options Optional wait limits for this operation.
   * @returns The first accepted value.
   * @typeParam Value The value type carried through reading or delivery.
   */
  async eventually<Value>(
    read: () => Value | Promise<Value>,
    accept: (value: Value) => boolean,
    options: Pick<BlackBoxOptions, "timeoutMs" | "intervalMs"> = {},
  ): Promise<Value> {
    this.#assertOpen();
    const timeoutMs = BlackBoxOptionsValues.positiveInteger(
      options.timeoutMs ?? this.#timeoutMs,
      "timeoutMs",
    );
    const intervalMs = BlackBoxOptionsValues.positiveInteger(
      options.intervalMs ?? this.#intervalMs,
      "intervalMs",
    );
    const deadline = Time.monotonicTime() + timeoutMs;
    for (;;) {
      const value = await read();
      this.#assertOpen();
      if (accept(value)) return value;
      if (Time.monotonicTime() >= deadline) throw new BlackBoxTimeoutError(timeoutMs);
      await BlackBoxClock.wait(
        Math.min(intervalMs, deadline - Time.monotonicTime()),
        this.#waits.signal,
      );
    }
  }

  /**
   * Stops admission, cancels registered subscriptions, and closes the client and server once.
   *
   * @returns A shared promise that resolves after cleanup completes.
   */
  close(): Promise<void> {
    this.#closing ??= this.closeOnce();
    return this.#closing;
  }

  /**
   * Rejects calls once BlackBox cleanup has begun.
   */
  #assertOpen(): void {
    if (!this.#admitting) throw new BlackBoxClosedError();
  }

  /**
   * Posts a direct event with a controlled occurrence timestamp and actor context.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param actor The actor identifier recorded in signal contexts.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after the event bus accepts the direct event.
   */
  async #postEvent<Schema extends GenMessage<Message>>(
    actor: string,
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void> {
    this.#assertOpen();
    await this.#context.eventBus().post(
      SignalEnvelopes.event({
        context: create(EventContextSchema, {
          timestamp: BlackBoxClock.timestamp(),
          origin: { case: "importContext", value: this.#actorContext(actor) },
        }),
        schema,
        message,
      }),
    );
  }

  /**
   * Admits an external event with controlled occurrence time through server intake.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param actor The actor identifier recorded in signal contexts.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after server intake accepts the external event.
   */
  async #postExternalEvent<Schema extends GenMessage<Message>>(
    actor: string,
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void> {
    this.#assertOpen();
    await postExternalEvent(
      this.#context,
      SignalEnvelopes.event({
        context: create(EventContextSchema, {
          timestamp: BlackBoxClock.timestamp(),
          origin: { case: "importContext", value: this.#actorContext(actor) },
        }),
        schema,
        message,
      }),
    );
  }

  /**
   * Registers a cancelable subscription for session cleanup.
   *
   * @typeParam Handle The cancelable handle type retained when tracking it.
   * @param handle The cancelable handle to track.
   * @returns The same handle registered for cleanup.
   */
  #track<
    Handle extends {
      /**
       * Cancels the tracked handle during BlackBox cleanup.
       */
      cancel(): Promise<void>;
    },
  >(handle: Handle): Handle {
    this.#assertOpen();
    this.#subscriptions.add(handle);
    return handle;
  }

  /**
   * Removes a completed subscription from session cleanup.
   *
   * @param handle The cancelable handle to track.
   */
  #release(handle: {
    /**
     * Cancels the test handle when its scope closes.
     */
    cancel(): Promise<void>;
  }): void {
    this.#subscriptions.delete(handle);
  }

  /**
   * Creates a test actor context with cloned tenant and zone and controlled occurrence time.
   *
   * @param actor The actor identifier recorded in signal contexts.
   */
  #actorContext(actor: string) {
    return create(ActorContextSchema, {
      ...(this.#tenant === undefined ? {} : { tenantId: clone(TenantIdSchema, this.#tenant) }),
      actor: create(UserIdSchema, { value: actor }),
      zoneId: clone(ZoneIdSchema, this.#zoneId),
      timestamp: BlackBoxClock.timestamp(),
    });
  }

  /**
   * Stops admission and closes the client, endpoint, then Application.
   *
   * @returns Completion after all cleanup settles, or an aggregate of failures.
   */
  private async closeOnce(): Promise<void> {
    this.#admitting = false;
    this.#waits.abort(new BlackBoxClosedError());
    const failures = BlackBoxFailures.rejected(
      await Promise.allSettled([...this.#subscriptions].map((item) => item.cancel())),
    );
    try {
      await this.#client.close();
    } catch (error) {
      failures.push(error);
    }
    let endpointClosed = false;
    try {
      await this.#server.close();
      endpointClosed = true;
    } catch (error) {
      failures.push(error);
    }
    if (endpointClosed) {
      try {
        await this.#application?.close();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      this.#observation.close();
    } finally {
      this.#commands.length = 0;
      this.#events.length = 0;
    }
    if (failures.length > 0) throw new AggregateError(failures, "BlackBox cleanup failed.");
  }
}

/**
 * Holds internal operations without exposing them through the BlackBox facade.
 */
const BlackBoxAccess = (() => {
  const values = new WeakMap<BlackBox, BlackBoxInternal>();
  return Object.freeze({
    // prettier-ignore

    /**
     * Stores private lifecycle operations for the corresponding BlackBox instance.
     *
     * @param blackBox The BlackBox instance associated with these internals.
     * @param internals The private operations for that instance.
     */
    set(blackBox: BlackBox, internals: BlackBoxInternal): void {
      values.set(blackBox, internals);
    },

    /**
     * Returns private lifecycle operations or rejects an unregistered instance.
     *
     * @param blackBox The BlackBox instance associated with these internals.
     * @returns The private operations registered for this instance.
     */
    get(blackBox: BlackBox): BlackBoxInternal {
      const internals = values.get(blackBox);
      if (internals === undefined) throw new Error("BlackBox internals are unavailable.");
      return internals;
    },
  });
})();

/**
 * Internal operations exposed only through the unexported test-access module.
 */
export interface BlackBoxTestAccess {
  // prettier-ignore

  /**
   * Creates a BlackBox with supplied closeable resources.
   *
   * @param resources The test client, server, and optional subscriptions.
   * @returns A BlackBox configured with the supplied resources.
   */
  create(resources: BlackBoxTestResources): BlackBox;

  /**
   * Returns a generic subscription-like handle for lifecycle regression tests.
   *
   * @param blackBox The BlackBox tracking the handle.
   * @param handle The cancelable async handle to track.
   * @returns The tracked handle.
   */
  track(
    blackBox: BlackBox,
    handle: BlackBoxTestHandle,
  ): AsyncIterable<unknown> & {
    /**
     * Cancels the tracked stream and releases its test handle.
     */
    cancel(): Promise<void>;
  };

  /**
   * Opens a BlackBox through supplied lifecycle seams for startup regression tests.
   *
   * @param resources The test startup and connection operations.
   * @returns A BlackBox created through the supplied operations.
   */
  open(resources: BlackBoxTestStartup): Promise<BlackBox>;
}

/**
 * Provides internal-only lifecycle seams for BlackBox regression tests.
 */
export const BlackBoxTestAccess: BlackBoxTestAccess = Object.freeze({
  // prettier-ignore

  /**
   * Creates a BlackBox with supplied closeable resources.
   *
   * @param resources The test client, server, and optional subscriptions.
   * @returns A BlackBox configured with the supplied resources.
   */
  create(resources: BlackBoxTestResources): BlackBox {
    const blackBox = BlackBoxLifecycle.instantiate(
      {} as BoundedContext,
      resources.server as RunningServer,
      resources.client as ClientKernel,
      BlackBoxOptionsValues.defaults(),
      resources.observation ?? Object.freeze({ close: () => undefined }),
      resources.application as Application | undefined,
    );
    for (const subscription of resources.subscriptions ?? [])
      BlackBoxAccess.get(blackBox).track(subscription);
    return blackBox;
  },

  /**
   * Returns a generic subscription-like handle for lifecycle regression tests.
   *
   * @param blackBox The BlackBox tracking the handle.
   * @param handle The cancelable async handle to track.
   * @returns The tracked handle.
   */
  track(
    blackBox: BlackBox,
    handle: BlackBoxTestHandle,
  ): AsyncIterable<unknown> & {
    /**
     * Cancels the tracked stream and releases its test handle.
     */
    cancel(): Promise<void>;
  } {
    const tracked = new Tracked(handle, () => {
      BlackBoxAccess.get(blackBox).onRelease(tracked);
    });
    return BlackBoxAccess.get(blackBox).track(tracked);
  },

  /**
   * Opens a BlackBox through supplied lifecycle seams for startup regression tests.
   *
   * @param resources The test startup and connection operations.
   * @returns A BlackBox created through the supplied operations.
   */
  open(resources: BlackBoxTestStartup): Promise<BlackBox> {
    return BlackBoxLifecycle.open(
      {} as BoundedContext,
      BlackBoxOptionsValues.defaults(),
      resources.start as () => Promise<RunningServer>,
      resources.connect as unknown as (server: RunningServer) => ClientKernel,
      resources.application as Application | undefined,
    );
  },
});

/**
 * Assembles one test Application and releases failed setup.
 */
const BlackBoxApplication = Object.freeze({
  /**
   * Builds a fresh Application and registers the selected test tenant.
   *
   * @param context The Bounded Context declaration under test.
   * @param options Optional storage and tenant directory.
   * @param tenant The tenant selected by the test session.
   * @returns The assembled Application.
   */
  async create(
    context: BoundedContextBuilder,
    options: BlackBoxOptions,
    tenant: TenantId | undefined,
  ): Promise<Application> {
    const environmentBuilder = ServerEnvironment.newBuilder();
    const storageFactory = options.storageFactory;
    if (storageFactory !== undefined)
      environmentBuilder.under(EnvironmentType.Local, (setting) => {
        setting.use({ storageFactory });
      });
    const environment = environmentBuilder.build();
    const builder = Application.newBuilder().setServerEnvironment(environment).add(context);
    if (options.tenantIndex !== undefined) builder.setTenantIndex(options.tenantIndex);
    const application = await this.build(builder, environment);
    await this.registerTenant(application, tenant);
    return application;
  },

  /**
   * Builds the test Application and releases safe partial setup on failure.
   *
   * @param builder Application assembly for this test.
   * @param environment Facilities to release after successful builder cleanup.
   * @returns The assembled Application.
   */
  async build(builder: ApplicationBuilder, environment: ServerEnvironment): Promise<Application> {
    let application: Application;
    try {
      application = await builder.build();
    } catch (error) {
      const failures: unknown[] = [error];
      let builderClosed = false;
      try {
        await builder.close();
        builderClosed = true;
      } catch (failure) {
        failures.push(failure);
      }
      if (builderClosed) {
        try {
          await environment.close();
        } catch (failure) {
          failures.push(failure);
        }
      }
      if (failures.length > 1)
        throw new AggregateError(failures, "BlackBox Application setup failed.");
      throw error;
    }
    return application;
  },

  /**
   * Registers a selected tenant and closes a failed test Application.
   *
   * @param application Fresh Application that receives the test tenant.
   * @param tenant The selected tenant, if any.
   * @returns Completion after tenant registration or failed Application cleanup.
   */
  async registerTenant(application: Application, tenant: TenantId | undefined): Promise<void> {
    try {
      if (tenant !== undefined) await application.tenantIndex().keep(tenant);
    } catch (error) {
      try {
        await application.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "BlackBox tenant setup failed.");
      }
      throw error;
    }
  },
});

/**
 * Creates BlackBox instances and compensates for failed startup.
 */
const BlackBoxLifecycle = Object.freeze({
  // prettier-ignore

  /**
   * Opens the server and client before constructing a BlackBox.
   *
   * @param context The bounded context used to start the test server.
   * @param options The validated tenant, zone, and wait settings.
   * @param start The operation that starts the test server.
   * @param connect The operation that connects a client to the started server.
   * @param application The test Application to close after its endpoint.
   * @returns The started BlackBox or a startup cleanup failure.
   */
  async open(
    context: BoundedContext,
    options: NormalizedBlackBoxOptions,
    start: () => Promise<RunningServer>,
    connect: (server: RunningServer) => ClientKernel,
    application?: Application,
  ): Promise<BlackBox> {
    let server: RunningServer | undefined;
    let client: ClientKernel | undefined;
    try {
      server = await start();
      client = connect(server);
      return this.instantiate(context, server, client, options, undefined, application);
    } catch (error) {
      const failures: unknown[] = [error];
      let endpointClosed = server === undefined;
      for (const resource of [client, server]) {
        if (resource === undefined) continue;
        try {
          await resource.close();
          if (resource === server) endpointClosed = true;
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      if (endpointClosed && application !== undefined) {
        try { await application.close(); } catch (cleanupError) { failures.push(cleanupError); }
      }
      if (failures.length === 1) throw error;
      throw new AggregateError(failures, "BlackBox startup cleanup failed.");
    }
  },

  /**
   * Creates a BlackBox through its deliberately private constructor.
   *
   * @param context The bounded context under test.
   * @param server The started local server.
   * @param client The client connected to that server.
   * @param options The validated tenant, zone, and wait settings.
   * @param observation The optional produced-signal observer.
   * @param application The Application assembled for this test session.
   * @returns A BlackBox containing the supplied resources.
   */
  instantiate(
    context: BoundedContext,
    server: RunningServer,
    client: ClientKernel,
    options: NormalizedBlackBoxOptions,
    observation?: { readonly close: () => void },
    application?: Application,
  ): BlackBox {
    const Constructor = BlackBox as unknown as new (
      context: BoundedContext,
      server: RunningServer,
      client: ClientKernel,
      options: NormalizedBlackBoxOptions,
      observation?: { readonly close: () => void },
      application?: Application,
    ) => BlackBox;
    return new Constructor(context, server, client, options, observation, application);
  },
});

/**
 * Internal resources accepted by the BlackBox lifecycle test seam.
 */
export interface BlackBoxTestResources {
  // prettier-ignore

  /**
   * Closes the test client.
   */
  readonly client: {
    /**
     * Closes the test client.
     */
    close(): Promise<void>;
  };

  /**
   * Closes the test server.
   */
  readonly server: {
    /**
     * Closes the test server.
     */
    close(): Promise<void>;
  };

  /**
   * Closes the test Application after its endpoint.
   */
  readonly application?: {
    /**
     * Closes the test Application.
     */
    close(): Promise<void>;
  };

  /**
   * Lists subscriptions to close with the BlackBox.
   */
  readonly subscriptions?: readonly {
    /**
     * Cancels a test subscription during cleanup.
     */
    cancel(): Promise<void>;
  }[];

  /**
   * Stops produced-signal observation during BlackBox cleanup.
   */
  readonly observation?: {
    /**
     * Stops produced-signal observation.
     */
    close(): void;
  };
}

/**
 * Internal async handle accepted by the BlackBox lifecycle test seam.
 */
export type BlackBoxTestHandle = {
  // prettier-ignore

  /**
   * Cancels the tracked handle.
   *
   * @returns A promise that resolves after cancellation completes.
   */
  cancel(): Promise<void>;
} & AsyncIterable<unknown>;

/**
 * Internal startup operations accepted by the BlackBox lifecycle test seam.
 */
export interface BlackBoxTestStartup {
  // prettier-ignore

  /**
   * Starts the test server.
   *
   * @returns A closeable test server.
   */
  readonly start: () => Promise<{
    /**
     * Closes the started test server.
     */
    close(): Promise<void>;
  }>;

  /**
   * Connects the test client to the started server.
   *
   * @param server The server returned by start.
   * @returns A closeable test client.
   */
  readonly connect: (server: {
    /**
     * Closes the started server.
     */
    close(): Promise<void>;
  }) => {
    /**
     * Closes the connected test client.
     */
    close(): Promise<void>;
  };

  /**
   * Closes the test Application after failed startup cleanup.
   */
  readonly application?: {
    /**
     * Closes the test Application.
     */
    close(): Promise<void>;
  };
}

/**
 * Keeps an actor and fixed tenant and zone settings for fresh request contexts.
 */
class Request implements BlackBoxScope {
  readonly #internals: BlackBoxInternal;

  readonly #request: ClientRequest;

  readonly #actor: string;

  /**
   * Captures the selected actor and immutable request settings.
   *
   * @param blackBox The BlackBox instance associated with these internals.
   * @param request The scoped client request used for public operations.
   * @param actor The actor identifier recorded in signal contexts.
   */
  constructor(blackBox: BlackBox, request: ClientRequest, actor: string) {
    this.#internals = BlackBoxAccess.get(blackBox);
    this.#request = request;
    this.#actor = actor;
  }

  /**
   * Posts a command with a fresh actor context and validates the acknowledged command ID.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @param options The optional signal that cancels the command request.
   * @returns The acknowledged application outcome.
   */
  post<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options: ClientOperationOptions = {},
  ): Promise<CommandAcknowledgement> {
    this.#internals.assertOpen();
    return this.#request.post(schema, message, options);
  }

  /**
   * Posts a Command after selected Event streams are ready and tracks an accepted stream.
   * @typeParam Schema The Command schema.
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param options The selected Events, rejections, and timing.
   * @returns Admission and a tracked continuing stream when accepted.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options: PostAndSubscribeOptions,
  ): Promise<PostAndSubscribeResult>;

  /**
   * Observes all callbacks before posting a Command and tracks their shared handle.
   *
   * @typeParam Schema The Command schema.
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param receptors The Event and state callbacks.
   * @param options The cancellation and timing settings.
   * @returns Admission and the tracked observation on acceptance.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    receptors: readonly Receptor[],
    options?: PostAndObserveOptions,
  ): Promise<PostAndObserveResult>;

  /**
   * Sends the requested targets to the actor's client and tracks the accepted handle.
   *
   * @typeParam Schema The Command schema.
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param targets The callbacks or selected Event types.
   * @param settings Options for callback observation.
   * @returns The posting acknowledgement and any continuing observation.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    targets: readonly Receptor[] | PostAndSubscribeOptions,
    settings: PostAndObserveOptions = {},
  ): Promise<PostAndObserveResult | PostAndSubscribeResult> {
    this.#internals.assertOpen();
    if (Array.isArray(targets)) {
      const watches = this.#trackedTimeout<ObservationHandle>(
        settings.onFirstUpdateTimeout,
        (handle) => this.#trackObservation(handle),
      );
      const options = watches.notify
        ? { ...settings, onFirstUpdateTimeout: watches.notify }
        : settings;
      return this.#postTracked(
        this.#request.postAndSubscribe(schema, message, targets, options),
        watches,
      );
    }
    const options = targets as PostAndSubscribeOptions;
    const timeout = this.#trackedTimeout(options.onFirstUpdateTimeout, (handle) =>
      this.#trackSubscription(handle),
    );
    const forwarded = timeout.notify
      ? { ...options, onFirstUpdateTimeout: timeout.notify }
      : options;
    return this.#postTracked(this.#request.postAndSubscribe(schema, message, forwarded), timeout);
  }

  /**
   * Removes pending tracking on failure and exposes a stable handle after acceptance.
   *
   * @typeParam Handle The subscription or callback observation returned by the client.
   * @param posting The pending client operation.
   * @param timeout Tracking shared with the first-update callback.
   * @returns The refused acknowledgement or a tracked accepted handle.
   */
  async #postTracked<Handle extends ObservationHandle>(
    posting: Promise<PostAndSubscribeResult<Handle>>,
    timeout: {
      /**
       * Registers a handle with the current test.
       *
       * @param handle The underlying client handle.
       * @returns The tracked handle exposed to test code.
       */
      track(handle: Handle): Handle;

      /**
       * Cancels any handle already passed to the timeout callback.
       *
       * @returns Completion of cleanup.
       */
      release(): Promise<void>;
    },
  ) {
    try {
      const result = await posting;
      if (result.kind === "refused") {
        await timeout.release().catch(() => undefined);
        return result;
      }
      return { ...result, subscription: timeout.track(result.subscription) };
    } catch (error) {
      await timeout.release().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Posts a domain Event through the BlackBox context for this actor.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after the direct event is posted.
   */
  postEvent<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void> {
    return this.#internals.postEvent(this.#actor, schema, message);
  }

  /**
   * Posts an external domain Event through the BlackBox context for this actor.
   *
   * @typeParam Schema The domain schema that determines the accepted message shape.
   * @param schema The domain message schema used to encode the payload.
   * @param message The domain payload to post.
   * @returns Completion after external event admission.
   */
  postExternalEvent<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): Promise<void> {
    return this.#internals.postExternalEvent(this.#actor, schema, message);
  }

  /**
   * Reads through the scoped client after confirming the BlackBox remains open.
   *
   * @param query The query message or builder to read.
   * @param options The cancellation settings for this read.
   * @returns The query response from the scoped client.
   */
  send(
    query:
      | Query
      | {
          /**
           * Builds the query forwarded to the scoped client.
           *
           * @returns The query to read.
           */
          build(): Query;
        },
    options?: ClientOperationOptions,
  ) {
    this.#internals.assertOpen();
    return this.#request.send(query, options);
  }

  /**
   * Executes a paired generated App Query through this actor's client scope.
   *
   * @typeParam Q Generated application request with a paired result.
   * @param query Generated domain request.
   * @param options Optional cancellation signal.
   * @returns Wire status with zero or one decoded results.
   */
  query<Q extends Message>(
    query: Q & (AppQueryResponseFor<Q> extends never ? never : unknown),
    options?: ClientOperationOptions,
  ): Promise<AppQueryClientResponse<Q>> {
    this.#internals.assertOpen();
    return this.#request.query(query, options);
  }

  /**
   * Validates the subscription kind and creates an inactive, client-managed topic stream.
   *
   * @param topic The requested topic with its target.
   * @param options The subscription kind, recovery query, and optional cancellation signal.
   * @returns The inactive tracked subscription.
   */
  async createSubscription(topic: Topic, options: CreateSubscriptionOptions): Promise<Subscription>;

  /**
   * Creates an inactive logical Event group from generated schemas.
   * @param schemas The selected Event and rejection schemas.
   * @param options The Event group settings.
   * @returns The tracked logical subscription.
   */
  async createSubscription(
    schemas: readonly GenMessage<Message>[],
    options: Extract<CreateSubscriptionOptions, { readonly kind: "event" }>,
  ): Promise<Subscription>;

  /**
   * Registers one inactive observation with decoded Event and Entity state callbacks.
   *
   * @param receptors The callbacks for matching targets.
   * @param options The cancellation and activation options.
   * @returns The tracked observation.
   */
  async createSubscription(
    receptors: readonly Receptor[],
    options?: ObservationOptions,
  ): Promise<ObservationHandle>;

  /**
   * Creates and tracks a topic or schema-list subscription.
   * @param topicOrSchemas The topic or selected Event schemas.
   * @param options The subscription settings.
   * @returns The tracked inactive subscription.
   */
  async createSubscription(
    topicOrSchemas: Topic | readonly GenMessage<Message>[] | readonly Receptor[],
    options?: CreateSubscriptionOptions | ObservationOptions,
  ): Promise<ObservationHandle | Subscription> {
    this.#internals.assertOpen();
    if (options === undefined || !("kind" in options)) {
      const timeout = this.#trackedTimeout<ObservationHandle>(
        options?.onFirstUpdateTimeout,
        (handle) => this.#trackObservation(handle),
      );
      const forwarded = timeout.notify
        ? { ...options, onFirstUpdateTimeout: timeout.notify }
        : options;
      return timeout.track(
        await this.#request.createSubscription(topicOrSchemas as readonly Receptor[], forwarded),
      );
    }
    const timeout = this.#trackedTimeout(options.onFirstUpdateTimeout, (handle) =>
      this.#trackSubscription(handle),
    );
    const forwarded =
      timeout.notify === undefined ? options : { ...options, onFirstUpdateTimeout: timeout.notify };
    const subscription = Array.isArray(topicOrSchemas)
      ? await this.#request.createSubscription(
          topicOrSchemas,
          forwarded as Extract<CreateSubscriptionOptions, { readonly kind: "event" }>,
        )
      : await this.#request.createSubscription(topicOrSchemas as Topic, forwarded);
    return timeout.track(subscription);
  }

  /**
   * Routes first-update notices through the same tracked handle returned to callers.
   * @typeParam Handle The shared subscription or observation handle.
   * @param callback Optional application notice callback.
   * @param wrap Registers the handle for cleanup.
   * @returns Stable tracking and callback functions for one logical stream.
   */
  #trackedTimeout<Handle extends ObservationHandle>(
    callback: ((subscription: Handle) => void | Promise<void>) | undefined,
    wrap: (subscription: Handle) => Handle,
  ) {
    let tracked: Handle | undefined;
    const track = (subscription: Handle): Handle => {
      tracked ??= wrap(subscription);
      return tracked;
    };
    return {
      track,
      notify:
        callback === undefined
          ? undefined
          : (subscription: Handle) => callback(track(subscription)),
      release: async () => {
        await tracked?.cancel();
      },
    };
  }

  /**
   * Observes cancellation and lifecycle completion for a callback-only observation.
   *
   * @param handle The active or pending observation.
   * @returns The observation registered with this BlackBox.
   */
  #trackObservation(handle: ObservationHandle): ObservationHandle {
    const tracked = new TrackedObservation(handle, () => {
      this.#internals.onRelease(tracked);
    });
    return this.#internals.track(tracked);
  }

  /**
   * Registers a public subscription for BlackBox cleanup.
   * @param subscription The public handle.
   * @returns The tracked handle.
   */
  #trackSubscription(subscription: Subscription): Subscription {
    const tracked = new TrackedSubscription(subscription, () => {
      this.#internals.onRelease(tracked);
    });
    return this.#internals.track(tracked);
  }
}

/**
 * Tracks stream completion and cancellation for BlackBox cleanup.
 */
class TrackedObservation implements ObservationHandle {
  readonly #handle: ObservationHandle;

  readonly #onRelease: () => void;

  #released = false;

  #cancellation: Promise<void> | undefined;

  /**
   * Wraps a subscription and registers its release callback.
   *
   * @param handle The cancelable handle to track.
   * @param onRelease The callback removing a completed handle from cleanup tracking.
   */
  constructor(handle: ObservationHandle, onRelease: () => void) {
    this.#handle = handle;
    this.#onRelease = onRelease;
  }

  /**
   * Wraps lifecycle notices so terminal iteration releases cleanup tracking.
   *
   * @returns An iterable of lifecycle notices for this subscription.
   */
  get lifecycle(): AsyncIterable<import("@spine-event-engine/client-node").SubscriptionLifecycle> {
    return this.trackStream(this.#handle.lifecycle);
  }

  /**
   * Sends activation to the underlying subscription.
   *
   * @param options The optional signal that cancels activation.
   * @returns Completion after remote activation.
   */
  activate(options?: SubscriptionActivationOptions): Promise<void> {
    return this.#handle.activate(options);
  }

  /**
   * Cancels the underlying subscription once and releases cleanup tracking.
   *
   * @returns Completion after remote cleanup.
   */
  async cancel(): Promise<void> {
    try {
      this.#cancellation ??= this.#handle.cancel();
      await this.#cancellation;
      this.release();
    } catch (error) {
      this.#cancellation = undefined;
      throw error;
    }
  }

  /**
   * Removes cleanup tracking when iteration ends, fails, or returns early.
   *
   * @typeParam Value The update or lifecycle value yielded by the tracked stream.
   * @param source The subscription stream whose terminal iteration releases tracking.
   * @returns An iterable that releases tracking on terminal iteration.
   */
  protected trackStream<Value>(source: AsyncIterable<Value>): AsyncIterable<Value> {
    return { [Symbol.asyncIterator]: () => this.trackIterator(source[Symbol.asyncIterator]()) };
  }

  /**
   * Removes the handle when its iterator completes and cancels early iteration.
   *
   * @typeParam Value The yielded update or lifecycle notice.
   * @param iterator The iterator started by the caller.
   * @returns The iterator with test cleanup attached.
   */
  private trackIterator<Value>(iterator: AsyncIterator<Value>): AsyncIterator<Value> {
    return {
      next: async () => {
        try {
          const result = await iterator.next();
          if (result.done) this.release();
          return result;
        } catch (error) {
          this.release();
          throw error;
        }
      },
      return: async (value) => {
        try {
          await this.cancel();
          return (await iterator.return?.(value)) ?? { done: true, value: undefined };
        } finally {
          this.release();
        }
      },
      throw: async (error) => {
        try {
          await this.cancel();
          if (!iterator.throw) throw error;
          return await iterator.throw(error);
        } finally {
          this.release();
        }
      },
    };
  }

  /**
   * Executes the release callback at most once.
   */
  private release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#onRelease();
  }
}

/**
 * Adds the raw update iterator to the common tracked observation.
 */
class TrackedSubscription extends TrackedObservation implements Subscription {
  readonly #subscription: Subscription;

  /**
   * Wraps a raw client subscription.
   *
   * @param handle The raw handle returned by the client.
   * @param onRelease Removes a terminal handle from the BlackBox.
   */
  constructor(handle: Subscription, onRelease: () => void) {
    super(handle, onRelease);
    this.#subscription = handle;
  }

  /**
   * Wraps live updates so terminal iteration releases cleanup tracking.
   *
   * @returns An iterable of live updates and authoritative recovery values.
   */
  get updates(): AsyncIterable<import("@spine-event-engine/client-node").SubscriptionDelivery> {
    return this.trackStream(this.#subscription.updates);
  }
}

/**
 * Wraps a cancelable test handle and tracks its completion.
 *
 * @typeParam Handle The cancelable handle type retained when tracking it.
 */
class Tracked<
  Handle extends {
    /**
     * Cancels the wrapped test handle during cleanup.
     *
     * @returns Completion after cancellation.
     */
    cancel(): Promise<void>;
  },
> {
  readonly #handle: Handle;

  readonly #onRelease: () => void;

  #cancellation: Promise<void> | undefined;

  /**
   * Captures the handle and callback that removes it from cleanup tracking.
   *
   * @param handle The cancelable handle to track.
   * @param onRelease The callback removing a completed handle from cleanup tracking.
   */
  constructor(handle: Handle, onRelease: () => void) {
    this.#handle = handle;
    this.#onRelease = onRelease;
  }

  /**
   * Activates a subscription-like test handle or rejects an unsupported handle.
   *
   * @param arguments_ The arguments forwarded to the wrapped activation.
   * @returns Completion after remote activation.
   */
  async activate(...arguments_: []): Promise<void> {
    const subscription = this.#handle as Handle & { activate?: () => Promise<void> };
    if (subscription.activate === undefined) {
      throw new TypeError("Tracked handle does not support activation.");
    }
    await subscription.activate(...arguments_);
  }

  /**
   * Removes a tracked handle when iteration ends or fails.
   *
   * @returns An iterator that releases tracking when it terminates.
   */
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    const iterator = (this.#handle as Handle & AsyncIterable<unknown>)[Symbol.asyncIterator]();
    return {
      next: async (...arguments_) => {
        try {
          const result = await iterator.next(...arguments_);
          if (result.done) this.#onRelease();
          return result;
        } catch (error) {
          this.#onRelease();
          throw error;
        }
      },
      return: async (value) => {
        try {
          await this.cancel();
          const returned: unknown = await iterator.return?.(value);
          if (returned !== undefined) return returned as IteratorResult<unknown>;
          return { done: true, value: undefined };
        } finally {
          this.#onRelease();
        }
      },
      throw: async (error) => {
        try {
          await this.cancel();
          if (iterator.throw === undefined) throw error;
          return await iterator.throw(error);
        } finally {
          this.#onRelease();
        }
      },
    };
  }

  /**
   * Cancels the wrapped handle once and releases it even after failure.
   *
   * @returns Completion after remote cleanup.
   */
  async cancel(): Promise<void> {
    try {
      this.#cancellation ??= this.#handle.cancel();
      await this.#cancellation;
    } finally {
      this.#onRelease();
    }
  }
}

/**
 * Holds validated tenant, zone, timeout, and polling settings for a BlackBox.
 */
interface NormalizedBlackBoxOptions {
  readonly tenant: TenantId | undefined;
  readonly zoneId: ZoneId;
  readonly timeoutMs: number;
  readonly intervalMs: number;
}

/**
 * Normalizes BlackBox configuration and validates its tenant and timing rules.
 */
const BlackBoxOptionsValues = Object.freeze({
  // prettier-ignore

  /**
   * Normalizes options for one context.
   *
   * @param context The bounded context whose tenant mode is validated.
   * @param options The requested tenant and wait settings.
   * @returns Validated immutable test settings.
   */
  normalize(
    context: BoundedContext | BoundedContextBuilder,
    options: BlackBoxOptions,
  ): NormalizedBlackBoxOptions {
    const multi =
      context instanceof BoundedContext ? context.isMultitenant : context.isMultitenant();
    const selectedTenant = this.tenant(options.tenant);
    if (multi && selectedTenant === undefined)
      throw new TypeError("BlackBox multitenant context requires a tenant.");
    if (!multi && selectedTenant !== undefined)
      throw new TypeError("BlackBox single-tenant context rejects a tenant.");
    return Object.freeze({
      tenant: selectedTenant,
      zoneId: this.zoneId(options.zoneId),
      timeoutMs: this.positiveInteger(options.timeoutMs ?? 500, "timeoutMs"),
      intervalMs: this.positiveInteger(options.intervalMs ?? 5, "intervalMs"),
    });
  },

  /**
   * Returns a separate tenant message when a tenant was selected.
   *
   * @param value The optional tenant message to clone.
   * @returns A clone of the tenant or undefined.
   */
  cloneTenant(value: TenantId | undefined): TenantId | undefined {
    return value === undefined ? undefined : clone(TenantIdSchema, value);
  },

  /**
   * Creates default normalized options for internal test seams.
   *
   * @returns Immutable tenant, zone, and wait defaults for test seams.
   */
  defaults(): NormalizedBlackBoxOptions {
    return Object.freeze({
      tenant: undefined,
      zoneId: this.zoneId(undefined),
      timeoutMs: 500,
      intervalMs: 5,
    });
  },

  /**
   * Converts a tenant option to its message form.
   *
   * @param value The optional tenant string or identifier to validate and clone.
   * @returns A cloned tenant identifier or undefined.
   */
  tenant(value: string | TenantId | undefined): TenantId | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      if (value.kind.case !== "value" || value.kind.value.length === 0)
        throw new TypeError("BlackBox tenant must not be empty.");
      return clone(TenantIdSchema, value);
    }
    if (value.length === 0) throw new TypeError("BlackBox tenant must not be empty.");
    return create(TenantIdSchema, { kind: { case: "value", value } });
  },

  /**
   * Converts a zone option to its message form.
   *
   * @param value The optional zone string or identifier; omitted values use current Time.
   * @returns A cloned zone identifier.
   */
  zoneId(value: string | ZoneId | undefined): ZoneId {
    if (typeof value !== "string" && value !== undefined) {
      if (value.value.length === 0) throw new TypeError("BlackBox zoneId must not be empty.");
      return clone(ZoneIdSchema, value);
    }
    const zone = value ?? Time.currentTimeZone();
    if (zone.length === 0) throw new TypeError("BlackBox zoneId must not be empty.");
    return create(ZoneIdSchema, { value: zone });
  },

  /**
   * Validates a positive whole-number duration.
   *
   * @param value The configured wait duration in milliseconds.
   * @param name The duration option named in validation errors.
   * @returns The validated positive integer.
   */
  positiveInteger(value: number, name: "timeoutMs" | "intervalMs"): number {
    if (!Number.isInteger(value) || value <= 0)
      throw new TypeError(`BlackBox ${name} must be a positive integer.`);
    return value;
  },
});

/**
 * Supplies time values and cancellable delays for BlackBox operations.
 */
const BlackBoxClock = Object.freeze({
  // prettier-ignore

  /**
   * Returns the configured occurrence Time for posted events and actor contexts.
   *
   * @returns The current controlled Protobuf timestamp.
   */
  timestamp() {
    return Time.currentTime();
  },

  /**
   * Waits for a delay or rejects when the supplied signal aborts.
   *
   * @param milliseconds The timer delay in milliseconds.
   * @param signal The abort signal for this operation.
   * @returns Completion when the timer expires unless aborted.
   */
  wait(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, milliseconds);
      signal.addEventListener("abort", abort, { once: true });
    });
  },
});

/**
 * Collects rejected results while preserving their settlement order.
 */
const BlackBoxFailures = Object.freeze({
  // prettier-ignore

  /**
   * Returns reasons from rejected promises.
   *
   * @param results The settled cleanup operation results.
   * @returns Failure reasons in their settled result order.
   */
  rejected(results: readonly PromiseSettledResult<unknown>[]): unknown[] {
    const failures: unknown[] = [];
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    return failures;
  },
});
