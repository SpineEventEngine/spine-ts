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

import type { Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  ClientProtocolError as WebClientProtocolError,
  eq as WebEq,
  event as WebEvent,
  EventReceptor as WebEventReceptor,
  state as WebState,
  StateReceptor as WebStateReceptor,
  SubscriptionActivationTimeoutError as WebActivationTimeoutError,
} from "@spine-event-engine/client-web";

/**
 * Creates a generated field equality condition for a callback target.
 */
const eq: typeof WebEq = WebEq;

/**
 * Creates a decoded Event callback target.
 */
const event: typeof WebEvent = WebEvent;

/**
 * Creates a decoded Entity state callback target.
 */
const state: typeof WebState = WebState;

/**
 * The decoded Event callback target constructor from the browser-safe client.
 */
const EventReceptor: typeof WebEventReceptor = WebEventReceptor;

/**
 * The decoded Entity state callback target constructor from the browser-safe client.
 */
const StateReceptor: typeof WebStateReceptor = WebStateReceptor;

/**
 * A generated field equality condition for a decoded callback target.
 */
export type EqualityCondition = import("@spine-event-engine/client-web").EqualityCondition;

/**
 * A decoded Event or Entity state callback target.
 */
export type Receptor = import("@spine-event-engine/client-web").Receptor;

/**
 * The Entity ID decoded from a generated Entity state schema.
 *
 * @typeParam Schema The generated Entity state schema.
 */
export type StateId<Schema extends GenMessage<Message>> =
  import("@spine-event-engine/client-web").StateId<Schema>;

/**
 * A typed decoded Event callback target.
 *
 * @typeParam Schemas The selected generated Event schemas.
 */
export type EventReceptor<Schemas extends readonly GenMessage<Message>[]> =
  import("@spine-event-engine/client-web").EventReceptor<Schemas>;

/**
 * A typed decoded Entity state callback target.
 *
 * @typeParam Schema The generated Entity state schema.
 */
export type StateReceptor<Schema extends GenMessage<Message>> =
  import("@spine-event-engine/client-web").StateReceptor<Schema>;

/**
 * The same protocol-error constructor exported by `@spine-event-engine/client-web`.
 */
const ClientProtocolError: typeof WebClientProtocolError = WebClientProtocolError;

/**
 * The same activation-timeout constructor exported by `@spine-event-engine/client-web`.
 */
const SubscriptionActivationTimeoutError: typeof WebActivationTimeoutError =
  WebActivationTimeoutError;

export {
  EntityColumn,
  type EntityColumnDefinition,
  type EntityColumnDefinitionEntry,
  type EntityColumnOperator,
  type EntityColumnValue,
  type EntityColumnValueKind,
  type EntityColumns,
  type EntityComparison,
  type EntityEqualityOperator,
  type EntityOrderingOperator,
} from "./entity/entity-column.js";
export {
  EntityQuery,
  EntityQueryBuilder,
  type EntityComparisonPredicate,
  type EntityGroup,
  type EntityPredicate,
} from "./query/entity-query.js";
export { Client } from "./client/node-client.js";
export { ClientProtocolError };
export { SubscriptionActivationTimeoutError };
export { eq, event, state, EventReceptor, StateReceptor };

/**
 * Shared browser-safe client returned by each Node factory.
 */
export type ClientKernel = import("@spine-event-engine/client-web").Client;

/**
 * Shared operation options accepted by the returned kernel.
 */
export type ClientOperationOptions =
  import("@spine-event-engine/client-web").ClientOperationOptions;

/**
 * Shared client construction options accepted by Node factories.
 */
export type ClientOptions = import("@spine-event-engine/client-web").ClientOptions;

/**
 * Shared admission acknowledgement for a posted Command.
 */
export type CommandAcknowledgement =
  import("@spine-event-engine/client-web").CommandAcknowledgement;

/**
 * Shared result of Command posting with continuing selected Event updates.
 *
 * @typeParam Handle The subscription control returned after acceptance.
 */
export type PostAndSubscribeResult<Handle extends ObservationHandle = Subscription> =
  import("@spine-event-engine/client-web").PostAndSubscribeResult<Handle>;

/**
 * Shared Event/rejection selection and timing options.
 */
export type PostAndSubscribeOptions =
  import("@spine-event-engine/client-web").PostAndSubscribeOptions;

/**
 * Callback-target timing and cancellation options.
 */
export type PostAndObserveOptions = import("@spine-event-engine/client-web").PostAndObserveOptions;

/**
 * Command admission with a continuing callback handle.
 */
export type PostAndObserveResult = import("@spine-event-engine/client-web").PostAndObserveResult;

/**
 * Controls a decoded callback subscription without raw updates.
 */
export type ObservationHandle = import("@spine-event-engine/client-web").ObservationHandle;

/**
 * Shared callbacks and timing for an inactive decoded callback Topic.
 */
export type ObservationOptions = import("@spine-event-engine/client-web").ObservationOptions;

/**
 * Shared callbacks for stream and consumer failures.
 */
export type ObservationErrorOptions =
  import("@spine-event-engine/client-web").ObservationErrorOptions;

/**
 * Shared initial activation options.
 */
export type SubscriptionActivationOptions =
  import("@spine-event-engine/client-web").SubscriptionActivationOptions;

/**
 * Shared actor-bound request scope returned by the kernel.
 */
export type ClientRequest = import("@spine-event-engine/client-web").ClientRequest;

/**
 * Shared decoded application result contract for generated Query messages.
 *
 * @typeParam Q Generated application request.
 */
export type AppQueryClientResponse<Q extends import("@bufbuild/protobuf").Message> =
  import("@spine-event-engine/client-web").AppQueryClientResponse<Q>;

/**
 * Shared injected transport contract; Node factories create it internally.
 */
export type ClientTransport = import("@spine-event-engine/client-web").ClientTransport;

/**
 * Shared manually activated subscription handle.
 */
export type Subscription = import("@spine-event-engine/client-web").Subscription;

/**
 * A raw wire update or authoritative entity recovery delivered to a subscription consumer.
 */
export type SubscriptionDelivery = import("@spine-event-engine/client-web").SubscriptionDelivery;

/**
 * A lifecycle notification emitted independently of subscription deliveries.
 */
export type SubscriptionLifecycle = import("@spine-event-engine/client-web").SubscriptionLifecycle;

/**
 * Explicit kind and recovery information for a shared subscription.
 */
export type CreateSubscriptionOptions =
  import("@spine-event-engine/client-web").CreateSubscriptionOptions;

/**
 * Shared Event subscription options, including optional first-update notification.
 */
export type EventSubscriptionOptions =
  import("@spine-event-engine/client-web").EventSubscriptionOptions;

/**
 * Shared Entity subscription options and authoritative recovery query.
 */
export type EntitySubscriptionOptions =
  import("@spine-event-engine/client-web").EntitySubscriptionOptions;
