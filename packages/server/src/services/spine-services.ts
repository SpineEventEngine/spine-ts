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

import { randomUUID } from "node:crypto";
import type { ILogLayer } from "loglayer";

import { Code, ConnectError, type ConnectRouter, type HandlerContext } from "@connectrpc/connect";
import {
  clone,
  create,
  equals,
  toBinary,
  ScalarType,
  type DescField,
  type Message,
} from "@bufbuild/protobuf";
import type { ReaderProofVerifier } from "@spine-event-engine/core/spi/reader-forwarding";
import {
  ReaderIdentities,
  type ReaderIdentity,
  type TrustedReaderContext,
} from "@spine-event-engine/core/spi/trusted-reader";
import type { Any } from "@bufbuild/protobuf/wkt";
import {
  AnySchema,
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  EmptySchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import type { MessageSchema, TypeRegistryLookup } from "@spine-event-engine/core";
import { TypeUrls, AnyPacker, Validate, QUERY_SERVICE_MAX_RESULTS } from "@spine-event-engine/core";
import {
  CommandIdSchema,
  CommandValidationError as CommandValidationErrorCode,
  type Command,
  type TenantId,
  TenantIdSchema,
  ValidationErrorSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import { ErrorSchema } from "@spine-event-engine/proto";
import { CommandService } from "@spine-event-engine/proto/client";
import type {
  CompositeFilter,
  Filter,
  Target,
  TargetFilters,
} from "@spine-event-engine/proto/client";
import {
  CompositeFilter_CompositeOperator,
  Filter_Operator,
} from "@spine-event-engine/proto/client";
import {
  EntityStateWithVersionSchema as EntityStateVersionSchema,
  OrderBy_Direction,
  QueryResponseSchema,
  QuerySchema,
  type OrderBy,
  type Query,
  type QueryResponse,
} from "@spine-event-engine/proto/client";
import { QueryService } from "@spine-event-engine/proto/client";
import {
  SubscriptionIdSchema,
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  TopicSchema,
  type Subscription,
  type SubscriptionUpdate,
  type Topic,
} from "@spine-event-engine/proto/client";
import { SubscriptionService } from "@spine-event-engine/proto/client";
import { EventOriginFilters } from "../stand/event-origin-filter.js";
import { TenantAdmissions, TenantUnknownError } from "../context/tenant-unknown-error.js";
import { AckSchema, type Ack } from "@spine-event-engine/proto";
import {
  ResponseSchema,
  StatusSchema,
  type Response,
  type Status,
} from "@spine-event-engine/proto";
import {
  type NormalizedComparisonOperator,
  type NormalizedQueryPlan,
  type NormalizedQueryPredicate,
} from "@spine-event-engine/storage";
import { TenantBoundary } from "@spine-event-engine/storage/provider";

import { BoundedContext, boundedContextAccess } from "../context/bounded-context.js";
import { DomainEventSchemas } from "../context/domain-event-schema.js";
import { isSystemEventSchema } from "../bus/event-bus.js";
import { EffectiveTenants } from "../context/effective-tenant.js";
import { CommandValidationError } from "../bus/command-errors.js";
import type { EntityFamily } from "../entity/entity.js";
import { TransitionValidationError } from "../repository/command-errors.js";
import { type StandReadResult } from "../stand/stand.js";
import { QueryReader } from "./query-reader.js";
import { AppQueryExecution } from "./app-query-execution.js";
import { ReadRequestStatus } from "./read-request-status.js";
import {
  TrustedReaderIngress,
  type DirectReaderAuthenticator,
  type ReaderAdmissionResult,
} from "./trusted-reader-ingress.js";
import { NativeOperation } from "./native-operation.js";
import { RegisteredTargets } from "./registered-targets.js";
import { emitServerError, emitServerWarning } from "../server/server-log.js";
import { Application, applicationAccess } from "../server/application.js";
import { managedChildSubscriptionAccess } from "../server/managed-child-subscription.js";
import {
  type StandSubscriptionEntry,
  type StandSubscriptionRegistry,
} from "../stand/subscription-registry.js";
import { ReadSideFilterEngine } from "../stand/read-side-filter-engine.js";
import {
  SubscriptionReadFilters,
  type SubscriptionReadWork,
} from "../stand/subscription-read-filters.js";
import type { ReadSideContext } from "../stand/read-side-filter.js";

const serviceLoggers = new WeakMap<SpineServices, ILogLayer>();
const serviceInstances = new WeakSet<SpineServices>();
const serviceAppQueries = new WeakMap<SpineServices, AppQueryExecution>();
const serviceReadFilters = new WeakMap<SpineServices, ReadSideFilterEngine>();
const serviceAdmissions = new WeakMap<SpineServices, AbortController>();
const serviceDrains = new WeakMap<SpineServices, () => Promise<void>>();

/**
 * Framework-only hooks for installing service read policies and App Query routing.
 */
interface SpineServicesAccess {
  /**
   * Stops all native operation lifetimes before listener shutdown.
   *
   * @param services Local service adapter.
   */
  stopAdmissions(services: SpineServices): void;

  /**
   * Waits for accepted ordinary service calls to settle before endpoint resources close.
   *
   * @param services Local service adapter.
   * @returns Completion after its admitted unary calls settle.
   */
  drainWork(services: SpineServices): Promise<void>;

  /**
   * Attaches one Server's gRPC read policy before accepting requests.
   *
   * @param services Prepared service adapter.
   * @param filters Registered policy engine.
   */
  installReadFilters(services: SpineServices, filters: ReadSideFilterEngine): void;

  /**
   * Attaches the Server-selected App Query capability before listener binding.
   *
   * @param services Adapter created for this Server.
   * @param queries Exact-class handler table prepared by the Server.
   */
  installAppQueries(services: SpineServices, queries: AppQueryExecution): void;

  /**
   * Sets the server logger for service diagnostics.
   *
   * @param services Adapter receiving the logger.
   * @param logger Server logging layer.
   */
  installLogger(services: SpineServices, logger: ILogLayer): void;

  /**
   * Clears the logger installed for a closed service adapter.
   *
   * @param services Adapter whose logger is removed.
   */
  clearLogger(services: SpineServices): void;
}

/**
 * Small route registrar for the first public Spine gRPC service slice.
 *
 * `QueryService.Read` supports ID filters for any registered state route,
 * projection-state `include_all = true` reads, and column filters with
 * `EQUAL`, `GREATER_THAN`, `LESS_THAN`, `GREATER_OR_EQUAL`, or `LESS_OR_EQUAL`
 * comparisons inside nested `ALL`/`EITHER` composites. Filter paths name one
 * declared `(column)` proto field or supported system column, and values must
 * match its type. Range comparisons and ordering require a string or numeric
 * scalar column, `Timestamp`, or `version`; ordering accepts only `ASCENDING`
 * or `DESCENDING`. An absent response format or zero
 * wire limit receives an implicit 1,000-row cap without requiring ordering; a
 * positive limit of at most 1,000 requires at least one ordering directive.
 * Queries allow at most 100 IDs, 16 simple filters, 8 composites, and 8 orderings.
 * Use proto column names such as `open_task_count`, not generated TS local names
 * such as `openTaskCount`. Invalid columns, values, operators, and query shapes
 * reject with structured `INVALID_ARGUMENT` and `INVALID_QUERY` details before
 * Stand storage is read.
 *
 * `SubscriptionService.Subscribe` accepts known state targets with
 * `include_all` or validated ID/field filters and known event targets exposed
 * by built-context event dispatchers with `include_all = true`. It stores the
 * canonical definition in the bounded context's subscription registry and
 * attaches delivery only when the opaque subscription ID is activated: state
 * subscriptions attach to `Stand`, while
 * event subscriptions attach to a framework-internal `EventBus` listener.
 * Filtered state topics deliver matching states, emit `no_longer_matching`
 * when previous state matched and new state does not, and deliver complete states.
 * Event topics stream wire-level `event_updates`
 * containing cloned framework `Event` envelopes; rejection updates omit
 * rejected-command payload forms and stack trace from their client-facing
 * context.
 * Application code remains on generated domain event messages through handler
 * dispatch. Unknown or expired activation IDs fail with `NOT_FOUND` and
 * `UNKNOWN_SUBSCRIPTION` details. A duplicate active activation completes
 * without another update stream.
 * Cancellation of unknown or already-cleaned IDs returns OK after admission to
 * the bounded unknown-removal pool.
 */
export class SpineServices {
  readonly #contexts: readonly BoundedContext[];

  readonly #commandRoutes = new Map<string, CommandRoute>();

  readonly #stateRoutes = new Map<string, StateRoute>();

  readonly #eventRoutes = new Map<string, EventRoute[]>();

  readonly #typeRegistry: TypeRegistryLookup;

  readonly #subscriptions = new Map<string, SubscriptionRecord>();

  readonly #activationTails = new Map<string, Promise<void>>();

  readonly #removals = new Map<string, SubscriptionRemoval>();

  readonly #unknownRemovals = new Set<string>();

  readonly #queueCapacity: number;

  readonly #subscriptionLimit: number;

  readonly #readerAdmission: SpineServicesOptions["readerAdmission"];

  readonly #readMaxBytes: number;

  readonly #admissionShutdown = new AbortController();

  readonly #activeOperations = new Set<Promise<unknown>>();

  #operationsIdle: PromiseWithResolvers<undefined> | undefined;

  /**
   * Creates service adapters over an assembled Application.
   *
   * @param options Configures Application routes and subscription bounds.
   */
  constructor(options: SpineServicesOptions) {
    const admission: unknown = options.readerAdmission;
    if (
      admission !== undefined &&
      admission !== "trusted-network" &&
      (admission === null ||
        typeof admission !== "object" ||
        Array.isArray(admission) ||
        "trustedNetwork" in admission)
    )
      throw new Error("Invalid native reader admission mode.");
    serviceInstances.add(this);
    serviceAdmissions.set(this, this.#admissionShutdown);
    serviceDrains.set(this, () => this.#drainWork());
    this.#contexts = options.application.contexts();
    this.#typeRegistry = applicationAccess.environment(options.application).typeRegistry;
    this.#queueCapacity = applicationAccess.environment(
      options.application,
    ).subscriptionQueueCapacity;
    this.#subscriptionLimit = ServiceValues.subscriptionLimit(
      options.subscriptionLimit ?? ServiceValues.defaultSubscriptionLimit,
    );
    this.#readerAdmission = options.readerAdmission;
    this.#readMaxBytes = options.readMaxBytes ?? 4_194_304;
    this.#registerSignalRoutes();
    this.#registerStateRoutes(applicationAccess.targets(options.application));
  }

  /**
   * Registers Command and Event routes exposed by the assembled contexts.
   */
  #registerSignalRoutes(): void {
    for (const context of this.#contexts) {
      for (const typeUrl of context.commandBus().acceptedCommandTypes()) {
        const prior = this.#commandRoutes.get(typeUrl);
        if (prior !== undefined)
          throw new Error(
            `Command handler ${typeUrl} is registered in both ` +
              `${prior.context.name.value} and ${context.name.value}.`,
          );
        this.#commandRoutes.set(typeUrl, { context, typeUrl });
      }
    }
    this.#registerEventRoutes();
  }

  /**
   * Routes each known domain Event type to every application Bounded Context.
   */
  #registerEventRoutes(): void {
    const known = new Map<string, MessageSchema | undefined>();
    for (const context of this.#contexts) {
      for (const typeUrl of context.eventBus().acceptedEventTypes()) {
        const schema =
          context instanceof BoundedContext
            ? boundedContextAccess.eventSchema(context, typeUrl)
            : undefined;
        known.set(typeUrl, schema ?? known.get(typeUrl));
      }
    }
    const model = [...known.values()].filter(
      (schema): schema is MessageSchema =>
        schema !== undefined && DomainEventSchemas.isVisible(schema),
    );
    for (const context of ServiceValues.uniqueContexts(this.#contexts))
      boundedContextAccess.addEventModelSchemas(context, model);
    for (const [typeUrl, schema] of known) {
      this.#eventRoutes.set(
        typeUrl,
        ServiceValues.uniqueContexts(this.#contexts).map((context) => ({
          context,
          kind: "event",
          typeUrl,
          schema:
            context instanceof BoundedContext
              ? (boundedContextAccess.eventSchema(context, typeUrl) ?? schema)
              : schema,
        })),
      );
    }
  }

  /**
   * Finds a generated domain Event visible to this application even without a registered handler.
   * @param typeUrl Requested payload type URL.
   * @returns Routes for every application Bounded Context, or none for another message kind.
   */
  #registryEventRoutes(typeUrl: string): readonly EventRoute[] {
    const schema = this.#typeRegistry.findByTypeUrl(typeUrl)?.schema;
    if (
      schema === undefined ||
      !DomainEventSchemas.isVisible(schema) ||
      isSystemEventSchema(schema)
    )
      return [];
    for (const context of ServiceValues.uniqueContexts(this.#contexts))
      boundedContextAccess.addEventModelSchemas(context, [schema]);
    const routes: EventRoute[] = ServiceValues.uniqueContexts(this.#contexts).map((context) => ({
      context,
      kind: "event",
      typeUrl,
      schema,
    }));
    this.#eventRoutes.set(typeUrl, routes);
    return routes;
  }

  /**
   * Registers state routes from the validated server-wide Entity lookup.
   *
   * @param targets Validated state registrations.
   */
  #registerStateRoutes(targets: RegisteredTargets): void {
    for (const { context, repository, typeUrl } of targets.all()) {
      const schema = repository.stateSchema;
      const declaredColumns = repository.metadata.columns.map((column) => column.name);
      const systemColumns = ["version", "archived", "deleted"];
      this.#stateRoutes.set(typeUrl, {
        allowedColumnNames: new Set([...declaredColumns, ...systemColumns]),
        columnFields: new Map(
          repository.metadata.columns.flatMap((column) => {
            const field = schema.fields.find((candidate) => candidate.name === column.name);
            return field === undefined ? [] : [[column.name, field] as const];
          }),
        ),
        context,
        entityFamily: repository.entityFamily,
        idField: ServiceValues.stateRouteIdField(schema, repository.idField),
        kind: "state",
        schema,
        typeUrl,
        visibility: repository.metadata.visibility,
      });
    }
  }

  /**
   * Registers CommandService, QueryService, and SubscriptionService routes.
   *
   * @param router Receives the Connect service procedures.
   * @returns Returns the registered router.
   */
  register(router: ConnectRouter): ConnectRouter {
    this.#registerUnary(router);
    this.#registerSubscriptions(router);
    return router;
  }

  /**
   * Registers admitted Command and Query routes.
   *
   * @param router Connect service router.
   */
  #registerUnary(router: ConnectRouter): void {
    router.service(CommandService, {
      post: (command, context) =>
        this.#runAdmitted(
          "spine.client.CommandService",
          "Post",
          toBinary(CommandService.method.post.input, command),
          context,
          () => this.#post(command),
        ),
    });
    router.service(QueryService, {
      read: (query, context) => {
        const detached = clone(QuerySchema, query);
        return this.#runAdmitted(
          "spine.client.QueryService",
          "Read",
          toBinary(QuerySchema, detached),
          context,
          (reader, signal) => this.#read(detached, reader, signal),
        );
      },
      execute: (query, context) => {
        const detached = clone(QueryService.method.execute.input, query);
        return this.#runAdmitted(
          "spine.client.QueryService",
          "Execute",
          toBinary(QueryService.method.execute.input, detached),
          context,
          (reader, signal) => this.#executeAppQuery(detached, reader, signal),
        );
      },
    });
  }

  /**
   * Executes a detached App Query with facts established by a trusted admission port.
   *
   * @param query Captured application query envelope.
   * @param reader Verified current invocation facts.
   * @param signal Current invocation cancellation, when available.
   * @returns One paired response from the Server-selected handler.
   */
  #executeAppQuery(
    query: import("@spine-event-engine/proto/client").AppQuery,
    reader: TrustedReaderContext,
    signal?: AbortSignal,
  ): Promise<import("@spine-event-engine/proto/client").AppQueryResponse> {
    const queries = serviceAppQueries.get(this);
    if (queries === undefined)
      return Promise.reject(
        new ConnectError("App Query execution is unavailable.", Code.Unimplemented),
      );
    return queries.execute(query, reader, signal);
  }

  /**
   * Registers reader-bound subscription routes.
   *
   * @param router Connect service router.
   */
  #registerSubscriptions(router: ConnectRouter): void {
    router.service(SubscriptionService, {
      subscribe: (topic, context) => this.#subscribeAdmitted(topic, context),
      activate: (subscription, context) => this.#activateAdmitted(subscription, context),
      cancel: (subscription, context) => this.#cancelAdmitted(subscription, context),
    });
  }

  /**
   * Keeps direct in-process Subscribe validation synchronous while admitting native peers.
   *
   * @param topic Requested subscription topic.
   * @param context Native transport context, absent for direct in-process calls.
   * @returns Subscription or admitted native operation promise.
   */
  #subscribeAdmitted(topic: Topic, context?: HandlerContext): Subscription | Promise<Subscription> {
    if (context === undefined) return this.#subscribe(topic, { kind: "anonymous" });
    return this.#subscribeNative(topic, context);
  }

  /**
   * Compensates a native Subscribe if its reader ends after registry creation.
   *
   * @param topic Requested subscription topic.
   * @param context Native transport context.
   * @returns Created subscription only while admission remains live.
   */
  #subscribeNative(topic: Topic, context: HandlerContext): Promise<Subscription> {
    return this.#track(this.#performSubscribeNative(topic, context));
  }

  /**
   * Performs a native subscription request after endpoint-local tracking begins.
   *
   * @param topic Requested subscription topic.
   * @param context Native transport context.
   * @returns Created subscription while admission remains live.
   */
  async #performSubscribeNative(topic: Topic, context: HandlerContext): Promise<Subscription> {
    const operation = new NativeOperation(
      // Direct test contexts can omit the transport signal.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      context.signal ?? new AbortController().signal,
      this.#admissionShutdown.signal,
    );
    try {
      const admission = await this.#admit(
        "spine.client.SubscriptionService",
        "Subscribe",
        toBinary(TopicSchema, topic),
        context,
        operation.signal,
      );
      operation.link(admission.invalidated);
      operation.check();
      const reader = ReaderIdentities.from(admission.reader);
      const subscription = await this.#subscribe(topic, reader);
      try {
        operation.check();
      } catch (error) {
        return await this.#compensateSubscribe(subscription, reader, error);
      }
      return subscription;
    } finally {
      operation.close();
    }
  }

  /**
   * Removes a committed definition after a failed final admission check.
   *
   * @param subscription Created definition.
   * @param reader Admitted reader identity.
   * @param error Final admission failure.
   * @returns Rejected completion after conditional cleanup.
   */
  async #compensateSubscribe(
    subscription: Subscription,
    reader: ReaderIdentity,
    error: unknown,
  ): Promise<never> {
    try {
      await this.#cancel(subscription, reader);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Native Subscribe cleanup failed.");
    }
    throw error;
  }

  /**
   * Keeps direct in-process Cancel synchronous while admitting native peers.
   *
   * @param subscription Requested subscription definition.
   * @param context Native transport context, absent for direct in-process calls.
   * @returns Cancel acknowledgment or admitted native operation promise.
   */
  #cancelAdmitted(
    subscription: Subscription,
    context?: HandlerContext,
  ): Response | Promise<Response> {
    if (context === undefined) return this.#cancel(subscription, { kind: "anonymous" });
    return this.#runAdmitted(
      "spine.client.SubscriptionService",
      "Cancel",
      toBinary(SubscriptionSchema, subscription),
      context,
      (reader) => Promise.resolve(this.#cancel(subscription, ReaderIdentities.from(reader))),
    );
  }

  /**
   * Verifies one native reader assertion before service side effects.
   *
   * @param service Canonical RPC service.
   * @param method Canonical RPC method.
   * @param bytes Canonical request bytes.
   * @param context Native transport context admitted through Connect.
   * @param signal Host-managed operation lifetime.
   * @returns Captured admission facts and invalidation.
   */
  async #admit(
    service: string,
    method: string,
    bytes: Uint8Array,
    context: HandlerContext,
    signal: AbortSignal,
  ): Promise<ReaderAdmissionResult> {
    const policy = this.#readerAdmission;
    return TrustedReaderIngress.admit({
      service,
      method,
      request: bytes,
      headers: context.requestHeader,
      peer: context,
      signal,
      maxBytes: this.#readMaxBytes,
      ...(policy === "trusted-network"
        ? { trustedNetwork: true }
        : {
            ...(policy?.direct === undefined ? {} : { direct: policy.direct }),
            ...(policy?.forwarded === undefined ? {} : { forwarded: policy.forwarded }),
          }),
    });
  }

  /**
   * Keeps one native unary operation alive through authentication and work.
   *
   * @typeParam T Service result.
   * @param service Canonical RPC service.
   * @param method Canonical RPC method.
   * @param bytes Canonical request bytes.
   * @param context Native transport context.
   * @param work Admitted service action.
   * @returns Result while the admission remains valid.
   */
  #runAdmitted<T>(
    service: string,
    method: string,
    bytes: Uint8Array,
    context: HandlerContext | undefined,
    work: (reader: TrustedReaderContext, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return this.#track(this.#performAdmitted(service, method, bytes, context, work));
  }

  /**
   * Performs one native unary call after endpoint-local work tracking begins.
   *
   * @typeParam T Service result.
   * @param service Canonical RPC service.
   * @param method Canonical RPC method.
   * @param bytes Canonical request bytes.
   * @param context Native transport context.
   * @param work Admitted service action.
   * @returns Result while admission remains valid.
   */
  async #performAdmitted<T>(
    service: string,
    method: string,
    bytes: Uint8Array,
    context: HandlerContext | undefined,
    work: (reader: TrustedReaderContext, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (context === undefined) return work(Object.freeze({}), new AbortController().signal);
    const operation = new NativeOperation(
      // Direct test contexts can omit the transport signal.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      context.signal ?? new AbortController().signal,
      this.#admissionShutdown.signal,
    );
    try {
      const admission = await this.#admit(service, method, bytes, context, operation.signal);
      operation.link(admission.invalidated);
      operation.check();
      const result = await work(admission.reader, operation.signal);
      operation.check();
      return result;
    } finally {
      operation.close();
    }
  }

  /**
   * Retains one admitted call until its action and admission cleanup settle.
   *
   * @typeParam T Service result.
   * @param operation Accepted service call.
   * @returns The call's original result.
   */
  #track<T>(operation: Promise<T>): Promise<T> {
    if (this.#activeOperations.size === 0)
      this.#operationsIdle = Promise.withResolvers<undefined>();
    this.#activeOperations.add(operation);
    // spine-log-boundary: server.service_work_completion_observer
    void operation
      .finally(() => {
        this.#activeOperations.delete(operation);
        if (this.#activeOperations.size === 0) this.#operationsIdle?.resolve(undefined);
      })
      .catch(() => undefined);
    return operation;
  }

  /**
   * Drains ordinary operations admitted through this service adapter.
   *
   * @returns Completion after current accepted calls settle.
   */
  #drainWork(): Promise<void> {
    return this.#operationsIdle?.promise ?? Promise.resolve();
  }

  /**
   * Verifies activation before entering the subscription lifecycle generator.
   *
   * @param subscription Native activation request.
   * @param context Native transport context.
   * @returns Admitted subscription update stream.
   */
  async *#activateAdmitted(
    subscription: Subscription,
    context?: HandlerContext,
  ): AsyncIterable<SubscriptionUpdate> {
    const captured = clone(SubscriptionSchema, subscription);
    if (context === undefined) {
      yield* this.#activate(captured, Object.freeze({}));
      return;
    }
    const operation = new NativeOperation(
      // Direct test contexts can omit the transport signal.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      context.signal ?? new AbortController().signal,
      this.#admissionShutdown.signal,
    );
    try {
      const admission = await this.#admit(
        "spine.client.SubscriptionService",
        "Activate",
        toBinary(SubscriptionSchema, captured),
        context,
        operation.signal,
      );
      operation.link(admission.invalidated);
      operation.check();
      yield* this.#activate(captured, admission.reader, operation.signal);
    } finally {
      operation.close();
    }
  }

  /**
   * Resolves a public Command route before attempting dispatch.
   *
   * @param command Public Command request.
   * @returns Acknowledgement for route validation or dispatch.
   */
  async #post(command: Command): Promise<Ack> {
    const messageId = command.id && AnyPacker.pack(CommandIdSchema, command.id);
    try {
      CommandValidationError.checkEnvelope(command);
    } catch (error) {
      const failure = ServiceValues.commandPostError(error);
      return ServiceValues.commandErrorAck(
        messageId,
        failure.type,
        failure.message,
        failure.code,
        failure.details,
      );
    }
    const typeUrl = command.message.typeUrl;
    const admission = this.#commandAdmission(command, messageId, typeUrl);
    if ("ack" in admission) return admission.ack;
    return this.#dispatchCommand(admission.route, command, messageId);
  }

  /**
   * Dispatches an admitted Command and maps its completed or failed outcome.
   *
   * @param route Selected Command route.
   * @param command Validated Command envelope.
   * @param messageId Packed ID for the acknowledgement.
   * @returns The completed Command acknowledgement.
   */
  async #dispatchCommand(
    route: CommandRoute,
    command: Command,
    messageId: Any | undefined,
  ): Promise<Ack> {
    try {
      await route.context.commandBus().post(command);
      return create(AckSchema, {
        messageId,
        status: ServiceValues.okStatus(),
      });
    } catch (error) {
      if (error instanceof TenantUnknownError) throw TenantStatuses.unknown(error);
      const postError = ServiceValues.commandPostError(error);
      this.#logCommandPostFailure(route, command, error);
      return create(AckSchema, {
        messageId,
        status: ServiceValues.errorStatus(
          postError.type,
          postError.message,
          postError.details,
          postError.code,
        ),
      });
    }
  }

  /**
   * Checks route and tenant admission before command dispatch.
   *
   * @param command The public Command request.
   * @param messageId The packed Command ID returned in the Ack.
   * @param typeUrl The validated Command message type.
   * @returns A selected route or a stable rejection Ack.
   */
  #commandAdmission(
    command: Command,
    messageId: Any | undefined,
    typeUrl: string,
  ): { route: CommandRoute } | { ack: Ack } {
    const route = this.#commandRoutes.get(typeUrl);
    if (route === undefined) {
      return {
        ack: ServiceValues.commandErrorAck(
          messageId,
          "spine.core.CommandValidationError",
          "No bounded context accepted the command.",
          CommandValidationErrorCode.UNSUPPORTED_COMMAND,
        ),
      };
    }

    const tenantError = ServiceValues.tenantMismatch(
      route.context.isMultitenant,
      ServiceValues.commandTenant(command),
      "command",
    );
    if (tenantError !== undefined) {
      return {
        ack: ServiceValues.commandErrorAck(messageId, tenantError.type, tenantError.message),
      };
    }
    return { route };
  }

  /**
   * Records one failed command post with safe correlation fields.
   *
   * @param route The selected bounded context and command type.
   * @param command The failed Command envelope.
   * @param error The internal failure, retained for diagnostic classification only.
   */
  #logCommandPostFailure(route: CommandRoute, command: Command, error: unknown): void {
    if (error instanceof TransitionValidationError || error instanceof CommandValidationError)
      return;
    const logger = serviceLoggers.get(this);
    if (logger === undefined) return;
    emitServerError(logger, "Command post failed.", {
      contextName: route.context.name.value,
      commandId: command.id?.uuid,
      commandType: route.typeUrl,
      operation: "command.post",
      errorName: InternalErrorFacts.name(error),
      errorCode: InternalErrorFacts.code(error),
    });
  }

  /**
   * Validates a public state query before reading its registered Stand.
   *
   * @param query Public query request.
   * @param reader Verified facts from current admission.
   * @param signal Current request cancellation.
   * @returns States for an admitted Query.
   * @throws ConnectError for invalid input or a sanitized read failure.
   */
  async #read(
    query: Query,
    reader: TrustedReaderContext,
    signal?: AbortSignal,
  ): Promise<QueryResponse> {
    ReadRequestStatus.check("query", () => Validate.check(QuerySchema, query));
    const target = query.target;
    const route = this.#readRoute(target);
    if (target === undefined || route === undefined) {
      throw ReadRequestStatus.invalid("query", true, "No bounded context owns query target.");
    }
    const queryError = ServiceValues.validateReadQuery(query, target, route);
    if (queryError !== undefined) {
      throw ReadRequestStatus.invalid("query", false, queryError.message);
    }
    return this.#readValidated(query, target, route, reader, signal);
  }

  /**
   * Resolves the effective tenant and executes an already validated read.
   *
   * @param query Validated public query.
   * @param target Registered query target.
   * @param route Route containing the target Stand and schema.
   * @param reader Verified current invocation facts.
   * @param signal Current request cancellation.
   * @returns States when tenant admission and storage read succeed.
   */
  async #readValidated(
    query: Query,
    target: Target,
    route: StateRoute,
    reader: TrustedReaderContext,
    signal?: AbortSignal,
  ): Promise<QueryResponse> {
    const tenantId = ServiceValues.tenantValue(query.context?.tenantId);
    const tenantError = ServiceValues.tenantMismatch(
      route.context.isMultitenant,
      tenantId,
      "query",
    );
    if (tenantError !== undefined) {
      throw ReadRequestStatus.tenant(tenantError.type, tenantError.message);
    }

    try {
      const effective = EffectiveTenants.current(route.context.isMultitenant, tenantId);
      const destination = EffectiveTenants.destination(effective, route.context.isMultitenant);
      return await this.#query(
        route,
        ServiceValues.createReadPlan(target, query, route),
        destination,
        query,
        reader,
        signal,
      );
    } catch (error) {
      if (error instanceof TenantUnknownError) throw TenantStatuses.unknown(error);
      throw ReadRequestStatus.technical(error, "Query read failed.");
    }
  }

  /**
   * Finds the registered Entity state route for a query target.
   *
   * @param target Declared query or Topic target.
   * @returns The matching read route, if present.
   */ #readRoute(target: Target | undefined): StateRoute | undefined {
    return target === undefined ? undefined : this.#stateRoutes.get(target.type);
  }

  /**
   * Executes a validated Entity state read through its registered route.
   *
   * @param route Registered target route with schema and tenancy.
   * @param plan Validated Entity read plan.
   * @param tenantId Declared Proto tenant identifier.
   * @param query Validated public query with effective actor data.
   * @param reader Verified current invocation facts.
   * @param signal Current request cancellation.
   * @returns The Entity query response.
   */ async #query(
    route: StateRoute,
    plan: NormalizedQueryPlan<unknown>,
    tenantId: TenantId | undefined,
    query: Query,
    reader: TrustedReaderContext,
    signal?: AbortSignal,
  ): Promise<QueryResponse> {
    const facts: ReadSideContext = {
      operation: { kind: "query", query },
      ...(query.context === undefined ? {} : { actorContext: query.context }),
      ...(tenantId === undefined ? {} : { effectiveTenant: tenantId }),
      producingContext: route.context,
      ...reader,
      ...(signal === undefined ? {} : { signal }),
    };
    const results = await QueryReader.read(
      route.context.stand(),
      route.schema,
      plan,
      tenantId,
      ServiceValues.queryResultLimit,
      query,
      facts,
    );
    const visible = await this.#visibleStates(route, results, facts);

    return create(QueryResponseSchema, {
      response: ServiceValues.okResponse(),
      message: visible.map((result) => ServiceValues.packVersionedState(route.schema, result)),
    });
  }

  /**
   * Applies this Server's outward policy after BC source policy and storage work.
   *
   * @param route Registered Entity result schema.
   * @param results States returned by the producing context.
   * @param facts Verified current Query facts.
   * @returns Surviving states without replenishing removed records.
   */
  async #visibleStates(
    route: StateRoute,
    results: readonly StandReadResult[],
    facts: ReadSideContext,
  ): Promise<readonly StandReadResult[]> {
    const filters = serviceReadFilters.get(this);
    if (filters === undefined) return results;
    const visible: StandReadResult[] = [];
    for (const result of results) {
      const state = await filters.apply(route.schema, result.state, facts);
      if (state !== null) visible.push({ ...result, state });
    }
    return visible;
  }

  /**
   * Validates a topic synchronously and checks live membership before registry creation.
   *
   * @param topic Requested subscription topic.
   * @returns Created subscription after admission.
   * @param reader The verified reader facts for this operation.
   */
  #subscribe(topic: Topic, reader: ReaderIdentity): Promise<Subscription> {
    ReadRequestStatus.check("topic", () => Validate.check(TopicSchema, topic));
    const routes = this.#subscriptionRoutes(topic);
    ServiceValues.checkTopicSemantics(topic, routes);
    const tenantId = ServiceValues.topicTenant(topic);
    for (const context of ServiceValues.routeContexts(routes)) {
      const error = ServiceValues.tenantMismatch(context.isMultitenant, tenantId, "subscription");
      if (error !== undefined) throw ReadRequestStatus.tenant(error.type, error.message);
    }

    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: `s-${randomUUID()}` }),
      topic: clone(TopicSchema, topic),
    });
    const id = subscription.id?.value;

    if (id === undefined) {
      throw new ConnectError("Subscription ID is required.", Code.InvalidArgument);
    }

    return this.#createSubscription(subscription, routes, tenantId, reader);
  }

  /**
   * Checks every target context before retaining the same definition in each registry.
   * @param subscription Canonical definition.
   * @param routes Validated target routes.
   * @param tenantId Effective Topic tenant.
   * @param reader Admitted reader identity.
   * @returns Detached canonical subscription.
   */
  async #createSubscription(
    subscription: Subscription,
    routes: readonly TargetRoute[],
    tenantId: TenantId | undefined,
    reader: ReaderIdentity,
  ): Promise<Subscription> {
    const contexts = ServiceValues.routeContexts(routes);
    const created: BoundedContext[] = [];
    let missing: ConnectError | undefined;
    try {
      for (const context of contexts) {
        const skipped = await this.#createInContext(
          context,
          routes,
          subscription,
          tenantId,
          reader,
        );
        if (skipped === undefined) created.push(context);
        else missing = skipped;
      }
      if (created.length === 0) throw missing ?? ReadRequestStatus.unknownSubscription();
    } catch (error) {
      const failures = await this.#deleteFromContexts(
        subscription.id?.value ?? "",
        created,
        reader,
        subscription,
      );
      throw failures.length === 0 ? error : new AggregateError([error, ...failures]);
    }
    return clone(SubscriptionSchema, subscription);
  }

  /**
   * Retains a definition in one eligible context or skips a missing Event tenant.
   * @param context Candidate target context.
   * @param routes Validated target routes.
   * @param subscription Canonical definition.
   * @param tenantId Effective Topic tenant.
   * @param reader Admitted reader.
   * @returns Missing-tenant status when this Event-only context is skipped.
   */
  async #createInContext(
    context: BoundedContext,
    routes: readonly TargetRoute[],
    subscription: Subscription,
    tenantId: TenantId | undefined,
    reader: ReaderIdentity,
  ): Promise<ConnectError | undefined> {
    try {
      await TenantStatuses.require(context, tenantId, async () => {
        await boundedContextAccess.subscriptionRegistry(context).create(subscription, reader);
      });
      return undefined;
    } catch (error) {
      const stateTarget = routes.some(
        ({ route }) => route.context === context && route.kind === "state",
      );
      if (
        stateTarget ||
        !(error instanceof ConnectError) ||
        !(error.cause instanceof TenantUnknownError)
      )
        throw error;
      return error;
    }
  }

  /**
   * Verifies membership and activates a retained subscription.
   *
   * @param subscription The subscription definition being processed.
   * @param reader The verified reader facts for this operation.
   * @returns The update stream after admission.
   */ async *#activate(
    subscription: Subscription,
    reader: TrustedReaderContext,
    signal?: AbortSignal,
  ): AsyncIterable<SubscriptionUpdate> {
    ReadRequestStatus.check("subscription", () => Validate.check(SubscriptionSchema, subscription));
    ReadRequestStatus.checkLifecycleCriterion(subscription);
    const id = subscription.id?.value;
    if (id === undefined) {
      return;
    }

    const record = await this.#activationRecord(id, ReaderIdentities.from(reader), signal);
    if (record === undefined) return;
    yield* this.#streamSubscription(record, reader);
  }

  /**
   * Delivers one activation in source order while honoring its cancellation.
   *
   * @param record Attached subscription and existing admission queue.
   * @param reader Verified facts of this activation.
   * @returns ACK followed by surviving filtered data updates.
   */
  async *#streamSubscription(
    record: SubscriptionRecord,
    reader: TrustedReaderContext,
  ): AsyncIterable<SubscriptionUpdate> {
    try {
      const facts = SpineServices.#subscriptionFacts(record, reader);
      if (record.delivery.closed) return;
      yield create(SubscriptionUpdateSchema, {
        subscription: clone(SubscriptionSchema, record.subscription),
        response: ServiceValues.okResponse(),
      });
      for (;;) {
        const work = await record.delivery.next();
        if (work === undefined) return;
        const update = await record.delivery.settle(this.#filteredSubscription(work, facts));
        if (update === undefined) return;
        if (update !== null) {
          if (record.delivery.signal.aborted) return;
          yield update;
        }
        record.delivery.advance();
      }
    } catch (error) {
      record.delivery.close();
      throw ReadRequestStatus.technical(error, "Subscription filtering failed.");
    } finally {
      if (this.#subscriptions.get(record.id) === record) {
        if (record.delivery.closed) this.#removeDetachedSubscription(record.id);
        else await this.#removeSubscription(record.id);
      }
    }
  }

  /**
   * Captures the original Topic and authenticated activation facts for policy code.
   *
   * @param record Current source route and canonical subscription.
   * @param reader Verified facts of this activation.
   * @returns Subscription operation context with a live cancellation signal.
   */
  static #subscriptionFacts(
    record: SubscriptionRecord,
    reader: TrustedReaderContext,
  ): ReadSideContext {
    const topic = record.subscription.topic;
    if (topic === undefined) throw new TypeError("Activated subscription Topic is missing.");
    return {
      operation: { kind: "subscription", subscription: record.subscription, topic },
      ...(topic.context === undefined ? {} : { actorContext: topic.context }),
      ...(record.tenantId === undefined ? {} : { effectiveTenant: record.tenantId }),
      producingContext: record.route.context,
      ...reader,
      signal: record.delivery.signal,
    };
  }

  /**
   * Applies the producing BC policy before this Server's final policy.
   *
   * @param work Queued matched update and lazy BC capability.
   * @param facts Trusted activation and original Topic facts.
   * @returns Surviving update or null for an empty domain-data batch.
   */
  async #filteredSubscription(
    work: SubscriptionReadWork,
    facts: ReadSideContext,
  ): Promise<SubscriptionUpdate | null> {
    const scoped =
      work.producingContext === undefined
        ? facts
        : { ...facts, producingContext: work.producingContext };
    const source = await work.filter(scoped);
    return source === null
      ? null
      : SubscriptionReadFilters.apply(source, serviceReadFilters.get(this), scoped);
  }

  /**
   * Serializes one native activation and returns its attached record.
   *
   * @param id The logical subscription identifier.
   * @returns The attached record, or undefined when admission fails.
   * @param reader The verified reader facts for this operation.
   */
  async #activationRecord(
    id: string,
    reader: ReaderIdentity,
    signal?: AbortSignal,
  ): Promise<SubscriptionRecord | undefined> {
    let attached: SubscriptionRecord | undefined;
    await this.#serializeActivation(id, async () => {
      attached = await this.#startActivationRecord(id, reader, signal);
    });
    return attached;
  }

  /**
   * Validates and attaches one retained subscription before acknowledging readiness.
   *
   * @param id The logical subscription identifier.
   * @returns The attached record, or undefined when unavailable.
   * @param reader The verified reader facts for this operation.
   */
  async #startActivationRecord(
    id: string,
    reader: ReaderIdentity,
    signal?: AbortSignal,
  ): Promise<SubscriptionRecord | undefined> {
    const record = this.#subscriptions.get(id) ?? (await this.#findSubscription(id, reader));
    if (record === undefined) throw ReadRequestStatus.unknownSubscription();
    if (!ReaderIdentities.matches(record.reader, reader)) throw this.#readerDenied();
    let attached: SubscriptionRecord | undefined;
    await this.#requireSubscriptionTenant(record, async () => {
      attached = await this.#activateKnownRecord(record, id, reader, signal);
    });
    return attached;
  }

  /**
   * Activates and attaches one admitted record before its registry closes.
   *
   * @param record Discovered subscription record.
   * @param id Canonical subscription ID.
   * @returns Attached record, if activation remains eligible.
   * @param reader The verified reader facts for this operation.
   */
  async #activateKnownRecord(
    record: SubscriptionRecord,
    id: string,
    reader: ReaderIdentity,
    signal?: AbortSignal,
  ): Promise<SubscriptionRecord | undefined> {
    if (record.delivery.active) return undefined;
    const activated: BoundedContext[] = [];
    try {
      const entries = await this.#activateEntries(record, id, reader, activated);
      if (record.delivery.closed) return undefined;
      this.#subscriptions.set(id, record);
      record.delivery.track(signal);
      await this.#activateRecord(record, entries);
      await this.#checkAttachedRecord(record, id, reader, signal);
      return record;
    } catch (error) {
      if (record.delivery.invalidated) throw error;
      await this.#rollbackActivation(record, id, reader, activated, error);
      throw error;
    }
  }

  /**
   * Activates each target registry and validates its canonical definition.
   * @param record Admitted subscription definition.
   * @param id Canonical subscription ID.
   * @param reader Admitted reader identity.
   * @param activated Receives contexts whose entries matched.
   * @returns Exact entries to consume after all activations succeed.
   */
  async #activateEntries(
    record: SubscriptionRecord,
    id: string,
    reader: ReaderIdentity,
    activated: BoundedContext[],
  ): Promise<Map<BoundedContext, StandSubscriptionEntry>> {
    const entries = new Map<BoundedContext, StandSubscriptionEntry>();
    for (const context of ServiceValues.routeContexts(record.routes)) {
      const activation = await boundedContextAccess
        .subscriptionRegistry(context)
        .activate(create(SubscriptionIdSchema, { value: id }), reader);
      if (activation.kind === "denied") throw this.#readerDenied();
      if (!("entry" in activation)) throw ReadRequestStatus.unknownSubscription();
      if (!equals(SubscriptionSchema, record.subscription, activation.entry.subscription))
        throw ReadRequestStatus.unknownSubscription();
      activated.push(context);
      entries.set(context, activation.entry);
    }
    return entries;
  }

  /**
   * Removes activated definitions after an attachment failure without deleting replacements.
   * @param record Canonical definition.
   * @param id Canonical subscription ID.
   * @param reader Admitted reader.
   * @param activated Contexts whose original entries were activated.
   * @param error Initial activation failure.
   */
  async #rollbackActivation(
    record: SubscriptionRecord,
    id: string,
    reader: ReaderIdentity,
    activated: readonly BoundedContext[],
    error: unknown,
  ): Promise<void> {
    try {
      if (this.#subscriptions.has(id)) await this.#removeSubscription(id);
      else if (activated.length > 0) {
        const failures = await this.#deleteFromContexts(
          id,
          ServiceValues.routeContexts(record.routes),
          reader,
          record.subscription,
        );
        if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
      }
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Subscription activation and cleanup failed.",
      );
    }
  }

  /**
   * Rejects an entry removed or replaced before its first activation ACK.
   * @param record Attached delivery that may have been invalidated.
   * @param id Canonical subscription ID.
   * @param reader Reader admitted by the earlier activation.
   * @param signal Transport cancellation, which ends the stream normally.
   */
  async #checkAttachedRecord(
    record: SubscriptionRecord,
    id: string,
    reader: ReaderIdentity,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!record.delivery.invalidated || signal?.aborted === true) return;
    for (const context of ServiceValues.routeContexts(record.routes)) {
      const current = await boundedContextAccess
        .subscriptionRegistry(context)
        .get(create(SubscriptionIdSchema, { value: id }));
      if (current !== undefined && !ReaderIdentities.matches(current.reader, reader))
        throw this.#readerDenied();
    }
    throw ReadRequestStatus.unknownSubscription();
  }

  /**
   * Serializes activation callbacks for the same subscription ID.
   *
   * @param id The stable identifier for this record.
   * @param work Accepted lifecycle operation.
   * @returns Completion after the operation settles.
   */ async #serializeActivation(id: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#activationTails.get(id) ?? Promise.resolve();
    let finish: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const tail = previous.then(() => settled);
    this.#activationTails.set(id, tail);
    await previous;
    try {
      await work();
    } finally {
      finish();
      if (this.#activationTails.get(id) === tail) this.#activationTails.delete(id);
    }
  }

  /**
   * Leaves an absent subscription ID inert and checks known records before removal.
   *
   * @param subscription Subscription identity supplied by the caller.
   * @returns Cancellation response after any required membership check.
   * @param reader The verified reader facts for this operation.
   */
  #cancel(subscription: Subscription, reader: ReaderIdentity): Response | Promise<Response> {
    ReadRequestStatus.check("subscription", () => Validate.check(SubscriptionSchema, subscription));
    ReadRequestStatus.checkLifecycleCriterion(subscription);
    const id = subscription.id?.value;

    if (id === undefined) {
      return ServiceValues.okResponse();
    }

    return this.#cancelKnown(id, reader);
  }

  /**
   * Checks the canonical record's tenant before cancellation side effects.
   *
   * @param id Subscription ID with a possible shared-registry record.
   * @returns Successful cancellation response after removal.
   * @param reader The verified reader facts for this operation.
   */
  async #cancelKnown(id: string, reader: ReaderIdentity): Promise<Response> {
    const live = this.#subscriptions.get(id);
    const record = live ?? (await this.#findSubscription(id, reader));
    if (record === undefined) return ServiceValues.okResponse();
    if (!ReaderIdentities.matches(record.reader, reader)) throw this.#readerDenied();
    await this.#requireSubscriptionTenant(record, async () => {
      if (live !== undefined) return this.#removeSubscription(id, reader);
      const failures = await this.#deleteFromContexts(
        id,
        ServiceValues.routeContexts(record.routes),
        reader,
        record.subscription,
      );
      if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
    });
    return ServiceValues.okResponse();
  }

  /**
   * Returns a sanitized denial for a foreign or legacy-bound subscription.
   *
   * @returns The reader authorization error.
   */
  #readerDenied(): ConnectError {
    return new ConnectError("Subscription reader is not authorized.", Code.PermissionDenied);
  }

  /**
   * Checks the discovered subscription tenant before tenant-specific control work.
   *
   * @param record Canonical shared-registry subscription record.
   * @param onReady Complete admitted one-shot mutation, if present.
   * @returns Completion after the operation settles.
   */
  async #requireSubscriptionTenant(
    record: SubscriptionRecord,
    onReady?: () => Promise<void>,
  ): Promise<void> {
    for (const context of ServiceValues.routeContexts(record.routes))
      await TenantStatuses.require(context, record.tenantId);
    await onReady?.();
  }

  /**
   * Finds every local route for each Topic target in declared order.
   * @param topic Framework subscription Topic.
   * @returns Matched target and Bounded Context routes.
   */
  #subscriptionRoutes(topic: Topic): readonly TargetRoute[] {
    const routes: TargetRoute[] = [];
    const tenantId = ServiceValues.topicTenant(topic);
    for (const [index, target] of topic.target.entries()) {
      for (const route of this.#subscriptionTargetRoutes(target, tenantId))
        routes.push({ index, route });
    }
    if (routes.length === 0)
      throw ReadRequestStatus.invalid("topic", true, "Unsupported subscription target.");
    return routes;
  }

  /**
   * Selects subscription-visible Entity or tenancy-fitting Event routes for one target.
   *
   * @param target Requested Entity or Event target.
   * @param tenantId Effective Topic tenant, if present.
   * @returns Routes accepted for this target.
   */
  #subscriptionTargetRoutes(
    target: Target,
    tenantId: TenantId | undefined,
  ): readonly SubscriptionRoute[] {
    const state = this.#stateRoutes.get(target.type);
    if (state !== undefined) {
      if (state.visibility === "subscribe" || state.visibility === "full") return [state];
      throw ReadRequestStatus.invalid("topic", true, "Unsupported subscription target.");
    }
    const eventRoutes =
      this.#eventRoutes.get(target.type) ?? this.#registryEventRoutes(target.type);
    const matches = eventRoutes.filter(
      ({ context }) =>
        ServiceValues.tenantMismatch(context.isMultitenant, tenantId, "subscription") === undefined,
    );
    if (matches.length > 0) return matches;
    const candidate = eventRoutes[0];
    const mismatch =
      candidate === undefined
        ? undefined
        : ServiceValues.tenantMismatch(candidate.context.isMultitenant, tenantId, "subscription");
    if (mismatch !== undefined) throw ReadRequestStatus.tenant(mismatch.type, mismatch.message);
    throw ReadRequestStatus.invalid("topic", true, "Unsupported subscription target.");
  }

  /**
   * Attaches delivery for the validated retained subscription.
   *
   * @param record The durable subscription record.
   * @returns Completion after the operation settles.
   * @param expected Exact entry activated for this reader.
   */ async #activateRecord(
    record: SubscriptionRecord,
    expected: ReadonlyMap<BoundedContext, StandSubscriptionEntry>,
  ): Promise<void> {
    const consumers: SubscriptionAttachment[] = [];
    try {
      for (const [context, entry] of expected) {
        consumers.push(await this.#consumeRecordTarget(record, context, entry));
      }
    } catch (error) {
      const failures = ServiceValues.unsubscribeAll(consumers);
      throw failures.length === 0 ? error : new AggregateError([error, ...failures]);
    }
    record.delivery.attach({
      get closed() {
        return consumers.every((consumer) => consumer.closed);
      },
      unsubscribe() {
        const failures = ServiceValues.unsubscribeAll(consumers);
        if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
      },
    });
    managedChildSubscriptionAccess.installed(record.id);
  }

  /**
   * Connects one target context to the shared stream delivery.
   * @param record Canonical subscription record.
   * @param context Context producing target updates.
   * @param entry Exact registry entry admitted for this context.
   * @returns Consumer handle for the target context.
   */
  #consumeRecordTarget(
    record: SubscriptionRecord,
    context: BoundedContext,
    entry: StandSubscriptionEntry,
  ): Promise<SubscriptionAttachment> {
    return boundedContextAccess.consumeSubscription(
      context,
      record.id,
      (work) => {
        record.delivery.push({ ...work, producingContext: context });
        if (record.delivery.closed) this.#removeDetachedSubscription(record.id);
      },
      () => {
        if (this.#subscriptions.get(record.id) === record) this.#subscriptions.delete(record.id);
        record.delivery.invalidate();
        this.#cleanupInvalidated(record);
      },
      entry,
    );
  }

  /**
   * Serializes removal of a retained subscription and its delivery.
   *
   * @param id The stable identifier for this record.
   * @param reader The verified reader facts for this operation.
   * @returns Completion after the operation settles.
   */ #removeSubscription(id: string, reader?: ReaderIdentity): Promise<void> {
    const existing = this.#removals.get(id);
    if (existing !== undefined) {
      return existing.settled;
    }

    const record = this.#subscriptions.get(id);
    const unknown = record === undefined;
    if (reader !== undefined && unknown) return Promise.resolve();
    if (unknown && this.#unknownRemovals.size >= this.#subscriptionLimit) {
      return Promise.reject(
        new ConnectError(
          "Subscription cancellation capacity is exhausted.",
          Code.ResourceExhausted,
        ),
      );
    }
    if (unknown) {
      this.#unknownRemovals.add(id);
    } else if (reader === undefined) {
      record.delivery.close();
      this.#subscriptions.delete(id);
    }

    const removal = ServiceValues.createSubscriptionRemoval();
    this.#removals.set(id, removal);
    void this.#runRemoval(id, removal, record, unknown, reader);
    return removal.settled;
  }

  /**
   * Cleans up delivery after a subscription record is detached.
   *
   * @param id The stable identifier for this record.
   */
  #removeDetachedSubscription(id: string): void {
    // spine-log-boundary: server.subscription_cleanup_failure
    void this.#removeSubscription(id).catch(() => {
      const logger = serviceLoggers.get(this);
      if (logger !== undefined) {
        emitServerWarning(logger, "Subscription cleanup failed.", {
          subscriptionId: id,
          operation: "service.subscription_cleanup",
          reasonCode: "cleanup_failed",
        });
      }
    });
  }

  /**
   * Removes still-matching peer definitions after one target registry invalidates the stream.
   * @param record Canonical definition whose local observers have closed.
   */
  #cleanupInvalidated(record: SubscriptionRecord): void {
    // spine-log-boundary: server.invalidated_subscription_cleanup
    void this.#deleteFromContexts(
      record.id,
      ServiceValues.routeContexts(record.routes),
      record.reader,
      record.subscription,
      true,
    )
      .then((failures) => {
        if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
      })
      .catch(() => {
        const logger = serviceLoggers.get(this);
        if (logger !== undefined)
          emitServerWarning(logger, "Subscription cleanup failed.", {
            subscriptionId: record.id,
            operation: "service.subscription_cleanup",
            reasonCode: "cleanup_failed",
          });
      });
  }

  /**
   * Executes serialized subscription cleanup for one ID.
   *
   * @param id The stable identifier for this record.
   * @param removal Shared subscription-removal task.
   * @param record The durable subscription record.
   * @param unknown Unrecognized route or filter value.
   * @param reader The verified reader facts for this operation.
   * @returns Completion after the operation settles.
   */ async #runRemoval(
    id: string,
    removal: SubscriptionRemoval,
    record: SubscriptionRecord | undefined,
    unknown: boolean,
    reader?: ReaderIdentity,
  ): Promise<void> {
    try {
      if (record !== undefined) {
        const failures = await this.#deleteFromContexts(
          id,
          ServiceValues.routeContexts(record.routes),
          reader,
          record.subscription,
        );
        if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
        if (reader !== undefined) {
          record.delivery.close();
          this.#subscriptions.delete(id);
        }
      } else {
        await this.#deleteUnknownSubscription(id);
      }
      removal.resolve();
    } catch (error) {
      removal.reject(error);
    } finally {
      if (unknown) {
        this.#unknownRemovals.delete(id);
      }
      if (this.#removals.get(id) === removal) {
        this.#removals.delete(id);
      }
    }
  }

  /**
   * Removes one ID from every target registry, continuing after a failure.
   * @param id Canonical subscription ID.
   * @param contexts Bounded Contexts retaining the definition.
   * @param reader Admitted reader when this is public cancellation.
   * @param expected Definition to preserve a successor with the same ID.
   * @param activeOnly Preserve pending records during runtime reconciliation.
   * @returns Failures from each attempted registry removal.
   */
  async #deleteFromContexts(
    id: string,
    contexts: readonly BoundedContext[],
    reader?: ReaderIdentity,
    expected?: Subscription,
    activeOnly = false,
  ): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const context of contexts) {
      try {
        await this.#registryOperation(context, async () => {
          const registry = boundedContextAccess.subscriptionRegistry(context);
          const subscriptionId = create(SubscriptionIdSchema, { value: id });
          if (expected !== undefined) {
            const current = await registry.get(subscriptionId);
            if (
              current === undefined ||
              !equals(SubscriptionSchema, current.subscription, expected)
            )
              return;
            if (activeOnly && current.phase !== "active") return;
          }
          const outcome = await registry.delete(subscriptionId, reader);
          if (outcome === "denied") throw this.#readerDenied();
        });
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  /**
   * Deletes an unknown subscription from every configured context registry.
   *
   * @param id Subscription ID to remove.
   * @returns Completion after the operation settles.
   */
  async #deleteUnknownSubscription(id: string): Promise<void> {
    await Promise.all(
      ServiceValues.uniqueContexts(this.#contexts).map((context) =>
        this.#registryOperation(context, async () => {
          await boundedContextAccess
            .subscriptionRegistry(context)
            .delete(create(SubscriptionIdSchema, { value: id }));
        }),
      ),
    );
  }

  /**
   * Loads a retained subscription record by opaque ID.
   *
   * @param id The stable identifier for this record.
   * @returns The retained record, if present.
   */ async #findSubscription(
    id: string,
    reader: ReaderIdentity,
  ): Promise<SubscriptionRecord | undefined> {
    const subscriptionId = create(SubscriptionIdSchema, { value: id });
    for (const context of ServiceValues.uniqueContexts(this.#contexts)) {
      let entry: Awaited<ReturnType<StandSubscriptionRegistry["get"]>>;
      await this.#registryOperation(context, async () => {
        entry = await boundedContextAccess.subscriptionRegistry(context).get(subscriptionId);
      });
      const record = await this.#recordFromEntry(id, context, entry, reader);
      if (record !== undefined) return record;
    }
    return undefined;
  }

  /**
   * Restores all target routes and reader facts from a durable entry.
   * @param id Canonical subscription ID.
   * @param context Registry containing this entry.
   * @param entry Stored definition and reader binding.
   * @param reader Admitted actor attempting recovery.
   * @returns Recovered delivery record when every target is still routable.
   */
  #recordFromEntry(
    id: string,
    context: BoundedContext,
    entry: StandSubscriptionEntry | undefined,
    reader: ReaderIdentity,
  ): Promise<SubscriptionRecord | undefined> {
    const subscription = entry?.subscription;
    const topic = subscription?.topic;
    if (entry === undefined || subscription === undefined || topic === undefined)
      return Promise.resolve(undefined);
    const canonicalTopic = clone(TopicSchema, topic);
    const candidates = this.#subscriptionRoutes(canonicalTopic);
    if (!ServiceValues.routeContexts(candidates).includes(context))
      return Promise.resolve(undefined);
    return this.#recoverRecord(id, context, entry, canonicalTopic, candidates, reader);
  }

  /**
   * Restores only target contexts that retain the same canonical subscription.
   * @param id Canonical subscription ID.
   * @param context Registry containing the discovered entry.
   * @param entry Discovered durable entry.
   * @param canonicalTopic Detached Topic.
   * @param candidates Routes inferred from application schemas.
   * @param reader Admitted actor attempting recovery.
   * @returns Recovered delivery record.
   */
  async #recoverRecord(
    id: string,
    context: BoundedContext,
    entry: StandSubscriptionEntry,
    canonicalTopic: Topic,
    candidates: readonly TargetRoute[],
    reader: ReaderIdentity,
  ): Promise<SubscriptionRecord | undefined> {
    const available = await this.#retainedContexts(id, context, entry, candidates);
    if (available === undefined) return undefined;
    if (candidates.some(({ route }) => route.kind === "state" && !available.has(route.context))) {
      await this.#cleanupPartialRecord(id, entry, available, reader);
      return undefined;
    }
    const routes = candidates.filter(({ route }) => available.has(route.context));
    const first = routes[0];
    const target = first === undefined ? undefined : canonicalTopic.target[first.index];
    if (first === undefined || target === undefined) return undefined;
    const tenantId = ServiceValues.topicTenant(canonicalTopic);
    if (!this.#recoveredTenantFits(routes, tenantId)) return undefined;
    return ServiceValues.createSubscriptionRecord({
      id,
      subscription: clone(SubscriptionSchema, entry.subscription),
      shape: ServiceValues.createSubscriptionShape(target, first.route),
      routes,
      tenantId,
      queueCapacity: this.#queueCapacity,
      ...(entry.reader === undefined ? {} : { reader: entry.reader }),
    });
  }

  /**
   * Checks each retained route's tenant mode against the original Topic.
   * @param routes Retained Event and Entity routes.
   * @param tenantId Effective Topic tenant.
   * @returns Whether every retained route accepts this tenant mode.
   */
  #recoveredTenantFits(routes: readonly TargetRoute[], tenantId: TenantId | undefined): boolean {
    return ServiceValues.routeContexts(routes).every(
      (source) =>
        ServiceValues.tenantMismatch(source.isMultitenant, tenantId, "subscription") === undefined,
    );
  }

  /**
   * Removes matching partial entries for the admitted reader after an Entity holder disappears.
   *
   * @param id Canonical subscription ID.
   * @param entry Original retained definition.
   * @param available Contexts retaining that same definition.
   * @param reader Admitted actor attempting recovery.
   * @returns Completion after eligible partial entries are removed.
   */
  async #cleanupPartialRecord(
    id: string,
    entry: StandSubscriptionEntry,
    available: ReadonlySet<BoundedContext>,
    reader: ReaderIdentity,
  ): Promise<void> {
    if (!ReaderIdentities.matches(entry.reader, reader)) return;
    const failures = await this.#deleteFromContexts(id, [...available], reader, entry.subscription);
    if (failures.length > 0) throw ServiceValues.cleanupFailure(failures);
  }

  /**
   * Finds target contexts retaining the same definition after a service restart.
   * @param id Canonical subscription ID.
   * @param context Registry containing the discovered entry.
   * @param entry Discovered durable entry.
   * @param candidates Routes inferred from application schemas.
   * @returns Contexts with matching retained entries, or nothing after a conflicting definition.
   */
  async #retainedContexts(
    id: string,
    context: BoundedContext,
    entry: StandSubscriptionEntry,
    candidates: readonly TargetRoute[],
  ): Promise<ReadonlySet<BoundedContext> | undefined> {
    const available = new Set<BoundedContext>([context]);
    for (const candidate of ServiceValues.routeContexts(candidates)) {
      if (candidate === context) continue;
      let peer: StandSubscriptionEntry | undefined;
      await this.#registryOperation(candidate, async () => {
        peer = await boundedContextAccess
          .subscriptionRegistry(candidate)
          .get(create(SubscriptionIdSchema, { value: id }));
      });
      if (peer === undefined) continue;
      if (!equals(SubscriptionSchema, peer.subscription, entry.subscription)) return undefined;
      available.add(candidate);
    }
    return available;
  }

  /**
   * Retains one short registry read or delete through the context close drain.
   *
   * @param context Context selected by the shared subscription route.
   * @param onOperation Complete registry callback.
   * @returns Completion before the selected registry may close.
   */
  #registryOperation(context: BoundedContext, onOperation: () => Promise<void>): Promise<void> {
    return boundedContextAccess.admitServiceRegistryOperation(context, onOperation);
  }
}

/**
 * Provides package-private service configuration seams.
 *
 * @internal
 */
export const spineServicesAccess: SpineServicesAccess = Object.freeze({
  /**
   * Aborts pending native admission before the listener waits for requests.
   *
   * @param services Local service adapter.
   */
  stopAdmissions(services: SpineServices): void {
    const controller = serviceAdmissions.get(services);
    if (controller === undefined) throw new TypeError("Expected SpineServices instance.");
    controller.abort();
  },

  /**
   * Waits for this endpoint's accepted ordinary calls.
   *
   * @param services Local service adapter.
   * @returns Completion after admitted calls settle.
   */
  drainWork(services: SpineServices): Promise<void> {
    const drain = serviceDrains.get(services);
    if (drain === undefined) throw new TypeError("Expected SpineServices instance.");
    return drain();
  },

  /**
   * Attaches Server-only outward read policies to its service adapter.
   *
   * @param services Prepared service adapter.
   * @param filters Registered policy engine.
   */
  installReadFilters(services: SpineServices, filters: ReadSideFilterEngine): void {
    if (!serviceInstances.has(services)) throw new TypeError("Expected SpineServices instance.");
    serviceReadFilters.set(services, filters);
  },

  /**
   * Attaches this Server's prepared handler table without exposing registration options.
   *
   * @param services Adapter receiving its internal App Query capability.
   * @param queries Selected handler table from Server preparation.
   */
  installAppQueries(services: SpineServices, queries: AppQueryExecution): void {
    if (!serviceInstances.has(services)) throw new TypeError("Expected SpineServices instance.");
    serviceAppQueries.set(services, queries);
  },

  /**
   * Clears the logger installed for a closed service adapter.
   *
   * @param services Adapter whose logger is removed.
   */
  clearLogger(services: SpineServices): void {
    if (!serviceInstances.has(services)) {
      throw new TypeError("SpineServices logger requires a SpineServices instance.");
    }
    serviceLoggers.delete(services);
  },

  /**
   * Sets the server logger for service diagnostics.
   *
   * @param services Adapter receiving the logger.
   * @param logger Server logging layer.
   */
  installLogger(services: SpineServices, logger: ILogLayer): void {
    if (!serviceInstances.has(services)) {
      throw new TypeError("SpineServices logger requires a SpineServices instance.");
    }
    serviceLoggers.set(services, logger);
  },
});

/**
 * Options for registering Spine service adapters over an Application.
 */
export interface SpineServicesOptions {
  // prettier-ignore

  /**
   * Application supplying shared contexts and read routes.
   */
  readonly application: Application;

  /**
   * Existing native request-size bound used for internal reader assertions.
   */
  readonly readMaxBytes?: number;

  /**
   * Selects a restricted listener that accepts unsigned reader facts, or
   * configures direct and signed peer authentication ports.
   */
  readonly readerAdmission?:
    | "trusted-network"
    | Readonly<{
        forwarded?: ReaderProofVerifier<HandlerContext>;
        direct?: DirectReaderAuthenticator<HandlerContext>;
      }>;

  /**
   * Maximum concurrent unknown-ID cancellation operations for this
   * `SpineServices` instance.
   *
   * It defaults to 100 and must be a positive safe integer. Each instance has an
   * independent limit; this is neither a registry, process-wide, nor distributed
   * quota.
   */
  readonly subscriptionLimit?: number;
}

/**
 * Bounded Context selected to receive one registered Command type URL.
 */
interface CommandRoute {
  readonly context: BoundedContext;
  readonly typeUrl: string;
}

/**
 * Entity state route with queryable columns and its supplying Bounded Context.
 */
interface StateRoute {
  readonly allowedColumnNames: ReadonlySet<string>;
  readonly columnFields: ReadonlyMap<string, DescField>;
  readonly context: BoundedContext;
  readonly entityFamily: EntityFamily;
  readonly idField: MessageFieldInfo;
  readonly kind: "state";
  readonly schema: MessageSchema;
  readonly typeUrl: string;

  /**
   * Effective Entity visibility used only for subscription admission.
   */
  readonly visibility: import("../entity/entity-metadata.js").EntityVisibility;
}

/**
 * Proto field name and optional nested message schema used by query routing.
 */
interface MessageFieldInfo {
  readonly name: string;
  readonly localName: string;
  readonly message?: MessageSchema;
}

/**
 * Event type URL and the Bounded Context that publishes it.
 */
interface EventRoute {
  readonly context: BoundedContext;
  readonly kind: "event";
  readonly typeUrl: string;
  readonly schema: MessageSchema | undefined;
}

/**
 * Entity state or Event route selected for a subscription Topic.
 */
type SubscriptionRoute = StateRoute | EventRoute;

/**
 * Captured subscription definition and delivery channel after admission.
 */
interface SubscriptionRecordBase {
  readonly id: string;
  readonly subscription: Subscription;
  readonly reader?: ReaderIdentity;
  readonly tenantId: TenantId | undefined;
  readonly delivery: SubscriptionDelivery;
  readonly routes: readonly TargetRoute[];
}

/**
 * Completion and rejection controls for an in-progress subscription removal.
 */
interface SubscriptionRemoval {
  readonly reject: (reason?: unknown) => void;
  readonly resolve: () => void;
  readonly settled: Promise<void>;
}

/**
 * Active Event or Entity state subscription record.
 */
type SubscriptionRecord = EventSubscriptionRecord | StateSubscriptionRecord;

/**
 * One Topic target matched to a local Event or state route.
 */
interface TargetRoute {
  readonly index: number;
  readonly route: SubscriptionRoute;
}

/**
 * Active Event subscription and its publishing route.
 */
interface EventSubscriptionRecord extends SubscriptionRecordBase {
  readonly kind: "event";
  readonly route: EventRoute;
}

/**
 * Active Entity subscription and its state route.
 */
interface StateSubscriptionRecord extends SubscriptionRecordBase {
  readonly kind: "state";
  readonly route: StateRoute;
}

/**
 * Route shape selected before attaching an Event or Entity subscription.
 */
type SubscriptionShape =
  | {
      readonly kind: "event";
      readonly route: EventRoute;
    }
  | {
      readonly kind: "state";
      readonly route: StateRoute;
    };

/**
 * Buffers subscription updates and wakes active stream readers.
 */
class SubscriptionDelivery {
  #active: SubscriptionReadWork | undefined;

  readonly #queue: SubscriptionReadWork[] = [];

  readonly #waiters: ((update: SubscriptionReadWork | undefined) => void)[] = [];

  readonly #controller = new AbortController();

  readonly #queueCapacity: number;

  #activationSignal: AbortSignal | undefined;

  #onActivationAbort: (() => void) | undefined;

  #subscription: SubscriptionAttachment | undefined;

  #closed = false;

  #invalidated = false;

  /**
   * Sets the bounded update queue capacity.
   *
   * @param queueCapacity Maximum waiting updates beyond the active update.
   */
  constructor(queueCapacity: number) {
    this.#queueCapacity = queueCapacity;
  }

  /**
   * Checks whether a source attachment is active.
   *
   * @returns `true` after an attachment is installed.
   */
  get active(): boolean {
    return this.#subscription !== undefined;
  }

  /**
   * Checks whether this delivery queue has closed.
   *
   * @returns `true` after closure.
   */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Returns source invalidation separately from transport cancellation before the first ACK.
   * @returns Whether the admitted canonical entry changed or disappeared.
   */
  get invalidated(): boolean {
    return this.#invalidated;
  }

  /**
   * Closes this delivery after the admitted source entry changes.
   */
  invalidate(): void {
    if (this.#closed) return;
    this.#invalidated = true;
    this.close();
  }

  /**
   * Returns a cancellation signal for active policy when this consumer is removed.
   *
   * @returns Cancellation signal for the current activation.
   */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Registers transport cancellation before the source attachment awaits.
   *
   * @param signal Cancellation of the admitted activation, when available.
   */
  track(signal?: AbortSignal): void {
    if (signal === undefined) return;
    if (signal.aborted) {
      this.close();
      return;
    }
    this.#activationSignal = signal;
    this.#onActivationAbort = () => {
      this.close();
    };
    signal.addEventListener("abort", this.#onActivationAbort, { once: true });
  }

  /**
   * Stops waiting on one policy call when this activation closes.
   *
   * @param work The policy result; a late rejection remains observed by the race.
   * @returns The result, or undefined after cancellation.
   */
  async settle(
    work: Promise<SubscriptionUpdate | null>,
  ): Promise<SubscriptionUpdate | null | undefined> {
    if (this.#closed) {
      // spine-log-boundary: server.subscription_closed_policy_rejection
      void work.catch(() => undefined);
      return undefined;
    }
    let onAbort: (() => void) | undefined;
    const closed = new Promise<undefined>((resolve) => {
      onAbort = () => {
        resolve(undefined);
      };
      this.#controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, closed]);
    } finally {
      if (onAbort !== undefined) this.#controller.signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Attaches a source subscription or immediately removes it after close.
   *
   * @param subscription Source attachment to track.
   */
  attach(subscription: SubscriptionAttachment): void {
    if (this.#closed) {
      subscription.unsubscribe();
      return;
    }

    this.#subscription = subscription;
  }

  /**
   * Queues one update or wakes the next waiting stream reader.
   *
   * @param update State or Event update to deliver.
   */
  push(update: SubscriptionReadWork): void {
    if (this.#closed) {
      return;
    }

    if (this.#active === undefined) {
      this.#active = update;
      this.#waiters.shift()?.(update);
      return;
    }
    if (this.#queue.length >= this.#queueCapacity) {
      this.close();
      return;
    }
    this.#queue.push(update);
  }

  /**
   * Reads the next queued update, waiting while the stream is open and empty.
   *
   * @returns Next update, or `undefined` after closure.
   */
  next(): Promise<SubscriptionReadWork | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    if (this.#active !== undefined) return Promise.resolve(this.#active);
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /**
   * Removes the consumed active update and promotes the next waiting update.
   */
  advance(): void {
    if (this.#closed) return;
    this.#active = this.#queue.shift();
    if (this.#active !== undefined) this.#waiters.shift()?.(this.#active);
  }

  /**
   * Closes the source subscription and completes all waiting readers.
   */
  close(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.#controller.abort();
    if (this.#activationSignal !== undefined && this.#onActivationAbort !== undefined)
      this.#activationSignal.removeEventListener("abort", this.#onActivationAbort);
    this.#queue.length = 0;
    this.#active = undefined;
    this.#subscription?.unsubscribe();
    this.#subscription = undefined;

    for (const waiter of this.#waiters.splice(0)) {
      waiter(undefined);
    }
  }
}

/**
 * Live source attachment that can be detached during subscription cleanup.
 */
interface SubscriptionAttachment {
  readonly closed: boolean;

  /**
   * Removes the attached source subscription.
   */
  unsubscribe(): void;
}

/**
 * Builds an OK status for service responses.
 *
 * @returns The successful status.
 */
function okStatus(): Status {
  return create(StatusSchema, {
    status: {
      case: "ok",
      value: create(EmptySchema),
    },
  });
}

/**
 * Builds a structured status from a public validation error.
 *
 * @param type Registered target type URL.
 * @param message Public validation or error message.
 * @param details Structured validation details.
 * @param code Public status code.
 * @returns The structured error status.
 */ function errorStatus(type: string, message: string, details?: Any, code?: number): Status {
  return create(StatusSchema, {
    status: {
      case: "error",
      value: create(ErrorSchema, {
        type,
        message,
        ...(code === undefined ? {} : { code }),
        ...(details === undefined ? {} : { details }),
      }),
    },
  });
}

/**
 * Builds a successful subscription service response.
 *
 * @returns The OK response.
 */ function okResponse(): Response {
  return create(ResponseSchema, { status: okStatus() });
}

/**
 * Checks a read query envelope and target before routing.
 *
 * @param query Framework Entity read query.
 * @param target Declared query or Topic target.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated read request.
 */ function validateReadQuery(
  query: Query,
  target: Target,
  route: StateRoute,
): ContractError | undefined {
  const formatError = formatReadError(query.format, route);
  if (formatError !== undefined) {
    return formatError;
  }

  switch (target.criterion.case) {
    case "includeAll":
      if (!target.criterion.value) {
        return invalidCriterionError();
      }
      return undefined;
    case "filters":
      return validateFilters(target.criterion.value, route);
    default:
      return invalidCriterionError();
  }
}

/**
 * Checks target filters against the registered Entity schema.
 *
 * @param filters Target or subscription filter collection.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated target filters.
 */ function validateFilters(filters: TargetFilters, route: StateRoute): ContractError | undefined {
  const idCount = filters.idFilter?.id.length ?? 0;
  if (idCount > QueryLimits.idCount) {
    return invalidQueryError("QueryService.Read id_filter may contain at most 100 IDs.");
  }
  const idEntries = filters.idFilter?.id as readonly (Any | undefined)[] | undefined;
  if (idEntries?.some((id) => id === undefined) === true) {
    return invalidQueryError("QueryService.Read id_filter entries are required.");
  }
  const idError = validateQueryIds(idEntries, route);
  if (idError !== undefined) {
    return idError;
  }
  if (filters.filter.length > QueryLimits.compositeCount) {
    return invalidQueryError("QueryService.Read may contain at most 8 composite filters.");
  }

  const filterError = validateCompositeFilters(filters.filter, route);
  if (filterError !== undefined) {
    return filterError;
  }

  return idCount === 0 && countSimpleFilters(filters.filter) === 0
    ? {
        type: "INVALID_QUERY",
        message: "QueryService.Read requires an ID filter or column filter.",
      }
    : undefined;
}

/**
 * Checks nested composite filters and their traversal bounds.
 *
 * @param filters Target or subscription filter collection.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated composite filters.
 */ function validateCompositeFilters(
  filters: readonly CompositeFilter[],
  route: StateRoute,
): ContractError | undefined {
  const pending = filters.map((filter) => ({ filter, depth: 0 }));
  const seen = new WeakSet<object>();
  let compositeCount = 0;
  let simpleCount = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const filter = current.filter;
    if (seen.has(filter))
      return unsupportedFilterError("QueryService.Read filters must not contain cycles.");
    seen.add(filter);
    compositeCount += 1;
    simpleCount += filter.filter.length;
    const error = ServiceValues.validateCompositeNode(
      filter,
      current.depth,
      compositeCount,
      simpleCount,
      pending.length,
      route,
    );
    if (error !== undefined) return error;
    for (const child of filter.compositeFilter) {
      pending.push({ filter: child, depth: current.depth + 1 });
    }
  }

  return undefined;
}

/**
 * Checks query ID Any payloads against the registered Entity ID.
 *
 * @param ids Opaque query or subscription IDs.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated query IDs.
 */ function validateQueryIds(
  ids: readonly (Any | undefined)[] | undefined,
  route: StateRoute,
): ContractError | undefined {
  const schema = route.idField.message;
  if (schema === undefined || ids === undefined) {
    return undefined;
  }

  if (
    ids.some(
      (id) =>
        id === undefined ||
        (schema.typeName !== AnySchema.typeName && AnyPacker.tryUnpack(id, schema) === undefined),
    )
  ) {
    return invalidQueryError(`QueryService.Read id_filter values must pack ${schema.typeName}.`);
  }

  return undefined;
}

/**
 * Counts leaf filters in a nested subscription criterion.
 *
 * @param filters Target or subscription filter collection.
 * @returns The number of simple filter nodes.
 */ function countSimpleFilters(filters: readonly CompositeFilter[]): number {
  const pending = [...filters];
  let count = 0;
  while (pending.length > 0) {
    const filter = pending.pop();
    if (filter === undefined) break;
    count += filter.filter.length;
    pending.push(...filter.compositeFilter);
  }
  return count;
}

/**
 * Checks field filters and their typed Any values.
 *
 * @param filters Target or subscription filter collection.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated simple filters.
 */ function validateSimpleFilters(
  filters: readonly Filter[],
  route: StateRoute,
): ContractError | undefined {
  for (const filter of filters) {
    if (wireComparison(filter.operator) === undefined) {
      return unsupportedFilterError("QueryService.Read comparison operator is not supported.");
    }
    const column = filter.fieldPath?.fieldName[0];
    if (column === undefined || column.trim().length === 0) {
      return unsupportedFilterError("QueryService.Read column filter field is required.");
    }
    if (filter.fieldPath?.fieldName.length !== 1) {
      return unsupportedFilterError("QueryService.Read supports only top-level column filters.");
    }
    if (!route.allowedColumnNames.has(column)) {
      return unsupportedFilterError(
        `QueryService.Read column filter "${column}" is not a declared column.`,
      );
    }
    if (filter.value === undefined) {
      return unsupportedFilterError("QueryService.Read column filter value is required.");
    }
    const field = route.columnFields.get(column);
    if (
      field === undefined
        ? !systemValueMatches(column, filter.value)
        : !filterValueMatches(field, filter.value)
    ) {
      return unsupportedFilterError(
        `QueryService.Read column filter "${column}" has the wrong value type.`,
      );
    }
    if (
      filter.operator !== Filter_Operator.EQUAL &&
      (field === undefined ? column !== "version" : !supportsRange(field))
    ) {
      return unsupportedFilterError(
        `QueryService.Read column filter "${column}" does not support range comparison.`,
      );
    }
  }

  return undefined;
}

/**
 * Checks query ordering and limits against the registered state route.
 *
 * @param format Declared filter value format.
 * @param route Registered target route with schema and tenancy.
 * @returns The structured read error.
 */
function formatReadError(format: Query["format"], route: StateRoute): ContractError | undefined {
  if (format === undefined) {
    return undefined;
  }
  if (format.orderBy.length > QueryLimits.orderCount) {
    return unsupportedFormatError("QueryService.Read order_by may contain at most 8 entries.");
  }
  if (format.limit > QUERY_SERVICE_MAX_RESULTS) {
    return {
      type: "INVALID_QUERY",
      message: `QueryService.Read limit may be at most ${String(QUERY_SERVICE_MAX_RESULTS)}.`,
    };
  }
  if (format.limit > 0 && format.orderBy.length === 0) {
    return {
      type: "INVALID_QUERY",
      message: "QueryService.Read limit requires ordering.",
    };
  }
  return ServiceValues.validateReadOrder(format.orderBy, route);
}

/**
 * Converts an accepted wire query into a storage plan for complete states.
 *
 * @param target Declared query or Topic target.
 * @param query Framework Entity read query.
 * @param route Registered target route with schema and tenancy.
 * @returns The validated Entity read plan.
 */
function createReadPlan(
  target: Target,
  query: Query,
  route: StateRoute,
): NormalizedQueryPlan<unknown> {
  const predicate =
    target.criterion.case === "filters"
      ? normalizedFilters(target.criterion.value, route)
      : undefined;
  const format = query.format;
  return Object.freeze({
    ...(predicate === undefined ? {} : { predicate }),
    ...(format === undefined || format.orderBy.length === 0
      ? {}
      : {
          order: format.orderBy.map((order) => ({
            column: order.column,
            direction:
              order.direction === OrderBy_Direction.DESCENDING
                ? ("desc" as const)
                : ("asc" as const),
          })),
        }),
    ...(format === undefined || format.limit === 0 ? {} : { limit: format.limit }),
  });
}

/**
 * Converts validated target filters to executable predicates.
 *
 * @param filters Target or subscription filter collection.
 * @param route Registered target route with schema and tenancy.
 * @returns The normalized filter predicates.
 */ function normalizedFilters(
  filters: TargetFilters,
  route: StateRoute,
): NormalizedQueryPredicate<unknown> {
  const predicates: NormalizedQueryPredicate<unknown>[] = [];
  if (filters.idFilter !== undefined) {
    predicates.push({
      kind: "ids",
      ids: filters.idFilter.id.map((id) => decodeQueryIdValue(id, route)),
    });
  }
  predicates.push(...filters.filter.map((filter) => normalizedComposite(filter, route)));
  const onlyPredicate = predicates[0];
  return predicates.length === 1 && onlyPredicate !== undefined
    ? onlyPredicate
    : { kind: "all", predicates };
}

/**
 * Decodes an opaque query ID using the registered Entity ID schema.
 *
 * @param value Packed Entity ID Any from the query.
 * @param route Registered target route with schema and tenancy.
 * @returns The typed Entity ID.
 */ function decodeQueryIdValue(value: Any, route: StateRoute): unknown {
  const schema = route.idField.message;
  return schema === undefined ? decodeAnyValue(value) : decodeAnyValue(value, schema);
}

/**
 * Converts a validated composite filter to its execution form.
 *
 * @param filter One target or subscription filter.
 * @param route Registered target route with schema and tenancy.
 * @returns The normalized composite criterion.
 */ function normalizedComposite(
  filter: CompositeFilter,
  route: StateRoute,
): NormalizedQueryPredicate<unknown> {
  const predicates: NormalizedQueryPredicate<unknown>[] = [
    ...filter.filter.map((child) => ({
      kind: "comparison" as const,
      column: requiredFilterColumn(child),
      operator: requiredComparison(child),
      value: decodeColumnValue(child, route),
    })),
    ...filter.compositeFilter.map((child) => normalizedComposite(child, route)),
  ];
  return {
    kind: filter.operator === CompositeFilter_CompositeOperator.EITHER ? "either" : "all",
    predicates,
  };
}

/**
 * Resolves a declared state column for a field filter.
 *
 * @param filter One target or subscription filter.
 * @returns The required state column.
 */ function requiredFilterColumn(filter: Filter): string {
  const column = filter.fieldPath?.fieldName[0];
  if (column !== undefined) return column;
  throw new TypeError("Validated query filter has no column.");
}

/**
 * Maps a wire filter operator to a supported comparison.
 *
 * @param filter One target or subscription filter.
 * @returns The required comparison operator.
 */ function requiredComparison(filter: Filter): NormalizedComparisonOperator {
  const operator = wireComparison(filter.operator);
  if (operator !== undefined) return operator;
  throw new TypeError("Validated query filter has no supported comparison operator.");
}

/**
 * Decodes a filter value for the target state column.
 *
 * @param filter One target or subscription filter.
 * @param route Registered target route with schema and tenancy.
 * @returns The typed column value.
 */ function decodeColumnValue(filter: Filter, route: StateRoute): unknown {
  const column = filter.fieldPath?.fieldName[0] ?? "";
  if (column === "version" && filter.value !== undefined) {
    const value = AnyPacker.tryUnpack(filter.value, VersionSchema);
    if (value !== undefined) return value;
    throw new TypeError('Validated query column "version" has an invalid value.');
  }
  if ((column === "archived" || column === "deleted") && filter.value !== undefined) {
    const value = AnyPacker.tryUnpack(filter.value, BoolValueSchema);
    if (value !== undefined) return value.value;
    throw new TypeError(`Validated query column "${column}" has an invalid value.`);
  }
  const field = route.columnFields.get(column);
  return decodeAnyValue(
    filter.value,
    field?.fieldKind === "message" ? (field.message as MessageSchema) : undefined,
  );
}

/**
 * Checks an Any filter value against the registered field schema.
 *
 * @param field Registered Protobuf field descriptor.
 * @param value Packed field-filter value.
 * @returns Whether the filter value has the expected type.
 */ function filterValueMatches(field: DescField, value: Any): boolean {
  const schema = filterValueSchema(field);
  if (
    schema === undefined ||
    (schema.typeName !== AnySchema.typeName && value.typeUrl !== TypeUrls.derive(schema))
  )
    return false;
  const decoded =
    field.fieldKind === "message" ? decodeAnyValue(value, schema) : decodeAnyValue(value);
  if (field.fieldKind === "message") {
    return isMessage(decoded) && decoded.$typeName === field.message.typeName;
  }
  if (field.fieldKind === "enum") return typeof decoded === "number" && Number.isInteger(decoded);
  if (field.fieldKind !== "scalar") return false;
  if (field.scalar === ScalarType.BOOL) return typeof decoded === "boolean";
  if (field.scalar === ScalarType.BYTES) return decoded instanceof Uint8Array;
  if (field.scalar === ScalarType.STRING) return typeof decoded === "string";
  if (
    field.scalar === ScalarType.INT64 ||
    field.scalar === ScalarType.UINT64 ||
    field.scalar === ScalarType.SFIXED64 ||
    field.scalar === ScalarType.FIXED64 ||
    field.scalar === ScalarType.SINT64
  ) {
    return typeof decoded === "bigint";
  }
  return typeof decoded === "number" && Number.isFinite(decoded);
}

/**
 * Selects the Protobuf schema required for a state field filter.
 *
 * @param field Registered Protobuf field descriptor.
 * @returns The declared filter-value schema.
 */ function filterValueSchema(field: DescField): MessageSchema | undefined {
  if (field.fieldKind === "message") return field.message as MessageSchema;
  if (field.fieldKind === "enum") return Int32ValueSchema;
  if (field.fieldKind !== "scalar") return undefined;
  if (field.scalar === ScalarType.BOOL) return BoolValueSchema;
  if (field.scalar === ScalarType.BYTES) return BytesValueSchema;
  if (field.scalar === ScalarType.DOUBLE) return DoubleValueSchema;
  if (field.scalar === ScalarType.FLOAT) return FloatValueSchema;
  if (
    field.scalar === ScalarType.INT64 ||
    field.scalar === ScalarType.SFIXED64 ||
    field.scalar === ScalarType.SINT64
  ) {
    return Int64ValueSchema;
  }
  if (field.scalar === ScalarType.UINT64 || field.scalar === ScalarType.FIXED64) {
    return UInt64ValueSchema;
  }
  if (field.scalar === ScalarType.UINT32 || field.scalar === ScalarType.FIXED32) {
    return UInt32ValueSchema;
  }
  if (field.scalar === ScalarType.STRING) return StringValueSchema;
  return Int32ValueSchema;
}

/**
 * Checks special state columns against a wire filter value.
 *
 * @param column Registered Entity state column.
 * @param value Packed value for a system state column.
 * @returns Whether the special value matches.
 */ function systemValueMatches(column: string, value: Any): boolean {
  if (column === "version") {
    return (
      value.typeUrl === TypeUrls.derive(VersionSchema) &&
      AnyPacker.tryUnpack(value, VersionSchema) !== undefined
    );
  }
  if (column === "archived" || column === "deleted") {
    return (
      value.typeUrl === TypeUrls.derive(BoolValueSchema) &&
      AnyPacker.tryUnpack(value, BoolValueSchema) !== undefined
    );
  }
  return false;
}

/**
 * Checks whether a field type supports ordered comparisons.
 *
 * @param field Registered Protobuf field descriptor.
 * @returns Whether range comparisons are supported.
 */ function supportsRange(field: DescField): boolean {
  if (field.fieldKind === "message") {
    return (
      field.message.typeName === "google.protobuf.Timestamp" ||
      field.message.typeName === "spine.core.Version"
    );
  }
  return field.fieldKind === "scalar" && field.scalar !== ScalarType.BOOL;
}

/**
 * Maps a wire filter enum to the execution comparison.
 *
 * @param operator Wire filter comparison enum.
 * @returns The comparison operator.
 */ function wireComparison(operator: Filter_Operator): NormalizedComparisonOperator | undefined {
  if (operator === Filter_Operator.EQUAL) return "equal";
  if (operator === Filter_Operator.GREATER_THAN) return "greaterThan";
  if (operator === Filter_Operator.LESS_THAN) return "lessThan";
  if (operator === Filter_Operator.GREATER_OR_EQUAL) return "greaterOrEqual";
  if (operator === Filter_Operator.LESS_OR_EQUAL) return "lessOrEqual";
  return undefined;
}

/**
 * Creates a structured error for an unsupported filter.
 *
 * @param message Public validation or error message.
 * @returns The invalid-filter error.
 */ function unsupportedFilterError(message: string): ContractError {
  return invalidQueryError(message);
}

/**
 * Creates a structured error for an unsupported filter format.
 *
 * @param message Public validation or error message.
 * @returns The invalid-format error.
 */ function unsupportedFormatError(message: string): ContractError {
  return invalidQueryError(message);
}

/**
 * Creates the structured invalid-query error.
 *
 * @param message Public validation or error message.
 * @returns The invalid-query error.
 */ function invalidQueryError(message: string): ContractError {
  return {
    type: "INVALID_QUERY",
    message,
  };
}

/**
 * Creates the structured invalid-subscription criterion error.
 *
 * @returns The invalid-criterion error.
 */ function invalidCriterionError(): ContractError {
  return {
    type: "INVALID_QUERY",
    message: "QueryService.Read requires filters or include_all = true.",
  };
}

const DEFAULT_SUBSCRIPTION_LIMIT = 100;

/**
 * Holds bounded request limits for QueryService.
 */
const QueryLimits = Object.freeze({
  idCount: 100,
  filterCount: 16,
  compositeCount: 8,
  orderCount: 8,
});

/**
 * Holds bounded request limits for SubscriptionService.
 */
const SubscriptionLimits = Object.freeze({
  idCount: QueryLimits.idCount,
  compositeCount: 8,
  filterCount: 16,
  compositeDepth: 8,
  pathComponentCount: 16,
  pathSegmentLength: 128,
});

/**
 * Validates the configured maximum concurrent subscriptions.
 *
 * @param value Configured maximum concurrent subscriptions.
 * @returns The accepted subscription limit.
 */ function subscriptionLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("SpineServices subscriptionLimit must be a positive safe integer.");
  }

  return value;
}

/**
 * Constructs an in-memory subscription record with its reader binding.
 *
 * @param input Fields for a new reader-bound subscription record.
 * @returns The new subscription record.
 */ function createSubscriptionRecord(input: {
  readonly id: string;
  readonly subscription: Subscription;
  readonly shape: SubscriptionShape;
  readonly routes: readonly TargetRoute[];
  readonly tenantId: TenantId | undefined;
  readonly queueCapacity: number;
  readonly reader?: ReaderIdentity;
}): SubscriptionRecord {
  return {
    id: input.id,
    subscription: clone(SubscriptionSchema, input.subscription),
    ...(input.reader === undefined ? {} : { reader: input.reader }),
    tenantId: input.tenantId === undefined ? undefined : clone(TenantIdSchema, input.tenantId),
    delivery: new SubscriptionDelivery(input.queueCapacity),
    routes: input.routes,
    ...input.shape,
  };
}

/**
 * Creates a shared removal task for concurrent cancellation.
 *
 * @returns The removal task and its completion promise.
 */ function createSubscriptionRemoval(): SubscriptionRemoval {
  let reject!: (reason?: unknown) => void;
  let resolve!: () => void;
  const settled = new Promise<void>((settle, fail) => {
    reject = fail;
    resolve = () => {
      settle();
    };
  });
  return { reject, resolve, settled };
}

/**
 * Deduplicates registered bounded contexts for routing.
 *
 * @param contexts Built bounded contexts available for routing.
 * @returns The distinct bounded contexts.
 */ function uniqueContexts(contexts: readonly BoundedContext[]): readonly BoundedContext[] {
  return [...new Set(contexts)];
}

/**
 * Checks Topic identity, context, target and criterion.
 *
 * @param topic Framework subscription Topic.
 */ function validateTopic(topic: Topic): void {
  if (topic.id?.value === undefined || topic.id.value.trim().length === 0) {
    throw new ConnectError("Subscription topic ID is required.", Code.InvalidArgument);
  }
  if (topic.context === undefined) {
    throw new ConnectError("Subscription topic context is required.", Code.InvalidArgument);
  }
  if (
    topic.target.length === 0 ||
    topic.target.some((target) => target.criterion.case === undefined)
  ) {
    throw new ConnectError("Subscription topic criterion is required.", Code.InvalidArgument);
  }
}

/**
 * Validates a topic and returns its state or Event subscription shape.
 *
 * @param topic Framework subscription Topic.
 * @param route Registered target route with schema and tenancy.
 * @returns The normalized subscription shape.
 */
function createSubscriptionShape(target: Target, route: SubscriptionRoute): SubscriptionShape {
  if (route.kind === "event") {
    validateEventSubscriptionTopic(target, route.schema);
    return { kind: "event", route };
  }

  switch (target.criterion.case) {
    case "includeAll":
      if (!target.criterion.value) {
        throw new ConnectError(
          "SubscriptionService.Subscribe requires filters or include_all = true.",
          Code.InvalidArgument,
        );
      }
      return { kind: "state", route };
    case "filters":
      ServiceValues.validateFilteredSubscriptionTopic(target.criterion.value, route);
      return { kind: "state", route };
    default:
      throw new ConnectError(
        "SubscriptionService.Subscribe requires filters or include_all = true.",
        Code.InvalidArgument,
      );
  }
}

/**
 * Checks the supported event topic criteria.
 *
 * @param target Declared query or Topic target.
 */
function validateEventSubscriptionTopic(target: Target, schema?: MessageSchema): void {
  switch (target.criterion.case) {
    case "includeAll":
      if (!target.criterion.value) {
        throw new ConnectError(
          "SubscriptionService.Subscribe requires filters or include_all = true.",
          Code.InvalidArgument,
        );
      }
      return;
    case "filters":
      EventOriginFilters.compile(target.criterion.value, schema);
      return;
    default:
      throw new ConnectError(
        "SubscriptionService.Subscribe requires filters or include_all = true.",
        Code.InvalidArgument,
      );
  }
}

/**
 * Checks a Topic filter tree before accepting its definition.
 *
 * @param filters Target or subscription filter collection.
 */ function validateSubscriptionFilterTree(filters: readonly CompositeFilter[]): void {
  if (filters.length > SubscriptionLimits.compositeCount) {
    throw new ConnectError(
      "SubscriptionService.Subscribe may contain at most 8 composite filters.",
      Code.InvalidArgument,
    );
  }

  const stack: SubscriptionFilterFrame[] = [];
  for (const filter of filters) {
    stack.push({ filter, depth: 0 });
  }
  const counts = {
    compositeCount: 0,
    simpleCount: 0,
  };

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }

    validateSubscriptionFilterNode(current.filter, current.depth, counts);
    enqueueSubscriptionFilterChildren(current.filter, current.depth, stack);
  }
}

/**
 * Checks one nested subscription filter node and its bounds.
 *
 * @param filter One target or subscription filter.
 * @param depth Current composite-filter nesting depth.
 * @param counts Current filter traversal counts.
 */ function validateSubscriptionFilterNode(
  filter: CompositeFilter,
  depth: number,
  counts: SubscriptionFilterCounts,
): void {
  if (depth > SubscriptionLimits.compositeDepth) {
    throw new ConnectError(
      "SubscriptionService.Subscribe composite filters may nest at most 8 levels.",
      Code.InvalidArgument,
    );
  }
  switch (filter.operator) {
    case CompositeFilter_CompositeOperator.ALL:
    case CompositeFilter_CompositeOperator.EITHER:
      break;
    default:
      throw new ConnectError(
        "SubscriptionService.Subscribe supports only ALL or EITHER composite filters.",
        Code.InvalidArgument,
      );
  }
  if (depth === SubscriptionLimits.compositeDepth && filter.compositeFilter.length > 0) {
    throw new ConnectError(
      "SubscriptionService.Subscribe composite filters may nest at most 8 levels.",
      Code.InvalidArgument,
    );
  }

  counts.compositeCount += 1;
  if (counts.compositeCount > SubscriptionLimits.compositeCount) {
    throw new ConnectError(
      "SubscriptionService.Subscribe may contain at most 8 composite filters.",
      Code.InvalidArgument,
    );
  }

  counts.simpleCount += filter.filter.length;
  if (counts.simpleCount > SubscriptionLimits.filterCount) {
    throw new ConnectError(
      "SubscriptionService.Subscribe may contain at most 16 simple field filters.",
      Code.InvalidArgument,
    );
  }
  if (
    (filter.compositeFilter.length > 1 || depth + 1 < SubscriptionLimits.compositeDepth) &&
    counts.compositeCount + filter.compositeFilter.length > SubscriptionLimits.compositeCount
  ) {
    throw new ConnectError(
      "SubscriptionService.Subscribe may contain at most 8 composite filters.",
      Code.InvalidArgument,
    );
  }
}

/**
 * Queues nested filter children for bounded traversal.
 *
 * @param filter One target or subscription filter.
 * @param depth Current composite-filter nesting depth.
 * @param stack Pending filter traversal stack.
 */ function enqueueSubscriptionFilterChildren(
  filter: CompositeFilter,
  depth: number,
  stack: SubscriptionFilterFrame[],
): void {
  for (const nested of filter.compositeFilter) {
    if (depth + 1 > SubscriptionLimits.compositeDepth) {
      throw new ConnectError(
        "SubscriptionService.Subscribe composite filters may nest at most 8 levels.",
        Code.InvalidArgument,
      );
    }
    stack.push({ filter: nested, depth: depth + 1 });
  }
}

/**
 * One nested composite filter and its current traversal depth.
 */
interface SubscriptionFilterFrame {
  readonly filter: CompositeFilter;
  readonly depth: number;
}

/**
 * Running totals checked against the subscription filter complexity budget.
 */
interface SubscriptionFilterCounts {
  compositeCount: number;
  simpleCount: number;
}

/**
 * Checks a state filter path before resolving its fields.
 *
 * @param fieldPath Declared filter field path.
 * @param label Diagnostic label for the invalid input.
 */
function validateSubscriptionPath(fieldPath: readonly string[], label: "field filter"): void {
  if (fieldPath.length === 0 || fieldPath.some((field) => field.trim().length === 0)) {
    throw new ConnectError(
      `SubscriptionService.Subscribe ${label} path is required.`,
      Code.InvalidArgument,
    );
  }
  if (fieldPath.length > SubscriptionLimits.pathComponentCount) {
    throw new ConnectError(
      `SubscriptionService.Subscribe ${label} path may contain at most 16 components.`,
      Code.InvalidArgument,
    );
  }
  if (fieldPath.some((field) => field.length > SubscriptionLimits.pathSegmentLength)) {
    throw new ConnectError(
      `SubscriptionService.Subscribe ${label} path components may contain at most 128 characters.`,
      Code.InvalidArgument,
    );
  }
}

/**
 * Decodes a subscription ID filter using the target ID schema.
 *
 * @param value Packed subscription ID Any.
 * @param route Registered target route with schema and tenancy.
 * @returns The typed subscription filter ID.
 */ function decodeSubscriptionIdValue(value: Any, route: StateRoute): unknown {
  if (!isAny(value)) {
    throw new ConnectError(
      "SubscriptionService.Subscribe id_filter values must be packed Any messages.",
      Code.InvalidArgument,
    );
  }
  if (route.idField.message === undefined) {
    return decodeAnyValue(value);
  }

  const decoded =
    route.idField.message.typeName === AnySchema.typeName
      ? value
      : AnyPacker.tryUnpack(value, route.idField.message);
  if (decoded === undefined) {
    throw new ConnectError(
      `SubscriptionService.Subscribe id_filter values must pack ${route.idField.message.typeName}.`,
      Code.InvalidArgument,
    );
  }

  return decoded;
}

/**
 * Decodes a field-filter Any with its declared value schema.
 *
 * @param value Packed field-filter Any, if present.
 * @param schema Registered Protobuf message schema.
 * @returns The typed field-filter value.
 */ function decodeFieldFilterValue(value: Any | undefined, schema: MessageSchema | undefined) {
  if (value === undefined || schema === undefined) {
    return decodeAnyValue(value);
  }

  const decoded =
    schema.typeName === AnySchema.typeName ? value : AnyPacker.tryUnpack(value, schema);
  if (decoded === undefined) {
    throw new ConnectError(
      `SubscriptionService.Subscribe field filter value must pack ${schema.typeName}.`,
      Code.InvalidArgument,
    );
  }

  return decoded;
}

/**
 * Decodes a known Any payload against its declared schema.
 *
 * @param value Packed Any payload, if present.
 * @param schema Registered Protobuf message schema.
 * @returns The decoded payload value.
 */ function decodeAnyValue(value: Any | undefined, schema?: MessageSchema): unknown {
  if (value === undefined) {
    return undefined;
  }

  if (schema !== undefined) {
    if (schema.typeName === AnySchema.typeName) return value;
    const decoded = AnyPacker.tryUnpack(value, schema);
    if (decoded !== undefined) {
      return decoded;
    }
  }

  for (const decoder of VALUE_DECODERS) {
    const decoded = decoder(value);
    if (decoded !== undefined) {
      return decoded;
    }
  }

  return value;
}

/**
 * Leaf message schema found while validating a subscription field path.
 */
interface ResolvedMessagePath {
  readonly leafSchema?: MessageSchema;
}

/**
 * Field name and nested schema found in a subscription filter path.
 */
interface MessageFieldInfo {
  readonly name: string;
  readonly localName: string;
  readonly message?: MessageSchema;
}

/**
 * Resolves a state filter path to generated message fields.
 *
 * @param schema Registered Protobuf message schema.
 * @param fieldPath Declared filter field path.
 * @param label Diagnostic label for the invalid input.
 * @returns The registered field at the declared path.
 */
function resolveMessagePath(
  schema: MessageSchema,
  fieldPath: readonly string[],
  label: "field filter",
): ResolvedMessagePath {
  let currentSchema: MessageSchema | undefined = schema;
  let leafSchema: MessageSchema | undefined;

  for (const [index, name] of fieldPath.entries()) {
    const field = findMessageField(currentSchema, name);
    if (field === undefined) {
      throw new ConnectError(
        `SubscriptionService.Subscribe ${label} "${fieldPath.join(".")}" is not a state field.`,
        Code.InvalidArgument,
      );
    }

    leafSchema = field.message;
    currentSchema = index === fieldPath.length - 1 ? undefined : field.message;
    if (currentSchema === undefined && index < fieldPath.length - 1) {
      throw new ConnectError(
        `SubscriptionService.Subscribe ${label} "${fieldPath.join(".")}" is not a message path.`,
        Code.InvalidArgument,
      );
    }
  }

  return Object.freeze({
    ...(leafSchema === undefined ? {} : { leafSchema }),
  });
}

/**
 * Finds a declared field in a registered Protobuf message.
 *
 * @param schema Registered Protobuf message schema.
 * @param name Configured header or field name.
 * @returns The matching field descriptor, if present.
 */ function findMessageField(
  schema: MessageSchema | undefined,
  name: string,
): MessageFieldInfo | undefined {
  const fields = (schema?.fields ?? []) as unknown as readonly MessageFieldInfo[];

  return fields.find((field) => field.name === name || field.localName === name);
}

/**
 * Recognizes a Protobuf message value.
 *
 * @param value Candidate value to inspect as a Protobuf message.
 * @returns Whether the value is a message.
 */ function isMessage(value: unknown): value is Message {
  return typeof value === "object" && value !== null && "$typeName" in value;
}

/**
 * Recognizes a Protobuf Any message by its declared type name.
 *
 * @param value Candidate value to inspect as a Protobuf Any.
 * @returns Whether the value is an Any message.
 */ function isAny(value: unknown): value is Any {
  return isMessage(value) && value.$typeName === "google.protobuf.Any";
}

/**
 * Packs a state snapshot and version for a public query result.
 *
 * @typeParam Schema Generated state schema.
 * @param schema Schema used to pack the state.
 * @param result Stored state and its version.
 * @returns Wire state/version pair.
 */
function packVersionedState<Schema extends MessageSchema>(
  schema: Schema,
  result: StandReadResult<Schema>,
) {
  return create(EntityStateVersionSchema, {
    state: AnyPacker.pack(schema, result.state),
    version: result.version ?? create(VersionSchema),
  });
}

/**
 * Extracts the declared tenant from a command actor context.
 *
 * @param command Framework command envelope.
 * @returns The declared command tenant, if present.
 */ function commandTenant(command: Command): TenantId | undefined {
  return tenantValue(command.context?.actorContext?.tenantId);
}

/**
 * Extracts the declared tenant from a Topic actor context.
 *
 * @param topic Framework subscription Topic.
 * @returns The Topic tenant, if present.
 */ function topicTenant(topic: Topic | undefined): TenantId | undefined {
  return tenantValue(topic?.context?.tenantId);
}

/**
 * Extracts the tenant value from a Proto tenant identifier.
 *
 * @param tenantId Declared Proto tenant identifier.
 * @returns The tenant value, if present.
 */ function tenantValue(tenantId: TenantId | undefined): TenantId | undefined {
  if (tenantId === undefined) return undefined;
  try {
    return TenantBoundary.from(tenantId).tenantId;
  } catch {
    return undefined;
  }
}

/**
 * Finds the declared Entity ID field for a registered state route.
 *
 * @param schema Registered Protobuf message schema.
 * @param idField Registered Entity ID field.
 * @returns The Entity ID field descriptor.
 */ function stateRouteIdField(
  schema: MessageSchema,
  idField: { readonly name?: string; readonly localName?: string } | undefined,
): MessageFieldInfo {
  const field =
    findMessageField(schema, idField?.name ?? "") ??
    findMessageField(schema, idField?.localName ?? "") ??
    (schema.fields[0] as unknown as MessageFieldInfo | undefined) ??
    undefined;

  if (field === undefined) {
    throw new ConnectError("Subscription target ID field is not available.", Code.InvalidArgument);
  }

  return field;
}

/**
 * Maps confirmed tenant absence to native service errors.
 */
const TenantStatuses = Object.freeze({
  /**
   * Checks live membership and maps only confirmed missing membership to NotFound.
   *
   * @param context Receiving context and its selected index.
   * @param tenantId Complete selected tenant identity.
   * @param onReady Complete one-shot mutation after membership and preparation.
   * @returns Completion after membership and any mutation settle.
   */
  async require(
    context: BoundedContext,
    tenantId?: TenantId,
    onReady?: () => Promise<void>,
  ): Promise<void> {
    try {
      const runtimeContext: unknown = context;
      if (runtimeContext instanceof BoundedContext)
        await boundedContextAccess.admitServiceInput(
          runtimeContext,
          tenantId,
          () =>
            TenantAdmissions.require(
              context.tenantIndex,
              context.name.value,
              context.isMultitenant,
              tenantId,
            ),
          onReady,
        );
      else {
        await TenantAdmissions.require(
          context.tenantIndex,
          context.name.value,
          context.isMultitenant,
          tenantId,
        );
        await onReady?.();
      }
    } catch (error) {
      if (error instanceof TenantUnknownError) throw TenantStatuses.unknown(error);
      throw error;
    }
  },

  /**
   * Exposes a confirmed unknown tenant as a native NotFound RPC with Spine details.
   *
   * @param error Receiving-context membership failure.
   * @returns Connect failure preserving its stable Spine error type.
   */
  unknown(error: TenantUnknownError): ConnectError {
    return ReadRequestStatus.unknownTenant(error);
  },
});

/**
 * Checks a request tenant against bounded-context tenancy.
 *
 * @param multitenant Whether the bounded context requires a tenant.
 * @param tenantId Declared Proto tenant identifier.
 * @param subject Verified request subject.
 * @returns The tenant mismatch status, if any.
 */ function tenantMismatch(
  multitenant: boolean,
  tenantId: TenantId | undefined,
  subject: "command" | "query" | "subscription",
): ContractError | undefined {
  if (multitenant) {
    return tenantId === undefined
      ? {
          type: "TENANT_REQUIRED",
          message: `Tenant is required for this ${subject}.`,
        }
      : undefined;
  }

  return tenantId === undefined
    ? undefined
    : {
        type: "TENANT_INAPPLICABLE",
        message: `Tenant is not applicable for this ${subject}.`,
      };
}

/**
 * Structured public error selected for a rejected service request.
 */
interface ContractError {
  readonly type: string;
  readonly message: string;
  readonly details?: Any;
  readonly code?: number;
}

/**
 * Maps a command-post failure to its public structured status.
 *
 * @param error The failure being classified or propagated.
 * @returns The sanitized command status.
 */ function commandPostError(error: unknown): ContractError {
  if (error instanceof TransitionValidationError) {
    return {
      type: error.type,
      message: error.clientMessage,
      details: AnyPacker.pack(ValidationErrorSchema, error.validationError),
    };
  }

  if (error instanceof CommandValidationError) {
    return {
      type: "spine.core.CommandValidationError",
      code: CommandValidationErrorCode.INVALID_COMMAND,
      message: "Command payload validation failed.",
      details: AnyPacker.pack(ValidationErrorSchema, error.validationError),
    };
  }

  return {
    type: "COMMAND_POST_ERROR",
    message: "Command post failed.",
  };
}

const recognizedSqlErrorCodes = new Set([
  "40001",
  "40P01",
  "42703",
  "42P01",
  "23503",
  "23505",
  "P0001",
  "08006",
  "ER_BAD_FIELD_ERROR",
  "ER_LOCK_DEADLOCK",
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_SIGNAL_EXCEPTION",
]);

const InternalErrorFacts = Object.freeze({
  /**
   * Reads a recognized SQL code from an internal failure chain.
   *
   * @param error The internal failure.
   * @returns A recognized code, if present.
   */
  code(error: unknown): string | undefined {
    const seen = new Set<object>();
    let current = error;
    for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
      if (seen.has(current)) break;
      seen.add(current);
      try {
        const code: unknown = Reflect.get(current, "code");
        if (typeof code === "string" && recognizedSqlErrorCodes.has(code)) return code;
        current = Reflect.get(current, "cause");
      } catch {
        return undefined;
      }
    }
    return undefined;
  },

  /**
   * Reads a safe error class name without trusting a rejection's accessors.
   *
   * @param error The internal failure.
   * @returns A known error name, if present.
   */
  name(error: unknown): string | undefined {
    try {
      if (!(error instanceof Error)) return undefined;
      const name = error.name;
      return ["Error", "TypeError", "RangeError", "AggregateError"].includes(name)
        ? name
        : undefined;
    } catch {
      return undefined;
    }
  },
});

const VALUE_DECODERS = Object.freeze([
  (value: Any) => AnyPacker.tryUnpack(value, StringValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, BoolValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, Int32ValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, UInt32ValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, Int64ValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, UInt64ValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, FloatValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, DoubleValueSchema)?.value,
  (value: Any) => AnyPacker.tryUnpack(value, BytesValueSchema)?.value,
]);

/**
 * Groups non-public service contract, query, and subscription operations.
 */
const ServiceValues = Object.freeze({
  /**
   * Maps supported Topic shape errors to structured public failures.
   *
   * @param topic Constraint-valid Topic to inspect.
   * @param routes Registered state and Event routes.
   */
  checkTopicSemantics(topic: Topic, routes: readonly TargetRoute[]): void {
    try {
      ServiceValues.validateTopic(topic);
      for (const { index, route } of routes) {
        const target = topic.target[index];
        if (target === undefined)
          throw new ConnectError("Subscription topic target is required.", Code.InvalidArgument);
        ServiceValues.createSubscriptionShape(target, route);
      }
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.InvalidArgument) {
        throw ReadRequestStatus.invalid("topic", false, error.rawMessage);
      }
      throw new ConnectError("Topic validation failed.", Code.Internal);
    }
  },

  /**
   * Checks one composite query filter and its current traversal bounds.
   *
   * @param filter The composite filter being traversed.
   * @param depth The nesting level of this filter.
   * @param compositeCount The number of composites visited so far.
   * @param simpleCount The number of simple filters visited so far.
   * @param pendingCount The number of composites waiting to be checked.
   * @param route The registered state type and columns used to validate filters.
   * @returns The first invalid-query error, if the filter is invalid.
   */
  validateCompositeNode(
    filter: CompositeFilter,
    depth: number,
    compositeCount: number,
    simpleCount: number,
    pendingCount: number,
    route: StateRoute,
  ): ContractError | undefined {
    if (filter.filter.length === 0 && filter.compositeFilter.length === 0)
      return invalidQueryError("QueryService.Read composite filter must not be empty.");
    if (compositeCount > QueryLimits.compositeCount || depth > 8)
      return invalidQueryError("QueryService.Read may contain at most 8 composite filters.");
    if (simpleCount > QueryLimits.filterCount)
      return invalidQueryError("QueryService.Read may contain at most 16 simple column filters.");
    if (compositeCount + pendingCount + filter.compositeFilter.length > QueryLimits.compositeCount)
      return invalidQueryError("QueryService.Read may contain at most 8 composite filters.");
    if (depth >= 8 && filter.compositeFilter.length > 0)
      return invalidQueryError("QueryService.Read may contain at most 8 composite filters.");
    if (
      filter.operator !== CompositeFilter_CompositeOperator.ALL &&
      filter.operator !== CompositeFilter_CompositeOperator.EITHER
    )
      return unsupportedFilterError("QueryService.Read composite operator must be ALL or EITHER.");
    return validateSimpleFilters(filter.filter, route);
  },

  /**
   * Checks that every wire ordering names a sortable registered column.
   *
   * @param orders The wire ordering clauses in request order.
   * @param route The registered columns available to this state type.
   * @returns The first unsupported-format error, if an ordering is invalid.
   */
  validateReadOrder(orders: readonly OrderBy[], route: StateRoute): ContractError | undefined {
    for (const order of orders) {
      if (order.column.trim().length === 0) {
        return unsupportedFormatError("QueryService.Read order_by column is required.");
      }
      if (!route.allowedColumnNames.has(order.column)) {
        return unsupportedFormatError(
          `QueryService.Read order_by column "${order.column}" is not a declared column.`,
        );
      }
      const field = route.columnFields.get(order.column);
      if (field === undefined ? order.column !== "version" : !supportsRange(field)) {
        return unsupportedFormatError(
          `QueryService.Read order_by column "${order.column}" is not orderable.`,
        );
      }
      if (
        order.direction !== OrderBy_Direction.ASCENDING &&
        order.direction !== OrderBy_Direction.DESCENDING
      ) {
        return unsupportedFormatError(
          "QueryService.Read order_by direction must be ASCENDING or DESCENDING.",
        );
      }
    }
    return undefined;
  },

  /**
   * Validates state ID and field filters before storing the topic.
   *
   * @param filters The topic's declared filters.
   * @param route The registered state route.
   */
  validateFilteredSubscriptionTopic(filters: TargetFilters, route: StateRoute): void {
    ServiceValues.validateSubscriptionFilters(filters);
    for (const id of filters.idFilter?.id ?? []) decodeSubscriptionIdValue(id, route);
    for (const filter of filters.filter) ServiceValues.validateCompositeFilter(filter, route);
  },

  /**
   * Validates nested state filter values without retaining an observer predicate.
   *
   * @param filter A validated composite filter.
   * @param route The registered state route.
   */
  validateCompositeFilter(filter: CompositeFilter, route: StateRoute): void {
    for (const simple of filter.filter) ServiceValues.validateSimpleFilter(simple, route);
    for (const nested of filter.compositeFilter)
      ServiceValues.validateCompositeFilter(nested, route);
  },

  /**
   * Validates one field path and packed comparison value.
   *
   * @param filter A simple field filter.
   * @param route The registered state route.
   */
  validateSimpleFilter(filter: Filter, route: StateRoute): void {
    if (filter.operator !== Filter_Operator.EQUAL) {
      throw new ConnectError(
        "SubscriptionService.Subscribe supports only EQUAL field filters.",
        Code.InvalidArgument,
      );
    }
    if (filter.value === undefined) {
      throw new ConnectError(
        "SubscriptionService.Subscribe field filter value is required.",
        Code.InvalidArgument,
      );
    }
    validateSubscriptionPath(filter.fieldPath?.fieldName ?? [], "field filter");
    const resolved = resolveMessagePath(
      route.schema,
      filter.fieldPath?.fieldName ?? [],
      "field filter",
    );
    decodeFieldFilterValue(filter.value, resolved.leafSchema);
  },

  /**
   * Checks that a state topic has a usable ID or field filter.
   *
   * @param filters The ID and field criteria from the subscription topic.
   */
  validateSubscriptionFilters(filters: TargetFilters): void {
    if (filters.idFilter?.id.length === 0) {
      throw new ConnectError(
        "SubscriptionService.Subscribe id_filter requires at least one ID.",
        Code.InvalidArgument,
      );
    }
    if (filters.idFilter !== undefined && filters.idFilter.id.length > SubscriptionLimits.idCount) {
      throw new ConnectError(
        "SubscriptionService.Subscribe id_filter may contain at most 100 IDs.",
        Code.InvalidArgument,
      );
    }
    if (filters.idFilter === undefined && filters.filter.length === 0) {
      throw new ConnectError(
        "SubscriptionService.Subscribe requires an ID filter or field filter.",
        Code.InvalidArgument,
      );
    }
    validateSubscriptionFilterTree(filters.filter);
  },

  commandPostError,

  /**
   * Builds a stable Command rejection acknowledgement.
   *
   * @param messageId The packed Command ID, if supplied.
   * @param type The error type.
   * @param message The public error message.
   * @param code Numeric Proto error code when available.
   * @param details Packed structured validation details when available.
   * @returns A sanitized Ack.
   */
  commandErrorAck(
    messageId: Any | undefined,
    type: string,
    message: string,
    code?: number,
    details?: Any,
  ): Ack {
    return create(AckSchema, { messageId, status: errorStatus(type, message, details, code) });
  },
  commandTenant,
  createReadPlan,
  createSubscriptionRecord,

  /**
   * Lists each target's Bounded Context once in first-appearance order.
   *
   * @param routes Validated target routes.
   * @returns Distinct Bounded Contexts.
   */
  routeContexts(routes: readonly TargetRoute[]): readonly BoundedContext[] {
    return uniqueContexts(routes.map(({ route }) => route.context));
  },

  /**
   * Returns a single cleanup error or an aggregate of multiple failures.
   *
   * @param failures Failed cleanup attempts.
   * @returns One error carrying every failure.
   */
  cleanupFailure(failures: readonly unknown[]): unknown {
    return failures.length === 1 ? failures[0] : new AggregateError(failures);
  },

  /**
   * Collects failures while detaching every active target consumer.
   *
   * @param consumers Active local consumers.
   * @returns Detach failures in consumer order.
   */
  unsubscribeAll(consumers: readonly SubscriptionAttachment[]): unknown[] {
    const failures: unknown[] = [];
    for (const consumer of consumers) {
      try {
        consumer.unsubscribe();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  },
  createSubscriptionRemoval,
  createSubscriptionShape,
  defaultSubscriptionLimit: DEFAULT_SUBSCRIPTION_LIMIT,
  errorStatus,
  okResponse,
  okStatus,
  packVersionedState,
  queryResultLimit: QUERY_SERVICE_MAX_RESULTS,
  stateRouteIdField,
  subscriptionLimit,
  tenantMismatch,
  tenantValue,
  topicTenant,
  uniqueContexts,
  validateReadQuery,
  validateTopic,
});
