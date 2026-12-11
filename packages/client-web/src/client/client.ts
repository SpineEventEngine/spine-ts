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

import {
  clone,
  create,
  fromBinary,
  toBinary,
  type Message,
  type MessageShape,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import {
  Code,
  ConnectError,
  createClient,
  type Interceptor,
  type Transport,
} from "@connectrpc/connect";
import { createConnectTransport, createGrpcWebTransport } from "@connectrpc/connect-web";
import { SignalEnvelopes, AnyPacker, Time, TypeUrls, KnownTypes } from "@spine-event-engine/core";
import type { AppQueryResponseFor } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  CommandContextSchema,
  CommandIdSchema,
  ErrorSchema,
  FieldPathSchema,
  OriginSchema,
  TenantIdSchema,
  UserIdSchema,
  ZoneIdSchema,
  type ActorContext,
  type Status,
  type TenantId,
  type ZoneId,
} from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  CompositeFilterSchema,
  Filter_Operator,
  FilterSchema,
  TargetFiltersSchema,
  TopicIdSchema,
  CommandService,
  QuerySchema,
  QueryResponseSchema,
  AppQuerySchema,
  QueryIdSchema,
  type AppQueryResponse,
  QueryService,
  SubscriptionService,
  SubscriptionValidationError,
  SubscriptionUpdateSchema,
  TargetSchema,
  TopicSchema,
  type Query,
  type QueryResponse,
  type Subscription as WireSubscription,
  type SubscriptionUpdate,
  type Topic,
} from "@spine-event-engine/proto/client";
import {
  EventReceptor,
  ReceptorWire,
  StateReceptor,
  type Receptor,
  type ReceptorRoute,
} from "./receptors.js";

/**
 * The server's admission acknowledgement for a posted Command.
 * Acceptance does not establish successful handler processing.
 */
export type CommandAcknowledgement =
  | AcceptedCommandAcknowledgement
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies a command that produced an application error.
       */
      readonly kind: "error";

      /**
       * Carries the application error message.
       */
      readonly error: Message;
    }>
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies a command rejected by application rules.
       */
      readonly kind: "rejection";

      /**
       * Carries the rejection message.
       */
      readonly rejection: Message;
    }>;

/**
 * Identifies a Command accepted for processing.
 */
interface AcceptedCommandAcknowledgement {
  // prettier-ignore

  /**
   * Marks successful admission.
   */
  readonly kind: "ok";
}

/**
 * Selects Event and rejection types before posting one Command.
 */
export interface PostAndSubscribeOptions extends ClientOperationOptions {
  // prettier-ignore

  /**
   * Event schemas that may be produced by the Command.
   */
  readonly events?: readonly GenMessage<Message>[];

  /**
   * Rejection Event schemas that may be produced by the Command.
   */
  readonly rejections?: readonly GenMessage<Message>[];

  /**
   * Limits all initial subscriptions through their readiness acknowledgements.
   */
  readonly activationTimeoutMs?: number;

  /**
   * Notifies once if no selected Event arrives after posting starts.
   */
  readonly firstUpdateTimeoutMs?: number;

  /**
   * Notifies the application about the active logical subscription on first-update timeout.
   *
   * @param subscription The active handle, which may be cancelled explicitly.
   * @returns Completion after the application observes the notice.
   */
  readonly onFirstUpdateTimeout?: (subscription: Subscription) => void | Promise<void>;
}

/**
 * Reports Command admission separately from continuing Event observation.
 *
 * @typeParam Handle The subscription control exposed on acceptance.
 */
export type PostAndSubscribeResult<Handle extends ObservationHandle = Subscription> =
  | Readonly<{
      /**
       * Identifies a Command accepted for processing.
       */
      readonly kind: "accepted";

      /**
       * Carries the successful admission acknowledgement.
       */
      readonly acknowledgement: AcceptedCommandAcknowledgement;

      /**
       * Carries continuing selected Event deliveries for explicit cancellation.
       */
      readonly subscription: Handle;
    }>
  | Readonly<{
      /**
       * Identifies a Command refused before handler processing.
       */
      readonly kind: "refused";

      /**
       * Carries the error or rejection returned on admission.
       */
      readonly acknowledgement: Exclude<CommandAcknowledgement, AcceptedCommandAcknowledgement>;
    }>;

/**
 * Controls a callback subscription without exposing a raw update stream.
 */
export type ObservationHandle = Pick<Subscription, "activate" | "cancel" | "lifecycle">;

/**
 * Reports Command admission with a continuing callback handle on acceptance.
 */
export type PostAndObserveResult = PostAndSubscribeResult<ObservationHandle>;

/**
 * Shared error callbacks for decoded Event and Entity state observation.
 */
export interface ObservationErrorOptions {
  /**
   * Accepts one terminal subscription stream failure.
   *
   * @param error The terminal stream error.
   * @returns Completion after the application observes the error.
   */
  readonly onStreamingError?: (error: Error) => void | Promise<void>;

  /**
   * Accepts a decoded callback failure while delivery continues.
   *
   * @param error The failed callback error.
   * @returns Completion after the application observes the error.
   */
  readonly onConsumingError?: (error: Error) => void | Promise<void>;
}

/**
 * Configures an inactive decoded callback subscription.
 */
export interface ObservationOptions extends ClientOperationOptions, ObservationErrorOptions {
  /**
   * Notifies if no matching update arrives after activation.
   */
  readonly firstUpdateTimeoutMs?: number;

  /**
   * Accepts the active callback handle when the first update is overdue.
   *
   * @param subscription The active callback handle.
   * @returns Completion after the application observes the notice.
   */
  readonly onFirstUpdateTimeout?: (subscription: ObservationHandle) => void | Promise<void>;
}

/**
 * Options for Command posting with decoded callback targets.
 */
export interface PostAndObserveOptions extends ObservationOptions {
  /**
   * Limits initial activation through the readiness acknowledgement.
   */
  readonly activationTimeoutMs?: number;
}

/**
 * Options shared by client operations.
 */
export interface ClientOperationOptions {
  // prettier-ignore

  /**
   * Cancels the operation when aborted.
   */
  readonly abortOn?: AbortSignal;
}

/**
 * Options for the first remote activation attempt.
 */
export interface SubscriptionActivationOptions extends ClientOperationOptions {
  // prettier-ignore

  /**
   * Limits Subscribe, readiness acknowledgment, and setup retries in milliseconds.
   */
  readonly activationTimeoutMs?: number;
}

/**
 * Immutable context selected when a client is created.
 */
export interface ClientOptions {
  // prettier-ignore

  /**
   * Selects the tenant for all client requests.
   */
  readonly tenant?: string | TenantId;

  /**
   * Selects the time zone for all client requests.
   */
  readonly zoneId?: string | ZoneId;

  /**
   * Sets runtime behavior for created subscriptions.
   */
  readonly subscriptions?: SubscriptionRuntimeOptions;

  /**
   * Updates application credentials before one reconnect attempt.
   *
   * @param signal Cancels the refresh when the reconnect attempt ends.
   * @returns Completes after the application refresh ends.
   */
  readonly onReauthenticateBeforeReconnect?: (signal: AbortSignal) => Promise<void>;
}

/**
 * Optional update bounds, lifecycle queue, retry policy, and scheduling for subscription recovery.
 */
export interface SubscriptionRuntimeOptions {
  // prettier-ignore

  /**
   * Limits queued updates by count when configured. Without this option,
   * updates can queue without a count limit. Overflow ends the subscription.
   */
  readonly updateBufferCapacity?: number;

  /**
   * Limits queued updates by serialized byte size when configured. Without this
   * option, updates can queue without a byte limit. Overflow ends the subscription.
   */
  readonly updateBufferByteCapacity?: number;

  /**
   * Limits queued lifecycle notices by count.
   */
  readonly lifecycleBufferCapacity?: number;

  /**
   * Sets bounded reconnect retries.
   */
  readonly retryPolicy?: SubscriptionRetryPolicy;

  /**
   * Supplies clock and wait behavior for retries.
   */
  readonly scheduler?: SubscriptionScheduler;
}

/**
 * Finite retry settings for retries after the initial subscription attempt.
 */
export interface SubscriptionRetryPolicy {
  // prettier-ignore

  /**
   * Limits retry attempts after the initial connection.
   */
  readonly maxAttempts: number;

  /**
   * Limits one recovery episode in milliseconds. A stream that remains
   * connected for at least this duration starts a fresh episode on its next
   * failure.
   */
  readonly maxElapsedMs: number;

  /**
   * Calculates the delay before a retry.
   *
   * @param attempt Identifies the retry attempt starting at one.
   * @returns Returns the delay in milliseconds.
   */
  delayMs(attempt: number): number;
}

/**
 * Clock and abortable-wait seam used by deterministic reconnect scheduling.
 */
export interface SubscriptionScheduler {
  // prettier-ignore

  /**
   * Returns the current scheduler time in milliseconds.
   *
   * @returns Returns the current time.
   */
  now(): number;

  /**
   * Waits for a retry delay unless cancelled.
   *
   * @param delayMs Supplies the delay in milliseconds.
   * @param signal Cancels the wait.
   * @returns Completes when the delay ends or rejects on cancellation.
   */
  wait(delayMs: number, signal: AbortSignal): Promise<void>;
}

/**
 * An event subscription does not perform authoritative state recovery.
 */
export interface EventSubscriptionOptions extends ClientOperationOptions {
  // prettier-ignore

  /**
   * Identifies this as an event subscription.
   */
  readonly kind: "event";

  /**
   * Notifies if no matching update arrives within this many milliseconds after activation.
   */
  readonly firstUpdateTimeoutMs?: number;

  /**
   * Notifies the application when the first update is late.
   *
   * @param subscription The active subscription, which may be cancelled explicitly.
   * @returns Completion after observing the notice.
   */
  readonly onFirstUpdateTimeout?: (subscription: Subscription) => void | Promise<void>;
}

/**
 * An entity subscription supplies the query used for later authoritative recovery.
 */
export interface EntitySubscriptionOptions extends ClientOperationOptions {
  // prettier-ignore

  /**
   * Identifies this as an entity subscription.
   */
  readonly kind: "entity";

  /**
   * Notifies if no state delivery arrives within this many milliseconds after activation.
   */
  readonly firstUpdateTimeoutMs?: number;

  /**
   * Notifies the application when the first state delivery is late.
   *
   * @param subscription The active subscription, which may be cancelled explicitly.
   * @returns Completion after observing the notice.
   */
  readonly onFirstUpdateTimeout?: (subscription: Subscription) => void | Promise<void>;

  /**
   * Builds the query used after a possible update gap.
   *
   * @returns Returns the authoritative entity query.
   */
  readonly queryOnReconnect: () =>
    | Query
    | {
        /**
         * Builds the authoritative Entity query after a subscription gap.
         */
        build(): Query;
      };
}

/**
 * Explicit kind and recovery information required to create a subscription.
 */
export type CreateSubscriptionOptions = EventSubscriptionOptions | EntitySubscriptionOptions;

/**
 * Internal callback target selection for a mixed Topic.
 */
interface ReceptorSubscriptionOptions {
  /**
   * Selects decoded callback delivery.
   */
  readonly kind: "receptor";

  /**
   * Targets in the order used to build the Topic.
   */
  readonly receptors: readonly Receptor[];

  /**
   * Callback destinations for each wire target index.
   */
  readonly routes: readonly (readonly ReceptorRoute[])[];

  /**
   * Reports a terminal stream failure once.
   */
  readonly onStreamingError?: (error: Error) => void | Promise<void>;

  /**
   * Reports a decoded callback failure.
   */
  readonly onConsumingError?: (error: Error) => void | Promise<void>;

  /**
   * Optional first-update notice for a callback Topic.
   */
  readonly firstUpdateTimeoutMs?: number;

  /**
   * Callback for an overdue first update.
   */
  readonly onFirstUpdateTimeout?: (subscription: Subscription) => void | Promise<void>;

  /**
   * Starts the first-update clock when Command posting begins.
   */
  readonly deferFirstUpdate?: boolean;
}

/**
 * A delivered raw wire update or an authoritative entity recovery result.
 */
export type SubscriptionDelivery =
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies a live subscription update.
       */
      readonly kind: "update";

      /**
       * Carries the live update.
       */
      readonly update: SubscriptionUpdate;
    }>
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies an authoritative recovery response.
       */
      readonly kind: "resynchronization";

      /**
       * Carries the recovered query response.
       */
      readonly response: QueryResponse;
    }>;

/**
 * A lifecycle state emitted independently for one logical subscription.
 */
export type SubscriptionLifecycleState =
  | "connecting"
  | "connected"
  | "resynchronizing"
  | "gapPossible"
  | "notificationFailed"
  | "failed"
  | "closed";

/**
 * Describes one lifecycle transition for a logical subscription.
 */
export type SubscriptionLifecycle =
  // prettier-ignore

  /**
   * A generation is starting; `attempt` counts retries after its initial attempt.
   */
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies initial connection.
       */
      readonly state: "connecting";

      /**
       * Identifies this logical subscription generation.
       */
      readonly generation: number;

      /**
       * Counts retries after the initial attempt.
       */
      readonly attempt: number;
    }>

  /**
   * A non-terminal lifecycle transition, identified by its generation.
   */
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies a non-terminal lifecycle transition.
       */
      readonly state: "connected" | "resynchronizing" | "gapPossible";

      /**
       * Identifies this logical subscription generation.
       */
      readonly generation: number;
    }>

  /**
   * A first-update notification callback failed while updates remain active.
   */
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies a notification callback failure.
       */
      readonly state: "notificationFailed";

      /**
       * Identifies the current logical generation.
       */
      readonly generation: number;

      /**
       * Carries the callback failure.
       */
      readonly error: Error;
    }>

  /**
   * A terminal cancellation for a generation.
   */
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies normal lifecycle closure.
       */ readonly state: "closed";

      /**
       * Identifies this logical subscription generation.
       */ readonly generation: number;
    }>

  /**
   * A terminal failure for a generation, carrying its exact failure object.
   */
  | Readonly<{
      // prettier-ignore

      /**
       * Identifies terminal lifecycle failure.
       */ readonly state: "failed";

      /**
       * Identifies this logical subscription generation.
       */ readonly generation: number;

      /**
       * Carries the terminal failure.
       */ readonly error: Error;
    }>;

/**
 * Returns fresh application-provided request metadata synchronously for one outbound call.
 *
 * @returns Returns headers for the outbound call.
 */
export type OnRequestMetadata = () => HeadersInit;

/**
 * Browser factory options, including an optional per-call metadata supplier.
 */
export interface BrowserClientOptions extends ClientOptions {
  // prettier-ignore

  /**
   * Supplies request metadata for each browser transport call.
   */
  readonly onRequestMetadata?: OnRequestMetadata;

  /**
   * Browser Fetch credential mode for this explicit protocol transport.
   */
  readonly credentials?: RequestCredentials;
}

/**
 * Transport injected by an application or platform adapter.
 */
export interface ClientTransport {
  // prettier-ignore

  /**
   * Carries the Connect transport used for RPC calls.
   */
  readonly transport: Transport;

  /**
   * Closes the supplied platform transport after work settles.
   */
  close?(): void;
}

/**
 * A manually activated protocol subscription.
 */
export interface Subscription {
  // prettier-ignore

  /**
   * Raw updates and authoritative entity recovery results for one consumer.
   */
  readonly updates: AsyncIterable<SubscriptionDelivery>;

  /**
   * Independent lifecycle notices for one consumer.
   */
  readonly lifecycle: AsyncIterable<SubscriptionLifecycle>;

  /**
   * Starts the remote subscription and makes its updates available for iteration.
   *
   * @param options Supplies cancellation options for activation.
   * @returns Completes after a validated activation ACK while the update stream stays live.
   */
  activate(options?: SubscriptionActivationOptions): Promise<void>;

  /**
   * Stops local iteration immediately and starts bounded remote cancellation.
   * A failed remote attempt remains retryable through this handle.
   *
   * @returns Completes when the current remote cancellation attempt ends.
   */
  cancel(): Promise<void>;
}

/**
 * Thrown for a service response that violates the frozen wire contract.
 */
export class ClientProtocolError extends Error {
  // prettier-ignore

  /**
   * Creates an error for an invalid wire response.
   *
   * @param message Explains the protocol violation.
   */
  constructor(message: string) {
    super(`Client protocol error: ${message}`);
    this.name = "ClientProtocolError";
  }
}

/**
 * Reports expiry of the configured initial subscription activation deadline.
 */
export class SubscriptionActivationTimeoutError extends Error {
  /**
   * Creates the recognizable activation timeout failure.
   */
  constructor() {
    super("Subscription activation timed out.");
    this.name = "SubscriptionActivationTimeoutError";
  }
}

/**
 * Internal marker selecting the terminal overflow path without inspecting error text.
 */
class SubscriptionBufferOverflowError extends ClientProtocolError {}

/**
 * Internal marker for a transport stream that ended without terminal cancellation.
 */
class SubscriptionStreamEndedError extends ClientProtocolError {}

/**
 * Browser-safe Spine client whose transport is supplied by the caller.
 */
export class Client {
  readonly #owner: ClientOwner;

  readonly #tenant: TenantId | undefined;

  readonly #zoneId: ZoneId;

  readonly #subscriptions: RequiredSubscriptionRuntimeOptions;

  /**
   * Creates a browser client from a supplied transport and immutable options.
   *
   * @param source Supplies the browser-safe transport.
   * @param options Supplies optional tenant, zone, reconnect, and subscription settings.
   */
  protected constructor(source: ClientTransport, options: ClientOptions) {
    this.#owner = new ClientOwner(source, options.onReauthenticateBeforeReconnect);
    this.#tenant = BrowserClientValues.tenant(options.tenant);
    this.#zoneId = BrowserClientValues.zoneId(options.zoneId);
    this.#subscriptions = BrowserClientValues.subscriptionRuntimeOptions(options.subscriptions);
  }

  /**
   * Creates a client from an injected transport.
   *
   * @param source Supplies the transport.
   * @param options Supplies immutable client options.
   * @returns Returns the created client.
   */
  static usingTransport(source: ClientTransport, options: ClientOptions = {}): Client {
    return new Client(source, options);
  }

  /**
   * Creates a browser client that always uses the gRPC-Web protocol.
   *
   * @param baseUrl Supplies the gateway base URL.
   * @param options Supplies browser client options.
   * @returns Returns the created client.
   */
  static forGrpcWeb(baseUrl: string, options: BrowserClientOptions = {}): Client {
    return new Client(
      BrowserClientValues.browserSource(
        createGrpcWebTransport(BrowserClientValues.browserTransportOptions(baseUrl, options)),
      ),
      options,
    );
  }

  /**
   * Creates a browser client that always uses binary Connect (`application/proto`).
   *
   * The selected gateway must permit binary Connect, including packed `Any` command
   * and query values. Selection is explicit: this method never probes or falls back.
   *
   * @param baseUrl Supplies the gateway base URL.
   * @param options Supplies browser client options.
   * @returns Returns the created client.
   */
  static forConnect(baseUrl: string, options: BrowserClientOptions = {}): Client {
    return new Client(
      BrowserClientValues.browserSource(
        createConnectTransport({
          ...BrowserClientValues.browserTransportOptions(baseUrl, options),
          useBinaryFormat: true,
        }),
      ),
      options,
    );
  }

  /**
   * Creates an immutable request scope for the guest actor.
   *
   * @returns Returns the guest request scope.
   */
  asGuest(): ClientRequest {
    return new Request(this.#owner, this.#tenant, this.#zoneId, this.#subscriptions, "guest");
  }

  /**
   * Creates an immutable request scope for one actor.
   *
   * @param user Identifies the actor for requests in the scope.
   * @returns Returns the actor request scope.
   */
  onBehalfOf(user: string): ClientRequest {
    if (user.length === 0) throw new TypeError("Client actor must not be empty.");
    return new Request(this.#owner, this.#tenant, this.#zoneId, this.#subscriptions, user);
  }

  /**
   * Closes the client by requesting open-work cancellation, awaiting subscription cleanup, and closing its transport.
   *
   * @returns Completes after subscription cleanup and transport closure.
   */
  close(): Promise<void> {
    return this.#owner.close();
  }

  /**
   * Returns current remote cancellation failures that explicit close can retry.
   *
   * @returns The current incomplete cleanup failures.
   */
  get cleanupFailures(): readonly Error[] {
    return this.#owner.cleanupFailures;
  }
}

/**
 * Immutable actor scope for one client lifecycle.
 */
export interface ClientRequest {
  // prettier-ignore

  /**
   * Posts a Command and returns its validated admission acknowledgement.
   *
   * @param schema Supplies the command message schema.
   * @param message Supplies the command message.
   * @param options Supplies cancellation options.
   * @returns The validated admission acknowledgement.
   * @typeParam Schema The domain schema that determines the accepted message shape.
   */
  post<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options?: ClientOperationOptions,
  ): Promise<CommandAcknowledgement>;

  /**
   * Activates selected outcome streams, posts one Command, and returns its admission result.
   *
   * @param schema The domain Command schema.
   * @param message The domain Command payload.
   * @param options The Event/rejection selection and optional timing.
   * @returns An accepted handle or a posting refusal without a handle.
   * @typeParam Schema The generated Command message schema.
   */
  postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options: PostAndSubscribeOptions,
  ): Promise<PostAndSubscribeResult>;

  /**
   * Activates callback targets before posting one Command.
   *
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param receptors The selected Event and Entity state callbacks.
   * @param options Optional cancellation and activation settings.
   * @returns The admission result and continuing callback handle on acceptance.
   * @typeParam Schema The generated Command schema.
   */
  postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    receptors: readonly Receptor[],
    options?: PostAndObserveOptions,
  ): Promise<PostAndObserveResult>;

  /**
   * Sends a query after applying this scope's immutable actor context.
   *
   * @param query Supplies a query or its builder.
   * @param options Supplies cancellation options.
   * @returns Returns the query response.
   */
  send(
    query:
      | Query
      | {
          /**
           * Builds the Entity query submitted by this read operation.
           */
          build(): Query;
        },
    options?: ClientOperationOptions,
  ): Promise<QueryResponse>;

  /**
   * Executes a generated application request and decodes its paired result.
   *
   * @typeParam Q Generated request with a declared response association.
   * @param query Generated application request.
   * @param options Supplies cancellation options.
   * @returns The wire Response and zero or one decoded paired results.
   */
  query<Q extends Message>(
    query: Q & (AppQueryResponseFor<Q> extends never ? never : unknown),
    options?: ClientOperationOptions,
  ): Promise<AppQueryClientResponse<Q>>;

  /**
   * Creates an inactive topic subscription registered for client cleanup.
   *
   * @param topic Supplies the subscription topic.
   * @param options Supplies the subscription kind and recovery options.
   * @returns Returns the inactive subscription.
   */
  createSubscription(topic: Topic, options: CreateSubscriptionOptions): Promise<Subscription>;

  /**
   * Creates one logical subscription for distinct Event schemas.
   *
   * @param schemas The generated Event or rejection Event schemas.
   * @param options The Event subscription options.
   * @returns An inactive logical subscription.
   */
  createSubscription(
    schemas: readonly GenMessage<Message>[],
    options: EventSubscriptionOptions,
  ): Promise<Subscription>;

  /**
   * Creates one inactive callback subscription for independent targets.
   *
   * @param receptors The Event and Entity state targets.
   * @param options Optional cancellation and activation settings.
   * @returns An inactive callback subscription.
   */
  createSubscription(
    receptors: readonly Receptor[],
    options?: ObservationOptions,
  ): Promise<ObservationHandle>;
}

/**
 * Preserves the wire status while exposing a readonly array of decoded results.
 *
 * @typeParam Q Generated application request with a paired response.
 */
export type AppQueryClientResponse<Q extends Message> = Readonly<{
  /**
   * Carries the server's application-level response status.
   */
  response: NonNullable<AppQueryResponse["response"]>;

  /**
   * Contains at most one decoded response paired with Q.
   */
  message: readonly AppQueryResponseFor<Q>[];
}>;

/**
 * Keeps an actor and fixed tenant and zone settings for fresh request contexts.
 */
class Request implements ClientRequest {
  readonly #owner: ClientOwner;

  readonly #tenant: TenantId | undefined;

  readonly #zoneId: ZoneId;

  readonly #subscriptions: RequiredSubscriptionRuntimeOptions;

  readonly #actor: string;

  /**
   * Captures the selected actor and immutable request settings.
   *
   * @param owner The client lifecycle coordinator for this scope.
   * @param selectedTenant The tenant copied into fresh actor contexts when present.
   * @param selectedZoneId The zone copied into fresh actor contexts.
   * @param subscriptions The validated queue and retry settings.
   * @param actor The actor identifier recorded in signal contexts.
   */
  constructor(
    owner: ClientOwner,
    selectedTenant: TenantId | undefined,
    selectedZoneId: ZoneId,
    subscriptions: RequiredSubscriptionRuntimeOptions,
    actor: string,
  ) {
    this.#owner = owner;
    this.#tenant = selectedTenant;
    this.#zoneId = selectedZoneId;
    this.#subscriptions = subscriptions;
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
  async post<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options: ClientOperationOptions = {},
  ): Promise<CommandAcknowledgement> {
    return this.#owner.run(options.abortOn, async (signal) => {
      return this.#postCommand(this.#command(schema, message), signal);
    });
  }

  /**
   * Builds a fresh internal Command envelope for posting and origin filtering.
   *
   * @param schema The generated Command schema.
   * @param message The domain Command payload.
   * @returns The exact envelope to post.
   * @typeParam Schema The generated Command schema.
   */
  #command<Schema extends GenMessage<Message>>(schema: Schema, message: MessageShape<Schema>) {
    return SignalEnvelopes.command({
      context: create(CommandContextSchema, { actorContext: this.#context() }),
      schema,
      message,
      validate: false,
    });
  }

  /**
   * Posts one prepared internal envelope and verifies its acknowledgement.
   *
   * @param command The exact internal Command envelope.
   * @param signal Cancels the posting RPC.
   * @returns The validated admission acknowledgement.
   */
  async #postCommand(
    command: import("@spine-event-engine/proto").Command,
    signal: AbortSignal,
  ): Promise<CommandAcknowledgement> {
    const ack = await createClient(CommandService, this.#owner.transport).post(command, { signal });
    BrowserClientValues.validateAckId(ack.messageId, command.id?.uuid ?? "");
    return BrowserClientValues.outcome(ack.status?.status);
  }

  /**
   * Reads a cloned query after replacing its context with this actor scope.
   *
   * @param queryOrBuilder The query message or builder to clone.
   * @param options The optional signal that cancels the query request.
   * @returns The response to the contextualized query.
   */
  async send(
    queryOrBuilder:
      | Query
      | {
          /**
           * Builds the query message used for this read.
           *
           * @returns The query to contextualize before sending.
           */
          build(): Query;
        },
    options: ClientOperationOptions = {},
  ): Promise<QueryResponse> {
    return this.#owner.run(options.abortOn, async (signal) => {
      const source = "build" in queryOrBuilder ? queryOrBuilder.build() : queryOrBuilder;
      const query = clone(QuerySchema, source);
      query.context = this.#context();
      return createClient(QueryService, this.#owner.transport).read(query, { signal });
    });
  }

  /**
   * Sends a generated application request using this actor scope and decodes its paired result.
   *
   * @typeParam Q Generated application request with a declared response.
   * @param request Generated domain request.
   * @param options Optional cancellation signal.
   * @returns Wire status and zero or one decoded paired results.
   */
  async query<Q extends Message>(
    request: Q & (AppQueryResponseFor<Q> extends never ? never : unknown),
    options: ClientOperationOptions = {},
  ): Promise<AppQueryClientResponse<Q>> {
    return this.#owner.run(options.abortOn, async (signal) => {
      const schemas = RequestValues.appQuerySchemas(request);
      const input = create(AppQuerySchema, {
        id: create(QueryIdSchema, { value: crypto.randomUUID() }),
        context: this.#context(),
        message: AnyPacker.pack(schemas.query, request),
      });
      const result = await createClient(QueryService, this.#owner.transport).execute(input, {
        signal,
      });
      return RequestValues.decodeAppQuery(result, schemas.response) as AppQueryClientResponse<Q>;
    });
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
   * Creates one inactive Event group from generated schemas.
   *
   * @param schemas The selected Event or rejection schemas.
   * @param options Event subscription options.
   * @returns The logical group handle.
   */
  async createSubscription(
    schemas: readonly GenMessage<Message>[],
    options: EventSubscriptionOptions,
  ): Promise<Subscription>;

  /**
   * Creates one inactive callback subscription for independent targets.
   *
   * @param receptors The selected Event and Entity state callbacks.
   * @param options Optional cancellation and activation settings.
   * @returns The inactive subscription.
   */
  async createSubscription(
    receptors: readonly Receptor[],
    options?: ObservationOptions,
  ): Promise<ObservationHandle>;

  /**
   * Creates an inactive topic subscription or logical Event group.
   *
   * @param topicOrSchemas The topic or generated Event schemas.
   * @param options Subscription kind, recovery, and cancellation options.
   * @returns The inactive tracked subscription.
   */
  async createSubscription(
    topicOrSchemas: Topic | readonly GenMessage<Message>[] | readonly Receptor[],
    options?: CreateSubscriptionOptions | ObservationOptions,
  ): Promise<Subscription | ObservationHandle> {
    if (
      Array.isArray(topicOrSchemas) &&
      topicOrSchemas.some((item) => item instanceof EventReceptor || item instanceof StateReceptor)
    )
      return this.#createReceptors(
        topicOrSchemas as readonly Receptor[],
        options as ObservationOptions | undefined,
      );
    if (options === undefined)
      throw new TypeError("Subscription kind must be 'event' or 'entity'.");
    const validatedOptions = BrowserClientValues.validateSubscriptionOptions(options);
    if (Array.isArray(topicOrSchemas))
      return this.#createEventGroup(topicOrSchemas, validatedOptions);
    return this.#owner.run(validatedOptions.abortOn, (signal) =>
      Promise.resolve(
        new TopicSubscription(
          this.#owner,
          BrowserClientValues.cloneTopic(topicOrSchemas as Topic, this.#context()),
          signal,
          validatedOptions,
          this.#subscriptions,
        ),
      ),
    );
  }

  /**
   * Registers one inactive Topic for selected legacy Event schemas.
   *
   * @param schemas The selected Event schemas.
   * @param options The validated Event options.
   * @returns The inactive grouped subscription.
   */
  #createEventGroup(
    schemas: readonly GenMessage<Message>[],
    options: CreateSubscriptionOptions,
  ): Promise<Subscription> {
    if (options.kind !== "event")
      throw new TypeError("Grouped subscriptions require kind: 'event'.");
    const topics = BrowserClientValues.eventTopics(schemas, this.#context());
    return this.#owner.run(options.abortOn, (signal) =>
      Promise.resolve(
        new GroupSubscription(this.#owner, topics, signal, options, this.#subscriptions),
      ),
    );
  }

  /**
   * Validates callback targets and registers their inactive Topic.
   *
   * @param receptors The selected callbacks.
   * @param options Optional operation cancellation.
   * @returns An inactive callback handle.
   */
  #createReceptors(
    receptors: readonly Receptor[],
    options: ObservationOptions | undefined,
  ): Promise<ObservationHandle> {
    if (
      receptors.length === 0 ||
      !receptors.every((item) => item instanceof EventReceptor || item instanceof StateReceptor)
    )
      throw new TypeError("Callback subscriptions require one or more receptor targets.");
    if (receptors.some((receptor) => receptor.callbacks.length === 0))
      throw new TypeError("Each callback target requires an observe() callback.");
    BrowserClientValues.validateSubscriptionOptions({ kind: "event", ...options });
    return this.#owner.run(options?.abortOn, (signal) => {
      const subscription = this.#receptorSubscription(receptors, signal, options, () =>
        options?.onFirstUpdateTimeout?.(handle),
      );
      const handle = new CallbackHandle(subscription);
      return Promise.resolve(handle);
    });
  }

  /**
   * Creates one Topic for all callback targets in index order.
   *
   * @param receptors The decoded callback targets.
   * @param signal The combined operation cancellation signal.
   * @param options Shared callback and timeout settings.
   * @param onFirstUpdateTimeout Notifies with the public callback handle.
   * @returns An inactive Topic subscription.
   */
  #receptorSubscription(
    receptors: readonly Receptor[],
    signal: AbortSignal,
    options: ObservationOptions | undefined,
    onFirstUpdateTimeout: () => void | Promise<void>,
  ): TopicSubscription {
    const captured = ReceptorWire.capture(receptors);
    const plan = ReceptorWire.plan(captured);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: crypto.randomUUID() }),
      context: this.#context(),
      target: plan.target,
    });
    return new TopicSubscription(
      this.#owner,
      topic,
      signal,
      {
        kind: "receptor",
        receptors: captured,
        routes: plan.routes,
        ...(options?.onStreamingError === undefined
          ? {}
          : { onStreamingError: options.onStreamingError }),
        ...(options?.onConsumingError === undefined
          ? {}
          : { onConsumingError: options.onConsumingError }),
        ...(options?.firstUpdateTimeoutMs === undefined
          ? {}
          : { firstUpdateTimeoutMs: options.firstUpdateTimeoutMs }),
        ...(options?.onFirstUpdateTimeout === undefined ? {} : { onFirstUpdateTimeout }),
      },
      this.#subscriptions,
    );
  }

  /**
   * Activates Command-specific Event subscriptions before posting one Command.
   *
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param options Selected Event and rejection schemas with optional timing.
   * @returns Its admission acknowledgement and, on acceptance, continuing updates.
   * @typeParam Schema The generated Command schema.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    options: PostAndSubscribeOptions,
  ): Promise<PostAndSubscribeResult>;

  /**
   * Activates callback targets before posting a Command.
   *
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param receptors Event and Entity state callback targets.
   * @param options Optional timing and cancellation settings.
   * @returns The Command admission result.
   * @typeParam Schema The generated Command schema.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    receptors: readonly Receptor[],
    options?: PostAndObserveOptions,
  ): Promise<PostAndObserveResult>;

  /**
   * Creates legacy Event streams or callback targets for one Command.
   *
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param optionsOrReceptors Legacy options or callback targets.
   * @param callbackOptions Optional callback target timing.
   * @returns The Command admission result.
   * @typeParam Schema The generated Command schema.
   */
  async postAndSubscribe<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    optionsOrReceptors: PostAndSubscribeOptions | readonly Receptor[],
    callbackOptions: PostAndObserveOptions = {},
  ): Promise<PostAndSubscribeResult | PostAndObserveResult> {
    if (Array.isArray(optionsOrReceptors)) {
      const receptors = optionsOrReceptors as readonly Receptor[];
      if (
        receptors.length === 0 ||
        !receptors.every((item) => item instanceof EventReceptor || item instanceof StateReceptor)
      )
        throw new TypeError("Command observation requires one or more receptor targets.");
      if (receptors.some((receptor) => receptor.callbacks.length === 0))
        throw new TypeError("Each callback target requires an observe() callback.");
      BrowserClientValues.optionalDuration(
        callbackOptions.activationTimeoutMs,
        "activation timeout",
      );
      BrowserClientValues.validateSubscriptionOptions({ kind: "event", ...callbackOptions });
      return this.#owner.run(callbackOptions.abortOn, (signal) =>
        this.#postReceptors(schema, message, receptors, callbackOptions, signal),
      );
    }
    const options = optionsOrReceptors as PostAndSubscribeOptions;
    BrowserClientValues.optionalDuration(options.activationTimeoutMs, "activation timeout");
    BrowserClientValues.validateSubscriptionOptions({ kind: "event", ...options });
    const schemas = [...(options.events ?? []), ...(options.rejections ?? [])];
    const selected = BrowserClientValues.uniqueSchemas(schemas);
    return this.#owner.run(options.abortOn, (signal) =>
      this.#postSelected(schema, message, selected, options, signal),
    );
  }

  /**
   * Activates one mixed Topic before posting its originating Command.
   *
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param receptors The callback targets.
   * @param options The activation and first-update options.
   * @param signal The combined operation cancellation signal.
   * @returns The Command admission result and active handle on acceptance.
   * @typeParam Schema The generated Command schema.
   */
  async #postReceptors<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    receptors: readonly Receptor[],
    options: PostAndObserveOptions,
    signal: AbortSignal,
  ): Promise<PostAndObserveResult> {
    const command = this.#command(schema, message);
    const origin = SignalEnvelopes.originFromCommand(command);
    const { subscription, handle } = this.#postReceptorTopic(receptors, options, signal, origin);
    try {
      await subscription.activate({
        abortOn: signal,
        ...(options.activationTimeoutMs === undefined
          ? {}
          : { activationTimeoutMs: options.activationTimeoutMs }),
      });
      subscription.startFirstUpdateTimer();
      const acknowledgement = await this.#postCommand(command, signal);
      if (acknowledgement.kind === "ok")
        return { kind: "accepted", acknowledgement, subscription: handle };
      void subscription.cancel().catch(() => undefined);
      return { kind: "refused", acknowledgement };
    } catch (error) {
      void subscription.cancel().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Builds a Command-correlated callback Topic and its public handle.
   *
   * @param receptors The selected callbacks.
   * @param options The first-update notice options.
   * @param signal The combined operation cancellation signal.
   * @param origin The posted Command origin.
   * @returns The Topic subscription and callback handle.
   */
  #postReceptorTopic(
    receptors: readonly Receptor[],
    options: PostAndObserveOptions,
    signal: AbortSignal,
    origin: import("@spine-event-engine/proto").Origin,
  ): { subscription: TopicSubscription; handle: CallbackHandle } {
    const captured = ReceptorWire.capture(receptors);
    const plan = ReceptorWire.plan(captured, origin);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: crypto.randomUUID() }),
      context: this.#context(),
      target: plan.target,
    });
    const subscription: TopicSubscription = new TopicSubscription(
      this.#owner,
      topic,
      signal,
      this.#callbackSettings(
        captured,
        plan.routes,
        options,
        () => options.onFirstUpdateTimeout?.(handle),
        true,
      ),
      this.#subscriptions,
    );
    const handle: CallbackHandle = new CallbackHandle(subscription);
    return { subscription, handle };
  }

  /**
   * Connects shared callback options to indexed Topic routes.
   *
   * @param receptors The selected callbacks.
   * @param routes Callback destinations for each target index.
   * @param options Shared timeout and error callbacks.
   * @param onTimeout Notifies with the public callback handle.
   * @param deferFirstUpdate Whether Command posting starts the timer.
   * @returns Internal callback Topic settings.
   */
  #callbackSettings(
    receptors: readonly Receptor[],
    routes: readonly (readonly ReceptorRoute[])[],
    options: ObservationOptions,
    onTimeout: () => void | Promise<void>,
    deferFirstUpdate = false,
  ): ReceptorSubscriptionOptions {
    return {
      kind: "receptor",
      receptors,
      routes,
      deferFirstUpdate,
      ...(options.onStreamingError === undefined
        ? {}
        : { onStreamingError: options.onStreamingError }),
      ...(options.onConsumingError === undefined
        ? {}
        : { onConsumingError: options.onConsumingError }),
      ...(options.firstUpdateTimeoutMs === undefined
        ? {}
        : { firstUpdateTimeoutMs: options.firstUpdateTimeoutMs }),
      ...(options.onFirstUpdateTimeout === undefined ? {} : { onFirstUpdateTimeout: onTimeout }),
    };
  }

  /**
   * Activates selected Event streams and posts exactly one Command.
   * @param schema The generated Command schema.
   * @param message The Command payload.
   * @param selected Distinct Event/rejection schemas.
   * @param options Activation and observation options.
   * @param signal The combined request signal.
   * @returns Admission acknowledgement with an active handle on acceptance.
   * @typeParam Schema The generated Command schema.
   */
  async #postSelected<Schema extends GenMessage<Message>>(
    schema: Schema,
    message: MessageShape<Schema>,
    selected: readonly GenMessage<Message>[],
    options: PostAndSubscribeOptions,
    signal: AbortSignal,
  ): Promise<PostAndSubscribeResult> {
    const command = this.#command(schema, message);
    const origin = SignalEnvelopes.originFromCommand(command);
    const topics = BrowserClientValues.eventTopics(selected, this.#context(), origin);
    const group = this.#outcomeGroup(topics, signal, options);
    try {
      await group.activate({
        ...(options.activationTimeoutMs === undefined
          ? {}
          : { activationTimeoutMs: options.activationTimeoutMs }),
        abortOn: signal,
      });
      group.startFirstUpdateTimer();
      const acknowledgement = await this.#postCommand(command, signal);
      if (acknowledgement.kind === "ok")
        return { kind: "accepted", acknowledgement, subscription: group };
      void group.cancel().catch(() => undefined);
      return { kind: "refused", acknowledgement };
    } catch (error) {
      void group.cancel().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Creates one logical subscription for the selected streams.
   * @param topics The matching Event targets.
   * @param signal The combined request signal.
   * @param options Timing and notification options.
   * @returns The new unactivated group.
   */
  #outcomeGroup(
    topics: readonly Topic[],
    signal: AbortSignal,
    options: PostAndSubscribeOptions,
  ): GroupSubscription {
    return new GroupSubscription(this.#owner, topics, signal, options, this.#subscriptions, true);
  }

  /**
   * Creates an actor context with the selected tenant, zone, and current occurrence time.
   *
   * @returns A fresh actor context with the current occurrence Time.
   */
  #context(): ActorContext {
    return create(ActorContextSchema, {
      ...(this.#tenant === undefined ? {} : { tenantId: clone(TenantIdSchema, this.#tenant) }),
      zoneId: clone(ZoneIdSchema, this.#zoneId),
      actor: create(UserIdSchema, { value: this.#actor }),
      timestamp: Time.currentTime(),
    });
  }
}

/**
 * Resolves App Query schemas through the ordinary registered Proto-module inventory.
 */
const RequestValues = Object.freeze({
  /**
   * Finds the declared Query/Response siblings registered by the model module.
   *
   * @param request Generated application request.
   * @returns Registered schemas for the request and its paired result.
   */
  appQuerySchemas(request: Message): {
    query: GenMessage<Message>;
    response: GenMessage<Message>;
  } {
    const registry = KnownTypes.instance();
    const query = registry.findByFullName(request.$typeName);
    const parent = query?.schema.parent;
    const response = parent?.nestedMessages.find((nested) => nested.name === "Response");
    const paired = response === undefined ? undefined : registry.findByFullName(response.typeName);
    if (
      query?.schema.name !== "Query" ||
      parent?.parent !== undefined ||
      !query.schema.file.name.endsWith("_queries") ||
      paired === undefined ||
      paired.schema !== response
    )
      throw new ClientProtocolError("App Query request has no registered paired response.");
    return { query: query.schema, response: paired.schema };
  },

  /**
   * Accepts at most one exact paired result while preserving the wire status.
   *
   * @param wire App-node application query response.
   * @param response Registered paired result schema.
   * @returns Response with a frozen array of decoded results.
   */
  decodeAppQuery(
    wire: AppQueryResponse,
    response: GenMessage<Message>,
  ): Readonly<{
    response: NonNullable<AppQueryResponse["response"]>;
    message: readonly Message[];
  }> {
    if (wire.response === undefined)
      throw new ClientProtocolError("App Query response is missing Response status.");
    if (wire.message.length > 1)
      throw new ClientProtocolError("App Query response contains more than one result.");
    const packed = wire.message[0];
    if (packed === undefined)
      return Object.freeze({ response: wire.response, message: Object.freeze([]) });
    try {
      const result = AnyPacker.unpack(packed, response);
      return Object.freeze({ response: wire.response, message: Object.freeze([result]) });
    } catch {
      throw new ClientProtocolError("App Query response does not contain its paired result.");
    }
  },
});

/**
 * Coordinates operation cancellation, subscriptions, and transport closure for one client.
 */
class ClientOwner {
  readonly transport: Transport;

  readonly #source: ClientTransport;

  readonly #onReauthenticateBeforeReconnect: ((signal: AbortSignal) => Promise<void>) | undefined;

  readonly #controllers = new Set<AbortController>();

  readonly #subscriptions = new Set<Subscription>();

  readonly #cleanup = new Map<WireSubscription, Error>();

  readonly #pendingSubscribes = new Map<Promise<void>, Error | undefined>();

  #closed = false;

  #close: Promise<void> | undefined;

  /**
   * Returns current incomplete remote cleanup failures.
   *
   * @returns Errors from incomplete cancellation attempts.
   */
  get cleanupFailures(): readonly Error[] {
    return [
      ...this.#cleanup.values(),
      ...[...this.#pendingSubscribes.values()].filter(
        (error): error is Error => error !== undefined,
      ),
    ];
  }

  /**
   * Captures the transport and optional reconnect credential refresh callback.
   *
   * @param source The transport source used for RPC calls.
   * @param onReauthenticateBeforeReconnect The optional credential refresh callback used during reconnect.
   */
  constructor(
    source: ClientTransport,
    onReauthenticateBeforeReconnect: ((signal: AbortSignal) => Promise<void>) | undefined,
  ) {
    this.#source = source;
    this.#onReauthenticateBeforeReconnect = onReauthenticateBeforeReconnect;
    this.transport = source.transport;
  }

  /**
   * Executes credential refresh within the remaining retry budget and propagates cancellation.
   *
   * @param signal The abort signal for this operation.
   * @param remainingMs The retry budget still available for credential refresh.
   * @returns Completion after credential refresh within the retry budget.
   */
  async onReauthenticateBeforeReconnect(signal: AbortSignal, remainingMs: number): Promise<void> {
    this.assertOpen();
    const callback = this.#onReauthenticateBeforeReconnect;
    if (callback === undefined) return;
    if (!Number.isSafeInteger(remainingMs) || remainingMs <= 0)
      throw new ClientProtocolError("subscription reauthentication retry deadline is exhausted.");
    const controller = new AbortController();
    const abort = () => {
      controller.abort(signal.reason);
    };
    const timeout = setTimeout(() => {
      controller.abort(new ClientProtocolError("subscription reauthentication timed out."));
    }, remainingMs);
    signal.addEventListener("abort", abort, { once: true });
    const pending = Promise.resolve().then(() => callback(controller.signal));
    const terminal = Promise.withResolvers<never>();
    const rejectTerminal = () => {
      terminal.reject(
        controller.signal.reason ??
          new ClientProtocolError("subscription reauthentication aborted."),
      );
    };
    controller.signal.addEventListener("abort", rejectTerminal, { once: true });
    try {
      await Promise.race([pending, terminal.promise]);
      this.assertOpen();
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", rejectTerminal);
      void pending.catch(() => undefined);
    }
  }

  /**
   * Executes one request under both caller cancellation and client closure.
   *
   * @typeParam Result The result type returned by the guarded request.
   * @param signal The abort signal for this operation.
   * @param work The operation invoked with a client-managed abort signal.
   * @returns The operation result if the client remains open.
   */
  async run<Result>(
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<Result> {
    this.assertOpen();
    if (signal?.aborted) throw signal.reason;
    const controller = new AbortController();
    const abort = () => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#controllers.add(controller);
    try {
      const result = await work(controller.signal);
      this.assertOpen();
      return result;
    } finally {
      this.#controllers.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Returns a single cleanup promise across concurrent client close calls.
   *
   * @returns Completion after cleanup settles.
   */
  close(): Promise<void> {
    if (this.#close !== undefined) return this.#close;
    const attempt = this.closeOwned();
    this.#close = attempt;
    void attempt.catch(() => {
      if (this.#close === attempt) this.#close = undefined;
    });
    return attempt;
  }

  /**
   * Cancels one accepted wire and retains any failed attempt for explicit retry.
   *
   * @param subscription The accepted remote subscription.
   * @returns Completion after remote cancellation.
   */
  async cancelWire(subscription: WireSubscription): Promise<void> {
    try {
      await ClientTerminalValues.cancelWire(this.transport, subscription);
      this.#cleanup.delete(subscription);
    } catch (error) {
      this.#cleanup.set(subscription, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  /**
   * Cancels a Subscribe result accepted after its local deadline.
   *
   * @param pending The remote Subscribe request.
   * @returns A function marking a late result for cancellation.
   */
  trackSubscribe(pending: Promise<WireSubscription>): () => void {
    let late = false;
    const settled = pending.then(
      async (subscription) => {
        if (late) await this.cancelWire(subscription).catch(() => undefined);
      },
      () => undefined,
    );
    this.#pendingSubscribes.set(settled, undefined);
    void settled.finally(() => this.#pendingSubscribes.delete(settled));
    return () => {
      late = true;
    };
  }

  /**
   * Registers an active logical subscription while the client remains open.
   *
   * @param subscription The accepted wire or logical subscription to clean up.
   */
  add(subscription: Subscription): void {
    this.assertOpen();
    this.#subscriptions.add(subscription);
  }

  /**
   * Removes a subscription after its terminal cleanup.
   *
   * @param subscription The accepted wire or logical subscription to clean up.
   */
  remove(subscription: Subscription): void {
    this.#subscriptions.delete(subscription);
  }

  /**
   * Rejects new work after client closure begins.
   */
  assertOpen(): void {
    if (this.#closed) throw new ClientProtocolError("client is closing.");
  }

  /**
   * Stops active requests, cancels subscriptions, then closes the transport.
   *
   * @returns Completion after resources close or a cleanup failure.
   */
  async closeOwned(): Promise<void> {
    this.#closed = true;
    for (const controller of this.#controllers) controller.abort();
    const failures: unknown[] = [];
    const settled = await Promise.allSettled([
      ...[...this.#subscriptions].map((subscription) => subscription.cancel()),
      ...[...this.#cleanup.keys()].map((wire) => this.cancelWire(wire)),
    ]);
    for (const result of settled)
      if (result.status === "rejected") failures.push(result.reason as unknown);
    const pendingFailure = await this.#awaitPendingSubscribes();
    if (pendingFailure !== undefined) failures.push(pendingFailure);
    if (this.#cleanup.size > 0 && failures.length === 0) failures.push(...this.#cleanup.values());
    if (failures.length === 0 && this.#cleanup.size === 0 && this.#pendingSubscribes.size === 0) {
      try {
        this.#source.close?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `Client close cleanup failed: ${failures.map((failure) => String(failure)).join("; ")}`,
      );
  }

  /**
   * Waits a bounded period for late Subscribe responses before transport closure.
   * @returns An error if a remote Subscribe remains unsettled.
   */
  async #awaitPendingSubscribes(): Promise<Error | undefined> {
    const pending = [...this.#pendingSubscribes.keys()];
    if (pending.length === 0) return undefined;
    const wait = Promise.allSettled(pending);
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        reject(
          new ClientProtocolError("subscription cleanup is waiting for a late Subscribe response."),
        );
      }, CLEANUP_TIMEOUT_MS);
      void wait.finally(() => {
        clearTimeout(timer);
      });
    });
    try {
      await Promise.race([wait, timeout]);
      return undefined;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const entry of pending)
        if (this.#pendingSubscribes.has(entry)) this.#pendingSubscribes.set(entry, failure);
      return failure;
    }
  }
}

/**
 * Coordinates one logical topic stream across connection generations and retries.
 */
class TopicSubscription implements Subscription {
  readonly #owner: ClientOwner;

  readonly #topic: Topic;

  readonly #signal: AbortSignal;

  /**
   * Subscription kind and optional authoritative Entity recovery query.
   */
  readonly #options: CreateSubscriptionOptions | ReceptorSubscriptionOptions;

  /**
   * Validated queue, retry, and scheduler settings.
   */
  readonly #runtime: RequiredSubscriptionRuntimeOptions;

  readonly #updates: BoundedChannel<SubscriptionDelivery>;

  #lifecycle: BoundedChannel<SubscriptionLifecycle>;

  #lifecycleObserved = false;

  #latestLifecycle: SubscriptionLifecycle | undefined;

  readonly #controller = new AbortController();

  #wire: WireSubscription | undefined;

  #cancelled = false;

  #generation = 0;

  #terminal = false;

  #wireCleanup: Readonly<{ wire: WireSubscription; promise: Promise<void> }> | undefined;

  #activation: Promise<void> | undefined;

  #cancellation: Promise<void> | undefined;

  #streamIterator: AsyncIterator<SubscriptionUpdate> | undefined;

  #retryAttempt = 0;

  #retryStartedAt: number | undefined;

  #connectedAt: number | undefined;

  #firstUpdateTimer: ReturnType<typeof setTimeout> | undefined;

  #firstUpdateSeen = false;

  #firstUpdateExpired = false;

  /**
   * Creates an optionally limited update queue and a limited lifecycle queue.
   *
   * @param owner The client lifecycle coordinator for this scope.
   * @param topic The requested topic with its target.
   * @param signal The abort signal for this operation.
   * @param options The validated subscription kind and recovery query.
   * @param runtime The validated queue and recovery settings.
   */
  constructor(
    owner: ClientOwner,
    topic: Topic,
    signal: AbortSignal,
    options: CreateSubscriptionOptions | ReceptorSubscriptionOptions,
    runtime: RequiredSubscriptionRuntimeOptions,
  ) {
    this.#owner = owner;
    this.#topic = topic;
    this.#signal = signal;
    this.#options = options;
    this.#runtime = runtime;
    this.#updates = new BrowserClientValues.BoundedChannel(
      "subscription update",
      runtime.updateCapacity,
      runtime.updateByteCapacity,
    );
    this.#lifecycle = new BrowserClientValues.BoundedChannel(
      "subscription lifecycle",
      runtime.lifecycleCapacity,
    );
    owner.add(this);
  }

  /**
   * Exposes the single-consumer update queue for live and recovered values.
   *
   * @returns An iterable of live updates and authoritative recovery values.
   */
  get updates(): AsyncIterable<SubscriptionDelivery> {
    return this.#updates;
  }

  /**
   * Exposes lifecycle transitions independently from update delivery.
   *
   * @returns An iterable of lifecycle notices for this subscription.
   */
  get lifecycle(): AsyncIterable<SubscriptionLifecycle> {
    if (this.#options.kind === "receptor" && !this.#lifecycleObserved) {
      this.#lifecycleObserved = true;
      if (this.#latestLifecycle !== undefined) {
        if (this.#terminal || this.#cancelled) {
          this.#lifecycle = new BrowserClientValues.BoundedChannel(
            "subscription lifecycle",
            this.#runtime.lifecycleCapacity,
          );
          this.#lifecycle.finish(this.#latestLifecycle);
        } else this.#lifecycle.push(this.#latestLifecycle);
      }
    }
    return this.#lifecycle;
  }

  /**
   * Starts the optional first-update notice once after setup or just before posting.
   */
  startFirstUpdateTimer(): void {
    const delay = this.#options.firstUpdateTimeoutMs;
    if (
      delay === undefined ||
      this.#firstUpdateSeen ||
      this.#firstUpdateExpired ||
      this.#firstUpdateTimer !== undefined ||
      this.#cancelled
    )
      return;
    this.#firstUpdateTimer = setTimeout(() => {
      this.#firstUpdateTimer = undefined;
      if (this.#cancelled || this.#firstUpdateSeen) return;
      this.#firstUpdateExpired = true;
      const callback = this.#options.onFirstUpdateTimeout;
      if (callback === undefined) return;
      void Promise.resolve()
        .then(() => callback(this))
        .catch((error: unknown) => {
          if (this.#cancelled) return;
          this.#lifecycle.pushNotice({
            state: "notificationFailed",
            generation: this.#generation,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        });
    }, delay);
  }

  /**
   * Clears a pending first-update notice on delivery or terminal closure.
   */
  #clearFirstUpdateTimer(): void {
    if (this.#firstUpdateTimer !== undefined) clearTimeout(this.#firstUpdateTimer);
    this.#firstUpdateTimer = undefined;
  }

  /**
   * Starts one remote activation and shares its result with concurrent callers.
   *
   * @param options The optional signal that cancels activation.
   * @returns Completion after remote activation.
   */
  async activate(options: SubscriptionActivationOptions = {}): Promise<void> {
    BrowserClientValues.optionalDuration(options.activationTimeoutMs, "activation timeout");
    this.#owner.assertOpen();
    if (this.#cancelled) throw new ClientProtocolError("subscription is cancelled.");
    await (this.#activation ??= this.#activateOwned(options));
  }

  /**
   * Returns cancellation and prevents further update delivery.
   *
   * @returns Completion after remote cleanup.
   */
  cancel(): Promise<void> {
    if (this.#cancellation !== undefined) return this.#cancellation;
    const attempt = this.#cancelOwned();
    this.#cancellation = attempt;
    void attempt.catch(() => {
      if (this.#cancellation === attempt) this.#cancellation = undefined;
    });
    return attempt;
  }

  /**
   * Subscribes and starts streaming while fencing responses from cancelled generations.
   *
   * @param options The initial activation signal and optional deadline.
   * @returns Completion when the wire stream activates or a failure propagates.
   */
  async #activateOwned(options: SubscriptionActivationOptions): Promise<void> {
    const signal = options.abortOn;
    if (signal?.aborted) throw signal.reason;
    if (this.#signal.aborted) throw this.#signal.reason;
    const generation = ++this.#generation;
    const abort = () => {
      this.#controller.abort(signal?.reason ?? this.#signal.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#signal.addEventListener("abort", abort, { once: true });
    const timeout =
      options.activationTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            this.#controller.abort(new SubscriptionActivationTimeoutError());
          }, options.activationTimeoutMs);
    try {
      this.#pushLifecycle({ state: "connecting", generation, attempt: 0 });
      const { subscription, iterator } = await this.#subscribeWire(generation);
      if (this.#cancelled || generation !== this.#generation) {
        await this.#cancelWireOnce(subscription);
        throw new ClientProtocolError("subscription is cancelled.");
      }
      this.#pushLifecycle({ state: "connected", generation });
      this.#connectedAt = this.#runtime.scheduler.now();
      this.#startTimerAfterActivation();
      void this.consumeUpdates(iterator, subscription, generation).catch(() => undefined);
    } catch (error) {
      await this.#activationFailure(error, generation);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      this.#signal.removeEventListener("abort", abort);
    }
  }

  /**
   * Starts the first-update clock at readiness unless Command posting defers it.
   */
  #startTimerAfterActivation(): void {
    if (this.#options.kind !== "receptor" || !this.#options.deferFirstUpdate)
      this.startFirstUpdateTimer();
  }

  /**
   * Opens one wire subscription and waits for its validated activation ACK.
   *
   * @param generation The connection generation.
   * @returns The accepted subscription and activated update iterator.
   */
  async #subscribeWire(generation: number): Promise<{
    readonly subscription: WireSubscription;
    readonly iterator: AsyncIterator<SubscriptionUpdate>;
  }> {
    const pending = createClient(SubscriptionService, this.#owner.transport).subscribe(
      this.#topic,
      { signal: this.#controller.signal },
    );
    const cancelLate = this.#owner.trackSubscribe(pending);
    const subscription = await ClientTerminalValues.raceTerminal(
      pending,
      this.#controller.signal,
      cancelLate,
    );
    this.#wire = subscription;
    BrowserClientValues.validateSubscription(subscription, this.#topic, true);
    if (this.#cancelled || generation !== this.#generation) {
      await this.#cancelWireOnce(subscription);
      throw new ClientProtocolError("subscription is cancelled.");
    }
    const updates = createClient(SubscriptionService, this.#owner.transport).activate(
      subscription,
      { signal: this.#controller.signal },
    );
    const iterator = updates[Symbol.asyncIterator]();
    this.#streamIterator = iterator;
    await this.#awaitAck(iterator, subscription, generation);
    return { subscription, iterator };
  }

  /**
   * Retries a transient activation or closes the failed subscription.
   *
   * @param error The activation failure.
   * @param generation The failing connection generation.
   * @returns Completion after recovery or terminal cleanup.
   */
  async #activationFailure(error: unknown, generation: number): Promise<void> {
    if (this.#cancelled) throw error;
    if (this.#retryable(error) && this.#canRetry()) return this.#recover(error, this.#wire);
    this.#failStreams(error, generation);
    let pendingDeadlineCleanup = false;
    try {
      if (this.#wire !== undefined) {
        const cleanup = this.#cancelWireOnce(this.#wire);
        if (error instanceof SubscriptionActivationTimeoutError) {
          pendingDeadlineCleanup = true;
          void cleanup.then(
            () => {
              this.#owner.remove(this);
            },
            () => {
              this.#owner.remove(this);
            },
          );
        } else await cleanup;
      }
    } catch {
      // The client retains failed wire cleanup for an explicit close retry.
    } finally {
      this.#cancelled = true;
      if (!pendingDeadlineCleanup) this.#owner.remove(this);
    }
    throw error;
  }

  /**
   * Waits for the response-only successful activation acknowledgement on one wire generation.
   *
   * @param iterator The newly opened subscription update stream.
   * @param subscription The accepted subscription definition.
   * @param generation The connection generation that opened this stream.
   * @returns Completion after a matching successful acknowledgement.
   */
  async #awaitAck(
    iterator: AsyncIterator<SubscriptionUpdate>,
    subscription: WireSubscription,
    generation: number,
  ): Promise<void> {
    const next = await ClientTerminalValues.raceTerminal(iterator.next(), this.#controller.signal);
    if (next.done)
      throw new SubscriptionStreamEndedError("subscription stream ended before activation ACK.");
    if (this.#cancelled || generation !== this.#generation)
      throw new ClientProtocolError("subscription is cancelled.");
    const topic = subscription.topic;
    if (topic === undefined)
      throw new ClientProtocolError("accepted subscription topic is missing.");
    BrowserClientValues.validateSubscription(next.value.subscription, topic, true);
    if (next.value.subscription?.id?.value !== subscription.id?.value)
      throw new ClientProtocolError(
        "subscription ACK ID does not match the accepted subscription.",
      );
    if (next.value.update.case !== undefined || next.value.response?.status?.status.case !== "ok")
      throw new ClientProtocolError("subscription activation ACK is missing or unsuccessful.");
  }

  /**
   * Clears updates, closes lifecycle, aborts work, and attempts accepted-wire cleanup.
   *
   * @returns Completion after local and remote cancellation.
   */
  async #cancelOwned(): Promise<void> {
    this.#cancelled = true;
    this.#clearFirstUpdateTimer();
    this.#generation++;
    this.#updates.discard();
    this.#finishLifecycle({ state: "closed", generation: this.#generation - 1 });
    this.#controller.abort();
    await this.#disposeLateIterator();
    if (this.#wire !== undefined) await this.#cancelWireOnce(this.#wire);
    this.#owner.remove(this);
  }

  /**
   * Validates streamed updates and either delivers them, retries, or terminates the stream.
   *
   * @param updates The active wire update iterator.
   * @param subscription The accepted wire or logical subscription to clean up.
   * @param generation The connection generation used to fence late results.
   * @returns Completion when streaming or recovery terminates.
   */
  async consumeUpdates(
    updates: AsyncIterator<SubscriptionUpdate>,
    subscription: WireSubscription,
    generation: number,
  ): Promise<void> {
    let recovering = false;
    try {
      await this.#consumeStreamLoop(updates, subscription, generation);
    } catch (error) {
      if (this.#cancelled) return;
      if (this.#retryable(error) && this.#canRetry()) {
        recovering = true;
        void this.#recover(error, subscription).catch(() => undefined);
        return;
      }
      this.#failStreams(error, generation);
      try {
        await this.#cancelAfterFailure();
      } catch {
        // The stream's original terminal error remains observable; cleanup is best effort.
      }
    } finally {
      if (!recovering) {
        this.#updates.close();
        this.#lifecycle.close();
        this.#owner.remove(this);
        if (this.#streamIterator === updates) this.#streamIterator = undefined;
      }
    }
  }

  /**
   * Reads the active stream until cancellation or a terminal transport result.
   *
   * @param updates The active wire update iterator.
   * @param subscription The accepted subscription.
   * @param generation The connection generation used to fence late results.
   * @returns Completion when the stream ends or is cancelled.
   */
  async #consumeStreamLoop(
    updates: AsyncIterator<SubscriptionUpdate>,
    subscription: WireSubscription,
    generation: number,
  ): Promise<void> {
    for (;;) {
      const next = await ClientTerminalValues.raceTerminal(updates.next(), this.#controller.signal);
      if (next.done)
        throw new SubscriptionStreamEndedError("subscription stream ended unexpectedly.");
      if (this.#cancelled || generation !== this.#generation) return;
      await this.#acceptStreamUpdate(next.value, subscription, generation);
    }
  }

  /**
   * Validates and delivers one post-readiness stream update.
   *
   * @param update The received wire update.
   * @param subscription The accepted subscription.
   * @param generation The connection generation for lifecycle notices.
   * @returns Completion after the update is delivered.
   */
  async #acceptStreamUpdate(
    update: SubscriptionUpdate,
    subscription: WireSubscription,
    generation: number,
  ): Promise<void> {
    this.#validateStreamUpdate(update, subscription);
    if (
      update.response?.status?.status.case === "error" &&
      update.response.status.status.value.type === "backend-unavailable" &&
      update.update.case === undefined
    ) {
      this.#pushLifecycle({ state: "gapPossible", generation });
      return;
    }
    if (this.#options.kind === "receptor" && update.response?.status?.status.case === "error")
      throw new ClientProtocolError("subscription update response is not OK.");
    if (this.#options.kind === "receptor") {
      if (BrowserClientValues.hasActualUpdate(update)) {
        this.#firstUpdateSeen = true;
        this.#clearFirstUpdateTimer();
      }
      await this.#dispatchReceptor(update);
      return;
    }
    const delivery = BrowserClientValues.freezeDelivery({
      kind: "update",
      update: clone(SubscriptionUpdateSchema, update),
    });
    this.#pushUpdate(delivery, () => toBinary(SubscriptionUpdateSchema, update).byteLength);
  }

  /**
   * Checks the accepted subscription and target index before callback dispatch.
   *
   * @param update The received wire update.
   * @param subscription The accepted wire subscription.
   */
  #validateStreamUpdate(update: SubscriptionUpdate, subscription: WireSubscription): void {
    const topic = subscription.topic;
    if (topic === undefined)
      throw new ClientProtocolError("accepted subscription topic is missing.");
    BrowserClientValues.validateSubscription(update.subscription, topic, true);
    if (update.subscription?.id?.value !== subscription.id?.value)
      throw new ClientProtocolError(
        "subscription update ID does not match the accepted subscription.",
      );
    if (update.update.case === undefined && update.response?.status?.status.case === "ok")
      throw new ClientProtocolError("subscription stream sent a duplicate activation ACK.");
    if (
      !Number.isSafeInteger(update.targetIndex) ||
      update.targetIndex < 0 ||
      update.targetIndex >= topic.target.length
    )
      throw new ClientProtocolError("subscription update target index is outside the Topic.");
  }

  /**
   * Decodes one indexed update and invokes only its matching callback target.
   *
   * @param update The validated wire update.
   * @returns Completion after the target callback finishes.
   */
  async #dispatchReceptor(update: SubscriptionUpdate): Promise<void> {
    if (this.#options.kind !== "receptor") return;
    const destinations = this.#options.routes[update.targetIndex];
    if (destinations === undefined || destinations.length === 0)
      throw new ClientProtocolError("subscription update target index is outside the Topic.");
    for (const { receptor, schema } of destinations) {
      if (receptor instanceof EventReceptor) {
        await this.#dispatchEvents(receptor, schema, update);
      } else await this.#dispatchStates(receptor, update);
    }
  }

  /**
   * Decodes the selected Event payload and invokes its registered callbacks.
   *
   * @param receptor The matching Event target.
   * @param schema The schema selected by its wire target.
   * @param update The indexed wire update.
   * @returns Completion after Event callbacks.
   */
  async #dispatchEvents(
    receptor: EventReceptor<readonly GenMessage<Message>[]>,
    schema: GenMessage<Message> | undefined,
    update: SubscriptionUpdate,
  ): Promise<void> {
    if (update.update.case !== "eventUpdates")
      throw new ClientProtocolError("Event target received an Entity update.");
    if (schema === undefined) throw new ClientProtocolError("Event target schema is missing.");
    for (const event of update.update.value.event) {
      const packed = event.message;
      if (packed?.typeUrl !== TypeUrls.derive(schema))
        throw new ClientProtocolError("Event update type does not match its Topic target.");
      const decoded = this.#decodeReceptor(schema, packed.value);
      for (const callback of receptor.callbacks)
        await this.#invokeReceptor(() => callback(decoded, event.context));
    }
  }

  /**
   * Decodes Entity state updates and removal identifiers for one target.
   *
   * @param receptor The matching Entity state target.
   * @param update The indexed wire update.
   * @returns Completion after state callbacks.
   */
  async #dispatchStates(
    receptor: StateReceptor<GenMessage<Message>>,
    update: SubscriptionUpdate,
  ): Promise<void> {
    if (update.update.case !== "entityUpdates")
      throw new ClientProtocolError("Entity target received an Event update.");
    for (const entity of update.update.value.update) {
      if (entity.kind.case === "state") {
        const packed = entity.kind.value;
        if (packed.typeUrl !== TypeUrls.derive(receptor.schema))
          throw new ClientProtocolError("Entity update type does not match its Topic target.");
        const decoded = this.#decodeReceptor(receptor.schema, packed.value);
        for (const callback of receptor.callbacks)
          await this.#invokeReceptor(() => callback(decoded));
      } else if (entity.kind.case === "noLongerMatching") {
        const id = this.#decodeStateId(receptor, entity.id);
        for (const callback of receptor.removals) await this.#invokeReceptor(() => callback(id));
      } else throw new ClientProtocolError("Entity update kind is missing.");
    }
  }

  /**
   * Decodes a removed Entity identifier through the state ID field.
   *
   * @param receptor The state target.
   * @param packed The wire identifier.
   * @returns The decoded identifier.
   */
  #decodeStateId(receptor: StateReceptor<GenMessage<Message>>, packed: Any | undefined): never {
    if (packed === undefined) throw new ClientProtocolError("Entity update ID is missing.");
    const field = receptor.schema.fields[0];
    if (field === undefined) throw new ClientProtocolError("Entity state ID field is missing.");
    if (field.fieldKind === "message" && field.message.typeName === AnySchema.typeName) {
      if (
        typeof packed.typeUrl !== "string" ||
        packed.typeUrl.length === 0 ||
        !(packed.value instanceof Uint8Array)
      )
        throw new ClientProtocolError("Entity update Any ID is malformed.");
      return packed as never;
    }
    const schema =
      field.fieldKind === "message"
        ? (field.message as GenMessage<Message>)
        : field.fieldKind === "scalar"
          ? ReceptorWire.scalarSchema(field.scalar)
          : undefined;
    if (schema === undefined || packed.typeUrl !== TypeUrls.derive(schema))
      throw new ClientProtocolError("Entity update ID type does not match its state schema.");
    const decoded = this.#decodeReceptor(schema, packed.value);
    return (field.fieldKind === "message" ? decoded : Reflect.get(decoded, "value")) as never;
  }

  /**
   * Decodes a wire payload and rejects malformed bytes as a protocol failure.
   *
   * @typeParam Schema The generated payload schema.
   * @param schema The expected payload schema.
   * @param bytes The received Protobuf bytes.
   * @returns The decoded payload.
   */
  #decodeReceptor<Schema extends GenMessage<Message>>(
    schema: Schema,
    bytes: Uint8Array,
  ): MessageShape<Schema> {
    try {
      return fromBinary(schema, bytes);
    } catch {
      throw new ClientProtocolError("subscription payload has invalid Protobuf bytes.");
    }
  }

  /**
   * Calls the application callback and reports its error without stopping the stream.
   *
   * @param callback The selected delivery callback.
   * @returns Completion after callback delivery or error notification.
   */
  async #invokeReceptor(callback: () => void | Promise<void>): Promise<void> {
    try {
      await callback();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      try {
        if (this.#options.kind === "receptor" && this.#options.onConsumingError !== undefined)
          await this.#options.onConsumingError(failure);
        else console.error(failure);
      } catch (notificationError) {
        console.error(notificationError);
      }
    }
  }

  /**
   * Accepts transport and unexpected stream-end errors for bounded recovery.
   *
   * @param error The failure to propagate or classify.
   * @returns Whether the failure permits another connection attempt.
   */
  #retryable(error: unknown): boolean {
    if (error instanceof ConnectError) {
      if (error.code === Code.NotFound) {
        const unknownReason: number = SubscriptionValidationError.UNKNOWN_SUBSCRIPTION;
        return error
          .findDetails(ErrorSchema)
          .some(
            (detail) =>
              detail.type === "spine.client.SubscriptionValidationError" &&
              detail.code === unknownReason,
          );
      }
      return (
        error.code === Code.Unavailable ||
        error.code === Code.DeadlineExceeded ||
        error.code === Code.Aborted ||
        error.code === Code.Internal ||
        error.code === Code.Unknown
      );
    }
    return (
      error instanceof SubscriptionStreamEndedError ||
      (error instanceof Error &&
        !(error instanceof ClientProtocolError) &&
        !(error instanceof SubscriptionActivationTimeoutError))
    );
  }

  /**
   * Restores the retry episode after a stable connection and checks attempt and time limits.
   *
   * @returns Whether the recovery episode still has attempts and time.
   */
  #canRetry(): boolean {
    const now = this.#runtime.scheduler.now();
    const connectedAt = this.#connectedAt;
    this.#connectedAt = undefined;
    if (connectedAt !== undefined && now - connectedAt >= this.#runtime.retryPolicy.maxElapsedMs) {
      this.#retryAttempt = 0;
      this.#retryStartedAt = undefined;
    }
    this.#retryStartedAt ??= now;
    return this.#retryAttempt < this.#runtime.retryPolicy.maxAttempts && !this.#elapsed();
  }

  /**
   * Checks whether the current recovery episode exhausted its time budget.
   *
   * @returns Whether the recovery deadline has elapsed.
   */
  #elapsed(): boolean {
    return (
      this.#runtime.scheduler.now() - (this.#retryStartedAt ?? 0) >=
      this.#runtime.retryPolicy.maxElapsedMs
    );
  }

  /**
   * Retries with bounded delays, refreshes credentials, and resynchronizes entity state.
   *
   * @param error The failure to propagate or classify.
   * @param previousWire The prior accepted wire to cancel before retry.
   * @returns Completion after reconnection or terminal failure.
   */
  async #recover(error: unknown, previousWire: WireSubscription | undefined): Promise<void> {
    let failure = error;
    let wire: WireSubscription | undefined = previousWire;
    let generation = this.#generation;
    try {
      while (this.#retryable(failure) && this.#canRetry()) {
        const attempt = ++this.#retryAttempt;
        generation = ++this.#generation;
        await this.#disposeLateIterator();
        if (wire !== undefined) await this.#cancelWireOnce(wire);
        await this.#waitRetry(attempt, failure);
        this.#pushLifecycle({ state: "connecting", generation, attempt });
        try {
          const { subscription, iterator } = await this.#subscribeWire(generation);
          if (this.#options.kind === "entity") await this.#resynchronizeEntity(generation);
          if (this.#options.kind === "receptor") await this.#resynchronizeReceptors(generation);
          if (this.#hasEventTarget()) this.#pushLifecycle({ state: "gapPossible", generation });
          this.#pushLifecycle({ state: "connected", generation });
          this.#connectedAt = this.#runtime.scheduler.now();
          void this.consumeUpdates(iterator, subscription, generation).catch(() => undefined);
          return;
        } catch (retryFailure) {
          failure = retryFailure;
          wire = this.#wire;
        }
      }
      throw failure;
    } catch (recoveryError) {
      await this.#recoveryFailure(error, recoveryError, generation);
    }
  }

  /**
   * Checks whether a reconnect may have lost selected Events.
   *
   * @returns Whether this Topic selects at least one Event target.
   */
  #hasEventTarget(): boolean {
    return (
      this.#options.kind === "event" ||
      (this.#options.kind === "receptor" &&
        this.#options.receptors.some((receptor) => receptor instanceof EventReceptor))
    );
  }

  /**
   * Waits for the retry delay and refreshes credentials within the same deadline.
   *
   * @param attempt The retry ordinal.
   * @param failure The previous transient failure.
   * @returns Completion when another wire attempt may begin.
   */
  async #waitRetry(attempt: number, failure: unknown): Promise<void> {
    const delay = this.#runtime.retryPolicy.delayMs(attempt);
    if (!Number.isSafeInteger(delay) || delay <= 0)
      throw new ClientProtocolError("subscription retry delay must be a positive safe integer.");
    await ClientTerminalValues.raceTerminal(
      this.#runtime.scheduler.wait(delay, this.#controller.signal),
      this.#controller.signal,
    );
    if (this.#controller.signal.aborted) throw this.#controller.signal.reason;
    if (this.#elapsed()) throw failure;
    await ClientTerminalValues.raceTerminal(
      this.#owner.onReauthenticateBeforeReconnect(
        this.#controller.signal,
        this.#remainingRetryMs(),
      ),
      this.#controller.signal,
    );
    if (this.#elapsed()) throw failure;
  }

  /**
   * Stops an exhausted recovery while containing cleanup failure.
   *
   * @param original The failure that started this retry episode.
   * @param recoveryError The final retry failure.
   * @param generation The final connection generation.
   * @returns Rejection with the final terminal failure.
   */
  async #recoveryFailure(
    original: unknown,
    recoveryError: unknown,
    generation: number,
  ): Promise<never> {
    if (this.#cancelled) throw recoveryError;
    const terminalError = recoveryError instanceof Error ? recoveryError : original;
    await this.#disposeLateIterator();
    this.#failStreams(terminalError, generation);
    try {
      await this.#cancelAfterFailure();
    } catch {
      // The terminal failure remains observable when cleanup fails.
    } finally {
      this.#updates.close();
      this.#lifecycle.close();
      this.#owner.remove(this);
    }
    throw terminalError;
  }

  /**
   * Calculates the remaining credential refresh budget for this recovery episode.
   *
   * @returns Positive milliseconds left for credential refresh.
   */
  #remainingRetryMs(): number {
    const elapsed = this.#runtime.scheduler.now() - (this.#retryStartedAt ?? 0);
    const remaining = this.#runtime.retryPolicy.maxElapsedMs - elapsed;
    if (!Number.isSafeInteger(remaining) || remaining <= 0)
      throw new ClientProtocolError("subscription reauthentication retry deadline is exhausted.");
    return remaining;
  }

  /**
   * Reads authoritative entity state before resumed updates can enter the queue.
   *
   * @param generation The connection generation used to fence late results.
   * @returns Completion after authoritative state enters the update queue.
   */
  async #resynchronizeEntity(generation: number): Promise<void> {
    let query: Query;
    try {
      const source = this.#options.kind === "entity" ? this.#options.queryOnReconnect() : undefined;
      if (source === undefined) throw new Error("entity recovery query is missing.");
      query = clone(QuerySchema, "build" in source ? source.build() : source);
    } catch (error) {
      throw new ClientProtocolError(`authoritative query could not be prepared: ${String(error)}`);
    }
    if (!this.#topic.target.some((target) => BrowserClientValues.sameTarget(query.target, target)))
      throw new ClientProtocolError(
        "authoritative query target does not match the subscription topic.",
      );
    const topicContext = this.#topic.context;
    if (topicContext === undefined)
      throw new ClientProtocolError("subscription topic context is missing.");
    query.context = clone(ActorContextSchema, topicContext);
    this.#pushLifecycle({ state: "resynchronizing", generation });
    const pending = createClient(QueryService, this.#owner.transport).read(query, {
      signal: this.#controller.signal,
    });
    const response = await ClientTerminalValues.raceTerminal(pending, this.#controller.signal);
    if (response.response?.status?.status.case !== "ok")
      throw new ClientProtocolError("authoritative query response is not OK.");
    if (this.#cancelled || generation !== this.#generation) return;
    this.#pushUpdate(
      BrowserClientValues.freezeResynchronization({
        kind: "resynchronization",
        response: clone(QueryResponseSchema, response),
      }),
      () => toBinary(QueryResponseSchema, response).byteLength,
    );
  }

  /**
   * Reads every Entity target before invoking any mixed Topic recovery callbacks.
   *
   * @param generation The connection generation that fences late query responses.
   * @returns Completion after every valid current-state callback.
   */
  async #resynchronizeReceptors(generation: number): Promise<void> {
    if (this.#options.kind !== "receptor") return;
    const stateReceptors = this.#options.receptors.filter(
      (receptor): receptor is StateReceptor<GenMessage<Message>> =>
        receptor instanceof StateReceptor && receptor.resynchronizations.length > 0,
    );
    if (stateReceptors.length === 0) return;
    this.#pushLifecycle({ state: "resynchronizing", generation });
    const responses = await Promise.all(
      stateReceptors.map((receptor) => this.#readReceptor(receptor)),
    );
    if (this.#cancelled || generation !== this.#generation) return;
    const decoded = responses.map(({ receptor, response }) => ({
      receptor,
      states: response.message.map(({ state }) => {
        if (state?.typeUrl !== TypeUrls.derive(receptor.schema))
          throw new ClientProtocolError(
            "authoritative state type does not match its Topic target.",
          );
        return this.#decodeReceptor(receptor.schema, state.value);
      }),
    }));
    this.#firstUpdateSeen = true;
    this.#clearFirstUpdateTimer();
    for (const { receptor, states } of decoded)
      for (const callback of receptor.resynchronizations)
        await this.#invokeReceptor(() => callback(states));
  }

  /**
   * Reads current matching state for one Entity target.
   *
   * @param receptor The state target to query.
   * @returns The checked response paired with its target.
   */
  async #readReceptor(receptor: StateReceptor<GenMessage<Message>>): Promise<{
    receptor: StateReceptor<GenMessage<Message>>;
    response: QueryResponse;
  }> {
    const topicContext = this.#topic.context;
    if (topicContext === undefined)
      throw new ClientProtocolError("subscription topic context is missing.");
    const query = ReceptorWire.query(receptor);
    if (!this.#topic.target.some((target) => BrowserClientValues.sameTarget(query.target, target)))
      throw new ClientProtocolError(
        "authoritative query target does not match the subscription topic.",
      );
    query.context = clone(ActorContextSchema, topicContext);
    const response = await ClientTerminalValues.raceTerminal(
      createClient(QueryService, this.#owner.transport).read(query, {
        signal: this.#controller.signal,
      }),
      this.#controller.signal,
    );
    if (response.response?.status?.status.case !== "ok")
      throw new ClientProtocolError("authoritative query response is not OK.");
    return { receptor, response };
  }

  /**
   * Cancels the accepted wire and unregisters a terminally failed stream.
   *
   * @returns Completion after wire cancellation and deregistration.
   */
  async #cancelAfterFailure(): Promise<void> {
    this.#cancelled = true;
    try {
      if (this.#wire !== undefined) await this.#cancelWireOnce(this.#wire);
    } finally {
      this.#owner.remove(this);
    }
  }

  /**
   * Rejects an update when a configured delivery queue limit is exceeded.
   *
   * @param value The live update or authoritative recovery delivery.
   * @param measure Returns the serialized byte charge when the queue needs it.
   */
  #pushUpdate(value: SubscriptionDelivery, measure: () => number): void {
    const error = this.#updates.push(value, measure);
    if (error !== undefined) throw error;
    if (value.kind === "resynchronization" || BrowserClientValues.hasActualUpdate(value.update)) {
      this.#firstUpdateSeen = true;
      this.#clearFirstUpdateTimer();
    }
  }

  /**
   * Rejects a lifecycle notice when its bounded queue overflows.
   *
   * @param value The lifecycle transition to announce.
   */
  #pushLifecycle(value: SubscriptionLifecycle): void {
    if (this.#options.kind === "receptor") {
      this.#latestLifecycle = value;
      if (!this.#lifecycleObserved) return;
    }
    const error = this.#lifecycle.push(value);
    if (error !== undefined) throw error;
  }

  /**
   * Publishes one terminal failure, preserving overflow as a queue error.
   *
   * @param error The failure to propagate or classify.
   * @param generation The connection generation used to fence late results.
   */
  #failStreams(error: unknown, generation: number): void {
    if (this.#terminal) return;
    this.#clearFirstUpdateTimer();
    const terminalError = error instanceof Error ? error : new Error(String(error));
    if (this.#options.kind === "receptor") {
      const callback = this.#options.onStreamingError;
      if (callback === undefined) console.error(terminalError);
      else
        void Promise.resolve()
          .then(() => callback(terminalError))
          .catch((notificationError: unknown) => {
            console.error(notificationError);
          });
    }
    this.#updates.fail(terminalError);
    if (this.#options.kind === "receptor") {
      this.#finishLifecycle({ state: "failed", generation, error: terminalError });
      return;
    }
    if (terminalError instanceof SubscriptionBufferOverflowError) {
      this.#terminal = true;
      this.#lifecycle.fail(terminalError);
      return;
    }
    this.#terminal = true;
    this.#finishLifecycle({
      state: "failed",
      generation,
      error: terminalError,
    });
  }

  /**
   * Adds a terminal lifecycle notice without replacing admitted notices.
   *
   * @param value The final closed or failed lifecycle transition.
   */
  #finishLifecycle(value: SubscriptionLifecycle): void {
    if (this.#options.kind === "receptor") {
      this.#terminal = true;
      this.#latestLifecycle = value;
      if (this.#lifecycleObserved) this.#lifecycle.finish(value);
      return;
    }
    if (this.#terminal && value.state === "closed") return;
    this.#terminal = true;
    this.#lifecycle.finish(value);
  }

  /**
   * Returns an in-flight remote cancellation and clears failed attempts for a later retry.
   *
   * @param subscription The accepted wire or logical subscription to clean up.
   * @returns The shared remote cancellation promise for this wire.
   */
  #cancelWireOnce(subscription: WireSubscription): Promise<void> {
    if (this.#wireCleanup?.wire === subscription) return this.#wireCleanup.promise;
    const promise = this.#owner.cancelWire(subscription);
    this.#wireCleanup = { wire: subscription, promise };
    void promise.catch(() => {
      if (this.#wireCleanup?.promise === promise) this.#wireCleanup = undefined;
    });
    return promise;
  }

  /**
   * Calls iterator return with a bounded wait so local termination can proceed.
   *
   * @returns Completion after bounded iterator disposal.
   */
  async #disposeLateIterator(): Promise<void> {
    const iterator = this.#streamIterator;
    if (iterator === undefined) return;
    this.#streamIterator = undefined;
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve(iterator.return?.()).catch(() => undefined),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, CLEANUP_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    } catch {
      // Local terminal state must not depend on a non-cooperative iterator.
    }
  }
}

/**
 * Exposes callback subscription control without the raw delivery queue.
 */
class CallbackHandle implements ObservationHandle {
  readonly #subscription: TopicSubscription;

  /**
   * Captures the active Topic subscription.
   *
   * @param subscription The callback Topic subscription.
   */
  constructor(subscription: TopicSubscription) {
    this.#subscription = subscription;
  }

  /**
   * Exposes lifecycle notices when an application starts reading them.
   *
   * @returns The lifecycle stream.
   */
  get lifecycle(): AsyncIterable<SubscriptionLifecycle> {
    return this.#subscription.lifecycle;
  }

  /**
   * Activates the callback Topic.
   *
   * @param options Optional cancellation and activation deadline.
   * @returns Completion after readiness.
   */
  activate(options?: SubscriptionActivationOptions): Promise<void> {
    return this.#subscription.activate(options);
  }

  /**
   * Cancels the callback Topic.
   *
   * @returns Completion after cleanup.
   */
  cancel(): Promise<void> {
    return this.#subscription.cancel();
  }
}

/**
 * Combines several Event topics into one logical subscription.
 */
class GroupSubscription implements Subscription {
  readonly #members: readonly TopicSubscription[];

  readonly #updates: BoundedChannel<SubscriptionDelivery>;

  readonly #lifecycle: BoundedChannel<SubscriptionLifecycle>;

  readonly #controller = new AbortController();

  readonly #options: Pick<
    EventSubscriptionOptions,
    "firstUpdateTimeoutMs" | "onFirstUpdateTimeout"
  >;

  readonly #owner: ClientOwner;

  readonly #deferFirstUpdate: boolean;

  #activation: Promise<void> | undefined;

  #cancellation: Promise<void> | undefined;

  #firstTimer: ReturnType<typeof setTimeout> | undefined;

  #firstSeen = false;

  #firstExpired = false;

  #closed = false;

  #failed = false;

  /**
   * Registers an inactive group and creates one local member per Event topic.
   *
   * @param owner The client lifecycle coordinator.
   * @param topics Distinct Event topics.
   * @param signal The request cancellation signal.
   * @param options Optional first-update notification.
   * @param runtime Validated queue and retry settings.
   * @param deferFirstUpdate Whether posting starts the first-update timer.
   */
  constructor(
    owner: ClientOwner,
    topics: readonly Topic[],
    signal: AbortSignal,
    options: Pick<EventSubscriptionOptions, "firstUpdateTimeoutMs" | "onFirstUpdateTimeout">,
    runtime: RequiredSubscriptionRuntimeOptions,
    deferFirstUpdate = false,
  ) {
    this.#owner = owner;
    this.#options = options;
    this.#deferFirstUpdate = deferFirstUpdate;
    this.#updates = new BrowserClientValues.BoundedChannel(
      "subscription update",
      runtime.updateCapacity,
      runtime.updateByteCapacity,
    );
    this.#lifecycle = new BrowserClientValues.BoundedChannel(
      "subscription lifecycle",
      runtime.lifecycleCapacity,
    );
    this.#members = topics.map(
      (topic) => new TopicSubscription(owner, topic, signal, { kind: "event" }, runtime),
    );
    owner.add(this);
  }

  /**
   * Exposes one stream of selected Event deliveries.
   *
   * @returns Deliveries from every selected Event member.
   */
  get updates(): AsyncIterable<SubscriptionDelivery> {
    return this.#updates;
  }

  /**
   * Exposes one independent logical lifecycle stream.
   *
   * @returns Lifecycle notices for the logical group.
   */
  get lifecycle(): AsyncIterable<SubscriptionLifecycle> {
    return this.#lifecycle;
  }

  /**
   * Activates all members under the first caller's shared deadline.
   *
   * @param options The first activation caller's cancellation and deadline.
   * @returns Completion when every member has acknowledged readiness.
   */
  activate(options: SubscriptionActivationOptions = {}): Promise<void> {
    BrowserClientValues.optionalDuration(options.activationTimeoutMs, "activation timeout");
    this.#owner.assertOpen();
    if (this.#closed) return Promise.reject(new ClientProtocolError("subscription is cancelled."));
    return (this.#activation ??= this.#activateOwned(options));
  }

  /**
   * Starts the first-update timer immediately before a helper posts its Command.
   */
  startFirstUpdateTimer(): void {
    const delay = this.#options.firstUpdateTimeoutMs;
    if (
      delay === undefined ||
      this.#closed ||
      this.#firstSeen ||
      this.#firstExpired ||
      this.#firstTimer !== undefined
    )
      return;
    this.#firstTimer = setTimeout(() => {
      this.#firstTimer = undefined;
      if (this.#closed || this.#firstSeen) return;
      this.#firstExpired = true;
      const callback = this.#options.onFirstUpdateTimeout;
      if (callback === undefined) return;
      void Promise.resolve()
        .then(() => callback(this))
        .catch((error: unknown) => {
          if (!this.#closed)
            this.#lifecycle.pushNotice({
              state: "notificationFailed",
              generation: 1,
              error: error instanceof Error ? error : new Error(String(error)),
            });
        });
    }, delay);
  }

  /**
   * Stops local delivery immediately and retries failed remote cancellation on later calls.
   *
   * @returns Completion after this cancellation attempt.
   */
  cancel(): Promise<void> {
    if (this.#cancellation !== undefined) return this.#cancellation;
    const attempt = this.#cancelOwned();
    this.#cancellation = attempt;
    void attempt.catch(() => {
      if (this.#cancellation === attempt) this.#cancellation = undefined;
    });
    return attempt;
  }

  /**
   * Starts one activation attempt and stops promptly at its deadline.
   *
   * @param options The first caller's activation options.
   * @returns Completion after all member readiness acknowledgements.
   */
  async #activateOwned(options: SubscriptionActivationOptions): Promise<void> {
    if (options.abortOn?.aborted) throw options.abortOn.reason;
    const abort = () => {
      this.#controller.abort(options.abortOn?.reason);
    };
    options.abortOn?.addEventListener("abort", abort, { once: true });
    const timeout =
      options.activationTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            this.#controller.abort(new SubscriptionActivationTimeoutError());
          }, options.activationTimeoutMs);
    try {
      this.#pushLifecycle({ state: "connecting", generation: 1, attempt: 0 });
      const pending = Promise.all(
        this.#members.map((member) => member.activate({ abortOn: this.#controller.signal })),
      );
      await ClientTerminalValues.raceTerminal(pending, this.#controller.signal);
      if (this.#closed) throw new ClientProtocolError("subscription is cancelled.");
      this.#pushLifecycle({ state: "connected", generation: 1 });
      if (!this.#deferFirstUpdate) this.startFirstUpdateTimer();
      for (const member of this.#members) {
        void this.#readUpdates(member);
        void this.#readLifecycle(member);
      }
    } catch (error) {
      this.#fail(error);
      throw error;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      options.abortOn?.removeEventListener("abort", abort);
    }
  }

  /**
   * Reads one member's deliveries into the logical output.
   *
   * @param member The activated Event member.
   * @returns Completion when that member ends.
   */
  async #readUpdates(member: TopicSubscription): Promise<void> {
    try {
      for await (const delivery of member.updates) {
        if (this.#closed) return;
        const error = this.#updates.push(delivery, () =>
          delivery.kind === "update"
            ? toBinary(SubscriptionUpdateSchema, delivery.update).byteLength
            : toBinary(QueryResponseSchema, delivery.response).byteLength,
        );
        if (error !== undefined) throw error;
        if (
          delivery.kind === "resynchronization" ||
          BrowserClientValues.hasActualUpdate(delivery.update)
        ) {
          this.#firstSeen = true;
          this.#clearTimer();
        }
      }
      if (!this.#closed) throw new SubscriptionStreamEndedError("group member ended unexpectedly.");
    } catch (error) {
      this.#fail(error);
    }
  }

  /**
   * Reads nonterminal member notices and detects terminal member failure.
   *
   * @param member The activated Event member.
   * @returns Completion when that member ends.
   */
  async #readLifecycle(member: TopicSubscription): Promise<void> {
    try {
      for await (const notice of member.lifecycle) {
        if (this.#closed) return;
        if (notice.state === "failed") {
          this.#fail(notice.error);
          return;
        }
        if (notice.state === "closed") {
          this.#fail(new SubscriptionStreamEndedError("group member closed unexpectedly."));
          return;
        }
        if (notice.state !== "connecting" && notice.state !== "connected")
          this.#pushLifecycle(notice);
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  /**
   * Records the first terminal error and closes the logical subscription.
   *
   * @param error The member or queue failure.
   */
  #fail(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#failed = true;
    this.#clearTimer();
    const failure = error instanceof Error ? error : new Error(String(error));
    this.#updates.fail(failure);
    this.#lifecycle.finish({ state: "failed", generation: 1, error: failure });
    void this.cancel().catch(() => undefined);
  }

  /**
   * Closes local streams and attempts cancellation of every member.
   *
   * @returns Completion after all remote cancellation attempts.
   */
  async #cancelOwned(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    this.#controller.abort();
    this.#updates.discard();
    if (!this.#failed) this.#lifecycle.finish({ state: "closed", generation: 1 });
    const results = await Promise.allSettled(this.#members.map((member) => member.cancel()));
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (failures.length > 0) throw new AggregateError(failures, "Group cancellation failed.");
    this.#owner.remove(this);
  }

  /**
   * Clears any pending first-update notice.
   */
  #clearTimer(): void {
    if (this.#firstTimer !== undefined) clearTimeout(this.#firstTimer);
    this.#firstTimer = undefined;
  }

  /**
   * Admits a lifecycle notice or fails the group when its queue overflows.
   *
   * @param value The logical lifecycle notice.
   */
  #pushLifecycle(value: SubscriptionLifecycle): void {
    const error = this.#lifecycle.push(value);
    if (error !== undefined) throw error;
  }
}

const CLEANUP_TIMEOUT_MS = 1_000;

const ClientTerminalValues = Object.freeze({
  /**
   * Completes an operation when it completes or its local abort signal fires.
   *
   * @typeParam Value The value type carried through reading or delivery.
   * @param pending The unresolved operation raced against cancellation.
   * @param signal The abort signal for this operation.
   * @param onTerminal The cleanup callback if cancellation wins.
   * @returns The operation result unless local cancellation settles first.
   */
  raceTerminal<Value>(
    pending: Promise<Value>,
    signal: AbortSignal,
    onTerminal?: () => void,
  ): Promise<Value> {
    if (signal.aborted) {
      void pending.catch(() => undefined);
      onTerminal?.();
      return Promise.reject(ClientTerminalValues.abortError(signal));
    }
    const terminal = Promise.withResolvers<never>();
    const abort = () => {
      terminal.reject(ClientTerminalValues.abortError(signal));
    };
    signal.addEventListener("abort", abort, { once: true });
    return Promise.race([pending, terminal.promise])
      .catch((error: unknown) => {
        if (signal.aborted) onTerminal?.();
        throw error;
      })
      .finally(() => {
        signal.removeEventListener("abort", abort);
      });
  },

  /**
   * Converts an abort reason into a stable Error for terminal propagation.
   *
   * @param signal The abort signal for this operation.
   * @returns An Error preserving a usable abort reason.
   */
  abortError(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) return reason;
    if (typeof reason === "string") return new Error(reason);
    if (typeof reason === "number" || typeof reason === "boolean" || typeof reason === "bigint")
      return new Error(String(reason));
    return new Error("operation aborted.");
  },

  /**
   * Cancels a wire accepted after its local subscription has already terminated.
   *
   * @param pending The unresolved operation raced against cancellation.
   * @param transport The Connect transport used for remote cancellation.
   */
  cancelLateSubscription(pending: Promise<WireSubscription>, transport: Transport): void {
    void pending
      .then((subscription) => ClientTerminalValues.cancelWire(transport, subscription))
      .catch(() => undefined);
  },

  /**
   * Sends remote cancellation with a bounded cleanup deadline.
   *
   * @param transport The Connect transport used for remote cancellation.
   * @param subscription The accepted wire or logical subscription to clean up.
   * @returns Completion after bounded remote cancellation.
   */
  async cancelWire(transport: Transport, subscription: WireSubscription): Promise<void> {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new ClientProtocolError("subscription cleanup timed out."));
      }, CLEANUP_TIMEOUT_MS);
    });
    const remote = createClient(SubscriptionService, transport).cancel(subscription, {
      signal: controller.signal,
    });
    void remote.catch(() => undefined);
    try {
      await Promise.race([remote, timedOut]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  },
});

/**
 * Holds validated optional update limits, lifecycle queue limit, retry policy, and scheduler.
 */
interface RequiredSubscriptionRuntimeOptions {
  readonly updateCapacity: number | undefined;
  readonly updateByteCapacity: number | undefined;
  readonly lifecycleCapacity: number;
  readonly retryPolicy: SubscriptionRetryPolicy;
  readonly scheduler: SubscriptionScheduler;
}

/**
 * Builds browser-client request, subscription, and immutable wire values.
 */
const BrowserClientValues = Object.freeze({
  /**
   * Validates an optional finite duration before a subscription starts remote work.
   *
   * @param value The configured duration.
   * @param name The option label.
   */
  optionalDuration(value: number | undefined, name: string): void {
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
    )
      throw new TypeError(`Client subscription ${name} must be 1..2147483647 milliseconds.`);
  },

  /**
   * Returns distinct Event schemas by their canonical Spine type URL.
   *
   * @param schemas The selected generated Event and rejection schemas.
   * @returns Distinct schemas in application order.
   */
  uniqueSchemas(schemas: readonly GenMessage<Message>[]): readonly GenMessage<Message>[] {
    const unique = new Map<string, GenMessage<Message>>();
    for (const schema of schemas) unique.set(TypeUrls.derive(schema), schema);
    if (unique.size === 0)
      throw new TypeError("At least one Event or rejection schema is required.");
    return [...unique.values()];
  },

  /**
   * Creates Event topics with optional immediate Command-origin filters.
   *
   * @param schemas The selected generated Event schemas.
   * @param context The actor context for this request.
   * @param origin The exact posted Command origin when filtering outcomes.
   * @returns One topic per distinct schema.
   */
  eventTopics(
    schemas: readonly GenMessage<Message>[],
    context: ActorContext,
    origin?: import("@spine-event-engine/proto").Origin,
  ): readonly Topic[] {
    return [
      create(TopicSchema, {
        id: create(TopicIdSchema, { value: crypto.randomUUID() }),
        context: clone(ActorContextSchema, context),
        target: BrowserClientValues.uniqueSchemas(schemas).map((schema) =>
          this.eventTarget(schema, origin),
        ),
      }),
    ];
  },

  /**
   * Creates one selected Event target with an optional exact Command Origin.
   * @param schema The domain Event schema.
   * @param origin The Command Origin when matching immediate outcomes.
   * @returns The Event target.
   */
  eventTarget(schema: GenMessage<Message>, origin?: import("@spine-event-engine/proto").Origin) {
    return create(TargetSchema, {
      type: TypeUrls.derive(schema),
      criterion:
        origin === undefined
          ? { case: "includeAll", value: true }
          : {
              case: "filters",
              value: create(TargetFiltersSchema, {
                filter: [
                  create(CompositeFilterSchema, {
                    operator: CompositeFilter_CompositeOperator.ALL,
                    filter: [
                      create(FilterSchema, {
                        fieldPath: create(FieldPathSchema, {
                          fieldName: ["context", "past_message"],
                        }),
                        operator: Filter_Operator.EQUAL,
                        value: AnyPacker.pack(OriginSchema, origin),
                      }),
                    ],
                  }),
                ],
              }),
            },
    });
  },

  /**
   * Applies validated optional update limits, retry policy, and scheduler defaults.
   *
   * @param options The optional queue capacities, retry policy, and scheduler.
   * @returns Validated queue limits, retry policy, and scheduler.
   */
  subscriptionRuntimeOptions(
    options: SubscriptionRuntimeOptions | undefined,
  ): RequiredSubscriptionRuntimeOptions {
    return {
      updateCapacity: BrowserClientValues.optionalPositiveSubscriptionOption(
        options?.updateBufferCapacity,
        "update buffer capacity",
      ),
      updateByteCapacity: BrowserClientValues.optionalPositiveSubscriptionOption(
        options?.updateBufferByteCapacity,
        "update buffer byte capacity",
      ),
      lifecycleCapacity: BrowserClientValues.positiveSubscriptionOption(
        options?.lifecycleBufferCapacity,
        32,
        "lifecycle buffer capacity",
      ),
      retryPolicy: BrowserClientValues.retryPolicy(options?.retryPolicy),
      scheduler: BrowserClientValues.scheduler(options?.scheduler),
    };
  },

  DEFAULT_RETRY_POLICY: {
    maxAttempts: 5,
    maxElapsedMs: 30_000,

    /**
     * Calculates a capped exponential delay with bounded random jitter.
     *
     * @param attempt The retry attempt starting at one.
     * @returns A positive retry delay in milliseconds.
     */
    delayMs(attempt: number): number {
      const bounded = Math.min(5_000, 250 * 2 ** Math.max(0, attempt - 1));
      return Math.min(5_000, Math.max(1, Math.round(bounded * (0.8 + Math.random() * 0.4))));
    },
  },

  DEFAULT_SUBSCRIPTION_SCHEDULER: {
    now: () => Math.floor(Time.monotonicTime()),
    wait: (delayMs: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(ClientTerminalValues.abortError(signal));
          return;
        }
        const timeout = setTimeout(resolve, delayMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timeout);
            reject(ClientTerminalValues.abortError(signal));
          },
          { once: true },
        );
      }),
  },

  /**
   * Checks retry counts, elapsed budget, and each produced delay.
   *
   * @param policy The supplied retry policy, if configured.
   * @returns A policy whose attempt limits and sampled delays are valid.
   */
  retryPolicy(policy: SubscriptionRetryPolicy | undefined): SubscriptionRetryPolicy {
    const resolved = policy ?? BrowserClientValues.DEFAULT_RETRY_POLICY;
    if (!Number.isSafeInteger(resolved.maxAttempts) || resolved.maxAttempts <= 0)
      throw new TypeError(
        "Client subscription retry max attempts must be a positive safe integer.",
      );
    if (!Number.isSafeInteger(resolved.maxElapsedMs) || resolved.maxElapsedMs <= 0)
      throw new TypeError(
        "Client subscription retry max elapsed time must be a positive safe integer.",
      );
    if (typeof resolved.delayMs !== "function")
      throw new TypeError("Client subscription retry delay must be a function.");
    for (let attempt = 1; attempt <= resolved.maxAttempts; attempt++) {
      const delay = resolved.delayMs(attempt);
      if (!Number.isSafeInteger(delay) || delay <= 0)
        throw new TypeError("Client subscription retry delay must be a positive safe integer.");
    }
    return resolved;
  },

  /**
   * Checks that a scheduler supplies a valid monotonic time and abortable wait.
   *
   * @param scheduler The supplied monotonic scheduler, if configured.
   * @returns A scheduler with valid time and wait functions.
   */
  scheduler(scheduler: SubscriptionScheduler | undefined): SubscriptionScheduler {
    const resolved = scheduler ?? BrowserClientValues.DEFAULT_SUBSCRIPTION_SCHEDULER;
    if (typeof resolved.now !== "function" || typeof resolved.wait !== "function")
      throw new TypeError("Client subscription scheduler must provide now() and wait().");
    const now = resolved.now();
    if (!Number.isSafeInteger(now) || now < 0)
      throw new TypeError(
        "Client subscription scheduler time must be a non-negative safe integer.",
      );
    return resolved;
  },

  /**
   * Returns a default and rejects invalid queue capacity values.
   *
   * @param value The configured capacity when present.
   * @param fallback The default value used when none was supplied.
   * @param name The queue label or option name used in errors.
   * @returns A positive safe integer capacity.
   */
  positiveSubscriptionOption(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved <= 0)
      throw new TypeError(`Client subscription ${name} must be a positive safe integer.`);
    return resolved;
  },

  /**
   * Validates an optional update queue limit.
   *
   * @param value The configured limit, if present.
   * @param name The option name used in errors.
   * @returns The positive safe integer limit or undefined.
   */
  optionalPositiveSubscriptionOption(value: number | undefined, name: string): number | undefined {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new TypeError(`Client subscription ${name} must be a positive safe integer.`);
    return value;
  },

  /**
   * Validates an explicit event or entity kind and a query for entity recovery.
   *
   * @param options The candidate subscription kind and recovery query.
   * @returns Options with an explicit kind and valid recovery query contract.
   */
  validateSubscriptionOptions(options: unknown): CreateSubscriptionOptions {
    if (
      options === null ||
      typeof options !== "object" ||
      !("kind" in options) ||
      (options.kind !== "event" && options.kind !== "entity")
    )
      throw new TypeError("Subscription kind must be 'event' or 'entity'.");
    const delay = "firstUpdateTimeoutMs" in options ? options.firstUpdateTimeoutMs : undefined;
    if (delay !== undefined && typeof delay !== "number")
      throw new TypeError("Subscription first update timeout must be a number.");
    BrowserClientValues.optionalDuration(delay, "first update timeout");
    if (
      delay !== undefined &&
      (!("onFirstUpdateTimeout" in options) || typeof options.onFirstUpdateTimeout !== "function")
    )
      throw new TypeError("Subscription first update timeout requires onFirstUpdateTimeout.");
    if (options.kind === "event") {
      if ("queryOnReconnect" in options)
        throw new TypeError("Event subscriptions must not provide an authoritative query.");
      return options as EventSubscriptionOptions;
    }
    if (!("queryOnReconnect" in options) || typeof options.queryOnReconnect !== "function")
      throw new TypeError("Entity subscriptions require an authoritative query.");
    return options as EntitySubscriptionOptions;
  },

  /**
   * Checks for actual Event or Entity updates, excluding empty wire notices.
   *
   * @param update The validated wire delivery.
   * @returns Whether an application update arrived.
   */
  hasActualUpdate(update: SubscriptionUpdate): boolean {
    switch (update.update.case) {
      case "eventUpdates":
        return update.update.value.event.some(
          (event) => event.message !== undefined && event.message.typeUrl.length > 0,
        );
      case "entityUpdates":
        return update.update.value.update.some(
          (entity) => entity.id !== undefined && entity.kind.case !== undefined,
        );
      default:
        return false;
    }
  },

  /**
   * Buffers one consumer stream within optional count and byte limits.
   *
   * @typeParam Value The value type carried through reading or delivery.
   */
  BoundedChannel: class BoundedChannel<Value> implements AsyncIterable<Value> {
    readonly #name: string;

    readonly #capacity: number | undefined;

    readonly #byteCapacity: number | undefined;

    readonly #incoming: Readonly<{ value: Value; bytes: number }>[] = [];

    readonly #outgoing: Readonly<{ value: Value; bytes: number }>[] = [];

    #bytes = 0;

    #consumer = false;

    #noticeUsed = false;

    #closed = false;

    #error: Error | undefined;

    #pending: PromiseWithResolvers<IteratorResult<Value>> | undefined;

    /**
     * Sets optional count and byte bounds for a single consumer queue.
     *
     * @param name The queue label or option name used in errors.
     * @param capacity The optional maximum count of buffered values.
     * @param byteCapacity The optional maximum buffered byte count.
     */
    constructor(name: string, capacity?: number, byteCapacity?: number) {
      this.#name = name;
      this.#capacity = capacity;
      this.#byteCapacity = byteCapacity;
    }

    /**
     * Admits a value or reports a closed stream or capacity overflow.
     *
     * @param value The value offered to the bounded queue.
     * @param measure Computes the serialized byte charge only when buffered under a byte limit.
     * @returns A protocol error when admission fails, otherwise undefined.
     */
    push(value: Value, measure?: () => number): ClientProtocolError | undefined {
      if (this.#closed || this.#error !== undefined)
        return new ClientProtocolError(`${this.#name} stream is closed.`);
      if (this.#pending !== undefined) {
        this.#pending.resolve({ done: false, value });
        this.#pending = undefined;
        return undefined;
      }
      if (
        this.#capacity !== undefined &&
        this.#incoming.length + this.#outgoing.length >= this.#capacity
      )
        return new SubscriptionBufferOverflowError(`${this.#name} buffer overflow.`);
      const bytes = this.#byteCapacity === undefined ? 0 : (measure?.() ?? 0);
      if (this.#byteCapacity !== undefined && this.#bytes + bytes > this.#byteCapacity) {
        return new SubscriptionBufferOverflowError(`${this.#name} buffer overflow.`);
      }
      this.#incoming.push({ value, bytes });
      this.#bytes += bytes;
      return undefined;
    }

    /**
     * Adds one extra lifecycle notice for a callback failure without stopping updates.
     *
     * @param value The callback failure notice.
     */
    pushNotice(value: Value): void {
      if (this.#closed || this.#error !== undefined || this.#noticeUsed) return;
      this.#noticeUsed = true;
      if (this.#pending !== undefined) {
        this.#pending.resolve({ done: false, value });
        this.#pending = undefined;
      } else {
        this.#incoming.push({ value, bytes: 0 });
      }
    }

    /**
     * Closes iteration after already admitted values have been consumed.
     */
    close(): void {
      this.#closed = true;
      if (this.#incoming.length + this.#outgoing.length === 0 && this.#error === undefined) {
        this.#pending?.resolve({ done: true, value: undefined });
        this.#pending = undefined;
      }
    }

    /**
     * Clears admitted values and ends iteration after explicit cancellation.
     */
    discard(): void {
      this.#closed = true;
      this.#incoming.length = 0;
      this.#outgoing.length = 0;
      this.#bytes = 0;
      if (this.#error === undefined) {
        this.#pending?.resolve({ done: true, value: undefined });
        this.#pending = undefined;
      }
    }

    /**
     * Adds one terminal notice after admitted nonterminal values.
     * The terminal slot is bounded and never displaces an admitted lifecycle notice.
     *
     * @param value The terminal lifecycle notice reserved after queued notices.
     */
    finish(value: Value): void {
      if (this.#error !== undefined) return;
      this.#closed = true;
      if (this.#pending !== undefined) {
        this.#pending.resolve({ done: false, value });
        this.#pending = undefined;
        return;
      }
      this.#incoming.push({ value, bytes: 0 });
    }

    /**
     * Rejects the pending consumer and discards queued values after a terminal error.
     *
     * @param error The failure to propagate or classify.
     */
    fail(error: Error): void {
      if (this.#error !== undefined) return;
      this.#error = error;
      this.#incoming.length = 0;
      this.#outgoing.length = 0;
      this.#bytes = 0;
      this.#pending?.reject(error);
      this.#pending = undefined;
    }

    /**
     * Exposes the queue to a single iterator consumer.
     *
     * @returns An iterator that reads values from this queue.
     */
    [Symbol.asyncIterator](): AsyncIterator<Value> {
      if (this.#consumer)
        throw new ClientProtocolError(`${this.#name} stream has a single consumer.`);
      this.#consumer = true;
      return { next: () => this.next() };
    }

    /**
     * Reads one queued value, waits for a value, or reports closure or failure.
     *
     * @returns The next queued value or terminal iterator result.
     */
    next(): Promise<IteratorResult<Value>> {
      if (this.#error !== undefined) return Promise.reject(this.#error);
      if (this.#outgoing.length === 0)
        for (let entry = this.#incoming.pop(); entry !== undefined; entry = this.#incoming.pop())
          this.#outgoing.push(entry);
      const entry = this.#outgoing.pop();
      if (entry !== undefined) {
        this.#bytes -= entry.bytes;
        return Promise.resolve({ done: false, value: entry.value });
      }
      if (this.#closed) return Promise.resolve({ done: true, value: undefined });
      if (this.#pending !== undefined)
        return Promise.reject(
          new ClientProtocolError(`${this.#name} stream allows only one pending next() call.`),
        );
      this.#pending = Promise.withResolvers<IteratorResult<Value>>();
      return this.#pending.promise;
    }
  },

  /**
   * Returns a cloned live update before exposing it to consumers.
   *
   * @param delivery The cloned update or recovery value to freeze.
   * @returns A frozen live update delivery.
   */
  freezeDelivery(
    delivery: Extract<SubscriptionDelivery, { readonly kind: "update" }>,
  ): SubscriptionDelivery {
    return Object.freeze({ ...delivery, update: BrowserClientValues.deepFreeze(delivery.update) });
  },

  /**
   * Returns an authoritative response before exposing it to consumers.
   *
   * @param delivery The cloned update or recovery value to freeze.
   * @returns A frozen authoritative recovery delivery.
   */
  freezeResynchronization(
    delivery: Extract<SubscriptionDelivery, { readonly kind: "resynchronization" }>,
  ): SubscriptionDelivery {
    return Object.freeze({
      ...delivery,
      response: BrowserClientValues.deepFreeze(delivery.response),
    });
  },

  /**
   * Returns the input after freezing nested message objects while leaving typed array views intact.
   *
   * @typeParam Value The value type carried through reading or delivery.
   * @param value The message value whose nested objects are frozen.
   * @returns The original value with nested message objects frozen.
   */
  deepFreeze<Value>(value: Value): Value {
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
    for (const child of Object.values(value)) BrowserClientValues.deepFreeze(child);
    return Object.freeze(value);
  },

  /**
   * Wraps a Connect transport for the client constructor.
   *
   * @param transport The Connect transport used for remote cancellation.
   * @returns The client transport wrapper.
   */
  browserSource(transport: Transport): ClientTransport {
    return { transport };
  },

  /**
   * Sets the base URL, credentials, and per-call metadata interceptor.
   *
   * @param baseUrl The service endpoint URL.
   * @param options The browser credentials and per-request metadata callback.
   * @returns Transport settings with credentials and request metadata.
   */
  browserTransportOptions(
    baseUrl: string,
    options: BrowserClientOptions,
  ): { baseUrl: string; interceptors: Interceptor[]; fetch?: typeof globalThis.fetch } {
    return {
      baseUrl,
      interceptors:
        options.onRequestMetadata === undefined
          ? []
          : [BrowserClientValues.requestMetadata(options.onRequestMetadata)],
      ...(options.credentials === undefined
        ? {}
        : { fetch: BrowserClientValues.credentialedFetch(options.credentials) }),
    };
  },

  /**
   * Returns Fetch with the configured browser credential mode.
   *
   * @param credentials The configured Fetch credential mode.
   * @returns Fetch configured with the selected credential mode.
   */
  credentialedFetch(credentials: unknown): typeof globalThis.fetch {
    if (credentials !== "omit" && credentials !== "same-origin" && credentials !== "include")
      throw new TypeError("Browser Fetch credentials must be omit, same-origin, or include.");
    return (input, init) => globalThis.fetch(input, { ...init, credentials });
  },

  /**
   * Adds fresh application headers to each outbound transport call.
   *
   * @param onRequestMetadata The callback supplying fresh headers per request.
   * @returns An interceptor that applies fresh headers to each request.
   */
  requestMetadata(onRequestMetadata: OnRequestMetadata): Interceptor {
    return (next) => async (request) => {
      const metadata = new Headers(onRequestMetadata());
      for (const [name, value] of metadata) request.header.set(name, value);
      return next(request);
    };
  },

  /**
   * Copies a topic and applies the current actor context.
   *
   * @param topic The requested topic with its target.
   * @param context The actor context applied to the cloned topic.
   * @returns A separate topic with this actor context.
   */
  cloneTopic(topic: Topic, context: ActorContext): Topic {
    const prepared = structuredClone(topic);
    prepared.context = context;
    return prepared;
  },

  /**
   * Checks the accepted topic, identifier, and optional server context rewrite.
   *
   * @param subscription The accepted wire or logical subscription to clean up.
   * @param expectedTopic The requested topic used to validate the server response.
   * @param allowRewrittenContext Whether a server-rewritten context is accepted.
   */
  validateSubscription(
    subscription: WireSubscription | undefined,
    expectedTopic: Topic,
    allowRewrittenContext = false,
  ): void {
    if (subscription === undefined || subscription.id?.value.length === 0)
      throw new ClientProtocolError("subscription ID is missing or invalid.");
    if (
      subscription.topic === undefined ||
      !BrowserClientValues.sameTopic(subscription.topic, expectedTopic, allowRewrittenContext)
    )
      throw new ClientProtocolError("subscription topic does not match the requested topic.");
  },

  /**
   * Compares topic targets and, when required, their actor contexts.
   *
   * @param left The first value to compare.
   * @param right The second value to compare.
   * @param ignoreContext Whether actor context is excluded from comparison.
   * @returns Whether topics match under the selected context rule.
   */
  sameTopic(left: Topic, right: Topic, ignoreContext = false): boolean {
    if (ignoreContext) {
      left = { ...left, context: undefined };
      right = { ...right, context: undefined };
    }
    const a = toBinary(TopicSchema, left);
    const b = toBinary(TopicSchema, right);
    return a.length === b.length && a.every((value, index) => value === b[index]);
  },

  /**
   * Compares query and subscription targets by their serialized identifiers.
   *
   * @param left The first value to compare.
   * @param right The second value to compare.
   * @returns Whether query and topic targets identify the same subject.
   */
  sameTarget(left: Query["target"], right: Topic["target"][number]): boolean {
    if (left === undefined) return false;
    const a = toBinary(TargetSchema, left);
    const b = toBinary(TargetSchema, right);
    return a.length === b.length && a.every((value, index) => value === b[index]);
  },

  /**
   * Validates and clones a selected tenant identifier.
   *
   * @param value The optional tenant string or message to validate.
   * @returns A cloned tenant identifier or undefined.
   */
  tenant(value: string | TenantId | undefined): TenantId | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      if (value.kind.case !== "value" || value.kind.value.length === 0)
        throw new TypeError("Client tenant must not be empty.");
      return clone(TenantIdSchema, value);
    }
    if (value.length === 0) throw new TypeError("Client tenant must not be empty.");
    return create(TenantIdSchema, { kind: { case: "value", value } });
  },

  /**
   * Validates the zone or uses the current configured time zone.
   *
   * @param value The optional zone string or message to validate.
   * @returns A cloned zone identifier.
   */
  zoneId(value: string | ZoneId | undefined): ZoneId {
    if (typeof value !== "string" && value !== undefined) {
      if (value.value.length === 0) throw new TypeError("Client zoneId must not be empty.");
      return clone(ZoneIdSchema, value);
    }
    const zone = value ?? Time.currentTimeZone();
    if (zone.length === 0) throw new TypeError("Client zoneId must not be empty.");
    return create(ZoneIdSchema, { value: zone });
  },

  /**
   * Maps a wire command status to a validated admission acknowledgement.
   *
   * @param status The wire command status to interpret.
   * @returns The mapped admission acknowledgement.
   */
  outcome(status: Status["status"] | undefined): CommandAcknowledgement {
    if (status?.case === "ok") return Object.freeze({ kind: "ok" as const });
    if (status?.case === "error")
      return Object.freeze({
        kind: "error" as const,
        error: BrowserClientValues.cloneMessage(status.value),
      });
    if (status?.case === "rejection")
      return Object.freeze({
        kind: "rejection" as const,
        rejection: BrowserClientValues.cloneMessage(status.value),
      });
    throw new ClientProtocolError("response status is missing or invalid.");
  },

  /**
   * Rejects an acknowledgement with a missing or mismatched command ID.
   *
   * @param packed The acknowledgement identifier packed in Any.
   * @param id The posted command identifier expected in the acknowledgement.
   */
  validateAckId(packed: Any | undefined, id: string): void {
    const commandId =
      packed === undefined ? undefined : AnyPacker.tryUnpack(packed, CommandIdSchema);
    if (commandId?.uuid !== id)
      throw new ClientProtocolError(
        "acknowledgement command ID does not match the posted command.",
      );
  },

  /**
   * Copies a Protobuf message before returning it to callers.
   *
   * @param message The domain payload to post.
   * @returns A separate message value for the caller.
   */
  cloneMessage(message: Message): Message {
    return structuredClone(message);
  },
});

/**
 * Buffers one consumer stream within count and optional byte limits.
 *
 * @typeParam Value The value type carried through reading or delivery.
 */
interface BoundedChannel<Value> extends AsyncIterable<Value> {
  /**
   * Admits a value or reports a closed stream or capacity overflow.
   *
   * @param value The value offered to the bounded queue.
   * @param measure Computes the serialized byte charge only when buffered under a byte limit.
   * @returns A protocol error when admission fails, otherwise undefined.
   */
  push(value: Value, measure?: () => number): ClientProtocolError | undefined;

  /**
   * Adds one extra lifecycle notice without failing update delivery.
   *
   * @param value The notification failure notice.
   */
  pushNotice(value: Value): void;

  /**
   * Closes iteration after already admitted values have been consumed.
   */
  close(): void;

  /**
   * Clears admitted values and ends iteration after explicit cancellation.
   */
  discard(): void;

  /**
   * Adds one terminal notice after admitted nonterminal values.
   *
   * @param value The terminal lifecycle notice reserved after queued notices.
   */
  finish(value: Value): void;

  /**
   * Rejects the pending consumer and discards queued values after a terminal error.
   *
   * @param error The failure to propagate or classify.
   */
  fail(error: Error): void;
}
