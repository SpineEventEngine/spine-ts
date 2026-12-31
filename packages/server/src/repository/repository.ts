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

import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { InternalEntityEvents } from "../integration/internal-entity-events.js";
import {
  clone,
  create,
  equals,
  getOption,
  toBinary,
  type Message,
  type MessageShape,
} from "@bufbuild/protobuf";
import { randomUUID } from "node:crypto";
import type { EntityQueryPlan } from "@spine-event-engine/core/spi/entity-query-plan";
import type { EntityQueryDescription } from "@spine-event-engine/core/codegen";
import {
  AnySchema,
  EnumValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  TimestampSchema,
  type Any,
  type Timestamp,
} from "@bufbuild/protobuf/wkt";
import { type MessageSchema, AnyPacker, StringifierRegistry } from "@spine-event-engine/base";
import { RejectionThrowable, Identifiers } from "@spine-event-engine/core";
import { Time } from "@spine-event-engine/time";
import { ValidationException, Validate } from "@spine-event-engine/validation";
import {
  CommandContextSchema,
  ActorContextSchema,
  CommandIdSchema,
  CommandSchema,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  TenantIdSchema,
  type MessageId,
  RejectionEventContextSchema,
  type Command,
  type ActorContext,
  type Event,
  type TenantId,
  type Version,
  VersionSchema,
  EntityOption_Kind,
  entity,
} from "@spine-event-engine/proto";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import type { Query } from "@spine-event-engine/proto/client";
import { EntityTypeNameSchema } from "@spine-event-engine/proto/generated/spine/system/server/entity_type_pb.js";
import {
  LifecycleFlagsSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  type StorageContext,
  type StorageFactory,
  type StorageMode,
  type NormalizedQueryPlan,
  type NormalizedQueryEntry,
  StorageQueryPolicy,
} from "@spine-event-engine/storage";
import {
  TenantBoundary,
  StoragePreparations,
  type StoragePreparationMode,
} from "@spine-event-engine/storage/provider";
import type {
  EntityEventHistoryPort,
  EntityRecordStorage,
  EntityStateHistoryPort,
  EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import type { EntityCommitStorage } from "@spine-event-engine/storage/provider";
import {
  AgentAttributes,
  EntityCommitStorageFactories,
} from "@spine-event-engine/storage/provider";
// prettier-ignore
import type {
  ActiveAgentRecord,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";
// prettier-ignore
import {
  ActiveAgentRecordSchema,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";
import {
  AgentHistoryStorageFactories,
  type AgentHistoryOrderKey,
  type AgentHistoryPage,
  type AgentHistoryStorage,
  type AgentHistoryView,
} from "@spine-event-engine/storage/provider";
import {
  AgentHistoryEntrySchema,
  CallModelSchema,
  ModelCallSchema,
  ModelCallSucceededSchema,
  ModelCallFailedSchema,
  ModelRequestRecordSchema,
  ModelOutcomeHandledRecordSchema as HandledOutcomeSchema,
  ModelCallAbandonedRecordSchema as AbandonmentSchema,
  AgentInvocationTerminatedSchema,
  ModelSelectionChangedSchema as SelectionChangedSchema,
  AiModelKind,
  ModelRefSchema,
  ModelPreferenceSchema,
  type AgentHistoryEntry,
  type ModelCall,
  type CallModel,
  type ConversationRecord,
  ConversationRecordSchema,
  ConversationIdSchema,
  AgentHistoryCursorSchema,
} from "@spine-event-engine/proto/agent";
import type {
  AiControl,
  AiDefaultModels,
  AiInvocationLimits,
  AiModel,
  AiRegistry,
  AiScope,
  ConversationHistoryRead,
  HistoryPage,
  HistoryRead,
} from "@spine-event-engine/ai";
import type { ModelPreference, ModelRef } from "@spine-event-engine/proto/agent";
import { registryOptions, selectDeployment } from "@spine-event-engine/ai/spi/runtime";

import { CommandValidationError } from "../bus/command-errors.js";
import { SignalPublisher } from "../runtime/signal-publisher.js";
import { activeAsyncCommand } from "../runtime/standalone-handler-runtime.js";
import { ServerEnvironment, serverEnvironmentAccess } from "../server/server-environment.js";
import { emitServerWarning } from "../server/server-log.js";
import {
  CommandRoutingInternals,
  type CommandRoute,
  type CommandRouting,
} from "./command-routing.js";
import { EventRoutingInternals, type EventRoute, type EventRouting } from "./event-routing.js";
import {
  StateUpdateRoutingInternals,
  type StateUpdateRoute,
  type StateUpdateRouting,
} from "./state-update-routing.js";
import { RoutingDeclarations, type RoutingDeclarationSnapshot } from "./routing-declarations.js";
import {
  snapshotTrustedReader,
  type TrustedReaderContext,
} from "@spine-event-engine/core/spi/trusted-reader";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ReadSideContext } from "../stand/read-side-filter.js";
import type { CommandDispatcher } from "../bus/command-dispatcher.js";
import type { EventDispatcher } from "../bus/event-dispatcher.js";
import type { Delivery } from "../delivery/delivery.js";
import { receptionObservation } from "../delivery/reception-observation.js";
import { deliveryRunScopes } from "../delivery/delivery-run-scope.js";
import { DuplicateDispatch } from "../delivery/duplicate-dispatch.js";
import { commitFenced, withoutDeliveryCommitFence } from "./commit-fence.js";
import {
  AgentHistoryReads,
  type AgentHistoryBinding,
  type AgentHistoryScope,
} from "../agent/agent-history.js";
import { AgentLiveAiRuntime } from "../agent/agent-live-ai-runtime.js";
import { AgentHistoryWriteErrors, AgentLiveAudit } from "../agent/agent-live-audit.js";
import { AgentLiveBudget } from "../agent/agent-live-budget.js";
import { AgentLiveReadRuntime } from "../agent/agent-live-read-runtime.js";
import { AgentLiveInteractionEvents } from "../agent/agent-live-interaction-events.js";
import { AgentLiveFault } from "../agent/agent-live-fault.js";
import type {
  AgentLiveInvocation,
  AgentLiveModel,
  AgentSource,
} from "../agent/agent-live-inputs.js";
import { AgentModelSelection } from "../agent/agent-model-selection.js";
import { AsyncCommandHandler } from "../handler/standalone.js";
import type { GeneratedStandaloneHandlerGroup } from "../handler/generated-handler-registry.js";
import { AgentAiBindings } from "../agent/agent-ai-binding.js";
import { ModelCommandBindings, ModelCommandSession } from "../agent/model-commands.js";
import { InboxTargets, type InboxMessage, type InboxMessageInput } from "../delivery/inbox.js";
import {
  Aggregate,
  Agent,
  Entity,
  type EntityOptions,
  type EntityLifecycleFlags,
  ProcessManager,
  Projection,
  type EntityFamily,
  entityHistoryAccess,
  processManagerQueryAccess,
  transactionalEntityAccess,
  TransactionalEntity,
} from "../entity/entity.js";
import {
  describeEntityMetadata,
  attachEntitySchema,
  type DescriptorFieldMetadata,
  type DescriptorMessageSchema,
  type EntityMetadata,
  type FirstFieldRoutingHint,
} from "../entity/entity-metadata.js";
import {
  EntityIds,
  EntityRecords,
  entityIdKind,
  entityStorageDescriptor,
} from "../entity/entity-storage-descriptor.js";
import { repositorySpecScanner } from "../entity/spec-scanner.js";
import {
  CommandRegistrationReadiness,
  type CommandRegistrationReadinessLookup,
} from "../handler/command-registration-readiness.js";
import {
  EventRegistrationReadiness,
  type EventRegistrationReadinessLookup,
} from "../handler/event-registration-readiness.js";
import {
  EventHandlerFilters,
  type EventHandlerFilterPlan,
} from "../handler/event-handler-filter.js";
import { SignalMetadata } from "../runtime/signal-metadata.js";
import { QueryReader } from "../services/query-reader.js";
import { RegisteredTargets } from "../services/registered-targets.js";
import { EffectiveTenants } from "../context/effective-tenant.js";
import {
  HandlerMetadataRegistry,
  HandlerMetadataValues,
  type CommandAssignmentHandlerMetadata,
  type CommandReactionHandlerMetadata,
  type EntityHandlersMetadata,
  type EventReactionHandlerMetadata,
  type StateSubscriptionHandlerMetadata,
  type HandlerParameterCount,
  type HandlerMetadata,
  type RegisteredHandlerMetadata,
  type WhereOptions,
} from "../handler/handler-metadata.js";
import { DeclaredRejections } from "../handler/declared-rejections.js";
import { standAccess, type Stand } from "../stand/stand.js";
import { TransitionValidationError } from "./command-errors.js";
import { MessageIds, PrimitiveIds } from "./primitive-id.js";

/**
 * Represents an Aggregate, Projection, or Process Manager with a state schema.
 *
 * @typeParam Schema Generated state schema of the Entity instance.
 */
type RepositoryEntityInstance<Schema extends DescriptorMessageSchema = DescriptorMessageSchema> =
  TransactionalEntity<unknown, Schema> & { readonly entityFamily: EntityFamily };

/**
 * Generated state schema declared by a repository's Entity class.
 *
 * @typeParam EntityType Entity constructor whose state schema is selected.
 */
export type RepositoryStateSchema<EntityType extends RepositoryEntityType> =
  EntityType["prototype"]["schema"];

/**
 * Selects the ID type declared by a repository Entity constructor.
 *
 * @typeParam EntityType Entity constructor whose ID type is selected.
 */
export type RepositoryEntityId<EntityType extends RepositoryEntityType> =
  EntityType["prototype"]["id"];

/**
 * Selects the tenant boundary for a trusted Agent repository read.
 */
export interface AgentReadScope {
  /**
   * Required for a multitenant Bounded Context; omitted for a single-tenant Bounded Context.
   */
  readonly tenantId?: TenantId;

  /**
   * Actor and tenant metadata supplied by this trusted in-process caller.
   */
  readonly actorContext?: ActorContext;

  /**
   * Verified reader facts supplied by the trusted in-process caller.
   */
  readonly reader?: TrustedReaderContext;

  /**
   * Cancellation of this read.
   */
  readonly signal?: AbortSignal;
}

/**
 * Indexed, newest-first reads of retained Agent history.
 * The trusted application authorizes callers before obtaining this reader.
 */
export interface AgentHistoryReader {
  /**
   * Returns all history categories with their original Proto oneof.
   *
   * @param request Page size and optional opaque continuation.
   * @returns A detached page of complete entries.
   */
  fullHistory(request: HistoryRead): Promise<HistoryPage<AgentHistoryEntry>>;

  /**
   * Returns records for the explicitly identified conversation.
   *
   * @param request Conversation, page size, and optional opaque continuation.
   * @returns A detached page of conversation records.
   */
  conversationHistory(request: ConversationHistoryRead): Promise<HistoryPage<ConversationRecord>>;

  /**
   * Returns the original System Event envelopes.
   *
   * @param request Page size and optional opaque continuation.
   * @returns A detached page of System Events.
   */
  systemEventHistory(request: HistoryRead): Promise<HistoryPage<Event>>;

  /**
   * Returns the original domain Event envelopes.
   *
   * @param request Page size and optional opaque continuation.
   * @returns A detached page of domain Events.
   */
  domainEventHistory(request: HistoryRead): Promise<HistoryPage<Event>>;
}

/**
 * Read operations available for one receiving repository and incoming signal tenant.
 * The routing invocation closes this access when it finishes.
 *
 * @typeParam EntityType Registered application Entity class.
 */
export interface RepositoryReadQueries<EntityType extends RepositoryEntityType> {
  /**
   * Returns matching typed IDs in query order.
   *
   * @param query Query for this repository's state schema.
   * @returns Every matching ID unless the query sets a limit.
   */
  findIds(
    query: EntityQueryDescription<
      RepositoryStateSchema<EntityType>,
      RepositoryEntityId<EntityType>
    >,
  ): Promise<readonly RepositoryEntityId<EntityType>[]>;

  /**
   * Returns independent complete generated state messages.
   *
   * @param query Query for this repository's state schema.
   * @returns Detached states in query order.
   */
  findStates(
    query: EntityQueryDescription<
      RepositoryStateSchema<EntityType>,
      RepositoryEntityId<EntityType>
    >,
  ): Promise<readonly MessageShape<RepositoryStateSchema<EntityType>>[]>;

  /**
   * Restores application Entity instances with stored versions and lifecycle flags.
   *
   * @param query Query for this repository's state schema.
   * @returns Registered application instances in query order.
   */
  find(
    query: EntityQueryDescription<
      RepositoryStateSchema<EntityType>,
      RepositoryEntityId<EntityType>
    >,
  ): Promise<readonly InstanceType<EntityType>[]>;
}

/**
 * Describes handler metadata compatible with an Entity constructor.
 *
 * @typeParam EntityType Entity constructor represented by the handlers.
 */
type RepositoryHandlers<EntityType extends RepositoryEntityType> =
  EntityType["prototype"] extends infer Instance extends object
    ? EntityHandlersMetadata<Instance, RepositoryStateSchema<EntityType>>
    : never;

/**
 * Accepts one or several handler metadata blocks for an Entity constructor.
 *
 * @typeParam EntityType Entity constructor represented by the handlers.
 */
type RepositoryHandlersOptionFor<EntityType extends RepositoryEntityType> =
  RepositoryHandlers<EntityType> | readonly RepositoryHandlers<EntityType>[];

/**
 * Allows state-update routing only for Projection constructors.
 *
 * @typeParam EntityType Entity constructor being configured.
 */
type StateRoutingOption<EntityType extends RepositoryEntityType> = EntityType["prototype"] extends {
  readonly entityFamily: "projection";
}
  ? | StateUpdateRouting<RepositoryEntityId<EntityType>, NoInfer<EntityType>>
    | StateUpdateRouting<RepositoryEntityId<EntityType>>
  : never;

/**
 * Detects a TypeScript union while preserving the complete input type.
 *
 * @typeParam Type Candidate type to test.
 * @typeParam Union Original unsplit candidate type.
 */
type IsUnion<Type, Union = Type> = Type extends unknown
  ? [Union] extends [Type]
    ? false
    : true
  : false;

/**
 * Checks whether a repository binds one concrete Entity class and state schema.
 *
 * Concrete aggregate, projection, process-manager, and Agent classes satisfy this type naturally. Broad
 * constructor aliases, constructor unions, broad state schemas, and state-schema unions are
 * rejected so a repository cannot lose its Entity class's state schema.
 *
 * @typeParam EntityType Candidate concrete Entity constructor.
 */
export type ConcreteRepositoryEntityType<EntityType extends RepositoryEntityType> =
  IsUnion<EntityType> extends true
    ? never
    : RepositoryEntityType extends EntityType
      ? never
      : [ConstructorParameters<EntityType>] extends [never[]]
        ? never
        : IsUnion<RepositoryStateSchema<EntityType>> extends true
          ? never
          : DescriptorMessageSchema extends RepositoryStateSchema<EntityType>
            ? never
            : unknown;

/**
 * Runtime constructor identity needed to validate a repository Entity type.
 */
interface RuntimeRepositoryEntityType {
  readonly prototype: object;
  readonly name: string;
}

/**
 * Constructor and state schema selected for repository setup.
 *
 * @typeParam EntityType Concrete Entity constructor being registered.
 */
interface RepositoryDescription<EntityType extends RepositoryEntityType> {
  readonly entityType: EntityType;
  readonly entityFamily: EntityFamily;
  readonly schema: RepositoryStateSchema<EntityType>;
  readonly metadata: EntityMetadata<RepositoryStateSchema<EntityType>>;
}

/**
 * Describes an Aggregate, Projection, Process Manager, or Agent class accepted by a repository.
 *
 * @typeParam Instance The Entity instance type.
 * @param args The constructor arguments accepted by the entity class.
 * @returns An entity instance.
 */
export type RepositoryEntityType<
  Instance extends RepositoryEntityInstance = RepositoryEntityInstance,
> = (abstract new (...args: never[]) => Instance) & {
  // prettier-ignore

  /**
   * Prototype used to identify the Entity family and state schema.
   */
  readonly prototype: Instance;

  /**
   * Constructor name used in structured diagnostics.
   */
  readonly name: string;
};

/**
 * Entity class, state schema, and routing options for a repository.
 *
 * @typeParam EntityType A single concrete aggregate, projection, process-manager, or Agent constructor.
 * The constructor's prototype must carry one concrete generated state schema; broad constructor,
 * constructor-union, broad-schema, and schema-union bindings are rejected at compile time.
 */
interface RepositoryOptionsBase<
  EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
> {
  // prettier-ignore

  /**
   * Entity class constructed by this repository.
   */
  readonly entityType: EntityType;

  /**
   * Generated schema for this repository's Entity state.
   */
  readonly schema: RepositoryStateSchema<EntityType>;

  /**
   * Constructs each new or restored Entity with application dependencies.
   *
   * The callback receives the framework's ID, schema, state, Version, and lifecycle options.
   * It must synchronously return a fresh instance of `entityType` that passes those options to
   * the Entity base constructor. Shared services should be created before context startup and
   * closed by the application after context shutdown.
   *
   * @param options Framework identity, state, Version, and lifecycle values.
   * @returns A synchronous instance of the registered Entity class.
   */
  readonly onCreate?: (
    options: EntityOptions<RepositoryEntityId<EntityType>, RepositoryStateSchema<EntityType>>,
  ) => InstanceType<EntityType>;

  /**
   * Explicit handler metadata used to register repository command and event routing.
   * The metadata must describe this repository's Entity constructor and state schema.
   */
  readonly handlers?: RepositoryHandlersOptionFor<EntityType>;

  /**
   * Mutable Command route declarations snapshotted when this repository is constructed.
   */
  readonly commandRouting?:
    | CommandRouting<RepositoryEntityId<EntityType>, NoInfer<EntityType>>
    | CommandRouting<RepositoryEntityId<EntityType>>;

  /**
   * Mutable Event route declarations snapshotted when this repository is constructed.
   */
  readonly eventRouting?:
    | EventRouting<RepositoryEntityId<EntityType>, NoInfer<EntityType>>
    | EventRouting<RepositoryEntityId<EntityType>>;

  /**
   * Mutable state-update declarations allowed only for Projections.
   */
  readonly stateUpdateRouting?: StateRoutingOption<EntityType>;

  /**
   * Reversible field mappings used by generated Event handler filters.
   *
   * Pass the same source registry configured for storage/query mappings when
   * message-valued fields use application-defined string representations. The
   * repository snapshots the registry during construction.
   */
  readonly stringifierRegistry?: StringifierRegistry;

  /**
   * Generated Event schemas that Aggregate, Process Manager, or Agent handlers may emit.
   */
  readonly events?: readonly MessageSchema[];

  /**
   * Models and deployment policy available to this Agent repository.
   */
  readonly ai?: RepositoryAiOptions;

  /**
   * Retain a state-history row after each successful logical store. Defaults to false.
   */
  readonly stateHistory?: boolean;

  /**
   * Retain diagnostic Events for Process Managers and Agents. Defaults to false;
   * Aggregate Events are retained.
   */
  readonly processManagerEventHistory?: boolean;
}

/**
 * Repository-local Agent capabilities and authenticated deployment selection.
 */
export interface RepositoryAiOptions {
  /**
   * Factory-created capabilities callable by this Agent.
   */
  readonly models: readonly AiModel<MessageSchema, MessageSchema>[];

  /**
   * Per-kind defaults taking precedence over Bounded Context or server defaults.
   */
  readonly defaultModels?: AiDefaultModels;

  /**
   * Per-kind deployment references permitted for this repository.
   */
  readonly allowedModels?: {
    readonly generation?: readonly ModelRef[];
    readonly decision?: readonly ModelRef[];
  };

  /**
   * Whole-signal bounds that may only narrow registry limits.
   */
  readonly invocationLimits?: Partial<AiInvocationLimits>;

  /**
   * Returns a permitted deployment for one signal before its Agent handler.
   * Return undefined to inherit a model. Throw to deny the operation.
   * The repository still checks the model against its registration and allowlist.
   *
   * @param kind Generation or decision capability kind.
   * @param scope Accepted actor, Agent, tenant and source identity.
   * @param sourceMessage Detached original accepted payload.
   * @param control Bounded deadline and cancellation for this selection.
   * @returns Explicit deployment, or absence to retain normal precedence.
   */
  readonly resolveModel?: (
    kind: "generation" | "decision",
    scope: AiScope,
    sourceMessage: Any,
    control: AiControl,
  ) => ModelRef | undefined | Promise<ModelRef | undefined>;

  /**
   * Checks a changed preference staged by an Agent for future signals.
   * A choice returned by `resolveModel` does not invoke this callback.
   *
   * @param scope Accepted actor, source, Bounded Context, and tenant.
   * @param reference Selected model deployment, or inheritance.
   * @param control Deadline and cancellation for the authorization call.
   * @returns Whether this repository permits the requested selection.
   */
  readonly authorizeSelection?: (
    scope: AiScope,
    reference: ModelRef | undefined,
    control: AiControl,
  ) => boolean | Promise<boolean>;
}

/**
 * Requires a creation callback when the Entity constructor needs application arguments.
 *
 * @typeParam EntityType Concrete Entity constructor configured by this repository.
 */
type RepositoryCreationOption<EntityType extends RepositoryEntityType> = [EntityType] extends [
  new (
    options: EntityOptions<RepositoryEntityId<EntityType>, RepositoryStateSchema<EntityType>>,
  ) => InstanceType<EntityType>,
]
  ? { readonly onCreate?: OnCreate<EntityType> }
  : { readonly onCreate: OnCreate<EntityType> };

/**
 * Constructs the registered Entity from framework-supplied options.
 *
 * @typeParam EntityType Concrete Entity constructor configured by the repository.
 * @param options Framework identity, state, Version, and lifecycle values.
 * @returns One new Entity instance.
 */
type OnCreate<EntityType extends RepositoryEntityType> = (
  options: EntityOptions<RepositoryEntityId<EntityType>, RepositoryStateSchema<EntityType>>,
) => InstanceType<EntityType>;

/**
 * Configures repository identity, routing, and optional Entity constructor injection.
 *
 * `onCreate` is required when `EntityType` needs constructor arguments beyond framework
 * `EntityOptions`. The callback runs for new and restored instances before handlers; it receives
 * the authoritative options and must return a synchronous instance of the registered class.
 * Framework history, queries, transactions, and persistence remain configured separately.
 *
 * @typeParam EntityType A single concrete Entity constructor and state schema.
 */
export type RepositoryOptions<
  EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
> = RepositoryOptionsBase<EntityType> &
  RepositoryCreationOption<EntityType> &
  (EntityType["prototype"] extends { readonly entityFamily: "aggregate" }
    ? {
        /**
         * Checks the specified number of recent emitted Event causes for an Aggregate.
         */
        readonly doubleDispatchGuard?: { readonly depth: number };
      }
    : { readonly doubleDispatchGuard?: never });

/**
 * Immutable copy-safe repository identity snapshot.
 *
 * @typeParam EntityType The concrete entity constructor represented by the repository. The snapshot's
 * state schema and metadata are derived from this constructor so callers cannot spell an impossible
 * entity/schema snapshot pair.
 */
export interface RepositoryIdentitySnapshot<
  EntityType extends RepositoryEntityType = RepositoryEntityType,
> {
  // prettier-ignore

  /**
   * Entity class registered with the repository.
   */
  readonly entityType: EntityType;

  /**
   * Aggregate, Projection, or Process Manager family of the Entity class.
   */
  readonly entityFamily: EntityFamily;

  /**
   * Generated schema for the Entity state.
   */
  readonly stateSchema: RepositoryStateSchema<EntityType>;

  /**
   * Descriptor metadata for the Entity state.
   */
  readonly metadata: EntityMetadata<RepositoryStateSchema<EntityType>>;

  /**
   * Fully qualified Protobuf name of the Entity state type.
   */
  readonly stateFullTypeName: RepositoryStateSchema<EntityType>["typeName"];

  /**
   * Canonical entity ID field copied from descriptor-derived metadata.
   */
  readonly idField: DescriptorFieldMetadata;
}

/**
 * Public read view of a repository registered with a bounded context.
 */
export interface RepositoryView {
  // prettier-ignore

  /**
   * Entity class registered with the repository.
   */
  readonly entityType: RepositoryEntityType;

  /**
   * Aggregate, Projection, or Process Manager family of the Entity class.
   */
  readonly entityFamily: EntityFamily;

  /**
   * Generated schema for the Entity state.
   */
  readonly stateSchema: DescriptorMessageSchema;

  /**
   * Descriptor metadata for the Entity state.
   */
  readonly metadata: EntityMetadata;

  /**
   * Fully qualified Protobuf name of the Entity state type.
   */
  readonly stateFullTypeName: string;

  /**
   * Canonical entity ID field copied from descriptor-derived metadata.
   */
  readonly idField: DescriptorFieldMetadata;

  /**
   * Copy-safe immutable identity snapshot for duplicate/conflict checks.
   */
  readonly snapshot: RepositoryIdentitySnapshot;
}

/**
 * Repository view with Command routing available to execution and Inbox delivery.
 */
interface CommandRoutingRepository extends RepositoryView {
  // prettier-ignore

  /**
   * Resolves the target Entity and registered message type for a Command.
   *
   * @param command Command envelope to route.
   * @returns The target identifier and handler message type.
   */
  routeCommand(command: Command): Promise<RepositoryCommandRoute>;
}

/**
 * Repository view with Event routing available to execution and Inbox delivery.
 */
interface EventRoutingRepository extends RepositoryView {
  // prettier-ignore

  /**
   * Resolves target Entities and the registered message type for an Event.
   *
   * @param event Event envelope to route.
   * @returns The target identifiers and handler message type.
   */
  routeEvent(event: Event): Promise<RepositoryEventRoute>;
}

/**
 * Machine-readable codes for repository identity failures.
 */
export type RepositoryIdentityErrorCode = "ENTITY_SCHEMA_KIND_MISMATCH" | "UNSUPPORTED_ENTITY_TYPE";

/**
 * Error raised when an Entity class and state schema cannot form a repository.
 */
export class RepositoryIdentityError extends Error {
  // prettier-ignore

  /**
   * Stable code for callers/tests that need structured failure handling.
   */
  readonly code: RepositoryIdentityErrorCode;

  /**
   * Creates a repository identity error.
   *
   * @param code The stable reason for the failed identity.
   * @param message The diagnostic message.
   */
  constructor(code: RepositoryIdentityErrorCode, message: string) {
    super(message);
    this.name = "RepositoryIdentityError";
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Configures storage and handlers for one Entity class.
 *
 * Construction selects the Entity class, state schema, routing, and optional
 * creation callback. A Bounded Context builder registers the repository. During
 * context assembly, it opens record storage and installs handlers and Inbox
 * targets. Aggregate handlers store state and a diagnostic event journal;
 * Projection and Process Manager handlers store current state through repository storage. The `events`
 * option lists generated event schemas that handlers may emit.
 *
 * @typeParam EntityType One concrete Aggregate, Projection, or Process Manager
 * class with one generated state schema.
 */
export class Repository<
  EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
> implements RepositoryView {
  readonly #entityType: EntityType;

  readonly #entityFamily: EntityFamily;

  readonly #metadata: EntityMetadata<RepositoryStateSchema<EntityType>>;

  readonly #routing: RepositoryRouting<RepositoryEntityId<EntityType>>;

  /**
   * Creates repository identity for one entity family and state schema pair.
   *
   * @param options The entity constructor, state schema, and optional routing configuration.
   */
  constructor(options: RepositoryOptions<EntityType>) {
    const { entityType, entityFamily, schema, metadata } =
      RepositoryIdentity.describeOptions(options);
    RepositoryRoutes.requireRoutingEntities(entityType, options);
    attachEntitySchema(entityType, schema);
    this.#entityType = entityType;
    this.#entityFamily = entityFamily;
    this.#metadata = metadata;
    this.#routing = RepositoryRoutes.createRepositoryRouting(
      this.#entityType,
      this.#entityFamily,
      this.#metadata,
      options.handlers,
      options.events ?? [],
      CommandRoutingInternals.snapshot<RepositoryEntityId<EntityType>, EntityType>(
        options.commandRouting,
      ),
      EventRoutingInternals.snapshot<RepositoryEntityId<EntityType>, EntityType>(
        options.eventRouting,
      ),
      StateUpdateRoutingInternals.snapshot<RepositoryEntityId<EntityType>, EntityType>(
        options.stateUpdateRouting,
      ),
      new StringifierRegistry(options.stringifierRegistry),
    );
    RepositoryRegistration.install(
      this,
      options,
      this.#routing,
      entityType,
      entityFamily,
      metadata,
    );
  }

  /**
   * Returns the Entity class registered with this repository.
   *
   * @returns The registered Entity class.
   */
  get entityType(): EntityType {
    return this.#entityType;
  }

  /**
   * Returns the entity family inferred from its constructor.
   *
   * @returns The aggregate, projection, or process-manager family.
   */
  get entityFamily(): EntityFamily {
    return this.#entityFamily;
  }

  /**
   * Returns the generated schema for this repository's entity state.
   *
   * @returns The Entity state schema.
   */
  get stateSchema(): RepositoryStateSchema<EntityType> {
    return this.#metadata.schema;
  }

  /**
   * Sets state-history storage for future acquisitions. Admitted stores retain
   * the setting captured when they began, and prior configurations stay reusable.
   *
   * This JVM-parity switch is for controlled administration/testing, not
   * routine request-time behavior. It never deletes or reconstructs history.
   *
   * @param enabled Whether newly admitted stores append state-history rows.
   */
  setStateHistoryEnabled(enabled: boolean): void {
    if (typeof enabled !== "boolean") {
      throw new TypeError("Repository state-history switch requires a boolean.");
    }
    const configuration = RepositoryStorage.historyConfiguration(this);
    if (configuration.stateHistory === enabled) return;
    configuration.stateHistory = enabled;
  }

  /**
   * Returns descriptor metadata for this repository's Entity state.
   *
   * @returns Descriptor metadata for the Entity state.
   */
  get metadata(): EntityMetadata<RepositoryStateSchema<EntityType>> {
    return this.#metadata;
  }

  /**
   * Returns the fully qualified Protobuf name of the Entity state.
   *
   * @returns The state message type name.
   */
  get stateFullTypeName(): RepositoryStateSchema<EntityType>["typeName"] {
    return this.#metadata.fullTypeName;
  }

  /**
   * Returns a copy of the canonical entity ID field metadata.
   *
   * @returns The descriptor field used as the entity ID.
   */
  get idField(): DescriptorFieldMetadata {
    return RepositoryIdentity.cloneFieldMetadata(this.#metadata.idField);
  }

  /**
   * Returns a copy-safe identity snapshot for builder duplicate and conflict checks.
   *
   * @returns An immutable snapshot of the repository identity.
   */
  get snapshot(): RepositoryIdentitySnapshot<EntityType> {
    return RepositoryIdentity.cloneRepositorySnapshot(
      RepositoryIdentity.createRepositorySnapshot(
        this.#entityType,
        this.#entityFamily,
        this.#metadata,
      ),
    );
  }

  /**
   * Opens retained history for one Agent without restoring an Entity.
   * The trusted application must authorize the caller before using this read.
   *
   * @param this Registered Agent repository.
   * @param id Typed Agent identifier.
   * @param scope Explicit tenant boundary; pass `{}` in a single-tenant Bounded Context.
   * @returns Reader for indexed history categories.
   */
  agentHistory(
    this: EntityType["prototype"] extends Agent<
      RepositoryEntityId<EntityType>,
      RepositoryStateSchema<EntityType>
    >
      ? Repository<EntityType>
      : never,
    id: NoInfer<RepositoryEntityId<EntityType>>,
    scope: AgentReadScope,
  ): AgentHistoryReader {
    return RepositoryAgentReads.history(this, id, scope);
  }

  /**
   * Routes a command to one entity ID without invoking a handler.
   *
   * @param command The command envelope to route.
   * @returns The calculated command route.
   */
  routeCommand(command: Command): Promise<RepositoryCommandRoute<RepositoryEntityId<EntityType>>> {
    return RepositoryRoutingReads.call(
      this,
      RepositoryTenants.readCommandTenant(command),
      (reads) => this.#routing.routeCommand(command, reads),
    );
  }

  /**
   * Routes an Event without invoking a handler.
   *
   * The default route uses a readable producer whose typed ID is compatible
   * with the Entity ID. A valid producer of another type falls back to the
   * Event's declaration-first field. A producer that claims the compatible type
   * but cannot be decoded is rejected. Custom routes may select zero, one, or
   * many targets.
   *
   * @param event The event envelope to route.
   * @returns The calculated event route.
   */
  routeEvent(event: Event): Promise<RepositoryEventRoute<RepositoryEntityId<EntityType>>> {
    const modelRoute = RepositoryRoutes.modelOutcomeRoute(this, event);
    if (modelRoute !== undefined)
      return Promise.resolve(modelRoute as RepositoryEventRoute<RepositoryEntityId<EntityType>>);
    return RepositoryRoutingReads.call(this, RepositoryTenants.readEventTenant(event), (reads) =>
      this.#routing.routeEvent(event, reads),
    ).then((route) => {
      RepositoryRoutes.warnLargeRoute(route.messageFullTypeName, this, route.entityIds.length);
      return route;
    });
  }
}

/**
 * Validated Agent identity and tenant-scoped read context captured before opening history storage.
 */
interface CapturedAgentRead {
  readonly runtime: RepositoryRuntime;
  readonly context: StorageContext;
  readonly id: unknown;
  readonly readSide: Pick<
    ReadSideContext,
    "actorContext" | "principal" | "authorityFacts" | "signal"
  >;
}

const RepositoryAgentReads = {
  /**
   * Captures a validated Agent and tenant boundary without opening Entity storage.
   *
   * @param repository Registered Agent repository.
   * @param id Typed Agent identifier.
   * @param scope Explicit tenant selection.
   * @returns Detached read identity and active runtime.
   */
  capture(repository: RepositoryView, id: unknown, scope: AgentReadScope) {
    if (repository.entityFamily !== "agent")
      throw new TypeError("Agent read requires an Agent repository.");
    const scopeValue: unknown = scope;
    if (scopeValue === null || typeof scopeValue !== "object")
      throw new TypeError("Agent read requires an explicit scope.");
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Agent read requires an active repository.");
    const validated = RepositoryRoutes.readRouteId(id, repository.idField, "command");
    const field = repository.idField.descriptor;
    const copiedId =
      field.fieldKind === "message"
        ? clone(field.message as MessageSchema, validated as Message)
        : validated;
    const tenant =
      scope.tenantId === undefined ? undefined : RepositoryTenants.require(scope.tenantId);
    const context = RepositoryTenants.storageContextForTenant(runtime.context, tenant);
    const readSide = {
      ...(scope.actorContext === undefined
        ? {}
        : { actorContext: clone(ActorContextSchema, scope.actorContext) }),
      ...(scope.reader === undefined ? {} : snapshotTrustedReader(scope.reader)),
      ...(scope.signal === undefined ? {} : { signal: scope.signal }),
    };
    return { runtime, context, id: copiedId, readSide };
  },

  /**
   * Returns a detached public history request before provider access.
   *
   * @param request Page request and opaque cursor.
   * @returns Independent request values.
   */
  request(request: HistoryRead): HistoryRead {
    return {
      pageSize: request.pageSize,
      ...(request.cursor === undefined
        ? {}
        : { cursor: clone(AgentHistoryCursorSchema, request.cursor) }),
    };
  },

  /**
   * Creates the four scoped history views for one captured Agent identity.
   *
   * @param repository Registered Agent repository.
   * @param id Typed Agent identifier.
   * @param scope Explicit tenant selection.
   * @returns Reader using indexed provider history.
   */
  history(repository: RepositoryView, id: unknown, scope: AgentReadScope): AgentHistoryReader {
    const captured = this.capture(repository, id, scope);
    const read = (view: AgentHistoryView, request: HistoryRead) =>
      this.historyPage(repository, captured, view, this.request(request));
    return Object.freeze({
      fullHistory: (request: HistoryRead) => read({ kind: "full" }, request),
      conversationHistory: async (request: ConversationHistoryRead) => {
        const conversationValue: unknown = request.conversation;
        if (
          conversationValue === null ||
          typeof conversationValue !== "object" ||
          !("$typeName" in conversationValue) ||
          conversationValue.$typeName !== ConversationIdSchema.typeName ||
          !("value" in conversationValue) ||
          typeof conversationValue.value !== "string" ||
          conversationValue.value.length === 0
        )
          throw new TypeError("Agent conversation history requires a ConversationId.");
        const conversation = clone(ConversationIdSchema, request.conversation);
        const page = await read({ kind: "conversation", conversation }, request);
        return this.project(page, "conversationRecord");
      },
      systemEventHistory: async (request: HistoryRead) =>
        this.project(await read({ kind: "system" }, request), "systemEvent"),
      domainEventHistory: async (request: HistoryRead) =>
        this.project(await read({ kind: "domain" }, request), "domainEvent"),
    });
  },

  /**
   * Reads one category from the existing indexed history provider.
   *
   * @param repository Registered Agent repository.
   * @param captured Detached Agent and tenant identity.
   * @param view Indexed category and optional conversation.
   * @param request Detached page request.
   * @returns Detached history entries and opaque continuation.
   */
  async historyPage(
    repository: RepositoryView,
    captured: CapturedAgentRead,
    view: AgentHistoryView,
    request: HistoryRead,
  ): Promise<HistoryPage<AgentHistoryEntry>> {
    this.checkCanceled(captured.readSide.signal);
    if (repositoryRuntimes.get(repository) !== captured.runtime)
      throw new Error("Agent read requires an active repository.");
    await captured.runtime.onAdmit(captured.context.tenantId);
    this.checkCanceled(captured.readSide.signal);
    const page = await RepositoryStorage.track(repository, () =>
      this.loadHistoryPage(repository, captured, view, request),
    );
    this.checkCanceled(captured.readSide.signal);
    return page;
  },

  /**
   * Rejects canceled public history reads even when no policy callback runs.
   * @param signal Current caller cancellation, if supplied.
   */
  checkCanceled(signal?: AbortSignal): void {
    if (signal?.aborted) throw new ConnectError("Read canceled.", Code.Canceled);
  },

  /**
   * Reads a retained Agent page and transforms only its outward domain values.
   *
   * @param repository Registered Agent repository.
   * @param captured Stable Entity, tenant, and reader facts.
   * @param view Indexed history category.
   * @param request Detached page request.
   * @returns Visible entries and original continuation.
   */
  async loadHistoryPage(
    repository: RepositoryView,
    captured: CapturedAgentRead,
    view: AgentHistoryView,
    request: HistoryRead,
  ): Promise<HistoryPage<AgentHistoryEntry>> {
    const input = RepositoryStorage.entityStorageInput(repository, captured.context);
    const history = RepositoryStorage.openRepositoryAgentHistory(
      repository,
      captured.runtime.storageFactory,
      input,
    );
    const page = await AgentHistoryReads.readBound(
      {
        storage: history,
        entityId: captured.id,
        scope: repositoryAccess.agentHistoryScope(captured.context, input, captured.id),
      },
      view,
      request,
    );
    return this.visibleHistory(
      captured.runtime.stand,
      {
        ...page,
        items: page.items.filter((entry) => this.publicEntry(entry, captured.runtime.stand)),
      },
      captured.id,
      view,
      request,
      captured.context.tenantId,
      captured.readSide,
    );
  },

  /**
   * Checks System Events returned directly or enclosed in an outward Agent history record.
   *
   * @param entry One retained history record.
   * @param stand The Stand of the Agent's Bounded Context.
   * @returns Whether the record can be exposed to the outward reader.
   */
  publicEntry(entry: AgentHistoryEntry, stand: Stand): boolean {
    const item = entry.item;
    let event: Event | undefined;
    if (item.case === "systemEvent") event = item.value;
    if (
      (item.case === "modelRequest" || item.case === "abandonment") &&
      item.value.source.case === "event"
    )
      event = item.value.source.value;
    return (
      event === undefined ||
      !InternalEntityEvents.contains(event, (url) => stand.observedState(url)?.schema)
    );
  },

  /**
   * Transforms returned Agent domain roots while retaining the original page cursor.
   *
   * @param stand Producing context's read policy.
   * @param page Captured history page before outward transformation.
   * @param entityId Agent identifier used for this call.
   * @param view Requested history category.
   * @param request Original page request.
   * @param tenantId Effective tenant of this Agent.
   * @param readSide Trusted in-process caller facts captured with the reader.
   * @returns Visible entries with the provider's original continuation.
   */
  async visibleHistory(
    stand: Stand,
    page: HistoryPage<AgentHistoryEntry>,
    entityId: unknown,
    view: AgentHistoryView,
    request: HistoryRead,
    tenantId?: TenantId,
    readSide: Pick<
      ReadSideContext,
      "actorContext" | "principal" | "authorityFacts" | "signal"
    > = {},
  ): Promise<HistoryPage<AgentHistoryEntry>> {
    const facts = {
      operation: { kind: "history", history: { source: "agent", entityId, view, request } },
      ...(tenantId === undefined ? {} : { effectiveTenant: tenantId }),
      ...readSide,
    } as const;
    const items: AgentHistoryEntry[] = [];
    for (const entry of page.items) {
      const visible = await this.visibleEntry(stand, entry, facts);
      if (visible !== undefined) items.push(visible);
    }
    return { items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  },

  /**
   * Transforms one retained Agent entry without changing its wrapper or cursor.
   *
   * @param stand Producing context's outward read policy.
   * @param entry Captured indexed history entry.
   * @param facts Actual read operation and trusted invocation facts.
   * @returns Visible entry, or undefined when policy removed its root.
   */
  async visibleEntry(
    stand: Stand,
    entry: AgentHistoryEntry,
    facts: ReadSideContext,
  ): Promise<AgentHistoryEntry | undefined> {
    const item = entry.item;
    let visible: AgentHistoryEntry["item"] | undefined;
    if (item.case === "conversationRecord") {
      const value = await standAccess.filterState(
        stand,
        ConversationRecordSchema,
        item.value,
        facts,
      );
      if (value !== null) visible = { case: "conversationRecord", value };
    } else if (item.case === "systemEvent" || item.case === "domainEvent") {
      const value = await standAccess.filterEvent(stand, item.value, facts);
      if (value !== null)
        visible =
          item.case === "systemEvent"
            ? { case: "systemEvent", value }
            : { case: "domainEvent", value };
    } else {
      visible = await this.visibleModelEntry(stand, item, facts);
    }
    return visible === undefined
      ? undefined
      : create(AgentHistoryEntrySchema, { ...entry, item: visible });
  },

  /**
   * Applies the read policy to one framework model history item.
   *
   * @param stand Producing Bounded Context Stand.
   * @param item Prepared model history oneof.
   * @param facts Trusted read operation facts.
   * @returns Visible model item, or undefined when removed.
   */
  async visibleModelEntry(
    stand: Stand,
    item: AgentHistoryEntry["item"],
    facts: ReadSideContext,
  ): Promise<AgentHistoryEntry["item"] | undefined> {
    let visible: AgentHistoryEntry["item"] | undefined;
    if (item.case === "modelRequest") {
      const value = await standAccess.filterState(
        stand,
        ModelRequestRecordSchema,
        item.value,
        facts,
      );
      if (value !== null) visible = { case: "modelRequest", value };
    } else if (item.case === "handledOutcome") {
      const value = await standAccess.filterState(stand, HandledOutcomeSchema, item.value, facts);
      if (value !== null) visible = { case: "handledOutcome", value };
    } else if (item.case === "abandonment") {
      const value = await standAccess.filterState(stand, AbandonmentSchema, item.value, facts);
      if (value !== null) visible = { case: "abandonment", value };
    }
    return visible;
  },

  /**
   * Returns one typed category from the full Proto history oneof.
   *
   * @typeParam K Selected history oneof category.
   * @param page Complete indexed history page.
   * @param kind Expected oneof category.
   * @returns Category values and the original continuation.
   */
  project<K extends "conversationRecord" | "systemEvent" | "domainEvent">(
    page: HistoryPage<AgentHistoryEntry>,
    kind: K,
  ): HistoryPage<K extends "conversationRecord" ? ConversationRecord : Event> {
    const items = page.items.map((entry) => {
      if (entry.item.case !== kind)
        throw new Error("Agent history provider returned the wrong category.");
      return entry.item.value;
    });
    return {
      items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    } as unknown as HistoryPage<K extends "conversationRecord" ? ConversationRecord : Event>;
  },
};

/**
 * Route-only invocation marker returned by direct repository routing APIs.
 *
 * Built bounded contexts may execute aggregate command assignees and event reactions through their
 * command bus; direct `routeCommand()` and `routeEvent()` calls remain routing-only.
 */
export type RepositoryRouteInvocation = "deferred";

/**
 * Command route calculated by a repository.
 *
 * @typeParam Id Target Entity identifier type.
 */
export interface RepositoryCommandRoute<Id = unknown> {
  // prettier-ignore

  /**
   * Target entity identifier.
   */
  readonly entityId: Id;

  /**
   * Fully qualified command message type name.
   */
  readonly messageFullTypeName: string;

  /**
   * Direct repository route calculation does not invoke handlers.
   */
  readonly invocation: RepositoryRouteInvocation;
}

/**
 * Event route calculated by a repository.
 *
 * @typeParam Id Target Entity identifier type.
 */
export interface RepositoryEventRoute<Id = unknown> {
  // prettier-ignore

  /**
   * Target entity identifiers.
   */
  readonly entityIds: readonly Id[];

  /**
   * Fully qualified event message type name.
   */
  readonly messageFullTypeName: string;

  /**
   * Direct repository route calculation does not invoke handlers.
   */
  readonly invocation: RepositoryRouteInvocation;
}

/**
 * Route calculated for one unpacked Entity state update.
 *
 * @typeParam Id Target Projection identifier type.
 * @internal Framework delivery metadata.
 */
interface RepositoryStateUpdateRoute<Id = unknown> extends RepositoryEventRoute<Id> {
  // prettier-ignore

  /**
   * Unpacked source Entity state selected from `EntityStateChanged.newState`.
   */
  readonly state: Message;
  readonly subscribers: RepositoryStateSubscribers;
}

const repositorySnapshots = new WeakMap<RepositoryView, RepositoryIdentitySnapshot>();

const repositoryCreators = new WeakMap<
  RepositoryView,
  (options: AggregateConstructorOptions) => object
>();
const repositoryRoutings = new WeakMap<RepositoryView, RepositoryRouting>();
const repositoryProducedEventSchemas = new WeakMap<RepositoryView, readonly MessageSchema[]>();
const repositoryDispatchers = new WeakMap<RepositoryView, RepositoryDispatchers>();
const repositoryEntityInboxTargets = new WeakMap<RepositoryView, EntityInboxTarget>();
const repositoryProjectionInboxTargets = new WeakMap<RepositoryView, ProjectionInboxTarget>();
const repositoryProjectionDirect = new WeakMap<
  RepositoryView,
  (event: Event, rebuild?: boolean) => Promise<void>
>();
const repositoryRuntimes = new WeakMap<RepositoryView, RepositoryRuntime>();

/**
 * Physical storage port that can be synchronously closed.
 */
interface RepositoryClosePort {
  /**
   * Closes this physical storage port.
   */
  close(): void;
}

/**
 * Entity storage reader returned by the configured entity storage factory.
 */
type RepositoryReadEntityPort = ReturnType<EntityStorageFactory["createEntityStorage"]>;

/**
 * A retained read port and, when opened, its full Entity storage wrapper.
 */
interface RetainedEntitySlot {
  readonly entity: RepositoryReadEntityPort;
  full?: RepositoryEntityStorage<unknown, Message>;
}

/**
 * Per-repository registry of opened storage, active work, and close state.
 */
interface RepositoryStorageLifetime {
  readonly entities: Map<string, Map<string | symbol, RetainedEntitySlot>>;
  readonly histories: Map<string, Map<string | symbol, AgentHistoryStorage<unknown>>>;
  readonly ports: Set<RepositoryClosePort>;
  readonly commits: Set<EntityCommitStorage>;
  readonly active: Set<Promise<unknown>>;
  closing?: Promise<void>;
  idleOutcome?: { error?: Error };
  open: boolean;
}
const repositoryStorageLifetimes = new WeakMap<RepositoryView, RepositoryStorageLifetime>();
const entityHistoryCaches = new WeakMap<
  object,
  {
    readonly stateCache: HistoryAccess<EntityRecord>;
    readonly eventCache: HistoryAccess<Event>;
  }
>();

/**
 * History enablement and dispatch-guard limits configured for a repository.
 */
interface RepositoryHistoryConfiguration {
  stateHistory: boolean;
  readonly processManagerEventHistory: boolean;
  readonly dispatchGuardDepth: number | undefined;
}
const repositoryHistoryConfigurations = new WeakMap<
  RepositoryView,
  RepositoryHistoryConfiguration
>();
const repositoryAiConfigurations = new WeakMap<RepositoryView, RepositoryAiOptions>();

/**
 * Serialized Aggregate dispatch lane and in-flight count.
 */
interface DispatchGuard {
  chain: Promise<void>;
  active: number;
  recent?: readonly Event[];
  version?: bigint;
}

/**
 * Preserves the immediate signal ID type while checking emitted Event causes.
 */
type GuardedEntitySignal =
  | { readonly case: "command"; readonly value: Command }
  | { readonly case: "event"; readonly value: Event };

/**
 * Per-repository dispatch lanes and their eviction order.
 */
interface RepositoryDispatchGuards {
  readonly lanes: Map<string, DispatchGuard>;
}
const repositoryDispatchGuards = new WeakMap<RepositoryView, RepositoryDispatchGuards>();
const drainDispatchEvidence = new WeakMap<
  object,
  Map<RepositoryView, Map<string, { recent: readonly Event[]; version: bigint }>>
>();

/**
 * Installs repository routing, history, and callback state after identity validation.
 */
const RepositoryRegistration = {
  /**
   * Registers framework dispatch and application construction for one repository.
   *
   * @typeParam EntityType Concrete Entity class registered by the repository.
   * @param repository Validated repository instance.
   * @param options Registration options captured at construction.
   * @param routing Resolved handler routes.
   * @param entityType Validated Entity constructor.
   * @param entityFamily Validated Entity family.
   * @param metadata Validated descriptor metadata.
   */
  install<EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>>(
    repository: Repository<EntityType>,
    options: RepositoryOptions<EntityType>,
    routing: RepositoryRouting,
    entityType: EntityType,
    entityFamily: EntityFamily,
    metadata: EntityMetadata<RepositoryStateSchema<EntityType>>,
  ): void {
    if (options.onCreate !== undefined) {
      repositoryCreators.set(
        repository,
        options.onCreate as unknown as (options: AggregateConstructorOptions) => object,
      );
    }
    repositoryRoutings.set(repository, routing);
    repositoryProducedEventSchemas.set(
      repository,
      Object.freeze([...routing.producedEventSchemas]),
    );
    repositoryHistoryConfigurations.set(
      repository,
      RepositoryStorage.readHistoryConfiguration(options, entityFamily),
    );
    this.installAgentOptions(repository, options, entityFamily);
    repositorySnapshots.set(
      repository,
      RepositoryIdentity.createRepositorySnapshot(entityType, entityFamily, metadata),
    );
    repositoryDispatchers.set(
      repository,
      RepositoryDispatch.createRepositoryDispatchers(repository, routing),
    );
    RepositoryRegistration.installTargets(repository, routing);
  },

  /**
   * Captures Agent capability policy during repository registration.
   *
   * @typeParam EntityType Concrete generated Entity constructor.
   * @param repository Registered Entity repository for this operation.
   * @param options Repository or execution options for this operation.
   * @param family Registered Entity family.
   */
  installAgentOptions<
    EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
  >(
    repository: Repository<EntityType>,
    options: RepositoryOptions<EntityType>,
    family: EntityFamily,
  ): void {
    if (family !== "agent") return;
    if (options.ai !== undefined) repositoryAiConfigurations.set(repository, options.ai);
  },

  /**
   * Registers durable Entity and direct Projection delivery targets.
   *
   * @param repository Repository receiving delivery targets.
   * @param routing Resolved handler routes.
   */
  installTargets(
    repository: CommandRoutingRepository & EventRoutingRepository,
    routing: RepositoryRouting,
  ): void {
    const entityTarget = RepositoryDispatch.createEntityInboxTarget(repository, routing);
    const projectionTarget = RepositoryDispatch.createProjectionInboxTarget(repository, routing);
    if (entityTarget !== undefined) repositoryEntityInboxTargets.set(repository, entityTarget);
    if (projectionTarget === undefined) return;
    repositoryProjectionInboxTargets.set(repository, projectionTarget);
    repositoryProjectionDirect.set(
      repository,
      RepositoryDispatch.createProjectionDirectDispatch(repository, routing),
    );
  },
};
Object.freeze(RepositoryRegistration);
Object.freeze(Repository);

/**
 * Entity inbox operation handled by Aggregate or Process Manager dispatch.
 */
type EntityInboxLabel = "HANDLE_COMMAND" | "REACT_UPON_EVENT";

/**
 * Persisted Entity inbox message constrained to deliverable command or event work.
 */
type EntityInboxMessage = InboxMessage & {
  readonly label: EntityInboxLabel;
  readonly status: "TO_DELIVER";
};

/**
 * Input for a new Entity inbox message; storage supplies receipt time, version, and shard.
 */
type EntityInboxInput = Omit<InboxMessageInput, "whenReceived" | "version" | "shard"> & {
  readonly label: EntityInboxLabel;
  readonly status: "TO_DELIVER";
};

/**
 * Describes one Aggregate or Process Manager delivery target.
 *
 * @internal
 */
export interface EntityInboxTarget {
  // prettier-ignore

  /**
   * Target state type name routed by this delivery target.
   */
  readonly targetTypeName: string;

  /**
   * Delivery labels configured for this target.
   */
  readonly labels: readonly EntityInboxLabel[];

  /**
   * Returns after delivering a stored Entity Inbox message.
   *
   * @param message Supplies the durable Entity Inbox message.
   * @param deliveryTenantId Identifies the active delivery tenant.
   * @returns Resolves after processing and outgoing handoff attempts.
   */
  deliver(message: EntityInboxMessage, deliveryTenantId?: TenantId): Promise<void>;
}

/**
 * Operations the Bounded Context uses to deliver Entity Inbox messages.
 *
 * @internal
 */
export interface EntityInbox {
  // prettier-ignore

  /**
   * Returns the strategy that maps Entity Inbox targets to shards.
   *
   * @returns The immutable delivery strategy.
   */
  strategy(): import("../delivery/delivery-builder.js").DeliveryStrategy;

  /**
   * Delivers one durable inbox row through registered Entity Inbox targets.
   *
   * @param message The durable inbox row to deliver.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns A promise that resolves after the row is delivered.
   */
  deliver(message: InboxMessage, deliveryTenantId?: TenantId): Promise<void>;

  /**
   * Writes one durable inbox row and schedules its delivery.
   *
   * @param delivery The delivery runtime that persists and delivers the row.
   * @param input The row values to persist.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns The persisted inbox row.
   */
  receive(
    delivery: Delivery,
    input: EntityInboxInput,
    deliveryTenantId?: TenantId,
  ): Promise<InboxMessage>;

  /**
   * Writes durable inbox rows in input order and schedules their delivery.
   *
   * @param delivery The delivery runtime that persists and delivers the rows.
   * @param inputs The row values to persist.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns The persisted inbox rows.
   */
  receiveAll(
    delivery: Delivery,
    inputs: readonly EntityInboxInput[],
    deliveryTenantId?: TenantId,
  ): Promise<readonly InboxMessage[]>;
}

/**
 *
 * @internal Narrow framework-only delivery target for projection subscriber inbox handoff.
 */
type ProjectionInboxMessage = InboxMessage & {
  readonly label: "UPDATE_SUBSCRIBER";
  readonly status: "TO_DELIVER";
};

/**
 * Input for a new projection update; the Projection Inbox selects its shard.
 */
type ProjectionInboxInput = Omit<InboxMessageInput, "whenReceived" | "version" | "shard"> & {
  readonly label: "UPDATE_SUBSCRIBER";
  readonly status: "TO_DELIVER";
};

/**
 * Describes a framework-only projection inbox delivery target.
 *
 * @internal
 */
export interface ProjectionInboxTarget {
  // prettier-ignore

  /**
   * Target projection state type name routed by this delivery target.
   */
  readonly targetTypeName: string;

  /**
   * Delivers one durable inbox event under the active delivery tenant.
   *
   * @param message The durable message to deliver.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns A promise that resolves after the message is delivered.
   */
  deliver(message: ProjectionInboxMessage, deliveryTenantId?: TenantId): Promise<void>;
}

/**
 * Operations the Bounded Context uses to deliver Projection Inbox messages.
 *
 * @internal
 */
export interface ProjectionInbox {
  // prettier-ignore

  /**
   * Delivers one durable inbox row through registered projection targets.
   *
   * @param message The durable inbox row to deliver.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns A promise that resolves after the row is delivered.
   */
  deliver(message: InboxMessage, deliveryTenantId?: TenantId): Promise<void>;

  /**
   * Writes one durable inbox row and schedules its delivery.
   *
   * @param delivery The delivery runtime that persists and delivers the row.
   * @param input The row values to persist.
   * @param deliveryTenantId The tenant resolved by the delivery runtime.
   * @returns The persisted inbox row.
   */
  receive(
    delivery: Delivery,
    input: ProjectionInboxInput,
    deliveryTenantId?: TenantId,
  ): Promise<InboxMessage>;
}

/**
 * Defines framework-only access to repository runtime state.
 *
 * @internal
 */
export interface RepositoryAccess {
  // prettier-ignore

  /**
   * Returns records selected by an admitted query on a registered repository.
   *
   * @param repository Repository registered for the target type.
   * @param plan Query translated to record columns.
   * @param tenantId Tenant selected by the caller when applicable.
   * @returns Current records matching the query.
   */
  findRecords(
    repository: RepositoryView,
    plan: NormalizedQueryPlan<unknown>,
    tenantId?: TenantId,
  ): Promise<readonly NormalizedQueryEntry<unknown, EntityRecord>[]>;

  /**
   * Clears current Projection records before replaying stored Events.
   *
   * @param repository Repository preparing to rebuild the Projection.
   * @param context Selected Bounded Context and tenant.
   * @returns Number of removed records.
   */
  clearProjection(repository: RepositoryView, context: StorageContext): Promise<number>;

  /**
   * Determines whether a value is a repository view.
   *
   * @param repository The value to inspect.
   * @returns Whether the value belongs to a repository.
   */
  hasInstance(repository: unknown): repository is RepositoryView;

  /**
   * Returns a copy-safe repository identity snapshot.
   *
   * @param repository The repository to inspect.
   * @returns The repository identity snapshot.
   */
  snapshot(repository: RepositoryView): RepositoryIdentitySnapshot;

  /**
   * Prepares the repository's actual current, history and Agent declarations.
   * @param repository Registered repository model.
   * @param context Complete selected storage scope.
   * @param factory Its configured provider.
   * @param mode Creation or compatibility inspection.
   * @returns Completion after every required family is established.
   */
  prepareStorage(
    repository: RepositoryView,
    context: StorageContext,
    factory: StorageFactory,
    mode: StoragePreparationMode,
  ): Promise<void>;

  /**
   * Returns schemas for events that the repository can produce.
   *
   * @param repository the repository to inspect.
   * @returns the produced event schemas.
   */
  producedEventSchemas(repository: RepositoryView): readonly MessageSchema[];

  /**
   * Returns the Agent's registered live model policy.
   *
   * @param repository Agent repository registration.
   * @returns Configured Agent policy, when present.
   */
  agentConfiguration(repository: RepositoryView): {
    readonly ai?: RepositoryAiOptions;
  };

  /**
   * Reads retained Agent history for the package's testing observation seam.
   *
   * @param repository Registered Agent repository.
   * @param entityId Typed Agent identifier.
   * @param view Indexed category.
   * @param read Requested count, byte budget, and complete continuation key.
   * @param tenantId Complete tenant identity when required.
   * @returns Retained entries and continuation status.
   */
  agentHistory(
    repository: RepositoryView,
    entityId: unknown,
    view: AgentHistoryView,
    read: {
      readonly count: number;
      readonly maxBytes?: number;
      readonly after?: AgentHistoryOrderKey;
    },
    tenantId?: TenantId,
  ): Promise<AgentHistoryPage>;

  /**
   * Reads one full Agent history page with the application opaque cursor.
   *
   * @param repository Registered Agent repository.
   * @param entityId Typed Agent identifier.
   * @param request Application page size and opaque cursor.
   * @param tenantId Complete tenant identity when required.
   * @returns Retained history items and the next opaque cursor.
   */
  agentHistoryPage(
    repository: RepositoryView,
    entityId: unknown,
    request: HistoryRead,
    tenantId?: TenantId,
  ): Promise<HistoryPage<AgentHistoryEntry>>;

  /**
   * Returns the opaque cursor scope for a registered Agent history read.
   *
   * @param context Tenant-aware storage context.
   * @param input Repository Entity storage descriptor.
   * @param entityId Typed Agent identifier.
   * @returns Complete repository and Agent cursor scope.
   */
  agentHistoryScope(
    context: StorageContext,
    input: EntityStorageInput<unknown, Message>,
    entityId: unknown,
  ): AgentHistoryScope;

  /**
   * Returns the repository command dispatcher when it has command routing.
   *
   * @param repository The repository to inspect.
   * @returns The command dispatcher, if present.
   */
  commandDispatcher(repository: RepositoryView): CommandDispatcher | undefined;

  /**
   * Returns the repository event dispatcher when it has event routing.
   *
   * @param repository The repository to inspect.
   * @returns The event dispatcher, if present.
   */
  eventDispatcher(repository: RepositoryView): EventDispatcher | undefined;

  /**
   * Returns the repository System Event dispatcher, if present.
   *
   * @param repository The repository to inspect.
   * @returns The System Event dispatcher, if present.
   */
  systemEventDispatcher(repository: RepositoryView): EventDispatcher | undefined;

  /**
   * Returns Entity state type names subscribed by the repository.
   *
   * @param repository The repository to inspect.
   * @returns The subscribed Entity state type names.
   */
  stateSubscriptionTypes(repository: RepositoryView): readonly string[];

  /**
   * Calculates a Projection's internal route for an Entity state-change System event.
   *
   * @param repository The Projection repository to route through.
   * @param event The Entity state-change System event.
   * @returns The calculated route, or `undefined` for an unrelated state.
   */
  routeStateUpdate(
    repository: RepositoryView,
    event: Event,
  ): Promise<RepositoryStateUpdateRoute | undefined>;

  /**
   * Returns the Entity Inbox target configured for a repository.
   *
   * @param repository The repository to inspect.
   * @returns The inbox target, if present.
   */
  entityInboxTarget(repository: RepositoryView): EntityInboxTarget | undefined;

  /**
   * Returns the projection inbox target configured for a repository.
   *
   * @param repository The repository to inspect.
   * @returns The inbox target, if present.
   */
  projectionInboxTarget(repository: RepositoryView): ProjectionInboxTarget | undefined;

  /**
   * Dispatches an event directly to a projection repository.
   *
   * @param repository The projection repository to dispatch to.
   * @param event The event to dispatch.
   * @param rebuild Selects the stored-event rebuild loading mode.
   * @returns A promise that resolves after the projection receives the event.
   */
  dispatchProjectionDirect(
    repository: RepositoryView,
    event: Event,
    rebuild?: boolean,
  ): Promise<void>;

  /**
   * Binds a built runtime to a repository.
   *
   * @param repository The repository receiving runtime services.
   * @param runtime The context runtime to bind.
   */
  bindRuntime(repository: RepositoryView, runtime: RepositoryRuntime): void;

  /**
   * Clears runtime state and open storage handles for a repository.
   *
   * @param repository The repository to detach.
   * @returns Completion after admitted work and retained storage close.
   */
  clearRuntime(repository: RepositoryView): Promise<void>;

  /**
   * Clears a repository during synchronous assembly rollback when no work is active.
   *
   * @param repository Repository to detach.
   */
  clearRuntimeIdle(repository: RepositoryView): void;
}

/**
 * Exposes framework-only repository access for bounded-context assembly.
 *
 * @internal
 */
export const repositoryAccess: RepositoryAccess = Object.freeze({
  /**
   * Executes a query on the same storage used by Entity handlers.
   */
  async findRecords(
    repository: RepositoryView,
    plan: NormalizedQueryPlan<unknown>,
    tenantId?: TenantId,
  ): Promise<readonly NormalizedQueryEntry<unknown, EntityRecord>[]> {
    const runtime = repositoryRuntimes.get(repository);
    if (!runtime) throw new Error("Entity queries require an active repository.");
    const context = RepositoryTenants.storageContextForTenant(runtime.context, tenantId);
    return RepositoryStorage.track(repository, () =>
      RepositoryStorage.current(repository, runtime, context).query(plan),
    );
  },

  /**
   * Marks each live Projection record deleted using the result of the original query.
   * Catch-up replays stored Events after all selected Projections have been cleared.
   */
  async clearProjection(repository: RepositoryView, context: StorageContext): Promise<number> {
    const runtime = repositoryRuntimes.get(repository);
    if (!runtime || repository.entityFamily !== "projection")
      throw new Error("Catch-up requires an active Projection repository.");
    return RepositoryStorage.track(repository, async () => {
      const storage = RepositoryStorage.current(repository, runtime, context);
      const entries = await storage.query({
        predicate: { kind: "comparison", column: "deleted", operator: "equal", value: false },
      });
      for (const { record } of entries) {
        const lifecycleFlags = create(LifecycleFlagsSchema, {
          ...record.lifecycleFlags,
          deleted: true,
        });
        await storage.write({ ...record, lifecycleFlags });
      }
      return entries.length;
    });
  },

  /**
   * Checks whether a value is a registered Repository.
   *
   * @param repository Value to inspect.
   * @returns Whether the value is a repository view.
   */
  hasInstance(repository: unknown): repository is RepositoryView {
    return repositorySnapshots.has(repository as RepositoryView);
  },

  /**
   * Copies the Entity class, state schema, and ID details of a Repository.
   *
   * @param repository Repository to inspect.
   * @returns A copy-safe identity snapshot.
   */
  snapshot(repository: RepositoryView): RepositoryIdentitySnapshot {
    const snapshot = repositorySnapshots.get(repository);

    if (snapshot === undefined) {
      throw new TypeError("Repository snapshot requires a Repository instance.");
    }

    return RepositoryIdentity.cloneRepositorySnapshot(snapshot);
  },

  /**
   * Prepares actual Entity and Agent families from the captured repository definition.
   * @param repository Registered repository model.
   * @param context Complete selected storage scope.
   * @param factory Configured provider factory.
   * @param mode Creation or compatibility inspection.
   * @returns Completion after all required physical families are ready.
   */
  async prepareStorage(
    repository: RepositoryView,
    context: StorageContext,
    factory: StorageFactory,
    mode: StoragePreparationMode,
  ): Promise<void> {
    const input = RepositoryStorage.entityStorageInput(repository, context);
    const preparation = StoragePreparations.for(factory);
    if (repository.entityFamily !== "agent") {
      await preparation.prepareEntity(input, mode);
      return;
    }
    await preparation.prepareAgentCommit(input, mode);
    await preparation.prepareAgentHistory(
      {
        context,
        stateTypeName: input.stateSchema.typeName,
        idText: input.id.key,
        unpackId: input.id.unpack,
        agent: (id) => AgentAttributes.id(input, id),
      },
      mode,
    );
  },

  /**
   * Reads schemas for Events this repository can emit.
   *
   * @param repository Repository to inspect.
   * @returns Registered produced Event schemas.
   */
  producedEventSchemas(repository: RepositoryView): readonly MessageSchema[] {
    const schemas = repositoryProducedEventSchemas.get(repository);

    if (schemas === undefined) {
      throw new TypeError("Produced event schemas require a Repository instance.");
    }

    return schemas;
  },

  /**
   * Returns the AI registry configured for this repository, if present.
   */
  agentConfiguration(repository: RepositoryView) {
    const ai = repositoryAiConfigurations.get(repository);
    return ai === undefined ? {} : { ai };
  },

  /**
   * Opens a scoped provider read without restoring an application Entity.
   *
   * @param repository Registered Agent repository.
   * @param entityId Typed Agent identifier.
   * @param view Indexed category.
   * @param read Requested count, byte budget, and complete continuation key.
   * @param tenantId Complete tenant identity when required.
   * @returns Retained entries and continuation status.
   */
  async agentHistory(
    repository: RepositoryView,
    entityId: unknown,
    view: AgentHistoryView,
    read: {
      readonly count: number;
      readonly maxBytes?: number;
      readonly after?: AgentHistoryOrderKey;
    },
    tenantId?: TenantId,
  ): Promise<AgentHistoryPage> {
    if (repository.entityFamily !== "agent")
      throw new TypeError("Agent history requires an Agent repository.");
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Agent history requires an active repository.");
    const context = RepositoryTenants.storageContextForTenant(runtime.context, tenantId);
    await runtime.onAdmit(context.tenantId);
    const input = RepositoryStorage.entityStorageInput(repository, context);
    return RepositoryStorage.track(repository, () =>
      RepositoryStorage.openRepositoryAgentHistory(repository, runtime.storageFactory, input).read({
        entityId,
        view,
        ...read,
      }),
    );
  },

  /**
   * Reads one tenant-admitted Agent history page through retained history storage.
   */
  async agentHistoryPage(
    repository: RepositoryView,
    entityId: unknown,
    request: HistoryRead,
    tenantId?: TenantId,
  ): Promise<HistoryPage<AgentHistoryEntry>> {
    if (repository.entityFamily !== "agent")
      throw new TypeError("Agent history requires an Agent repository.");
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Agent history requires an active repository.");
    const context = RepositoryTenants.storageContextForTenant(runtime.context, tenantId);
    await runtime.onAdmit(context.tenantId);
    const input = RepositoryStorage.entityStorageInput(repository, context);
    return RepositoryStorage.track(repository, () => {
      const history = RepositoryStorage.openRepositoryAgentHistory(
        repository,
        runtime.storageFactory,
        input,
      );
      return AgentHistoryReads.readBound(
        {
          storage: history,
          entityId,
          scope: this.agentHistoryScope(context, input, entityId),
        },
        { kind: "full" },
        request,
      );
    });
  },

  /**
   * Returns the opaque cursor scope for a registered Agent history read.
   */
  agentHistoryScope(
    context: StorageContext,
    input: EntityStorageInput<unknown, Message>,
    entityId: unknown,
  ) {
    return {
      context: context.name,
      tenant: JSON.stringify(context.tenantId ?? null),
      repository: input.sourceType.typeName,
      entity: input.id.key(entityId),
    };
  },

  /**
   * Looks up command dispatch for the repository.
   *
   * @param repository Repository to inspect.
   * @returns A dispatcher when command routes are registered.
   */
  commandDispatcher(repository: RepositoryView): CommandDispatcher | undefined {
    return repositoryDispatchers.get(repository)?.command;
  },

  /**
   * Looks up Event dispatch for the repository.
   *
   * @param repository Repository to inspect.
   * @returns A dispatcher when Event routes are registered.
   */
  eventDispatcher(repository: RepositoryView): EventDispatcher | undefined {
    return repositoryDispatchers.get(repository)?.event;
  },

  /**
   * Looks up state-update System Event dispatch for the repository.
   *
   * @param repository Repository to inspect.
   * @returns A dispatcher when state subscriptions are registered.
   */
  systemEventDispatcher(repository: RepositoryView): EventDispatcher | undefined {
    return repositoryDispatchers.get(repository)?.systemEvent;
  },

  /**
   * Lists Entity state types subscribed by this repository.
   *
   * @param repository Repository to inspect.
   * @returns A frozen list of state type names.
   */
  stateSubscriptionTypes(repository: RepositoryView): readonly string[] {
    const routing = repositoryRoutings.get(repository);
    if (routing === undefined) {
      throw new TypeError("State subscriptions require a Repository instance.");
    }
    return Object.freeze(routing.stateSchemas.map((schema) => schema.typeName));
  },

  /**
   * Resolves an Entity state-change route for a Projection repository.
   *
   * @param repository Repository to route through.
   * @param event Entity state-change System Event.
   * @returns The matching route, or `undefined` for an unrelated state.
   */
  routeStateUpdate(
    repository: RepositoryView,
    event: Event,
  ): Promise<RepositoryStateUpdateRoute | undefined> {
    const routing = repositoryRoutings.get(repository);
    if (routing === undefined) {
      throw new TypeError("State-update routing requires a Repository instance.");
    }
    return RepositoryRoutingReads.call(
      repository,
      RepositoryTenants.readEventTenant(event),
      (reads) => routing.routeStateUpdate(event, reads),
    ).then((route) => {
      if (route !== undefined)
        RepositoryRoutes.warnLargeRoute(
          route.messageFullTypeName,
          repository,
          route.entityIds.length,
        );
      return route;
    });
  },

  /**
   * Looks up the Aggregate or Process Manager Inbox delivery target.
   *
   * @param repository Repository to inspect.
   * @returns Its delivery target, when registered.
   */
  entityInboxTarget(repository: RepositoryView): EntityInboxTarget | undefined {
    return repositoryEntityInboxTargets.get(repository);
  },

  /**
   * Looks up the Projection Inbox delivery target.
   *
   * @param repository Repository to inspect.
   * @returns Its delivery target, when registered.
   */
  projectionInboxTarget(repository: RepositoryView): ProjectionInboxTarget | undefined {
    return repositoryProjectionInboxTargets.get(repository);
  },

  /**
   * Dispatches an Event directly to a registered Projection.
   *
   * @param repository Projection repository to dispatch through.
   * @param event Event to deliver.
   * @param rebuild Whether to load deleted state for rebuilding.
   * @returns Completion after the Projection receives the Event.
   */
  dispatchProjectionDirect(
    repository: RepositoryView,
    event: Event,
    rebuild?: boolean,
  ): Promise<void> {
    const dispatch = repositoryProjectionDirect.get(repository);

    if (dispatch === undefined) {
      throw new TypeError("Direct projection dispatch requires a projection Repository instance.");
    }

    return dispatch(event, rebuild);
  },

  /**
   * Stores a built context runtime for repository dispatch.
   *
   * @param repository Repository receiving runtime services.
   * @param runtime Context runtime to bind.
   */
  bindRuntime(repository: RepositoryView, runtime: RepositoryRuntime): void {
    repositoryRuntimes.set(repository, Object.freeze(runtime));
    repositoryStorageLifetimes.set(repository, RepositoryStorage.newLifetime());
  },

  /**
   * Removes runtime dispatch state and closes tracked storage handles.
   *
   * @param repository Repository to detach.
   */
  clearRuntime(repository: RepositoryView): Promise<void> {
    repositoryRuntimes.delete(repository);
    repositoryDispatchGuards.delete(repository);
    return RepositoryStorage.closeRuntime(repository);
  },

  /**
   * Closes idle repository storage during synchronous assembly rollback.
   *
   * @param repository Repository to detach.
   */
  clearRuntimeIdle(repository: RepositoryView): void {
    RepositoryStorage.assertIdle(repository);
    repositoryRuntimes.delete(repository);
    repositoryDispatchGuards.delete(repository);
    RepositoryStorage.closeRuntimeIdle(repository);
  },
});

/**
 * Dispatchers assembled for command, domain event, and system event routing.
 */
interface RepositoryDispatchers {
  readonly command: CommandDispatcher | undefined;
  readonly event: EventDispatcher | undefined;
  readonly systemEvent: EventDispatcher | undefined;
}

/**
 * Holds immutable message schemas, handler selectors, and route operations.
 *
 * @typeParam Id Repository Entity identifier type.
 */
interface RepositoryRouting<Id = unknown> {
  readonly commandSchemas: readonly MessageSchema[];
  readonly eventSchemas: readonly MessageSchema[];
  readonly producedEventSchemas: readonly MessageSchema[];
  readonly producedCommandSchemas: readonly MessageSchema[];
  readonly commandReadiness: CommandRegistrationReadinessLookup | undefined;
  readonly eventReadiness: EventRegistrationReadinessLookup | undefined;
  readonly stateSchemas: readonly DescriptorMessageSchema[];
  readonly stateSubscriptions: ReadonlyMap<
    string,
    readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[]
  >;

  /**
   * Finds Command reactions matching an Event type and its fields.
   *
   * @param eventFullTypeName Source Event type name.
   * @param message Decoded Event message.
   * @returns Matching Command reaction handlers.
   */
  commandReactions(
    eventFullTypeName: string,
    message: unknown,
  ): readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];

  /**
   * Finds Event reactors matching an Event type and its fields.
   *
   * @param eventFullTypeName Source Event type name.
   * @param message Decoded Event message.
   * @returns Matching Event reactor handlers.
   */
  eventReactors(
    eventFullTypeName: string,
    message: unknown,
  ): readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];

  /**
   * Finds Event subscribers matching an Event type and its fields.
   *
   * @param eventFullTypeName Source Event type name.
   * @param message Decoded Event message.
   * @returns Matching Event subscribers.
   */
  eventSubscribers(eventFullTypeName: string, message: unknown): RepositoryEventSubscribers;

  /**
   * Routes a Command to its target Entity without invoking its handler.
   *
   * @param command Command envelope to route.
   * @param reads Query access for this routing invocation.
   * @returns Accepted Command route.
   */
  routeCommand(
    command: Command,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryCommandRoute<Id>>;

  /**
   * Routes an Event to target Entities without invoking handlers.
   *
   * @param event Event envelope to route.
   * @param reads Query access for this routing invocation.
   * @returns Accepted Event route.
   */
  routeEvent(
    event: Event,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryEventRoute<Id>>;

  /**
   * Routes an Entity state-change Event to subscribed Projections.
   *
   * @param event State-change System Event to route.
   * @param reads Query access for this routing invocation.
   * @returns Accepted state-update route, or `undefined`.
   */
  routeStateUpdate(
    event: Event,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryStateUpdateRoute<Id> | undefined>;
}

/**
 * Message schemas partitioned by routing role during repository registration.
 */
interface RoutingSchemas {
  readonly command: readonly MessageSchema[];
  readonly event: readonly MessageSchema[];
  readonly state: readonly DescriptorMessageSchema[];
  readonly producedEvent: readonly MessageSchema[];
  readonly producedCommand: readonly MessageSchema[];
}

/**
 * Optional registration indexes used to select command and event handlers.
 */
interface RoutingReadiness {
  readonly command: CommandRegistrationReadinessLookup | undefined;
  readonly event: EventRegistrationReadinessLookup | undefined;
}

/**
 * Precomputed handler filter plans and command-reaction selections.
 */
interface RoutingFilters {
  readonly commandReactions: ReadonlyMap<
    string,
    EventHandlerFilterPlan<RegisteredHandlerMetadata<CommandReactionHandlerMetadata>>
  >;
  readonly eventReactors: ReadonlyMap<
    string,
    EventHandlerFilterPlan<RegisteredHandlerMetadata<EventReactionHandlerMetadata>>
  >;
  readonly eventSubscribers: ReadonlyMap<
    string,
    EventHandlerFilterPlan<RepositoryEventSubscribers[number]>
  >;
  readonly commandReactionMap: ReadonlyMap<
    string,
    readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[]
  >;
}

/**
 * Maps registered schemas to custom signal routing declarations.
 *
 * @typeParam Id Repository Entity identifier type.
 */
interface RoutingMaps<Id> {
  readonly command: ReadonlyMap<MessageSchema, CommandRoute<Id>>;
  readonly event: ReadonlyMap<MessageSchema, EventRoute<Id>>;
  readonly state: ReadonlyMap<DescriptorMessageSchema, StateUpdateRoute<Id>>;
}

/**
 * Collects repository declarations used while building immutable routing.
 *
 * @typeParam Id Repository Entity identifier type.
 */
interface RoutingInput<Id> {
  readonly entityType: RepositoryEntityType;
  readonly entityFamily: EntityFamily;
  readonly metadata: EntityMetadata;
  readonly handlersOption: RepositoryHandlersOption;
  readonly producedEvents: readonly MessageSchema[];
  readonly commandRouting: RoutingDeclarationSnapshot<CommandRoute<Id>>;
  readonly eventRouting: RoutingDeclarationSnapshot<EventRoute<Id>>;
  readonly stateUpdateRouting: RoutingDeclarationSnapshot<StateUpdateRoute<Id>>;
  readonly stringifiers: StringifierRegistry;
}

/**
 * Live repository services and callbacks required for dispatch, storage, and Agent work.
 */
interface RepositoryRuntime {
  readonly context: StorageMode;
  readonly environment: ServerEnvironment;
  readonly storageFactory: StorageFactory;
  readonly onAdmit: (tenantId: TenantId | undefined) => Promise<void>;
  readonly ai?: AiRegistry;
  readonly stand: Stand;
  readonly signalMetadata: SignalMetadata;
  readonly entityInbox: EntityInbox;
  readonly projectionInbox: ProjectionInbox;
  readonly publisher: SignalPublisher;
  readonly registerEventSchema: (schema: MessageSchema) => void;
  readonly registerSystemEventSchema: (schema: MessageSchema) => void;
  readonly publishAgentEvent: (event: Event) => Promise<void>;
  readonly publishAgentSystemEvent: (event: Event) => Promise<void>;
}

/**
 * Agent handler result represented as a produced Event or Command.
 */
type AgentOutput =
  | { readonly case: "event"; readonly value: Event }
  | { readonly case: "command"; readonly value: Command };

/**
 * Supported handler metadata input forms for repository registration.
 */
type RepositoryHandlersOption =
  EntityHandlersMetadata | readonly EntityHandlersMetadata[] | undefined;

/**
 * Inferred command assignee metadata result type.
 */
type RepositoryCommandAssignee = NonNullable<
  ReturnType<NonNullable<RepositoryRouting["commandReadiness"]>["findCommandAssignee"]>
>;

/**
 * Inferred event subscriber metadata result type.
 */
type RepositoryEventSubscribers = NonNullable<
  ReturnType<NonNullable<RepositoryRouting["eventReadiness"]>["findEventSubscribers"]>
>;

/**
 * State subscription handlers selected for a state type.
 */
type RepositoryStateSubscribers =
  readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[];

/**
 * Command reaction handlers indexed by command type name.
 */
type RepositoryCommandReactions = ReadonlyMap<
  string,
  readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[]
>;

/**
 * State subscription handlers indexed by state type name.
 */
type RepositoryStateSubscriptionMap = ReadonlyMap<string, RepositoryStateSubscribers>;

/**
 * Aggregate reconstructed from persisted state and event history.
 */
interface LoadedAggregate {
  readonly commits: EntityCommitStorage;
  readonly current: EntityRecord | undefined;
  readonly entity: object;
  readonly oldState: Message | undefined;
  readonly states: EntityStateHistoryPort<unknown, Message>;
  readonly events: EntityEventHistoryPort<unknown>;
  readonly eventCache: { readonly read: (depth: number) => Promise<readonly Event[]> };
  readonly version: bigint;
  readonly storageInput: EntityStorageInput<unknown, Message>;
}

/**
 * Repository storage APIs bound to the active repository context.
 */
interface BoundRepositoryStorage {
  readonly commits: EntityCommitStorage;
  readonly events: EntityEventHistoryPort<unknown>;
  readonly agentHistory?: AgentHistoryStorage<unknown>;
  readonly storageInput: EntityStorageInput<unknown, Message>;
}

/**
 * Persisted Aggregate state and version used to initialize or restore it.
 */
interface AggregateSnapshot {
  readonly state: unknown;
  readonly versionMessage: Version;
  readonly archived: boolean;
  readonly deleted: boolean;
}

/**
 * Reports an admitted repository load or mandatory write as a failed reception.
 */
const RepositoryReception = {
  /**
   * Records an error in loading or saving the Entity before propagating it.
   *
   * @typeParam T Result of the repository operation.
   * @param work Operation required to complete the reception.
   * @returns The successful result.
   */
  async required<T>(work: () => Promise<T> | T): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw receptionObservation.recordPostHandlerFailure(error);
    }
  },

  /**
   * Prepares current Entity state for a mandatory repository commit.
   *
   * @param repository Entity repository registration.
   * @param entityId Entity identifier.
   * @param entity Entity whose state and lifecycle are committed.
   * @param version Version recorded with the state.
   * @returns The packed current record.
   */
  packRecord(
    repository: RepositoryView,
    entityId: unknown,
    entity: object,
    version: Version,
  ): Promise<EntityRecord> {
    return this.required(() =>
      EntityRecords.pack(
        repository.stateSchema,
        entityId,
        RepositoryEntities.repositoryState(entity) as Message,
        version,
        RepositoryEntities.repositoryLifecycle(entity),
        repository.idField,
      ),
    );
  },
};

/**
 * Dependencies and initial state supplied when constructing an Aggregate.
 */
interface AggregateConstructorOptions {
  id: unknown;
  schema: DescriptorMessageSchema;
  state: unknown;
  version: Version;
  lifecycle?: {
    readonly archived: boolean;
    readonly deleted: boolean;
  };
}

/**
 * Creates a repository Entity from framework options and an optional application constructor callback.
 */
const RepositoryCreation = {
  /**
   * Creates one Entity and rejects wrong-class or Promise results before handler execution.
   *
   * @param repository The registered constructor and callback.
   * @param options Framework values for this new or restored instance.
   * @returns The registered Entity instance.
   */
  create(repository: RepositoryView, options: AggregateConstructorOptions): object {
    const onCreate = repositoryCreators.get(repository);
    const entityType = repository.entityType as unknown as new (
      options: AggregateConstructorOptions,
    ) => object;
    const entity = onCreate === undefined ? new entityType(options) : onCreate(options);
    if (entity instanceof entityType) return entity;
    throw new TypeError(
      `Repository onCreate must synchronously return a ${entityType.name} instance.`,
    );
  },
};

/**
 * Binds repository queries to a single routing invocation's tenant and lifetime.
 * Routing integration closes the returned access after its callback settles.
 *
 * @internal
 */
export const repositoryReadAccess: Readonly<{
  /**
   * Binds one repository and incoming signal tenant to a read-only scope.
   *
   * @typeParam EntityType Registered application Entity class.
   * @param repository Receiving repository with an active runtime.
   * @param tenantId Signal tenant for a multitenant context.
   * @returns Read methods and the invocation close operation.
   */
  bind<EntityType extends RepositoryEntityType>(
    repository: RepositoryView & { readonly entityType: EntityType },
    tenantId?: TenantId,
  ): RepositoryReadQueries<EntityType> & {
    /**
     * Releases the scoped repository read binding.
     */
    close(): void;
  };
}> = Object.freeze({
  /**
   * Creates read-only access for a registered repository with an active runtime.
   *
   * @typeParam EntityType The receiving repository's application Entity class.
   * @param repository Receiving repository.
   * @param tenantId Tenant carried by the incoming signal, if multitenant.
   * @returns Bound reads and a close operation for the invocation boundary.
   */
  bind<EntityType extends RepositoryEntityType>(
    repository: RepositoryView & { readonly entityType: EntityType },
    tenantId?: TenantId,
  ): RepositoryReadQueries<EntityType> & {
    /**
     * Releases the scoped repository read binding.
     */
    close(): void;
  } {
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined)
      throw new Error("Repository reads require an active runtime binding.");
    return new RepositoryReadScope(repository, runtime, tenantId);
  },
});

/**
 * Keeps route-local read access alive until an asynchronous callback settles.
 */
const RepositoryRoutingReads = {
  /**
   * Invokes routing with the signal tenant and closes its read scope afterward.
   *
   * @typeParam Result Completed route result.
   * @param repository Receiving repository.
   * @param tenantId Signal tenant, when present.
   * @param callback Route computation using read-only repository access.
   * @returns Completed route result.
   */
  async call<Result>(
    repository: RepositoryView,
    tenantId: TenantId | undefined,
    callback: (reads: RepositoryReadQueries<RepositoryEntityType>) => Promise<Result>,
  ): Promise<Result> {
    const scope = repositoryRuntimes.has(repository)
      ? repositoryReadAccess.bind(repository, tenantId)
      : undefined;
    const reads = scope ?? this.unbound();
    try {
      return await callback(reads);
    } finally {
      scope?.close();
    }
  },

  /**
   * Rejects reads when a route is invoked before repository runtime binding.
   *
   * @returns Read operations that report the missing runtime.
   */
  unbound(): RepositoryReadQueries<RepositoryEntityType> {
    const unavailable = (): Promise<never> =>
      Promise.reject(new Error("Repository reads require an active runtime binding."));
    return { findIds: unavailable, findStates: unavailable, find: unavailable };
  },
};

/**
 * Selects the shared query description compatible with a repository Entity.
 *
 * @typeParam EntityType Registered application Entity class.
 */
type RepositoryReadQuery<EntityType extends RepositoryEntityType> = EntityQueryDescription<
  RepositoryStateSchema<EntityType>,
  RepositoryEntityId<EntityType>
>;

/**
 * Executes read-only queries within one receiving repository and tenant scope.
 *
 * @typeParam EntityType Registered application Entity class.
 */
class RepositoryReadScope<
  EntityType extends RepositoryEntityType,
> implements RepositoryReadQueries<EntityType> {
  readonly #repository: RepositoryView & { readonly entityType: EntityType };

  readonly #runtime: RepositoryRuntime;

  readonly #context: StorageContext;

  #active = true;

  /**
   * Captures the runtime and validates the incoming signal's effective tenant.
   *
   * @param repository Receiving repository.
   * @param runtime Active repository runtime.
   * @param tenantId Tenant from the signal, when the context is multitenant.
   */
  constructor(
    repository: RepositoryView & { readonly entityType: EntityType },
    runtime: RepositoryRuntime,
    tenantId: TenantId | undefined,
  ) {
    this.#repository = repository;
    this.#runtime = runtime;
    this.#context = RepositoryTenants.storageContextForTenant(runtime.context, tenantId);
  }

  /**
   * Reads the typed IDs of all matching current records.
   *
   * @param query Description for the registered state schema.
   * @returns Matching IDs in query order.
   */
  async findIds(
    query: RepositoryReadQuery<EntityType>,
  ): Promise<readonly RepositoryEntityId<EntityType>[]> {
    return (await this.read(query)).map((entry) => entry.id as RepositoryEntityId<EntityType>);
  }

  /**
   * Returns cloned complete states from matching current records.
   *
   * @param query Description for the registered state schema.
   * @returns Independent generated state messages in query order.
   */
  async findStates(
    query: RepositoryReadQuery<EntityType>,
  ): Promise<readonly MessageShape<RepositoryStateSchema<EntityType>>[]> {
    const schema = this.#repository.stateSchema;
    return (await this.read(query)).map((entry) =>
      clone(schema, EntityRecords.unpack(schema, entry.record).state as never),
    ) as unknown as readonly MessageShape<RepositoryStateSchema<EntityType>>[];
  }

  /**
   * Restores each matching application Entity through the repository hook.
   *
   * @param query Description for the registered state schema.
   * @returns Instances with stored Version and lifecycle flags.
   */
  async find(query: RepositoryReadQuery<EntityType>): Promise<readonly InstanceType<EntityType>[]> {
    const repository = this.#repository;
    return (await this.read(query)).map((entry) => {
      const stored = EntityRecords.unpack(repository.stateSchema, entry.record);
      return RepositoryCreation.create(repository, {
        id: entry.id,
        schema: repository.stateSchema,
        state: stored.state,
        version: stored.versionMessage,
        lifecycle: { archived: stored.archived, deleted: stored.deleted },
      }) as InstanceType<EntityType>;
    });
  }

  /**
   * Closes this routing invocation's read access to new operations.
   */
  close(): void {
    this.#active = false;
  }

  /**
   * Reads current storage with the complete normalized plan.
   *
   * @param query Description for the registered state schema.
   * @returns Matching stored records and typed IDs.
   */
  private async read(
    query: RepositoryReadQuery<EntityType>,
  ): Promise<readonly NormalizedQueryEntry<unknown, EntityRecord>[]> {
    if (!this.#active || repositoryRuntimes.get(this.#repository) !== this.#runtime)
      throw new Error("Repository read access has finished.");
    if (query.schema !== this.#repository.stateSchema)
      throw new TypeError("Repository query must select the receiving Entity state schema.");
    await this.#runtime.onAdmit(this.#context.tenantId);
    const plan = RepositoryReadPredicates.plan(query.buildPlan());
    return repositoryAccess.findRecords(this.#repository, plan, this.#context.tenantId);
  }
}

/**
 * Prepares a repository query for the current-Entity adapter, which applies lifecycle defaults.
 */
const RepositoryReadPredicates = {
  /**
   * Builds a normalized plan and validates it before provider access.
   *
   * @param compiled Storage-neutral query plan from the shared description.
   * @returns Validated plan with the caller’s filters, ordering and limit.
   */
  plan(compiled: EntityQueryPlan): NormalizedQueryPlan<unknown> {
    const plan: NormalizedQueryPlan<unknown> =
      compiled.predicate === undefined
        ? compiled
        : { ...compiled, predicate: StorageQueryPolicy.flattenConjunctions(compiled.predicate) };
    StorageQueryPolicy.validate(plan, {
      comparisons: ["equal", "greaterThan", "lessThan", "greaterOrEqual", "lessOrEqual"],
      features: ["either", "nested", "order", "limit"],
    });
    return plan;
  },
};

/**
 * Entity state loaded from storage with the metadata needed for dispatch.
 */
interface LoadedRepositoryEntity {
  readonly commits: EntityCommitStorage;
  readonly current: EntityRecord | undefined;
  readonly entity: object;
  readonly events: EntityEventHistoryPort<unknown>;
  readonly agentHistory?: AgentHistoryStorage<unknown>;
  readonly storageInput: EntityStorageInput<unknown, Message>;
}

/**
 * Loads and persists Aggregate state within one tenant storage context.
 */
class AggregateExecutionSupport {
  readonly #repository: RepositoryView;

  readonly #runtime: RepositoryRuntime;

  readonly #storageContext: StorageContext;

  /**
   * Binds an Aggregate repository to runtime and tenant storage services.
   *
   * @param repository Aggregate repository being executed.
   * @param runtime Built context services.
   * @param storageContext Tenant-aware storage location.
   */
  constructor(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    storageContext: StorageContext,
  ) {
    this.#repository = repository;
    this.#runtime = runtime;
    this.#storageContext = storageContext;
  }

  /**
   * Restores an Aggregate from repository storage or creates its initial state and binds history.
   *
   * @param entityId Aggregate identifier to load.
   * @returns Aggregate instance, current record, history ports, and version.
   */
  async loadAggregate(entityId: unknown): Promise<LoadedAggregate> {
    const storageInput = RepositoryStorage.entityStorageInput(
      this.#repository,
      this.#storageContext,
    );
    const storage = RepositoryStorage.openRepositoryEntityStorage(
      this.#repository,
      this.#runtime.storageFactory,
      storageInput,
    );
    const current = await RepositoryReception.required(() => storage.current.read(entityId));
    const entity = this.#instantiateAggregate(
      entityId,
      current === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, current),
    );
    const eventCache = RepositoryHistoryInternals.bindEntityHistory(
      this.#repository,
      entity,
      storage,
      entityId,
      this.#repository.stateSchema,
      this.#storageContext.tenantId,
    );

    return this.#loadedAggregate(entityId, current, entity, storage, storageInput, eventCache);
  }

  /**
   * Returns one restored Aggregate with its captured storage configuration.
   *
   * @param entityId Aggregate identifier.
   * @param current Stored Aggregate snapshot, if present.
   * @param entity Restored Aggregate instance.
   * @param storage Retained Entity storage.
   * @param storageInput Captured storage configuration.
   * @param eventCache Shared bound Event-history cache.
   * @returns Loaded Aggregate for command execution.
   */
  #loadedAggregate(
    entityId: unknown,
    current: EntityRecord | undefined,
    entity: object,
    storage: RepositoryEntityStorage<unknown, Message>,
    storageInput: EntityStorageInput<unknown, Message>,
    eventCache: { readonly read: (depth: number) => Promise<readonly Event[]> },
  ): LoadedAggregate {
    return Object.freeze({
      commits: storage.commits,
      current,
      entity,
      oldState:
        current === undefined
          ? undefined
          : EntityRecords.unpack(this.#repository.stateSchema, current).state,
      states: storage.states,
      events: storage.events,
      eventCache,
      version: BigInt(current?.version?.number ?? 0),
      storageInput,
    });
  }

  /**
   * Normalizes a handler result to a frozen signal list.
   *
   * @param produced Raw handler result.
   * @returns No signals, one signal, or the copied result array.
   */
  normalizeProducedSignals(produced: unknown): readonly unknown[] {
    if (produced === undefined) {
      return Object.freeze([]);
    }

    if (Array.isArray(produced)) {
      return Object.freeze(
        Array.from(produced as readonly unknown[]).filter((item) => item !== undefined),
      );
    }

    return Object.freeze([produced]);
  }

  /**
   * Writes Aggregate state, diagnostic history, and produced Events through the configured
   * commit storage. Atomicity depends on that storage implementation.
   *
   * @param loaded Aggregate and commit storage to update.
   * @param entityId Aggregate identifier.
   * @param events Produced Events to retain.
   * @param diagnostics Events to retain in the diagnostic history.
   * @returns Prepared record after a successful commit; conflicts throw.
   */
  async persistAggregateUpdate(
    loaded: LoadedAggregate,
    entityId: unknown,
    events: readonly Event[],
    diagnostics: readonly Event[] = events,
  ): Promise<EntityRecord> {
    const versionMessage = RepositoryEntities.repositoryVersion(loaded.entity);
    const record = await RepositoryReception.packRecord(
      this.#repository,
      entityId,
      loaded.entity,
      versionMessage,
    );
    await RepositoryReception.required(async () => {
      try {
        await this.#commitAggregateRecord(loaded, entityId, diagnostics, record);
      } catch (error) {
        RepositoryHistoryInternals.uncertain(loaded.entity);
        throw error;
      }
    });
    DispatchGuards.recordCommitted(
      this.#repository,
      this.#storageContext,
      entityId,
      events,
      BigInt(versionMessage.number),
    );
    return record;
  }

  /**
   * Writes one Aggregate state and its optional history with the same Version.
   *
   * @param loaded Loaded Aggregate and commit storage.
   * @param entityId Aggregate identifier.
   * @param diagnostics Events to retain in the diagnostic history.
   * @param record Prepared current Entity record.
   * @returns Completion after the storage commit.
   */
  async #commitAggregateRecord(
    loaded: LoadedAggregate,
    entityId: unknown,
    diagnostics: readonly Event[],
    record: EntityRecord,
  ): Promise<void> {
    await loaded.commits.commit({
      context: this.#storageContext,
      entity: loaded.storageInput,
      entityId,
      next: record,
      ...(loaded.storageInput.stateHistory ? { states: [record] } : {}),
      diagnostics,
    });
    RepositoryHistoryInternals.committed(loaded, record, diagnostics);
  }

  /**
   * Completes persistence and one handoff attempt for each produced Event.
   *
   * @param loaded Aggregate and commit storage to update.
   * @param entityId Aggregate identifier.
   * @param events Produced Events to persist and dispatch.
   * @param dispatch Publishes one committed Event.
   * @param onPersisted Runs after durable persistence with the saved record.
   * @param diagnostics Events to retain in diagnostic history with this commit.
   * @returns Completion after the Event handoff attempts settle.
   */
  async persistAggregateAndDispatch(
    loaded: LoadedAggregate,
    entityId: unknown,
    events: readonly Event[],
    dispatch: (event: Event) => Promise<void>,
    onPersisted: (record: EntityRecord) => Promise<void> | void,
    diagnostics: readonly Event[] = events,
  ): Promise<void> {
    const record = await this.persistAggregateUpdate(loaded, entityId, events, diagnostics);
    await onPersisted(record);
    await withoutDeliveryCommitFence(async () => {
      await Promise.all(
        events.map(async (event) => {
          try {
            await dispatch(event);
          } catch (error) {
            this.#runtime.publisher.reportFailure("event", event, error);
          }
        }),
      );
    });
  }

  /**
   * Restores an Aggregate or creates one with initial state and version zero.
   *
   * @param entityId Aggregate identifier.
   * @param current Stored state and lifecycle, when present.
   * @returns The constructed Aggregate instance.
   */
  #instantiateAggregate(entityId: unknown, current: AggregateSnapshot | undefined): object {
    const options: AggregateConstructorOptions = {
      id: entityId,
      schema: this.#repository.stateSchema,
      state:
        current === undefined
          ? this.#defaultState(entityId)
          : RepositoryEntities.stateForInstance(
              this.#repository,
              entityId,
              current.state as Message,
            ),
      version: current?.versionMessage ?? create(VersionSchema),
    };

    if (current !== undefined) {
      options.lifecycle = { archived: current.archived, deleted: current.deleted };
    }

    return RepositoryCreation.create(this.#repository, options);
  }

  /**
   * Creates generated initial state with its canonical identifier field set.
   *
   * @param entityId Identifier to place in the state.
   * @returns A new state message.
   */
  #defaultState(entityId: unknown): unknown {
    return create(this.#repository.stateSchema, {
      [this.#repository.idField.localName]: structuredClone(entityId),
    });
  }
}

/**
 * Executes one routed Aggregate Command and stores its resulting Events.
 */
class AggregateCommandExecution {
  readonly #repository: CommandRoutingRepository;

  readonly #routing: RepositoryRouting;

  readonly #runtime: RepositoryRuntime;

  readonly #command: Command;

  readonly #support: AggregateExecutionSupport;

  /**
   * Captures routing, runtime, Command, and tenant-scoped persistence services.
   *
   * @param repository Aggregate repository receiving the Command.
   * @param routing Registered Command routes and schemas.
   * @param runtime Built context services.
   * @param command Command to execute.
   */
  constructor(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    command: Command,
  ) {
    this.#repository = repository;
    this.#routing = routing;
    this.#runtime = runtime;
    this.#command = command;
    this.#support = new AggregateExecutionSupport(
      repository,
      runtime,
      RepositoryTenants.storageContextForCommand(this.#runtime.context, this.#command),
    );
  }

  /**
   * Validates the Command and executes its assignee when registered.
   *
   * @param deliveredRoute Accepted route from durable inbox delivery, when present.
   * @param check Checks the loaded Aggregate's recent emitted Event causes.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async run(
    deliveredRoute?: RepositoryCommandRoute,
    check?: (loaded: LoadedAggregate) => Promise<void>,
  ): Promise<void> {
    void RepositorySignals.requireCommandId(this.#command);
    const intake = await this.#readIntake(deliveredRoute);
    if (intake === undefined) return undefined;
    await this.#runAssignee(intake, check);
  }

  /**
   * Decodes the Command and selects its registered assignee.
   *
   * @param deliveredRoute Accepted inbox route, when present.
   * @returns Decoded message and route with an assignee, or `undefined`.
   */
  async #readIntake(deliveredRoute?: RepositoryCommandRoute): Promise<
    | {
        readonly message: unknown;
        readonly route: RepositoryCommandRoute;
        readonly assignee: RepositoryCommandAssignee;
      }
    | undefined
  > {
    const commandMessage = EntityInvocation.requireSignalMessage(this.#command.message, "command");
    const commandSchema = RepositoryRoutes.schemaForTypeName(
      this.#routing.commandSchemas,
      AnyPacker.typeName(commandMessage),
      "command",
    );
    const message = EntityInvocation.unpackRequired(commandMessage, commandSchema, "command");
    const route = deliveredRoute ?? (await this.#repository.routeCommand(this.#command));
    const assignee = this.#routing.commandReadiness?.findCommandAssignee(route.messageFullTypeName);
    return assignee === undefined ? undefined : Object.freeze({ message, route, assignee });
  }

  /**
   * Invokes the assignee, persists its Events, or publishes a declared rejection.
   *
   * @param intake Decoded Command, target route, and assignee.
   * @param check Checks the loaded Aggregate's recent emitted Event causes.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async #runAssignee(
    intake: {
      readonly message: unknown;
      readonly route: RepositoryCommandRoute;
      readonly assignee: RepositoryCommandAssignee;
    },
    check?: (loaded: LoadedAggregate) => Promise<void>,
  ): Promise<void> {
    const loaded = await RepositoryReception.required(() =>
      this.#support.loadAggregate(intake.route.entityId),
    );
    await check?.(loaded);
    this.#publishCommandDispatch(intake.route.entityId);
    let produced: unknown;
    try {
      produced = await this.#invokeAssignee(
        loaded.entity,
        intake.assignee.handler,
        intake.message,
        EntityInvocation.commandHandlerContext(this.#command),
        this.#command.context?.actorContext,
      );
    } catch (error) {
      await this.#postAssigneeRejection(intake, error);
      return undefined;
    }
    const events = this.#bindProducedEvents(
      this.#support.normalizeProducedSignals(produced),
      intake.route.entityId,
      RepositoryEntities.priorVersion(loaded.current),
    );
    await this.#persistAssigneeResult(loaded, intake.route.entityId, events);
  }

  /**
   * Publishes a declared rejection from the invoked Aggregate assignee.
   *
   * @param intake Assignee and target route for the rejected Command.
   * @param error Handler failure to classify and publish.
   * @returns Completion after the rejection Event handoff attempt.
   */
  async #postAssigneeRejection(
    intake: {
      readonly assignee: RepositoryCommandAssignee;
      readonly route: RepositoryCommandRoute;
    },
    error: unknown,
  ): Promise<void> {
    if (!RejectionThrowable.is(error)) throw error;
    RepositorySignals.requireDeclaredRejection(intake.assignee.handler, error);
    await RepositorySignals.postRejectionEvent(
      this.#runtime,
      this.#repository,
      this.#command,
      intake.route.entityId,
      error,
    );
  }

  /**
   * Publishes a best-effort Command dispatch diagnostic.
   *
   * @param entityId Target Aggregate identifier.
   */
  #publishCommandDispatch(entityId: unknown): void {
    HandlerDispatchPublisher.command(this.#runtime, this.#repository, this.#command, entityId);
  }

  /**
   * Stores accepted Aggregate changes and publishes a state-change diagnostic.
   *
   * @param loaded Aggregate and commit storage.
   * @param entityId Target Aggregate identifier.
   * @param events Bound Events from the assignee.
   * @returns Completion after committed Event handoff attempts.
   */
  async #persistAssigneeResult(
    loaded: LoadedAggregate,
    entityId: unknown,
    events: readonly Event[],
  ): Promise<void> {
    await this.#support.persistAggregateAndDispatch(
      loaded,
      entityId,
      events,
      (event) => this.#runtime.publisher.publishEvent(event),
      (record) => {
        if (!RepositoryEntities.repositoryChanged(loaded.entity)) return;
        EntityStateChangePublisher.command(
          this.#runtime,
          this.#repository,
          this.#command,
          entityId,
          loaded.oldState,
          loaded.current === undefined
            ? undefined
            : {
                archived: loaded.current.lifecycleFlags?.archived ?? false,
                deleted: loaded.current.lifecycleFlags?.deleted ?? false,
              },
          RepositoryEntities.repositoryState(loaded.entity) as Message,
          RepositoryEntities.repositoryLifecycle(loaded.entity),
          RepositoryEntities.repositoryVersion(loaded.entity),
          loaded.current,
          record,
        );
      },
    );
  }

  /**
   * Invokes an assignee, validates its output, and checks delivery before the Entity transaction commits.
   *
   * @param entity Aggregate instance to mutate.
   * @param handler Assignee declaration to invoke.
   * @param message Decoded Command message.
   * @param context Copied Command context for the handler.
   * @param actorContext Actor metadata of the Command signal.
   * @returns The handler's raw result after a successful commit.
   */
  async #invokeAssignee(
    entity: object,
    handler: RepositoryCommandAssignee["handler"],
    message: unknown,
    context: unknown,
    actorContext: ActorContext | undefined,
  ): Promise<unknown> {
    const releaseActor = entityHistoryAccess.bindActor(entity, actorContext);
    let started = false;
    try {
      transactionalEntityAccess.start(entity);
      started = true;
      return await this.#invokeAndCommitAssignee(entity, handler, message, context);
    } catch (error) {
      if (started) transactionalEntityAccess.rollback(entity);
      throw error;
    } finally {
      releaseActor();
    }
  }

  /**
   * Checks a declared Aggregate result and commits its accepted transition.
   *
   * @param entity Current Aggregate draft.
   * @param handler Declared Command handler.
   * @param message Decoded domain Command.
   * @param context Detached signal context supplied to the handler.
   * @returns Raw handler result after commit.
   */
  async #invokeAndCommitAssignee(
    entity: object,
    handler: RepositoryCommandAssignee["handler"],
    message: unknown,
    context: unknown,
  ): Promise<unknown> {
    const produced = await EntityInvocation.invokeEntityMethod(
      entity,
      handler.methodName,
      message,
      handler.parameterCount,
      context,
    );
    const signals = this.#support.normalizeProducedSignals(produced);
    if (signals.length === 0)
      throw receptionObservation.recordPostHandlerFailure(
        new Error("Repository aggregate command handlers must return at least one event."),
      );
    RepositoryHandlers.requireDeclaredOutputs(handler, signals);
    const commit = await commitFenced(entity, (current) =>
      transactionalEntityAccess.commit(current, true),
    );
    if (commit.status === "rejected")
      throw EntityInvocation.rejectedTransition(commit.validation.error);
    return produced;
  }

  /**
   * Binds each produced result to the target and pre-dispatch version.
   *
   * @param produced Handler results to bind.
   * @param entityId Target Aggregate identifier.
   * @param lastVersion Producer version before this dispatch.
   * @returns Frozen bound Event list.
   */
  #bindProducedEvents(
    produced: readonly unknown[],
    entityId: unknown,
    lastVersion: Version,
  ): readonly Event[] {
    const dispatchVersion = lastVersion;

    return Object.freeze(
      produced.map((signal) => this.#bindProducedEvent(signal, entityId, dispatchVersion)),
    );
  }

  /**
   * Packs a domain Event with producer context.
   *
   * @param signal One handler result.
   * @param entityId Target Aggregate identifier.
   * @param version Producer version before dispatch.
   * @returns Event bound to this Aggregate.
   */
  #bindProducedEvent(signal: unknown, entityId: unknown, version: Version): Event {
    const metadata = this.#runtime.signalMetadata.eventFromCommand(this.#command, {
      version: version.number,
    });
    const bound = this.#packDomainEvent(signal, metadata);
    bound.context = RepositorySignals.eventContextWithProducer(
      metadata.context,
      this.#repository,
      entityId,
      version,
    );
    return bound;
  }

  /**
   * Packs a declared domain Event message into an Event envelope.
   *
   * @param message Generated Event message from the handler.
   * @param metadata ID and context derived from the source Command.
   * @returns Packed Event envelope.
   */
  #packDomainEvent(
    message: unknown,
    metadata: ReturnType<SignalMetadata["eventFromCommand"]>,
  ): Event {
    const typeName = EntityInvocation.messageTypeName(message);
    const schema = this.#routing.producedEventSchemas.find(
      (candidate) => candidate.typeName === typeName,
    );

    if (schema === undefined) {
      throw new Error(`Repository aggregate execution cannot pack event message "${typeName}".`);
    }

    return create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, message as never),
      context: metadata.context,
    });
  }
}

/**
 * Runs Aggregate Event reactors and persists their state and Event results.
 */
class AggregateEventExecution {
  readonly #repository: EventRoutingRepository;

  readonly #routing: RepositoryRouting;

  readonly #runtime: RepositoryRuntime;

  readonly #event: Event;

  readonly #support: AggregateExecutionSupport;

  /**
   * Captures Event routing and tenant-scoped Aggregate storage services.
   *
   * @param repository Aggregate repository receiving the Event.
   * @param routing Registered Event routes and schemas.
   * @param runtime Built context services.
   * @param event Source Event to react to.
   */
  constructor(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    event: Event,
  ) {
    this.#repository = repository;
    this.#routing = routing;
    this.#runtime = runtime;
    this.#event = event;
    this.#support = new AggregateExecutionSupport(
      repository,
      runtime,
      RepositoryTenants.storageContextForEvent(this.#runtime.context, this.#event),
    );
  }

  /**
   * Executes matching reactors for one routed Aggregate target.
   *
   * @param entityId Target Aggregate identifier.
   * @param acceptedRoute Route accepted before execution.
   * @returns Completion after matching reactors run.
   */
  async runTarget(entityId: unknown, acceptedRoute: RepositoryEventRoute): Promise<void> {
    const intake = this.#readIntake(acceptedRoute);

    if (intake.reactors.length === 0) {
      return;
    }

    await DispatchGuards.guardedEntityDispatch(
      this.#repository,
      this.#runtime,
      { case: "event", value: this.#event },
      entityId,
      (check) => this.#executeEntity(entityId, intake, check),
    );
  }

  /**
   * Decodes the Event and selects reactors, including state-only handlers.
   *
   * @param acceptedRoute Route accepted before execution.
   * @returns Decoded message, route, and matching reactors.
   */
  #readIntake(acceptedRoute: RepositoryEventRoute): {
    readonly message: unknown;
    readonly route: RepositoryEventRoute;
    readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
  } {
    const eventMessage = EntityInvocation.requireSignalMessage(this.#event.message, "event");
    const eventSchema = RepositoryRoutes.schemaForTypeName(
      this.#routing.eventSchemas,
      AnyPacker.typeName(eventMessage),
      "event",
    );
    const message = EntityInvocation.unpackRequired(eventMessage, eventSchema, "event");
    const route = acceptedRoute;
    const reactors = this.#routing.eventReactors(route.messageFullTypeName, message);
    return Object.freeze({
      message,
      route,
      reactors: Object.freeze([...reactors]),
    });
  }

  /**
   * Invokes reactors and persists changed state and produced Events.
   *
   * @param entityId Target Aggregate identifier.
   * @param intake Decoded Event and matching reactors.
   * @param check Checks the loaded Aggregate's recent emitted Event causes.
   * @returns Completion after persistence.
   */
  async #executeEntity(
    entityId: unknown,
    intake: {
      readonly message: unknown;
      readonly route: RepositoryEventRoute;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
    },
    check?: (loaded: LoadedAggregate) => Promise<void>,
  ): Promise<void> {
    const loaded = await RepositoryReception.required(() => this.#support.loadAggregate(entityId));
    if (
      this.#event.context?.external === true &&
      loaded.entity instanceof Entity &&
      !loaded.entity.takesEventsOfOtherContexts()
    )
      return;
    await check?.(loaded);
    const produced = await this.#invokeHandlers(entityId, loaded, intake);
    await this.#persistProducedEvents(loaded, entityId, produced);

    return undefined;
  }

  /**
   * Stores changed state or produced Events and schedules reactor publication.
   *
   * @param loaded Aggregate and commit storage.
   * @param entityId Target Aggregate identifier.
   * @param produced Events returned by reactors.
   * @returns Completion after accepted state and Events are stored.
   */
  async #persistProducedEvents(
    loaded: LoadedAggregate,
    entityId: unknown,
    produced: readonly Event[],
  ): Promise<void> {
    if (produced.length === 0 && !RepositoryEntities.repositoryChanged(loaded.entity)) {
      return;
    }
    await this.#support.persistAggregateAndDispatch(
      loaded,
      entityId,
      produced,
      (event) => this.#runtime.publisher.publishEvent(event),
      (record) => {
        this.#publishStateChange(loaded, entityId, record);
      },
      produced,
    );
  }

  /**
   * Publishes an Entity state-change System Event when the Aggregate changed.
   *
   * @param loaded Aggregate before and after handling.
   * @param entityId Target Aggregate identifier.
   * @param record Prepared record saved by the commit.
   */
  #publishStateChange(loaded: LoadedAggregate, entityId: unknown, record: EntityRecord): void {
    if (!RepositoryEntities.repositoryChanged(loaded.entity)) return;
    EntityStateChangePublisher.event(
      this.#runtime,
      this.#repository,
      this.#event,
      entityId,
      loaded.oldState,
      this.#lifecycleSnapshot(loaded),
      RepositoryEntities.repositoryState(loaded.entity) as Message,
      RepositoryEntities.repositoryLifecycle(loaded.entity),
      RepositoryEntities.repositoryVersion(loaded.entity),
      loaded.current,
      record,
    );
  }

  /**
   * Reads lifecycle flags from the prior stored Aggregate record.
   *
   * @param loaded Aggregate with its optional prior record.
   * @returns Prior flags, or `undefined` for a new Aggregate.
   */
  #lifecycleSnapshot(
    loaded: LoadedAggregate,
  ): { readonly archived: boolean; readonly deleted: boolean } | undefined {
    return loaded.current === undefined
      ? undefined
      : {
          archived: loaded.current.lifecycleFlags?.archived ?? false,
          deleted: loaded.current.lifecycleFlags?.deleted ?? false,
        };
  }

  /**
   * Invokes matching reactors in one Entity transaction and commits their changes.
   *
   * @param entityId Target Aggregate identifier.
   * @param loaded Restored Aggregate and version.
   * @param intake Decoded Event and matching reactors.
   * @returns Frozen list of produced Events.
   */
  async #invokeHandlers(
    entityId: unknown,
    loaded: LoadedAggregate,
    intake: {
      readonly message: unknown;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
    },
  ): Promise<readonly Event[]> {
    const eventContext = EntityInvocation.eventHandlerContext(this.#event);
    const events: Event[] = [];
    const releaseActor = entityHistoryAccess.bindActor(
      loaded.entity,
      this.#runtime.signalMetadata.originFromEvent(this.#event).actorContext,
    );
    let started = false;
    try {
      transactionalEntityAccess.start(loaded.entity);
      started = true;
      await this.#invokeReactors(entityId, loaded, intake, eventContext, events);
      await this.#commitEntity(loaded.entity, events.length > 0);
      return Object.freeze(events);
    } catch (error) {
      if (started) transactionalEntityAccess.rollback(loaded.entity);
      throw error;
    } finally {
      releaseActor();
    }
  }

  /**
   * Invokes each reactor, checks its declared output, and collects bound Events.
   *
   * @param entityId Target Aggregate identifier.
   * @param loaded Restored Aggregate and producer version.
   * @param intake Decoded Event and matching reactors.
   * @param eventContext Copied source Event context.
   * @param events Output list to append to.
   * @returns Completion after all reactors run.
   */
  async #invokeReactors(
    entityId: unknown,
    loaded: LoadedAggregate,
    intake: {
      readonly message: unknown;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
    },
    eventContext: unknown,
    events: Event[],
  ): Promise<void> {
    if (intake.reactors.length > 0)
      HandlerDispatchPublisher.reactor(this.#runtime, this.#repository, this.#event, entityId);
    for (const reactor of intake.reactors) {
      const produced = await EntityInvocation.invokeEntityMethod(
        loaded.entity,
        reactor.handler.methodName,
        intake.message,
        reactor.handler.parameterCount,
        eventContext,
      );
      RepositoryHandlers.requireDeclaredOutputs(
        reactor.handler,
        this.#support.normalizeProducedSignals(produced),
      );
      events.push(
        ...this.#bindProducedEvents(
          this.#support.normalizeProducedSignals(produced),
          entityId,
          RepositoryEntities.priorVersion(loaded.current),
        ),
      );
    }
  }

  /**
   * Checks delivery immediately before the Entity transaction commits and raises transition rejection.
   *
   * @param entity Aggregate instance to commit.
   * @param producedEvents Whether reactors produced Events.
   * @returns Completion after a successful commit.
   */
  async #commitEntity(entity: object, producedEvents: boolean): Promise<void> {
    const commit = await commitFenced(entity, (current) =>
      transactionalEntityAccess.commit(current, producedEvents),
    );
    if (commit.status === "rejected")
      throw EntityInvocation.rejectedTransition(commit.validation.error);
  }

  /**
   * Binds reactor results using the pre-dispatch Aggregate version.
   *
   * @param produced Domain Event messages from reactors.
   * @param entityId Target Aggregate identifier.
   * @param lastVersion Producer version before this Event.
   * @returns Frozen Event envelope list.
   */
  #bindProducedEvents(
    produced: readonly unknown[],
    entityId: unknown,
    lastVersion: Version,
  ): readonly Event[] {
    const version = lastVersion;
    return Object.freeze(
      produced.map((signal) => this.#bindProducedEvent(signal, entityId, version)),
    );
  }

  /**
   * Packs a declared reactor result with source and producer context.
   *
   * @param signal One domain Event message.
   * @param entityId Target Aggregate identifier.
   * @param version Producer version before dispatch.
   * @returns Bound Event envelope.
   */
  #bindProducedEvent(signal: unknown, entityId: unknown, version: Version): Event {
    const typeName = EntityInvocation.messageTypeName(signal);
    const schema = this.#routing.producedEventSchemas.find(
      (candidate) => candidate.typeName === typeName,
    );

    if (schema === undefined) {
      throw new Error(`Repository aggregate execution cannot pack event message "${typeName}".`);
    }

    const metadata = this.#runtime.signalMetadata.eventFromEvent(this.#event, {
      version: version.number,
    });

    return create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, signal as never),
      context: RepositorySignals.eventContextWithProducer(
        metadata.context,
        this.#repository,
        entityId,
        version,
      ),
    });
  }
}

/**
 * Selects stored-state loading or state rebuilding from history.
 */
type EntityLoadMode = "stored" | "rebuild";

/**
 * Routes subscribed Events and state updates to a Projection.
 */
class ProjectionEventExecution {
  readonly #repository: EventRoutingRepository;

  readonly #routing: RepositoryRouting;

  readonly #runtime: RepositoryRuntime;

  readonly #event: Event;

  readonly #rebuild: boolean;

  /**
   * Captures Projection routing, runtime, source Event, and loading mode.
   *
   * @param repository Projection repository receiving the Event.
   * @param routing Registered Event and state routes.
   * @param runtime Built context services.
   * @param event Source Event to deliver.
   * @param rebuild Whether to restore deleted state for rebuilding.
   */
  constructor(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    event: Event,
    rebuild = false,
  ) {
    this.#repository = repository;
    this.#routing = routing;
    this.#runtime = runtime;
    this.#event = event;
    this.#rebuild = rebuild;
  }

  /**
   * Delivers a decoded Entity state update to one Projection target.
   *
   * @param repository Projection repository receiving the update.
   * @param routing Registered state-update routes.
   * @param runtime Built context services.
   * @param event Source state-change System Event.
   * @param entityId Target Projection identifier.
   * @param route Accepted state-update route.
   * @param subscribers State subscribers to invoke.
   * @returns Completion after the target receives the state.
   */
  static async runStateTarget(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    event: Event,
    entityId: unknown,
    route: RepositoryStateUpdateRoute,
    subscribers: RepositoryStateSubscribers,
  ): Promise<void> {
    const execution = new ProjectionEventExecution(repository, routing, runtime, event);
    await execution.#executeStateTarget(entityId, route.state, subscribers);
  }

  /**
   * Delivers an accepted Event to the durable Projection inbox.
   *
   * @param acceptedRoute Route accepted before dispatch.
   * @returns Completion after inbox handoff.
   */
  async run(acceptedRoute: RepositoryEventRoute): Promise<void> {
    const intake = await this.#readIntake(acceptedRoute);

    if (intake.subscribers.length === 0) {
      return;
    }

    for (const entityId of intake.route.entityIds) {
      await InboxHandoff.handoffProjectionEvent(
        this.#repository,
        this.#runtime,
        this.#event,
        entityId,
      );
    }
  }

  /**
   * Delivers an accepted Event for one Projection target.
   *
   * @param entityId Target Projection identifier.
   * @param acceptedRoute Route accepted before deliver.
   * @returns Completion after target delivery.
   */
  async runTarget(entityId: unknown, acceptedRoute: RepositoryEventRoute): Promise<void> {
    const intake = await this.#readIntake(acceptedRoute);

    if (intake.subscribers.length === 0) {
      return;
    }

    await this.#executeTarget(entityId, intake.subscribers);
  }

  /**
   * Dispatches directly to all routed Projection targets.
   *
   * @param acceptedRoute Route accepted before direct dispatch, when present.
   * @returns Completion after all targets receive the Event.
   */
  async runDirect(acceptedRoute?: RepositoryEventRoute): Promise<void> {
    const intake = await this.#readIntake(acceptedRoute);

    if (intake.subscribers.length === 0) {
      return;
    }

    for (const entityId of intake.route.entityIds) {
      await this.#executeTarget(entityId, intake.subscribers);
    }
  }

  /**
   * Invokes Event subscribers and stores a changed Projection state.
   *
   * @param entityId Target Projection identifier.
   * @param subscribers Selected Event subscribers.
   * @returns Completion after handling and any state commit.
   */
  async #executeTarget(entityId: unknown, subscribers: RepositoryEventSubscribers): Promise<void> {
    const packedMessage = EntityInvocation.requireSignalMessage(this.#event.message, "event");
    const tenantOptions = RepositoryTenants.standTenantOptions(this.#runtime.context, this.#event);
    const mode: EntityLoadMode = this.#rebuild ? "rebuild" : "stored";
    const loaded = await RepositoryReception.required(() =>
      this.#loadProjection(entityId, tenantOptions, mode),
    );
    if (
      this.#event.context?.external === true &&
      loaded.entity instanceof Entity &&
      !loaded.entity.takesEventsOfOtherContexts()
    )
      return;

    HandlerDispatchPublisher.subscriber(this.#runtime, this.#repository, this.#event, entityId);
    await this.#invokeSubscribers(loaded.entity, subscribers, packedMessage);
    await this.#storeIfChanged(
      loaded,
      tenantOptions,
      loaded.current === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, loaded.current).state,
      mode,
    );
  }

  /**
   * Invokes state subscribers and stores a changed Projection state.
   *
   * @param entityId Target Projection identifier.
   * @param state Decoded source Entity state.
   * @param subscribers Selected state subscribers.
   * @returns Completion after handling and any state commit.
   */
  async #executeStateTarget(
    entityId: unknown,
    state: Message,
    subscribers: RepositoryStateSubscribers,
  ): Promise<void> {
    const tenantOptions = RepositoryTenants.standTenantOptions(this.#runtime.context, this.#event);
    const loaded = await RepositoryReception.required(() =>
      this.#loadProjection(entityId, tenantOptions, "stored"),
    );
    if (
      this.#event.context?.external === true &&
      loaded.entity instanceof Entity &&
      !loaded.entity.takesEventsOfOtherContexts()
    )
      return;
    await this.#invokeStateSubscribers(loaded.entity, subscribers, state);
    await this.#storeIfChanged(
      loaded,
      tenantOptions,
      loaded.current === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, loaded.current).state,
      "stored",
    );
  }

  /**
   * Resolves the route, decodes the Event, and filters its subscribers.
   *
   * @param acceptedRoute Route accepted before delivery, when present.
   * @returns Route and matching subscribers.
   */
  async #readIntake(acceptedRoute?: RepositoryEventRoute): Promise<{
    readonly route: RepositoryEventRoute;
    readonly subscribers: RepositoryEventSubscribers;
  }> {
    const route = acceptedRoute ?? (await this.#repository.routeEvent(this.#event));
    const packedMessage = EntityInvocation.requireSignalMessage(this.#event.message, "event");
    const eventSchema = RepositoryRoutes.schemaForTypeName(
      this.#routing.eventSchemas,
      AnyPacker.typeName(packedMessage),
      "event",
    );
    const message = EntityInvocation.unpackRequired(packedMessage, eventSchema, "event");
    const subscribers = this.#routing.eventSubscribers(route.messageFullTypeName, message);

    return Object.freeze({
      route,
      subscribers,
    });
  }

  /**
   * Persists changed Projection state and publishes the change.
   *
   * @param loaded Projection and commit storage.
   * @param tenantOptions Stand tenant selection.
   * @param oldState State before delivery, when present.
   * @param mode Stored or rebuild loading mode.
   * @returns Completion after a changed state is stored and published.
   */
  async #storeIfChanged(
    loaded: LoadedRepositoryEntity,
    tenantOptions: { readonly tenantId?: TenantId },
    oldState: Message | undefined,
    mode: EntityLoadMode,
  ): Promise<void> {
    if (!RepositoryEntities.repositoryChanged(loaded.entity)) {
      return;
    }

    const entityId = (loaded.entity as { readonly id: unknown }).id;
    const state = RepositoryEntities.repositoryState(loaded.entity) as Message;
    const version = RepositoryEntities.repositoryVersion(loaded.entity);
    const lifecycle = RepositoryEntities.repositoryLifecycle(loaded.entity);
    const record = await RepositoryReception.required(() =>
      EntityRecords.pack(
        this.#repository.stateSchema,
        entityId,
        state,
        version,
        lifecycle,
        this.#repository.idField,
      ),
    );
    await RepositoryReception.required(async () => {
      try {
        await this.#commitProjectionRecord(loaded, entityId, record);
      } catch (error) {
        RepositoryHistoryInternals.uncertain(loaded.entity);
        throw error;
      }
    });
    this.#publishProjectionChange(loaded, oldState, mode, state, lifecycle, version, record);
  }

  /**
   * Persists one Projection update with the same Version in current and history records.
   *
   * @param loaded Loaded Projection and commit storage.
   * @param entityId Projection identifier.
   * @param record Prepared current Entity record.
   * @returns Completion after the storage commit.
   */
  async #commitProjectionRecord(
    loaded: LoadedRepositoryEntity,
    entityId: unknown,
    record: EntityRecord,
  ): Promise<void> {
    await loaded.commits.commit({
      context: loaded.storageInput.context,
      entity: loaded.storageInput,
      entityId,
      next: record,
      ...(loaded.storageInput.stateHistory ? { states: [record] } : {}),
    });
    RepositoryHistoryInternals.committed(loaded, record, []);
  }

  /**
   * Publishes a Projection state change with its committed Entity version.
   *
   * @param loaded Loaded Projection and prior record.
   * @param oldState State before dispatch, when available.
   * @param mode Normal or rebuilding delivery mode.
   * @param state Accepted Projection state.
   * @param lifecycle Accepted lifecycle flags.
   * @param version Committed Spine Version.
   * @param record Prepared record saved by the commit.
   */
  #publishProjectionChange(
    loaded: LoadedRepositoryEntity,
    oldState: Message | undefined,
    mode: EntityLoadMode,
    state: Message,
    lifecycle: EntityLifecycleFlags,
    version: Version,
    record: EntityRecord,
  ): void {
    EntityStateChangePublisher.event(
      this.#runtime,
      this.#repository,
      this.#event,
      (loaded.entity as { readonly id: unknown }).id,
      oldState,
      mode === "rebuild"
        ? lifecycle
        : loaded.current === undefined
          ? undefined
          : {
              archived: loaded.current.lifecycleFlags?.archived ?? false,
              deleted: loaded.current.lifecycleFlags?.deleted ?? false,
            },
      state,
      lifecycle,
      version,
      loaded.current,
      record,
    );
  }

  /**
   * Invokes Event subscribers in one Entity transaction.
   *
   * @param entity Projection instance to update.
   * @param subscribers Selected Event subscribers.
   * @param packedMessage Packed source Event message.
   * @returns Completion after the subscriber transaction commits.
   */
  async #invokeSubscribers(
    entity: object,
    subscribers: RepositoryEventSubscribers,
    packedMessage: NonNullable<Event["message"]>,
  ): Promise<void> {
    const releaseActor = entityHistoryAccess.bindActor(
      entity,
      this.#runtime.signalMetadata.originFromEvent(this.#event).actorContext,
    );
    let started = false;
    try {
      transactionalEntityAccess.start(entity);
      started = true;
      for (const subscriber of subscribers) {
        await this.#invokeSubscriber(entity, subscriber, packedMessage);
      }
      const commit = await commitFenced(entity, (current) =>
        transactionalEntityAccess.commit(current),
      );
      if (commit.status === "rejected")
        throw EntityInvocation.rejectedTransition(commit.validation.error);
    } catch (error) {
      if (started) transactionalEntityAccess.rollback(entity);
      throw error;
    } finally {
      releaseActor();
    }
  }

  /**
   * Invokes one Event subscriber and checks its raw return value.
   *
   * @param entity Projection instance to update.
   * @param subscriber Selected Event subscriber.
   * @param packedMessage Packed source Event message.
   * @returns Completion after the subscriber returns undefined.
   */
  async #invokeSubscriber(
    entity: object,
    subscriber: RepositoryEventSubscribers[number],
    packedMessage: NonNullable<Event["message"]>,
  ): Promise<void> {
    const message = EntityInvocation.unpackRequired(
      packedMessage,
      subscriber.handler.schema,
      "event",
    );
    const context = EntityInvocation.eventHandlerContext(this.#event);
    const result = await EntityInvocation.invokeEntityMethod(
      entity,
      subscriber.handler.methodName,
      message,
      subscriber.handler.parameterCount,
      context,
    );
    if (result !== undefined)
      throw receptionObservation.recordPostHandlerFailure(
        new Error(
          `Projection subscriber "${subscriber.handler.methodName}" must not return signals.`,
        ),
      );
  }

  /**
   * Invokes state subscribers in one Entity transaction.
   *
   * @param entity Projection instance to update.
   * @param subscribers Selected state subscribers.
   * @param state Decoded source Entity state.
   * @returns Completion after the subscriber transaction commits.
   */
  async #invokeStateSubscribers(
    entity: object,
    subscribers: RepositoryStateSubscribers,
    state: Message,
  ): Promise<void> {
    const releaseActor = entityHistoryAccess.bindActor(
      entity,
      this.#runtime.signalMetadata.originFromEvent(this.#event).actorContext,
    );
    let started = false;
    try {
      transactionalEntityAccess.start(entity);
      started = true;
      await this.#runStateSubscribers(entity, subscribers, state);
      const commit = await commitFenced(entity, (current) =>
        transactionalEntityAccess.commit(current),
      );
      if (commit.status === "rejected")
        throw EntityInvocation.rejectedTransition(commit.validation.error);
    } catch (error) {
      if (started) transactionalEntityAccess.rollback(entity);
      throw error;
    } finally {
      releaseActor();
    }
  }

  /**
   * Delivers one state update to each declared Projection subscriber.
   *
   * @param entity Projection currently in its transaction.
   * @param subscribers Subscribers selected for the source state.
   * @param state Decoded source Entity state.
   * @returns Completion after all subscribers accept the state.
   */
  async #runStateSubscribers(
    entity: object,
    subscribers: RepositoryStateSubscribers,
    state: Message,
  ): Promise<void> {
    for (const subscriber of subscribers) {
      const context = EntityInvocation.eventHandlerContext(this.#event);
      const result = await EntityInvocation.invokeEntityMethod(
        entity,
        subscriber.handler.methodName,
        state,
        subscriber.handler.parameterCount,
        context,
      );
      if (result !== undefined)
        throw receptionObservation.recordPostHandlerFailure(
          new Error(
            `Projection subscriber "${subscriber.handler.methodName}" must not return signals.`,
          ),
        );
    }
  }

  /**
   * Restores or creates a Projection and binds its storage history.
   *
   * @param entityId Target Projection identifier.
   * @param options Stand tenant selection.
   * @param mode Stored or rebuild loading mode.
   * @returns Loaded Projection, current record, and commit storage.
   */
  async #loadProjection(
    entityId: unknown,
    options: { readonly tenantId?: TenantId },
    mode: EntityLoadMode,
  ): Promise<LoadedRepositoryEntity> {
    const storedRecord = await this.#readProjectionRecord(entityId, options);
    const stored =
      storedRecord === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, storedRecord);
    const entity = RepositoryEntities.instantiate(
      this.#repository,
      entityId,
      stored,
      mode === "rebuild" && stored?.deleted === true,
    );
    const ports = RepositoryEntities.bindStorage(
      this.#repository,
      this.#runtime,
      options.tenantId,
      entityId,
      entity,
    );
    return RepositoryEntities.loaded(
      entity,
      stored,
      ports.commits,
      ports.events,
      ports.agentHistory,
      ports.storageInput,
      this.#repository.stateSchema,
      entityId,
      storedRecord,
    );
  }

  /**
   * Reads the current Projection record through registered repository storage.
   *
   * @param entityId Target Projection ID.
   * @param options Tenant selection.
   * @returns Stored record, if present.
   */
  async #readProjectionRecord(
    entityId: unknown,
    options: { readonly tenantId?: TenantId },
  ): Promise<EntityRecord | undefined> {
    return RepositoryReception.required(() =>
      RepositoryStorage.current(
        this.#repository,
        this.#runtime,
        RepositoryTenants.storageContextForTenant(this.#runtime.context, options.tenantId),
      ).read(entityId),
    );
  }
}

/**
 * Binds Process Manager query access for one handler invocation.
 *
 * @typeParam Schema Generated Projection state descriptor.
 */
type ProjectionReadInterceptor = <Schema extends DescriptorMessageSchema>(
  schema: Schema,
  query: Query,
  live: () => Promise<readonly MessageShape<Schema>[]>,
) => Promise<readonly MessageShape<Schema>[]>;

const ProcessManagerQueries = Object.freeze({
  /**
   * Binds tenant-aware query reads and returns a release callback.
   *
   * @param entity Process Manager receiving query access.
   * @param runtime Context Stand and query services.
   * @param actorContext Actor metadata from the source signal.
   * @param tenantId Tenant for query reads, when present.
   * @param intercept Durable Agent snapshot interception, when active.
   * @returns Callback that removes the query binding.
   */
  bind(
    entity: object,
    runtime: RepositoryRuntime,
    actorContext: NonNullable<Command["context"]>["actorContext"] | undefined,
    tenantId: TenantId | undefined,
    intercept?: ProjectionReadInterceptor,
  ): () => void {
    const context =
      actorContext === undefined
        ? create(ActorContextSchema)
        : clone(ActorContextSchema, actorContext);
    const effectiveTenant = EffectiveTenants.current(runtime.context.multitenant, tenantId);
    context.tenantId = effectiveTenant;
    return processManagerQueryAccess.bind(
      entity,
      (plan, schema, query) =>
        ProcessManagerQueries.read(runtime, effectiveTenant, plan, schema, query, intercept),
      context,
    );
  },

  /**
   * Routes a handler read to the registered state target before reaching storage.
   *
   * @typeParam Schema State schema supplied by the handler.
   * @param runtime Current context services and local Stand.
   * @param tenantId Effective tenant of the current operation.
   * @param plan Compiled read criteria.
   * @param schema State schema supplied by the handler.
   * @param query Wire query carrying the actor and requested fields.
   * @param intercept Durable Agent snapshot interception, when active.
   * @returns Detached state snapshots decoded with the caller's schema.
   */
  async read<Schema extends DescriptorMessageSchema>(
    runtime: RepositoryRuntime,
    tenantId: TenantId,
    plan: EntityQueryPlan,
    schema: Schema,
    query: Query,
    intercept?: ProjectionReadInterceptor,
  ): Promise<readonly MessageShape<Schema>[]> {
    const routes = RegisteredTargets.forStand(runtime.stand);
    const typeName = schema.typeName;
    const target = routes?.find(typeName);
    if (routes !== undefined && target === undefined)
      throw new Error(`No bounded context registered query target "${typeName}".`);
    if (target?.repository.metadata.internal && target.context.stand() !== runtime.stand)
      throw new Error(
        `Cannot query "${typeName}" because it is internal to ${target.context.name.value}.`,
      );
    const registeredSchema = target?.repository.stateSchema ?? schema;
    if (target !== undefined) routes?.validate(target, plan);
    const destination = EffectiveTenants.destination(
      tenantId,
      target?.context.isMultitenant ?? runtime.context.multitenant,
    );
    const live = () =>
      this.load(
        target?.context.stand() ?? runtime.stand,
        registeredSchema,
        plan,
        destination,
        query,
        schema,
      );
    return intercept === undefined ? live() : intercept(schema, query, live);
  },

  /**
   * Reads the authorized target after optional Agent snapshot reuse is checked.
   *
   * @typeParam Schema Generated Projection state descriptor.
   * @param stand Stand selected by the authorized query route.
   * @param registeredSchema Descriptor registered for the target.
   * @param plan Compiled query criteria.
   * @param destination Effective tenant selected for the target.
   * @param query Original typed Query envelope.
   * @param schema Descriptor expected by the caller.
   * @returns Detached Projection state snapshots.
   */
  async load<Schema extends DescriptorMessageSchema>(
    stand: RepositoryRuntime["stand"],
    registeredSchema: DescriptorMessageSchema,
    plan: EntityQueryPlan,
    destination: TenantId | undefined,
    query: Query,
    schema: Schema,
  ): Promise<readonly MessageShape<Schema>[]> {
    const results = await QueryReader.read(stand, registeredSchema, plan, destination, query, {
      operation: { kind: "query", query },
      ...(query.context === undefined ? {} : { actorContext: query.context }),
      ...(destination === undefined ? {} : { effectiveTenant: destination }),
    });
    return Object.freeze(results.map((result) => clone(schema, result.state as never)));
  },
});

/**
 * Loads and commits Process Manager state and optional diagnostic history.
 */
class ProcessManagerExecutionSupport {
  readonly #repository: RepositoryView;

  readonly #runtime: RepositoryRuntime;

  /**
   * Binds a Process Manager repository to its runtime services.
   *
   * @param repository Process Manager repository being executed.
   * @param runtime Built context services.
   */
  constructor(repository: RepositoryView, runtime: RepositoryRuntime) {
    this.#repository = repository;
    this.#runtime = runtime;
  }

  /**
   * Normalizes a handler result to a frozen signal list.
   *
   * @param produced Raw handler result.
   * @returns No signals, one signal, or the copied result array.
   */
  normalizeProducedSignals(produced: unknown): readonly unknown[] {
    if (produced === undefined) {
      return Object.freeze([]);
    }

    if (Array.isArray(produced)) {
      return Object.freeze(
        Array.from(produced as readonly unknown[]).filter((item) => item !== undefined),
      );
    }

    return Object.freeze([produced]);
  }

  /**
   * Restores or creates a Process Manager and binds its history storage.
   *
   * @param entityId Process Manager identifier to load.
   * @param options Stand tenant selection.
   * @returns Loaded instance, current record, and commit storage.
   */
  async load(
    entityId: unknown,
    options: { readonly tenantId?: TenantId },
  ): Promise<LoadedRepositoryEntity> {
    const storedRecord = await RepositoryReception.required(() =>
      RepositoryStorage.current(
        this.#repository,
        this.#runtime,
        RepositoryTenants.storageContextForTenant(this.#runtime.context, options.tenantId),
      ).read(entityId),
    );
    const stored =
      storedRecord === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, storedRecord);
    const entity = RepositoryEntities.instantiate(this.#repository, entityId, stored, false);
    const { commits, events, agentHistory, storageInput } = RepositoryEntities.bindStorage(
      this.#repository,
      this.#runtime,
      options.tenantId,
      entityId,
      entity,
    );
    return RepositoryEntities.loaded(
      entity,
      stored,
      commits,
      events,
      agentHistory,
      storageInput,
      this.#repository.stateSchema,
      entityId,
      storedRecord,
    );
  }

  /**
   * Stores changed Process Manager state or produced Events under one Version.
   *
   * @param loaded Process Manager and commit storage.
   * @param options Stand tenant selection.
   * @param diagnostics Input and produced Events to retain when configured.
   * @param producedEvents Delivery Events to save before current state.
   * @returns Prepared record after a changed commit, or `true` for an unchanged state.
   */
  async commit(
    loaded: LoadedRepositoryEntity,
    options: { readonly tenantId?: TenantId },
    diagnostics: readonly Event[],
    producedEvents: readonly Event[],
  ): Promise<true | EntityRecord> {
    const version = RepositoryEntities.repositoryVersion(loaded.entity);
    const priorNumber = loaded.current?.version?.number ?? 0;
    if (version.number === priorNumber) {
      await RepositoryReception.required(() =>
        this.#appendUnchangedDiagnostics(loaded, diagnostics),
      );
      await RepositoryReception.required(() => this.#appendAgentEvents(loaded, producedEvents));
      return true;
    }
    const entityId = (loaded.entity as { readonly id: unknown }).id;
    const record = await RepositoryReception.packRecord(
      this.#repository,
      entityId,
      loaded.entity,
      version,
    );
    await RepositoryReception.required(async () => {
      try {
        await this.#commitProcessManagerRecord(loaded, entityId, diagnostics, record);
      } catch (error) {
        RepositoryHistoryInternals.uncertain(loaded.entity);
        throw error;
      }
    });
    await RepositoryReception.required(() => this.#appendAgentEvents(loaded, producedEvents));
    return record;
  }

  /**
   * Stores original envelopes emitted by an Agent under its repository.
   *
   * @param loaded Restored Agent with history storage.
   * @param events Emitted domain Event envelopes.
   * @returns Completion after every append.
   */
  async #appendAgentEvents(
    loaded: LoadedRepositoryEntity,
    events: readonly Event[],
  ): Promise<void> {
    if (this.#repository.entityFamily !== "agent") return;
    const history = loaded.agentHistory;
    if (history === undefined) throw new Error("Agent history storage is required.");
    const id = (loaded.entity as { readonly id: unknown }).id;
    for (const event of events) {
      if (event.context?.timestamp === undefined)
        throw new Error("Agent emitted Event requires its original timestamp.");
      await history.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: event.context.timestamp,
          item: { case: "domainEvent", value: event },
        }),
      );
    }
  }

  /**
   * Writes configured Process Manager diagnostics without storing unchanged state.
   *
   * @param loaded Process Manager and its diagnostic Event history.
   * @param events Input and produced Events to retain when history is configured.
   * @returns Completion after all configured diagnostic Events are appended.
   */
  async #appendUnchangedDiagnostics(
    loaded: LoadedRepositoryEntity,
    events: readonly Event[],
  ): Promise<void> {
    if (!RepositoryStorage.historyConfiguration(this.#repository).processManagerEventHistory)
      return;
    for (const event of events) await loaded.events.append(event);
  }

  /**
   * Stores one Process Manager version in current and optional history records.
   *
   * @param loaded Loaded Process Manager and commit storage.
   * @param entityId Process Manager identifier.
   * @param diagnostics Diagnostic Events to retain when configured.
   * @param record Prepared current Entity record.
   * @returns Completion after the storage commit.
   */
  async #commitProcessManagerRecord(
    loaded: LoadedRepositoryEntity,
    entityId: unknown,
    diagnostics: readonly Event[],
    record: EntityRecord,
  ): Promise<void> {
    const history = RepositoryStorage.historyConfiguration(this.#repository);
    await loaded.commits.commit({
      context: loaded.storageInput.context,
      entity: loaded.storageInput,
      entityId,
      next: record,
      ...(loaded.storageInput.stateHistory ? { states: [record] } : {}),
      ...(history.processManagerEventHistory ? { diagnostics } : {}),
    });
    RepositoryHistoryInternals.committed(
      loaded,
      record,
      history.processManagerEventHistory ? diagnostics : [],
    );
  }
}

/**
 * Binds normal outgoing Agent signals from one live turn.
 */
const AgentLiveOutputs = {
  /**
   * Stores only committed domain Events in the Agent's emitted history.
   *
   * @param outputs Prepared outgoing domain signals.
   * @returns Committed domain Event rows for Agent history.
   */
  emittedHistory(outputs: readonly AgentOutput[]): readonly AgentHistoryEntry[] {
    return outputs.flatMap((output) => {
      if (output.case !== "event" || output.value.context?.rejection !== undefined) return [];
      const event = output.value;
      const occurredAt = event.context?.timestamp;
      if (occurredAt === undefined)
        throw new Error("Agent emitted Event requires its original timestamp.");
      return [
        create(AgentHistoryEntrySchema, {
          whenOccurred: occurredAt,
          item: { case: "domainEvent", value: event },
        }),
      ];
    });
  },

  /**
   * Binds one declared result using its generated Event or Command role.
   *
   * @param repository Registered Entity repository for this operation.
   * @param runtime Bounded Context storage and publication services.
   * @param routing Registered generated handler routing metadata.
   * @param source Original accepted source signal.
   * @param entityId Typed recipient Entity identifier.
   * @param version Entity version associated with the signal.
   * @param signal Original domain signal or execution cancellation signal.
   * @returns Typed outgoing signal with its original envelope.
   */
  bindOutput(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    routing: RepositoryRouting,
    source: AgentSource,
    entityId: unknown,
    version: Version,
    signal: unknown,
  ): AgentOutput {
    const typeName = EntityInvocation.messageTypeName(signal);
    const eventSchema = routing.producedEventSchemas.find((entry) => entry.typeName === typeName);
    if (eventSchema !== undefined)
      return this.bindEventOutput(
        repository,
        runtime,
        source,
        entityId,
        version,
        signal,
        eventSchema,
      );
    const schema = routing.producedCommandSchemas.find((entry) => entry.typeName === typeName);
    if (schema === undefined) throw new Error(`Agent cannot emit undeclared signal "${typeName}".`);
    return this.bindCommandOutput(runtime, source, signal, schema);
  },

  /**
   * Creates the original domain Event envelope and producer context.
   *
   * @param repository Registered Entity repository for this operation.
   * @param runtime Bounded Context storage and publication services.
   * @param source Original accepted source signal.
   * @param entityId Typed recipient Entity identifier.
   * @param version Entity version associated with the signal.
   * @param signal Original domain signal or execution cancellation signal.
   * @param schema Generated message descriptor for the signal.
   * @returns Typed original Event envelope for one normal EventBus handoff.
   */
  bindEventOutput(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    source: AgentSource,
    entityId: unknown,
    version: Version,
    signal: unknown,
    schema: MessageSchema,
  ): AgentOutput {
    const metadata =
      source.case === "command"
        ? runtime.signalMetadata.eventFromCommand(source.value, { version: version.number })
        : runtime.signalMetadata.eventFromEvent(source.value, { version: version.number });
    const event = create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, signal as never),
      context: RepositorySignals.eventContextWithProducer(
        metadata.context,
        repository,
        entityId,
        version,
      ),
    });
    return { case: "event", value: event };
  },

  /**
   * Creates the original Command envelope from its accepted origin.
   *
   * @param runtime Bounded Context storage and publication services.
   * @param source Original accepted source signal.
   * @param signal Original domain signal or execution cancellation signal.
   * @param schema Generated message descriptor for the signal.
   * @returns Typed original Command envelope for durable delivery.
   */
  bindCommandOutput(
    runtime: RepositoryRuntime,
    source: AgentSource,
    signal: unknown,
    schema: MessageSchema,
  ): AgentOutput {
    const metadata =
      source.case === "command"
        ? runtime.signalMetadata.commandFromCommand(source.value)
        : runtime.signalMetadata.commandFromEvent(source.value);
    const command = create(CommandSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, signal as never),
      context: metadata.context,
    });
    return { case: "command", value: command };
  },
};

/**
 * Waits only for a current in-process handler invocation.
 */
const AgentLiveHandler = {
  /**
   * Awaits an application handler within its live deadline and current session.
   *
   * @typeParam Value Handler result.
   * @param work Already-started generated handler invocation.
   * @param signal Cancellation when live authority ends.
   * @param deadlineEpochMs Live invocation deadline.
   * @returns Handler result only while its session and deadline remain valid.
   */
  async awaitHandler<Value>(
    work: Promise<Value>,
    signal: AbortSignal,
    deadlineEpochMs: number | undefined,
  ): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => undefined;
    const cutoff = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(new Error("Agent handler session ended."));
      };
      const tick = () => {
        if (deadlineEpochMs === undefined) return;
        const remaining = deadlineEpochMs - Time.currentTimeMillis();
        if (remaining <= 0) reject(new Error("Agent handler deadline expired."));
        else timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else tick();
    });
    try {
      const result = await Promise.race([work, cutoff]);
      if (
        signal.aborted ||
        (deadlineEpochMs !== undefined && Time.currentTimeMillis() >= deadlineEpochMs)
      )
        throw new Error("Agent handler deadline or session ended.");
      return result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  },
};

/**
 * Outcome of live Agent execution: produced messages or a rejection output.
 */
type AgentLiveResult =
  | { readonly case: "produced"; readonly values: readonly unknown[] }
  | { readonly case: "rejected"; readonly output: AgentOutput };

/**
 * Applies repository bounds only when they narrow the configured AI registry policy.
 *
 * @param ai Application AI registry.
 * @param policy Agent repository model policy.
 * @returns Effective configured invocation bounds.
 */
const agentInvocationLimits = (ai: AiRegistry, policy: RepositoryAiOptions): AiInvocationLimits => {
  const global = registryOptions(ai).invocationLimits ?? {};
  const local = policy.invocationLimits ?? {};
  const limits: Partial<Record<keyof AiInvocationLimits, number>> = {};
  const keys = [
    "operations",
    "modelRequests",
    "toolCalls",
    "recordedReads",
    "deadlineMs",
    "totalInputBytes",
    "totalOutputBytes",
  ] as const;
  for (const key of keys) {
    const first = global[key];
    const second = local[key];
    const value =
      first === undefined ? second : second === undefined ? first : Math.min(first, second);
    if (value !== undefined) limits[key] = value;
  }
  return limits;
};

/**
 * Runs one ordinarily admitted Agent signal.
 */
class AgentLiveRunner {
  #deadlineEpochMs: number | undefined;

  #deadlineSampled = false;

  /**
   * Binds one original signal, resolved handlers, and the current repository runtime.
   *
   * @param entityId Typed Entity identifier.
   * @param handlers Registered generated handlers.
   * @param invocation Captured live Agent invocation.
   * @param repository Repository configured for this Entity.
   * @param runtime Current bounded-context runtime.
   * @param signal Signal or cancellation signal for this operation.
   * @param tenantId Captured tenant identifier.
   */
  constructor(
    private readonly repository: RepositoryView,
    private readonly runtime: RepositoryRuntime,
    private readonly tenantId: TenantId | undefined,
    private readonly entityId: unknown,
    private readonly invocation: AgentLiveInvocation,
    private readonly handlers: readonly RegisteredHandlerMetadata[],
    private readonly signal: AbortSignal,
  ) {}

  /**
   * Starts the serialized turn by loading current state and committed model preferences.
   *
   * @returns Completion after admitted Agent work finishes.
   */
  async run(): Promise<void> {
    if (this.signal.aborted) return;
    await this.runtime.onAdmit(this.tenantId);
    await RepositoryStorage.track(this.repository, () => this.runTracked());
  }

  /**
   * Loads one Agent and selects its configured model deployments within the storage scope.
   *
   * @returns Completion after the tracked Agent turn finishes.
   */
  private async runTracked(): Promise<void> {
    const { loaded, attributes: expected } = await RepositoryReception.required(() => this.load());
    if (this.signal.aborted) return;
    const { ai, preferences, audit, selected } = await RepositoryReception.required(async () => {
      const ai = this.runtime.ai;
      if (ai === undefined) throw new Error("Live Agent execution requires an AI registry.");
      const preferences =
        expected?.modelPreferences.map((entry) => clone(ModelPreferenceSchema, entry)) ?? [];
      const audit = this.audit(loaded);
      const selected = await this.select(preferences);
      return { ai, preferences, audit, selected };
    });
    await this.runSelected(loaded, expected, preferences, audit, selected, ai);
  }

  /**
   * Executes the handler and saves its result with the selected deployments.
   *
   * @param loaded Restored Agent and current data.
   * @param expected Previously saved Agent attributes.
   * @param preferences Previously saved model preferences.
   * @param audit Provider audit for this turn.
   * @param selected Selected deployments for this turn.
   * @param ai Effective AI registry.
   * @returns Completion after the Agent handler and save finish.
   */
  private async runSelected(
    loaded: LoadedRepositoryEntity,
    expected: ActiveAgentRecord | undefined,
    preferences: ModelPreference[],
    audit: AgentLiveAudit<unknown>,
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    ai: AiRegistry,
  ): Promise<void> {
    const policy = repositoryAccess.agentConfiguration(this.repository).ai;
    if (policy === undefined) throw new Error("Agent AI policy is missing.");
    const budget = new AgentLiveBudget(agentInvocationLimits(ai, policy));
    const commands = this.createCommands(loaded, expected, selected);
    await RepositoryReception.required(() => this.dispatchStart(loaded));
    try {
      let produced: AgentLiveResult;
      try {
        produced = await this.produce(loaded, selected, preferences, audit, budget, commands);
      } catch (error) {
        if (error instanceof AgentLiveFault && error.reason === "MODEL_USE_DENIED")
          await RepositoryReception.required(() => this.recordModelDenial(audit, error));
        throw error;
      }
      this.signal.throwIfAborted();
      await this.complete(loaded, expected, preferences, produced, commands);
    } finally {
      commands.close();
    }
  }

  /**
   * Captures loaded Agent identity, Version, and selected deployments for one turn.
   *
   * @param loaded Coordinated current Entity image.
   * @param expected Persisted attributes, when present.
   * @param selected Authorized model deployments.
   * @returns Handler-bound model Command construction.
   */
  private createCommands(
    loaded: LoadedRepositoryEntity,
    expected: ActiveAgentRecord | undefined,
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
  ): ModelCommandSession {
    return new ModelCommandSession({
      models: repositoryAccess.agentConfiguration(this.repository).ai?.models ?? [],
      selected,
      agent: expected?.agent ?? AgentAttributes.id(loaded.storageInput, this.entityId),
      replyContext: this.runtime.context.name,
      ...(this.tenantId === undefined ? {} : { tenant: this.tenantId }),
      ...(loaded.current?.version === undefined ? {} : { version: loaded.current.version }),
      pending: expected?.pendingModelCalls ?? [],
    });
  }

  /**
   * Restores an Agent from one coordinated current-state and attributes provider read.
   *
   * @returns Restored Agent and the complete previously saved attributes image.
   */
  private async load(): Promise<{
    readonly loaded: LoadedRepositoryEntity;
    readonly attributes: ActiveAgentRecord | undefined;
  }> {
    const { storageInput, storage, current, attributes } = await this.openCurrent();
    const stored = current && EntityRecords.unpack(this.repository.stateSchema, current);
    const entity = RepositoryEntities.instantiate(this.repository, this.entityId, stored, false);
    RepositoryHistoryInternals.bindEntityHistory(
      this.repository,
      entity,
      storage,
      this.entityId,
      this.repository.stateSchema,
      storageInput.context.tenantId,
    );
    RepositoryEntities.bindAgentHistory(
      this.repository,
      entity,
      this.entityId,
      storageInput,
      storage.agentHistory,
    );
    return {
      loaded: {
        entity,
        current,
        commits: storage.commits,
        events: storage.events,
        ...(storage.agentHistory === undefined ? {} : { agentHistory: storage.agentHistory }),
        storageInput,
      },
      attributes,
    };
  }

  /**
   * Admits the read and loads one coordinated state and attributes image.
   *
   * @returns Bound storage handles and their combined current image.
   */
  private async openCurrent() {
    const storageInput = RepositoryStorage.entityStorageInput(
      this.repository,
      RepositoryTenants.storageContextForTenant(this.runtime.context, this.tenantId),
    );
    const storage = RepositoryStorage.openRepositoryEntityStorage(
      this.repository,
      this.runtime.storageFactory,
      storageInput,
    );
    const { current, attributes } = await RepositoryReception.required(() =>
      storage.commits.readAgentCurrent(this.entityId),
    );
    return { storageInput, storage, current, attributes };
  }

  /**
   * Writes a definite model-use denial with its original source.
   *
   * @param audit Retained history audit for this invocation.
   * @param denial Model-use denial raised while running the handler.
   * @returns Completion after the interrupted invocation is recorded in Agent history.
   */
  private async recordModelDenial(
    audit: AgentLiveAudit<unknown>,
    denial: AgentLiveFault,
  ): Promise<void> {
    const agent = create(MessageIdSchema, {
      id: this.invocation.recipientId,
      typeName: this.repository.stateSchema.typeName,
    });
    const fact = create(AgentInvocationTerminatedSchema, {
      agent,
      sourceSignal: AgentLiveInteractionEvents.sourceRef(this.invocation),
      reason: "MODEL_USE_DENIED",
      whenTerminated: Time.currentTime(),
    });
    await audit.saveDenial(fact, denial);
  }

  /**
   * Converts only a declared Command rejection into a normal outgoing Event.
   *
   * @param audit Retained history audit for this invocation.
   * @param budget Invocation-wide resource budget.
   * @param loaded Current Entity and retained storage for this turn.
   * @param preferences Current or staged model preferences.
   * @param selected Models or selection retained for this invocation.
   * @param commands Handler-bound model Command construction.
   * @returns The declared rejection Event, when a Command rejects.
   */
  private async produce(
    loaded: LoadedRepositoryEntity,
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    preferences: ModelPreference[],
    audit: AgentLiveAudit<unknown>,
    budget: AgentLiveBudget,
    commands: ModelCommandSession,
  ): Promise<AgentLiveResult> {
    try {
      return {
        case: "produced",
        values: await this.invoke(loaded, selected, preferences, audit, budget, commands),
      };
    } catch (error) {
      if (!RejectionThrowable.is(error) || this.invocation.source.case !== "command") throw error;
      const handler = this.handlers[0];
      if (handler === undefined) throw new Error("Agent rejection requires a Command assignee.");
      RepositorySignals.requireDeclaredRejection(handler.handler, error);
      const output = RepositorySignals.rejectionEvent(
        this.runtime,
        this.repository,
        this.invocation.source.value,
        this.entityId,
        error,
      );
      return { case: "rejected", output: { case: "event", value: output } };
    }
  }

  /**
   * Finds each enabled model from the preference image loaded at turn start.
   *
   * @param preferences Current or staged model preferences.
   * @returns The selected model image for the current Agent turn.
   */
  private async select(
    preferences: readonly ModelPreference[],
  ): Promise<ReadonlyMap<AiModelKind, AgentLiveModel>> {
    const ai = this.runtime.ai;
    const configuration = repositoryAccess.agentConfiguration(this.repository).ai;
    if (ai === undefined || configuration === undefined)
      throw new Error("Live Agent execution requires registered model policy.");
    const scope = AgentModelSelection.scopeLive(
      this.invocation,
      this.repository.stateSchema,
      this.runtime.signalMetadata,
      this.tenantId,
    );
    const selected = new Map<AiModelKind, AgentLiveModel>();
    for (const kind of ["generation", "decision"] as const) {
      if (!configuration.models.some((model) => model.definition.kind === kind)) continue;
      const value = await AgentModelSelection.selectOptionalLiveKind(
        ai,
        configuration,
        scope,
        preferences,
        this.signal,
        this.deadline(ai),
        kind,
        this.invocation.source.value.message,
      );
      if (value !== undefined) selected.set(value.kind, value);
    }
    return selected;
  }

  /**
   * Captures the configured live invocation deadline.
   *
   * @param ai Configured AI capability.
   * @returns The sampled live invocation deadline, when configured.
   */
  private deadline(ai: AiRegistry): number | undefined {
    if (this.#deadlineSampled) return this.#deadlineEpochMs;
    this.#deadlineSampled = true;
    const policy = repositoryAccess.agentConfiguration(this.repository).ai;
    if (policy === undefined) throw new Error("Agent AI policy is missing.");
    const duration = agentInvocationLimits(ai, policy).deadlineMs;
    this.#deadlineEpochMs =
      duration === undefined ? undefined : Time.currentTimeMillis() + duration;
    return this.#deadlineEpochMs;
  }

  /**
   * Binds one original System audit writer to retained Agent history.
   *
   * @param loaded Current Entity and retained storage for this turn.
   * @returns The history writer bound to this Agent and source.
   */
  private audit(loaded: LoadedRepositoryEntity): AgentLiveAudit<unknown> {
    const history = loaded.agentHistory;
    if (history === undefined) throw new Error("Live Agent execution requires history storage.");
    return new AgentLiveAudit(
      this.invocation,
      this.repository.stateSchema,
      this.entityId,
      history,
      this.runtime.signalMetadata,
      this.runtime.registerSystemEventSchema,
      this.runtime.publishAgentSystemEvent,
      (event, error) => {
        this.runtime.publisher.reportFailure("system-event", event, error);
      },
    );
  }

  /**
   * Writes the genuine dispatch System row before publishing its original Event.
   *
   * @param loaded Current Entity and retained storage for this turn.
   * @returns Completion after the original dispatch System Event is saved.
   */
  private async dispatchStart(loaded: LoadedRepositoryEntity): Promise<void> {
    const source = this.invocation.source;
    const event =
      source.case === "command"
        ? HandlerDispatchPublisher.commandEvent(
            this.runtime,
            this.repository,
            source.value,
            this.entityId,
          )
        : HandlerDispatchPublisher.reactorEvent(
            this.runtime,
            this.repository,
            source.value,
            this.entityId,
          );
    const occurredAt = event.context?.timestamp;
    if (occurredAt === undefined || loaded.agentHistory === undefined)
      throw new Error("Agent dispatch audit requires timestamp and history.");
    await loaded.agentHistory.appendAll(this.entityId, [
      create(AgentHistoryEntrySchema, {
        whenOccurred: occurredAt,
        item: { case: "systemEvent", value: event },
      }),
    ]);
    if (source.case === "command") HandlerDispatchPublisher.publishCommand(this.runtime, event);
    else HandlerDispatchPublisher.publishReactor(this.runtime, event);
  }

  /**
   * Executes current generated handlers inside the Entity's local transaction.
   *
   * @param audit Retained history audit for this invocation.
   * @param budget Invocation-wide resource budget.
   * @param loaded Current Entity and retained storage for this turn.
   * @param preferences Current or staged model preferences.
   * @param selected Models or selection retained for this invocation.
   * @param commands Handler-bound model Command construction.
   * @returns The typed model result with its operation identifier.
   */
  private async invoke(
    loaded: LoadedRepositoryEntity,
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    preferences: ModelPreference[],
    audit: AgentLiveAudit<unknown>,
    budget: AgentLiveBudget,
    commands: ModelCommandSession,
  ): Promise<readonly unknown[]> {
    transactionalEntityAccess.start(loaded.entity);
    try {
      const produced: unknown[] = [];
      for (const handler of this.handlers)
        produced.push(
          ...(await this.invokeHandler(
            loaded,
            handler,
            selected,
            preferences,
            audit,
            budget,
            commands,
          )),
        );
      const commit = await commitFenced(loaded.entity, (current) =>
        transactionalEntityAccess.commit(current),
      );
      if (commit.status === "rejected")
        throw EntityInvocation.rejectedTransition(commit.validation.error);
      return produced;
    } catch (error) {
      transactionalEntityAccess.rollback(loaded.entity);
      throw error;
    }
  }

  /**
   * Executes one handler with live AI and read facades scoped to its returned work.
   *
   * @param audit Retained history audit for this invocation.
   * @param budget Invocation-wide resource budget.
   * @param handler Selected generated handler.
   * @param loaded Current Entity and retained storage for this turn.
   * @param preferences Current or staged model preferences.
   * @param selected Models or selection retained for this invocation.
   * @param commands Handler-bound model Command construction.
   * @returns The declared handler result scoped to live capabilities.
   */
  private async invokeHandler(
    loaded: LoadedRepositoryEntity,
    handler: RegisteredHandlerMetadata,
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    preferences: ModelPreference[],
    audit: AgentLiveAudit<unknown>,
    budget: AgentLiveBudget,
    commands: ModelCommandSession,
  ): Promise<readonly unknown[]> {
    const { facade, actor, deadline } = this.handlerFacade(selected, preferences, audit, budget);
    const historyScope = repositoryAccess.agentHistoryScope(
      loaded.storageInput.context,
      loaded.storageInput,
      this.entityId,
    );
    const reads = new AgentLiveReadRuntime(historyScope, budget);
    const release = this.bind(loaded.entity, facade, reads, actor, commands);
    try {
      const output = await AgentLiveHandler.awaitHandler(
        this.callHandler(loaded.entity, handler),
        this.signal,
        deadline,
      );
      reads.finish();
      facade.finish();
      return output;
    } finally {
      facade.close();
      release();
    }
  }

  /**
   * Creates live AI and actor capabilities to one generated handler.
   *
   * @param audit Retained history audit for this invocation.
   * @param budget Invocation-wide resource budget.
   * @param preferences Current or staged model preferences.
   * @param selected Models or selection retained for this invocation.
   * @returns The handler facade with live AI and actor capabilities.
   */
  private handlerFacade(
    selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    preferences: ModelPreference[],
    audit: AgentLiveAudit<unknown>,
    budget: AgentLiveBudget,
  ) {
    const ai = this.runtime.ai;
    const policy = repositoryAccess.agentConfiguration(this.repository).ai;
    if (ai === undefined || policy === undefined) throw new Error("Agent AI policy is missing.");
    const scope = AgentModelSelection.scopeLive(
      this.invocation,
      this.repository.stateSchema,
      this.runtime.signalMetadata,
      this.tenantId,
    );
    const facade = new AgentLiveAiRuntime(
      ai,
      policy,
      scope,
      selected,
      budget,
      this.signal,
      this.deadline(ai),
      (kind, model) => {
        this.stage(preferences, kind, model);
      },
      audit,
    );
    return { facade, actor: scope.actor, deadline: this.deadline(ai) };
  }

  /**
   * Prepares a per-kind selection without changing the observed preference image.
   *
   * @param kind Declared model or operation kind.
   * @param model Selected AI model for this invocation.
   * @param preferences Current or staged model preferences.
   */
  private stage(
    preferences: ModelPreference[],
    kind: AiModelKind,
    model: ModelRef | undefined,
  ): void {
    const index = preferences.findIndex((entry) => entry.kind === kind);
    if (index >= 0) preferences.splice(index, 1);
    if (model !== undefined)
      preferences.push(
        create(ModelPreferenceSchema, { kind, selection: { case: "model", value: model } }),
      );
  }

  /**
   * Binds current protected history, query, and AI capabilities to one handler.
   *
   * @param actor Captured signal actor context.
   * @param entity Current Entity instance.
   * @param facade Handler-facing operation facade.
   * @param reads Retained Agent history reader.
   * @param commands Handler-bound model Command construction.
   * @returns The handler bound to current protected history and AI capabilities.
   */
  private bind(
    entity: object,
    facade: AgentLiveAiRuntime,
    reads: AgentLiveReadRuntime,
    actor: ActorContext,
    commands: ModelCommandSession,
  ): () => void {
    const history = AgentHistoryReads.withReadInterceptor(
      entity,
      (scope, request, live, maxBytes, present) =>
        reads.history(scope, request, live, maxBytes, present),
    );
    let query: (() => void) | undefined;
    try {
      query = ProcessManagerQueries.bind(
        entity,
        this.runtime,
        actor,
        this.tenantId,
        (schema, request, live) => reads.query(schema, request, live),
      );
      const ai = AgentAiBindings.bind(entity, facade);
      const modelCommands = ModelCommandBindings.bind(entity, commands);
      return () => {
        modelCommands();
        ai();
        query?.();
        history();
      };
    } catch (error) {
      query?.();
      history();
      throw error;
    }
  }

  /**
   * Invokes and validates one declared generated Command or Event handler.
   *
   * @param entity Current Entity instance.
   * @param handler Selected generated handler.
   * @returns The validated generated handler result.
   */
  private async callHandler(
    entity: object,
    handler: RegisteredHandlerMetadata,
  ): Promise<readonly unknown[]> {
    const source = this.invocation.source;
    const kind = source.case;
    const message = EntityInvocation.unpackRequired(
      EntityInvocation.requireSignalMessage(source.value.message, kind),
      handler.handler.schema,
      kind,
    );
    const context =
      kind === "command"
        ? EntityInvocation.commandHandlerContext(source.value)
        : EntityInvocation.eventHandlerContext(source.value);
    const produced = await EntityInvocation.invokeEntityMethod(
      entity,
      handler.handler.methodName,
      message,
      handler.handler.parameterCount,
      context,
    );
    const outputs =
      produced === undefined
        ? []
        : Array.isArray(produced)
          ? Array.from(produced as readonly unknown[])
          : [produced];
    RepositoryHandlers.requireDeclaredOutputs(handler.handler, outputs);
    return outputs;
  }

  /**
   * Commits the observed state/preferences image and its final audit atomically.
   *
   * @param expected Expected persisted value or version.
   * @param loaded Current Entity and retained storage for this turn.
   * @param preferences Current or staged model preferences.
   * @param produced Declared outgoing signals.
   * @param commands Handler-bound model Command construction.
   * @returns Completion after the conditional state, preferences, and final audit commit.
   */
  private async complete(
    loaded: LoadedRepositoryEntity,
    expected: ActiveAgentRecord | undefined,
    preferences: readonly ModelPreference[],
    produced: AgentLiveResult,
    commands: ModelCommandSession,
  ): Promise<void> {
    const { outputs, preferenceEvents } = await RepositoryReception.required(() =>
      this.completeRequired(loaded, expected, preferences, produced, commands),
    );
    for (const event of preferenceEvents) {
      try {
        await this.runtime.publishAgentSystemEvent(event);
      } catch (error) {
        this.runtime.publisher.reportFailure("system-event", event, error);
      }
    }
    this.publish(outputs);
  }

  /**
   * Prepares and saves mandatory Agent state, attributes, and audit history.
   *
   * @param loaded Current Agent image.
   * @param expected Previously saved attributes.
   * @param preferences Selected model preferences.
   * @param produced Handler output.
   * @param commands Model Commands constructed during the turn.
   * @returns Committed outputs and optional preference System Events.
   */
  private async completeRequired(
    loaded: LoadedRepositoryEntity,
    expected: ActiveAgentRecord | undefined,
    preferences: readonly ModelPreference[],
    produced: AgentLiveResult,
    commands: ModelCommandSession,
  ) {
    const outputs = this.bindOutputs(loaded, produced);
    const requested = this.preparedRequests(outputs, commands);
    const priorPreferences = expected?.modelPreferences ?? [];
    const nextPreferences = produced.case === "rejected" ? priorPreferences : preferences;
    await this.authorizePreferences(priorPreferences, nextPreferences);
    const preferenceEvents = this.preferenceEvents(priorPreferences, nextPreferences);
    const { history, pending } = this.finalAudit(
      expected,
      produced,
      commands,
      outputs,
      requested,
      preferenceEvents,
    );
    await this.commit(loaded, expected, nextPreferences, pending, history);
    return { outputs, preferenceEvents };
  }

  /**
   * Builds final audit rows and pending calls from the accepted Agent outputs.
   *
   * @param expected Current Agent attributes.
   * @param produced Handler result.
   * @param commands Commands prepared during the turn.
   * @param outputs Bound output signals.
   * @param requested Prepared model calls.
   * @param preferenceEvents Model preference System Events.
   * @returns History rows and pending calls.
   */
  private finalAudit(
    expected: ActiveAgentRecord | undefined,
    produced: AgentLiveResult,
    commands: ModelCommandSession,
    outputs: ReturnType<AgentLiveRunner["bindOutputs"]>,
    requested: ReturnType<AgentLiveRunner["preparedRequests"]>,
    preferenceEvents: readonly Event[],
  ) {
    const rejected = produced.case === "rejected";
    const abandoned = rejected ? { ids: [], history: [] } : this.abandonedCalls(expected, commands);
    const handled = rejected ? undefined : this.handledOutcome();
    const history = [
      ...AgentLiveOutputs.emittedHistory(outputs),
      ...preferenceEvents.map((event) => this.systemEntry(event)),
      ...requested.history,
      ...abandoned.history,
      ...(handled === undefined ? [] : [handled.history]),
    ];
    const removed = new Set([...abandoned.ids, ...(handled === undefined ? [] : [handled.callId])]);
    const pending = [
      ...(expected?.pendingModelCalls ?? []).filter((call) => !removed.has(call.id?.value ?? "")),
      ...requested.calls,
    ];
    return { history, pending };
  }

  /**
   * Captures each returned CallModel with its prepared Command and triggering signal.
   *
   * @param outputs Prepared handler outputs.
   * @param commands Commands constructed during this turn.
   * @returns New pending calls and immutable request history.
   */
  private preparedRequests(outputs: readonly AgentOutput[], commands: ModelCommandSession) {
    const calls: ModelCall[] = [];
    const history: AgentHistoryEntry[] = [];
    for (const output of outputs) {
      if (output.case !== "command" || output.value.message === undefined) continue;
      const payload = AnyPacker.tryUnpack(output.value.message, CallModelSchema);
      if (payload === undefined) continue;
      const call = commands.returned(payload);
      const whenOccurred = call.whenRequested;
      if (whenOccurred === undefined) throw new Error("Model Command request time is absent.");
      calls.push(call);
      history.push(
        create(AgentHistoryEntrySchema, {
          whenOccurred,
          item: {
            case: "modelRequest",
            value: create(ModelRequestRecordSchema, {
              request: output.value,
              source: this.invocation.source,
            }),
          },
        }),
      );
    }
    return { calls, history };
  }

  /**
   * Records explicit abandonment and removes those calls from pending attributes.
   *
   * @param expected Attributes observed at handler entry.
   * @param commands Handler-bound model Command operations.
   * @returns Abandoned call IDs and corresponding immutable history.
   */
  private abandonedCalls(expected: ActiveAgentRecord | undefined, commands: ModelCommandSession) {
    const ids = commands.abandoned();
    const history = ids.map((id) => {
      const call = expected?.pendingModelCalls.find((candidate) => candidate.id?.value === id);
      if (call?.id === undefined || call.conversation === undefined)
        throw new Error("Abandoned model call was not pending at handler entry.");
      const whenOccurred = Time.currentTime();
      return create(AgentHistoryEntrySchema, {
        whenOccurred,
        item: {
          case: "abandonment",
          value: create(AbandonmentSchema, {
            id: randomUUID(),
            call: call.id,
            conversation: call.conversation,
            whenAbandoned: whenOccurred,
            source: this.invocation.source,
          }),
        },
      });
    });
    return { ids, history };
  }

  /**
   * Prepares a handled model outcome to save with the successful Agent commit.
   *
   * @returns Handled call identity and history, when this is a model outcome.
   */
  private handledOutcome() {
    const source = this.invocation.source;
    if (source.case !== "event" || source.value.message === undefined) return undefined;
    const replied = AnyPacker.tryUnpack(source.value.message, ModelCallSucceededSchema);
    const failed = AnyPacker.tryUnpack(source.value.message, ModelCallFailedSchema);
    const call = replied?.call ?? failed?.call;
    if (call?.id === undefined || call.conversation === undefined) return undefined;
    const whenOccurred = Time.currentTime();
    return {
      callId: call.id.value,
      history: create(AgentHistoryEntrySchema, {
        whenOccurred,
        item: {
          case: "handledOutcome",
          value: create(HandledOutcomeSchema, {
            id: randomUUID(),
            call: call.id,
            conversation: call.conversation,
            outcome: source.value,
            whenHandled: whenOccurred,
          }),
        },
      }),
    };
  }

  /**
   * Binds declared Agent outputs to their original signal and saved version.
   *
   * @param loaded Current Agent image.
   * @param produced Handler result.
   * @returns Routed output envelopes.
   */
  private bindOutputs(loaded: LoadedRepositoryEntity, produced: AgentLiveResult) {
    const version = RepositoryEntities.repositoryVersion(loaded.entity);
    const routing = repositoryRoutings.get(this.repository);
    if (routing === undefined) throw new Error("Live Agent output requires registered routing.");
    return produced.case === "rejected"
      ? [produced.output]
      : produced.values.map((item) =>
          AgentLiveOutputs.bindOutput(
            this.repository,
            this.runtime,
            routing,
            this.invocation.source,
            this.entityId,
            version,
            item,
          ),
        );
  }

  /**
   * Applies final conditional state and preference mutation under the observed Version.
   *
   * @param expected Expected persisted value or version.
   * @param history Retained history entries or history port.
   * @param loaded Current Entity and retained storage for this turn.
   * @param preferences Current or staged model preferences.
   * @param pending Calls remaining pending after this transition.
   * @returns The atomic conditional commit result for the observed version.
   */
  private async commit(
    loaded: LoadedRepositoryEntity,
    expected: ActiveAgentRecord | undefined,
    preferences: readonly ModelPreference[],
    pending: readonly ModelCall[],
    history: readonly AgentHistoryEntry[],
  ): Promise<void> {
    let prepared: EntityRecord | undefined;
    try {
      prepared = RepositoryEntities.repositoryChanged(loaded.entity)
        ? EntityRecords.pack(
            this.repository.stateSchema,
            this.entityId,
            RepositoryEntities.repositoryState(loaded.entity) as Message,
            RepositoryEntities.repositoryVersion(loaded.entity),
            RepositoryEntities.repositoryLifecycle(loaded.entity),
            this.repository.idField,
          )
        : undefined;
      if (prepared !== undefined) await loaded.commits.commit(this.entityCommit(loaded, prepared));
      if (prepared !== undefined) RepositoryHistoryInternals.committed(loaded, prepared, []);
      const attributes = AgentAttributes.record(
        expected?.agent ?? AgentAttributes.id(loaded.storageInput, this.entityId),
        preferences,
        pending,
      );
      if (expected === undefined || !equals(ActiveAgentRecordSchema, expected, attributes))
        await loaded.commits.writeAgentAttributes(this.entityId, attributes);
      if (history.length > 0) await loaded.commits.appendAgentHistory(this.entityId, history);
    } catch (error) {
      RepositoryHistoryInternals.uncertain(loaded.entity);
      throw receptionObservation.recordPostHandlerFailure(error);
    }
    if (prepared !== undefined) this.publishAgentChange(loaded, prepared);
  }

  /**
   * Creates current state and its enabled history only for a changed Entity.
   *
   * @param loaded Current Entity and retained storage for this turn.
   * @param prepared Prepared Entity mutation and outputs.
   * @returns The changed Entity image and enabled history for the commit.
   */
  private entityCommit(loaded: LoadedRepositoryEntity, prepared: EntityRecord) {
    return {
      context: loaded.storageInput.context,
      entity: loaded.storageInput,
      entityId: this.entityId,
      next: prepared,
      ...(loaded.storageInput.stateHistory ? { states: [prepared] } : {}),
    };
  }

  /**
   * Publishes the saved Agent state and lifecycle through the common System Event path.
   *
   * @param loaded Agent and prior stored record.
   * @param prepared Prepared record saved by the commit.
   */
  private publishAgentChange(loaded: LoadedRepositoryEntity, prepared: EntityRecord): void {
    try {
      this.publishSavedAgentChange(loaded, prepared);
    } catch (error) {
      this.runtime.publisher.reportFailure("system-event", undefined, error);
    }
  }

  /**
   * Builds state and lifecycle System Events from the Agent's completed state write.
   *
   * @param loaded Agent and prior stored record.
   * @param prepared Prepared record saved by the commit.
   */
  private publishSavedAgentChange(loaded: LoadedRepositoryEntity, prepared: EntityRecord): void {
    const oldState =
      loaded.current === undefined
        ? undefined
        : EntityRecords.unpack(this.repository.stateSchema, loaded.current).state;
    const oldLifecycle =
      loaded.current === undefined
        ? undefined
        : {
            archived: loaded.current.lifecycleFlags?.archived ?? false,
            deleted: loaded.current.lifecycleFlags?.deleted ?? false,
          };
    const nextState = RepositoryEntities.repositoryState(loaded.entity) as Message;
    const nextLifecycle = RepositoryEntities.repositoryLifecycle(loaded.entity);
    const version = RepositoryEntities.repositoryVersion(loaded.entity);
    const source = this.invocation.source;
    const change = [
      this.entityId,
      oldState,
      oldLifecycle,
      nextState,
      nextLifecycle,
      version,
      loaded.current,
      prepared,
    ] as const;
    if (source.case === "command")
      EntityStateChangePublisher.command(this.runtime, this.repository, source.value, ...change);
    else EntityStateChangePublisher.event(this.runtime, this.repository, source.value, ...change);
  }

  /**
   * Checks authorization of effective changed selections before final persistence.
   *
   * @param after Proposed value after the transition.
   * @param before Persisted value before the transition.
   * @returns Completion after changed model selections pass authorization.
   */
  private async authorizePreferences(
    before: readonly ModelPreference[],
    after: readonly ModelPreference[],
  ): Promise<void> {
    const ai = this.runtime.ai;
    const policy = repositoryAccess.agentConfiguration(this.repository).ai;
    if (ai === undefined || policy?.authorizeSelection === undefined) return;
    const scope = AgentModelSelection.scopeLive(
      this.invocation,
      this.repository.stateSchema,
      this.runtime.signalMetadata,
      this.tenantId,
    );
    for (const kind of [AiModelKind.GENERATION, AiModelKind.DECISION]) {
      const previous = this.preference(before, kind);
      const selected = this.preference(after, kind);
      if (previous === undefined && selected === undefined) continue;
      if (
        previous !== undefined &&
        selected !== undefined &&
        equals(ModelRefSchema, previous, selected)
      )
        continue;
      await AgentModelSelection.authorizeSelection(
        ai,
        policy,
        scope,
        selected,
        this.signal,
        this.deadline(ai),
      );
    }
  }

  /**
   * Returns the explicit model reference for one kind, or inherited absence.
   *
   * @param kind Declared model or operation kind.
   * @param values Typed values being committed.
   * @returns The explicit model reference for the kind, or inherited absence.
   */
  private preference(values: readonly ModelPreference[], kind: AiModelKind): ModelRef | undefined {
    const selected = values.find((entry) => entry.kind === kind);
    return selected?.selection.case === "model" ? selected.selection.value : undefined;
  }

  /**
   * Creates original selection System Events for changed committed preferences.
   *
   * @param after Proposed value after the transition.
   * @param before Persisted value before the transition.
   * @returns The original selection System Events for changed preferences.
   */
  private preferenceEvents(
    before: readonly ModelPreference[],
    after: readonly ModelPreference[],
  ): readonly Event[] {
    const scope = AgentModelSelection.scopeLive(
      this.invocation,
      this.repository.stateSchema,
      this.runtime.signalMetadata,
      this.tenantId,
    );
    return [AiModelKind.GENERATION, AiModelKind.DECISION].flatMap((kind) => {
      const previous = this.preference(before, kind);
      const selected = this.preference(after, kind);
      if (previous === undefined && selected === undefined) return [];
      if (
        previous !== undefined &&
        selected !== undefined &&
        equals(ModelRefSchema, previous, selected)
      )
        return [];
      return [this.selectionEvent(scope, kind, previous, selected)];
    });
  }

  /**
   * Creates one original committed model-selection System Event.
   *
   * @param kind Declared model or operation kind.
   * @param previous Persisted value before the update.
   * @param scope Captured invocation or tenant scope.
   * @param selected Models or selection retained for this invocation.
   * @returns The original committed model-selection System Event.
   */
  private selectionEvent(
    scope: AiScope,
    kind: AiModelKind,
    previous: ModelRef | undefined,
    selected: ModelRef | undefined,
  ): Event {
    const payload = create(SelectionChangedSchema, {
      agent: scope.agent,
      sourceSignal: scope.source,
      kind,
      ...(previous === undefined ? {} : { previousModel: previous }),
      ...(selected === undefined ? {} : { selectedModel: selected }),
      whenChanged: Time.currentTime(),
    });
    this.runtime.registerSystemEventSchema(SelectionChangedSchema);
    return AgentLiveInteractionEvents.envelope(
      this.invocation,
      this.runtime.signalMetadata,
      this.invocation.recipientId,
      SelectionChangedSchema,
      payload,
    );
  }

  /**
   * Wraps one committed original System Event in indexed history.
   *
   * @param event Original typed Event envelope.
   * @returns The indexed history entry for the original System Event.
   */
  private systemEntry(event: Event): AgentHistoryEntry {
    const occurredAt = event.context?.timestamp;
    if (occurredAt === undefined) throw new Error("Agent System Event requires Time.");
    return create(AgentHistoryEntrySchema, {
      whenOccurred: occurredAt,
      item: { case: "systemEvent", value: event },
    });
  }

  /**
   * Posts committed Commands unchanged and emits committed Events.
   *
   * @param outputs Signals returned by the Agent handler.
   */
  private publish(outputs: readonly AgentOutput[]): void {
    for (const output of outputs) {
      if (output.case === "command") void this.runtime.publisher.publishCommand(output.value);
      else if (output.value.context?.rejection !== undefined)
        void this.runtime.publisher.publishRejectionEvent(output.value);
      else void this.runtime.publisher.publishEvent(output.value);
    }
  }
}

/**
 * A model Command admitted by the Command Bus with its exact registered definition.
 */
interface AdmittedModelCommand {
  readonly command: Command;
  readonly repository: RepositoryView;
  readonly policy: RepositoryAiOptions;
  readonly definition: AiModel<MessageSchema, MessageSchema>;
  readonly input: Message;
  readonly entityId: unknown;
  readonly tenantId: TenantId | undefined;
}

/**
 * Rejects a transported model Command that differs from its saved request.
 */
class ModelRequestCorrelationError extends TypeError {}

/**
 * Executes framework model Commands through the ordinary asynchronous assignee runtime.
 */
export class AgentModelCommandHandler extends AsyncCommandHandler {
  readonly #admitted = new WeakMap<Command, AdmittedModelCommand>();

  /**
   * Captures the immutable Bounded Context registry and Agent repositories.
   *
   * @param repositories Agent repositories configured for this Bounded Context.
   * @param ai Effective immutable AI registry.
   * @param contextName Name used to verify the reply destination.
   */
  constructor(
    private readonly repositories: readonly RepositoryView[],
    private readonly ai: AiRegistry,
    private readonly contextName: string,
  ) {
    super();
  }

  /**
   * Binds a transported model Command during normal Command Bus admission.
   *
   * @param command Validated Command envelope from the Command Bus.
   */
  admit(command: Command): void {
    if (AnyPacker.typeName(command.message) !== CallModelSchema.typeName) return;
    const request = AnyPacker.tryUnpack(command.message, CallModelSchema);
    const call = request?.call;
    if (request === undefined || call?.id === undefined || call.agent?.entityId === undefined)
      throw new TypeError("Model Command requires complete call and Agent identity.");
    if (call.replyContext?.value !== this.contextName)
      throw new TypeError("Model Command reply Bounded Context differs from admission.");
    const tenantId = this.trustedTenant(command, call);
    const { repository, entityId, policy } = this.target(call, tenantId);
    const { definition, input } = this.definition(request, policy);
    this.#admitted.set(command, {
      command: clone(CommandSchema, command),
      repository,
      policy,
      definition,
      input,
      entityId,
      tenantId,
    });
  }

  /**
   * Checks the transported tenant against Command actor metadata.
   *
   * @param command Validated original Command envelope.
   * @param call Transported model call metadata.
   * @returns Trusted tenant, when configured.
   */
  private trustedTenant(command: Command, call: ModelCall): TenantId | undefined {
    const tenantId = RepositoryTenants.readCommandTenant(command);
    if (
      (tenantId === undefined) !== (call.tenant === undefined) ||
      (tenantId !== undefined &&
        call.tenant !== undefined &&
        !equals(TenantIdSchema, tenantId, call.tenant))
    )
      throw new TypeError("Model Command tenant differs from trusted Command actor metadata.");
    return tenantId;
  }

  /**
   * Resolves the exact registered Agent state and typed ID.
   *
   * @param call Transported model call metadata.
   * @param tenantId Trusted Command tenant, when configured.
   * @returns Registered Agent repository, ID, and model policy.
   */
  private target(call: ModelCall, tenantId: TenantId | undefined) {
    const packedId = call.agent?.entityId;
    if (packedId === undefined) throw new TypeError("Model Command Agent ID is absent.");
    const repository = this.repositories.find(
      (candidate) =>
        candidate.stateSchema.typeName === AnyPacker.typeNameFrom(call.agent?.stateTypeName),
    );
    if (repository === undefined)
      throw new TypeError("Model Command Agent state type is not registered here.");
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Model Command Agent repository is inactive.");
    const storageInput = RepositoryStorage.entityStorageInput(
      repository,
      RepositoryTenants.storageContextForTenant(runtime.context, tenantId),
    );
    const entityId = storageInput.id.unpack(packedId);
    if (entityId === undefined || !PackedIdentity.equal(storageInput.id.pack(entityId), packedId))
      throw new TypeError("Model Command Agent identifier does not match its typed repository.");
    const policy = repositoryAccess.agentConfiguration(repository).ai;
    if (policy === undefined) throw new TypeError("Model Command Agent has no AI policy.");
    return { repository, entityId, policy };
  }

  /**
   * Resolves the exact registered definition and validates its typed input.
   *
   * @param request Admitted model Command payload.
   * @param policy Registered Agent model policy.
   * @returns Registered model definition and decoded input.
   */
  private definition(request: CallModel, policy: RepositoryAiOptions) {
    const call = request.call;
    const capability = call?.capability?.value;
    const revision = call?.capabilityRevision?.value;
    const definition = policy.models.find(
      (model) => model.definition.name === capability && model.definition.version === revision,
    );
    if (definition === undefined || request.input === undefined || request.model === undefined)
      throw new TypeError("Model Command definition or typed input is not registered.");
    const input = AnyPacker.tryUnpack(request.input, definition.definition.input);
    if (input === undefined)
      throw new TypeError("Model Command input type differs from its registered definition.");
    Validate.check(definition.definition.input, input);
    selectDeployment(this.ai, {
      kind: definition.definition.kind,
      models: policy.models,
      instancePreference: request.model,
      ...(policy.allowedModels?.[definition.definition.kind] === undefined
        ? {}
        : { allowedModels: policy.allowedModels[definition.definition.kind] }),
    });
    return { definition, input };
  }

  /**
   * Executes one admitted model operation and produces a typed outcome or declared rejection.
   *
   * @param request Admitted CallModel payload.
   * @returns A validated model reply for ordinary Event publication.
   */
  async callModel(request: CallModel): Promise<MessageShape<typeof ModelCallSucceededSchema>> {
    const admitted = this.takeAdmitted();
    const call = this.requiredCall(request);
    const model = request.model;
    if (model === undefined) throw new TypeError("Admitted Model Command has no deployment.");
    const whenStarted = Time.currentTime();
    const limits = agentInvocationLimits(this.ai, admitted.policy);
    const deadlineEpochMs =
      limits.deadlineMs === undefined ? undefined : Time.currentTimeMillis() + limits.deadlineMs;
    let execution: AgentLiveAiRuntime | undefined;
    try {
      execution = await this.createExecution(admitted, model, call, limits, deadlineEpochMs);
      return await this.runExecution(execution, admitted, call, whenStarted);
    } catch (error) {
      if (AgentHistoryWriteErrors.is(error) || execution?.historyWriteFailed(error)) throw error;
      if (error instanceof ModelRequestCorrelationError || RejectionThrowable.is(error))
        throw error;
      throw RejectionThrowable.create(ModelCallFailedSchema, {
        call,
        reason:
          execution?.failureCode() ??
          (error instanceof AgentLiveFault ? error.reason : "UNAVAILABLE"),
        outcomeUnknown: execution?.outcomeUnknown() ?? false,
        whenStarted,
        whenFailed: Time.currentTime(),
      });
    } finally {
      execution?.close();
    }
  }

  /**
   * Validates the fields used after normal Command admission.
   *
   * @param request Admitted CallModel payload.
   * @returns Complete model call metadata.
   */
  private requiredCall(request: CallModel): ModelCall {
    const call = request.call;
    if (
      call?.id === undefined ||
      call.agent?.entityId === undefined ||
      call.conversation === undefined ||
      request.model === undefined
    )
      throw new TypeError("Admitted Model Command is incomplete.");
    return call;
  }

  /**
   * Captures only the Command admitted for the current asynchronous invocation.
   *
   * @returns Captured Command, definition, and Agent destination.
   */
  private takeAdmitted(): AdmittedModelCommand {
    const command = activeAsyncCommand();
    const admitted = command === undefined ? undefined : this.#admitted.get(command);
    if (admitted === undefined || command === undefined)
      throw new Error("Model Command was not bound during ordinary admission.");
    this.#admitted.delete(command);
    return admitted;
  }

  /**
   * Prepares a fresh AI runtime without retaining an Agent instance or shard session.
   *
   * @param admitted Bound Command and Agent repository.
   * @param model Pinned deployment reference from the Command.
   * @param call Trusted transported call metadata.
   * @param limits Effective configured bounds.
   * @param deadlineEpochMs Captured deadline, when configured.
   * @returns A runtime with its own audit and budget.
   */
  private async createExecution(
    admitted: AdmittedModelCommand,
    model: ModelRef,
    call: ModelCall,
    limits: AiInvocationLimits,
    deadlineEpochMs: number | undefined,
  ): Promise<AgentLiveAiRuntime> {
    const { source, metadata, scope } = await this.executionScope(admitted, call);
    const signal = new AbortController().signal;
    const kind = admitted.definition.definition.kind;
    const selected: AgentLiveModel = {
      kind: AgentModelSelection.kind(kind),
      model,
    };
    const audit = this.executionAudit(admitted, source, metadata);
    return new AgentLiveAiRuntime(
      this.ai,
      admitted.policy,
      scope,
      new Map([[selected.kind, selected]]),
      new AgentLiveBudget(limits),
      signal,
      deadlineEpochMs,
      () => undefined,
      audit,
    );
  }

  /**
   * Captures the original request signal, Agent, actor, and tenant for authorization.
   *
   * @param admitted Bound Command and Agent repository.
   * @param call Transported call metadata.
   * @returns Original invocation, metadata service, and authorization scope.
   */
  private async executionScope(admitted: AdmittedModelCommand, call: ModelCall) {
    const packedId = call.agent?.entityId;
    if (packedId === undefined) throw new TypeError("Model Command Agent ID is absent.");
    const source: AgentLiveInvocation = {
      source: await this.originalSource(admitted, call),
      recipientId: packedId,
      stateType: admitted.repository.stateSchema.typeName,
    };
    const metadata = new SignalMetadata();
    const scope = AgentModelSelection.scopeLive(
      source,
      admitted.repository.stateSchema,
      metadata,
      admitted.tenantId,
    );
    return { source, metadata, scope };
  }

  /**
   * Reads the saved request's exact triggering signal for model and tool policy.
   *
   * @param admitted Command and repository admitted by the Command Bus.
   * @param call Trusted model call identity.
   * @returns Original Agent signal from the saved prepared request.
   */
  private async originalSource(
    admitted: AdmittedModelCommand,
    call: ModelCall,
  ): Promise<AgentLiveInvocation["source"]> {
    const runtime = repositoryRuntimes.get(admitted.repository);
    if (runtime === undefined) throw new Error("Model Command Agent repository is inactive.");
    const input = RepositoryStorage.entityStorageInput(
      admitted.repository,
      RepositoryTenants.storageContextForTenant(runtime.context, admitted.tenantId),
    );
    const history = RepositoryStorage.openRepositoryAgentHistory(
      admitted.repository,
      runtime.storageFactory,
      input,
    );
    const entry = await history.readModelRequest(admitted.entityId, call.id?.value ?? "");
    if (entry === undefined)
      throw new ModelRequestCorrelationError("Saved model request history is missing.");
    if (entry.item.case !== "modelRequest")
      throw new ModelRequestCorrelationError(
        "Model request history returned a different category.",
      );
    const record = entry.item.value;
    if (
      !this.matchesSavedRequest(admitted.command, record.request, call) ||
      record.source.case === undefined
    )
      throw new ModelRequestCorrelationError(
        "Admitted model Command differs from its saved request.",
      );
    return record.source.case === "command"
      ? { case: "command", value: clone(CommandSchema, record.source.value) }
      : { case: "event", value: clone(EventSchema, record.source.value) };
  }

  /**
   * Compares a submitted Command with its saved prepared envelope.
   *
   * @param submittedCommand Admitted complete Command envelope.
   * @param request Saved prepared Command envelope.
   * @param call Trusted call identity from admission.
   * @returns Whether the original Command and call identity match.
   */
  private matchesSavedRequest(
    submittedCommand: Command,
    request: Command | undefined,
    call: ModelCall,
  ): boolean {
    const prepared = request?.message && AnyPacker.tryUnpack(request.message, CallModelSchema);
    return (
      request !== undefined &&
      prepared !== undefined &&
      prepared.call?.id?.value === call.id?.value &&
      equals(CommandSchema, submittedCommand, request)
    );
  }

  /**
   * Opens indexed Agent history for the detached operation's audit.
   *
   * @param admitted Bound Agent destination.
   * @param source Complete original Command invocation.
   * @param metadata Signal ID and causal metadata service.
   * @returns Independent audit writer for this operation.
   */
  private executionAudit(
    admitted: AdmittedModelCommand,
    source: AgentLiveInvocation,
    metadata: SignalMetadata,
  ): AgentLiveAudit<unknown> {
    const runtime = repositoryRuntimes.get(admitted.repository);
    if (runtime === undefined) throw new Error("Model Command Agent repository is inactive.");
    const input = RepositoryStorage.entityStorageInput(
      admitted.repository,
      RepositoryTenants.storageContextForTenant(runtime.context, admitted.tenantId),
    );
    return new AgentLiveAudit(
      source,
      admitted.repository.stateSchema,
      admitted.entityId,
      RepositoryStorage.openRepositoryAgentHistory(
        admitted.repository,
        runtime.storageFactory,
        input,
      ),
      metadata,
      runtime.registerSystemEventSchema,
      runtime.publishAgentSystemEvent,
      (event, error) => {
        runtime.publisher.reportFailure("system-event", event, error);
      },
    );
  }

  /**
   * Executes the transported operation ID and maps its validated outcome to a reply.
   *
   * @param execution Fresh operation runtime.
   * @param admitted Bound model definition and input.
   * @param call Original call metadata.
   * @param whenStarted Time execution began.
   * @returns Typed model reply or declared rejection.
   */
  private async runExecution(
    execution: AgentLiveAiRuntime,
    admitted: AdmittedModelCommand,
    call: ModelCall,
    whenStarted: Timestamp,
  ): Promise<MessageShape<typeof ModelCallSucceededSchema>> {
    if (call.id === undefined || call.conversation === undefined)
      throw new TypeError("Model Command call identity is absent.");
    const result = await execution.executeAdmitted(
      admitted.definition,
      {
        call: call.id.value,
        conversation: call.conversation,
        input: admitted.input,
      },
      call.id,
    );
    if (!result.ok)
      throw RejectionThrowable.create(ModelCallFailedSchema, {
        call,
        reason: result.failure.code,
        outcomeUnknown: execution.outcomeUnknown(),
        whenStarted,
        whenFailed: Time.currentTime(),
      });
    return create(ModelCallSucceededSchema, {
      call: clone(ModelCallSchema, call),
      output: AnyPacker.pack(admitted.definition.definition.output, result.value),
      whenStarted,
      whenCompleted: Time.currentTime(),
    });
  }
}

/**
 * Creates the framework model Command receptor with a normal rejection contract.
 *
 * @returns Generated-metadata compatible built-in receiver declaration.
 */
export const agentModelCommandHandlers = (): GeneratedStandaloneHandlerGroup => ({
  receiverKind: "standalone",
  receiverType: AgentModelCommandHandler,
  handlers: [
    {
      kind: "command-assignment",
      methodName: "callModel",
      input: { schema: CallModelSchema, origin: "domestic" },
      outcomes: { returned: [ModelCallSucceededSchema], thrown: [ModelCallFailedSchema] },
      parameterCount: 1,
    },
  ],
});

/**
 * Executes one Process Manager Command against its loaded Entity state.
 */
class ProcessManagerCommandExecution {
  readonly #repository: CommandRoutingRepository;

  readonly #routing: RepositoryRouting;

  readonly #runtime: RepositoryRuntime;

  readonly #command: Command;

  readonly #support: ProcessManagerExecutionSupport;

  /**
   * Captures Process Manager routing, runtime, and source Command.
   *
   * @param repository Process Manager repository receiving the Command.
   * @param routing Registered Command routes and schemas.
   * @param runtime Built Bounded Context services.
   * @param command Source Command to execute.
   */
  constructor(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    command: Command,
  ) {
    this.#repository = repository;
    this.#routing = routing;
    this.#runtime = runtime;
    this.#command = command;
    this.#support = new ProcessManagerExecutionSupport(repository, runtime);
  }

  /**
   * Invokes the registered Command handler and commits its results.
   *
   * @param deliveredRoute Accepted route from durable inbox delivery, when present.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async run(deliveredRoute?: RepositoryCommandRoute): Promise<void> {
    RepositorySignals.requireCommandId(this.#command);
    const intake = await this.#readIntake(deliveredRoute);
    if (intake === undefined) return undefined;

    const tenantOptions = RepositoryTenants.commandStandOptions(
      this.#runtime.context,
      this.#command,
    );
    const loaded = await RepositoryReception.required(() =>
      this.#support.load(intake.route.entityId, tenantOptions),
    );
    await this.#publishDispatch(loaded, intake.route.entityId);
    let produced: readonly unknown[];
    try {
      produced = await this.#invoke(
        loaded.entity,
        intake.assignee,
        intake.message,
        tenantOptions.tenantId,
      );
    } catch (error) {
      if (!RejectionThrowable.is(error)) throw error;
      RepositorySignals.requireDeclaredRejection(intake.assignee.handler, error);
      await RepositorySignals.postRejectionEvent(
        this.#runtime,
        this.#repository,
        this.#command,
        intake.route.entityId,
        error,
      );
      return undefined;
    }
    await this.#commitAndPublish(loaded, tenantOptions, intake, produced);
  }

  /**
   * Persists required Agent dispatch history before the handler runs.
   * Process Manager diagnostic publication remains best effort.
   *
   * @param loaded Entity with mandatory Agent history when applicable.
   * @param entityId Target Process Manager or Agent identifier.
   * @returns Completion after the Agent audit append and publication.
   */
  async #publishDispatch(loaded: LoadedRepositoryEntity, entityId: unknown): Promise<void> {
    if (this.#repository.entityFamily !== "agent") {
      HandlerDispatchPublisher.command(this.#runtime, this.#repository, this.#command, entityId);
      return;
    }
    const history = loaded.agentHistory;
    if (history === undefined) throw new Error("Agent history storage is required.");
    const event = HandlerDispatchPublisher.commandEvent(
      this.#runtime,
      this.#repository,
      this.#command,
      entityId,
    );
    const whenOccurred = event.context?.timestamp;
    if (whenOccurred === undefined)
      throw new Error("Agent System Event requires its original timestamp.");
    await RepositoryReception.required(() =>
      history.append(
        entityId,
        create(AgentHistoryEntrySchema, {
          whenOccurred,
          item: { case: "systemEvent", value: event },
        }),
      ),
    );
    HandlerDispatchPublisher.publishCommand(this.#runtime, event);
  }

  /**
   * Decodes a registered Command and finds its assignee.
   *
   * @param deliveredRoute Accepted inbox route, when present.
   * @returns Decoded Command, route, and assignee, or `undefined`.
   */
  async #readIntake(deliveredRoute?: RepositoryCommandRoute): Promise<
    | {
        readonly assignee: RepositoryCommandAssignee;
        readonly message: unknown;
        readonly route: RepositoryCommandRoute;
      }
    | undefined
  > {
    const commandMessage = EntityInvocation.requireSignalMessage(this.#command.message, "command");
    const commandSchema = RepositoryRoutes.schemaForTypeName(
      this.#routing.commandSchemas,
      AnyPacker.typeName(commandMessage),
      "command",
    );
    const message = EntityInvocation.unpackRequired(commandMessage, commandSchema, "command");
    const route = deliveredRoute ?? (await this.#repository.routeCommand(this.#command));
    const assignee = this.#routing.commandReadiness?.findCommandAssignee(route.messageFullTypeName);
    return assignee === undefined ? undefined : Object.freeze({ assignee, message, route });
  }

  /**
   * Commits Process Manager changes and publishes produced Events and Commands.
   *
   * @param loaded Process Manager and commit storage.
   * @param tenantOptions Stand tenant selection.
   * @param intake Assignee and target route.
   * @param producedSignals Validated handler results.
   * @returns Completion after produced-signal handoff attempts.
   */
  async #commitAndPublish(
    loaded: Awaited<ReturnType<ProcessManagerExecutionSupport["load"]>>,
    tenantOptions: ReturnType<typeof RepositoryTenants.commandStandOptions>,
    intake: {
      readonly assignee: RepositoryCommandAssignee;
      readonly route: RepositoryCommandRoute;
    },
    producedSignals: readonly unknown[],
  ): Promise<void> {
    const commands = this.#commandOutputs(intake.assignee, producedSignals);
    const events = this.#eventOutputs(
      intake.assignee,
      producedSignals,
      intake.route.entityId,
      RepositoryEntities.priorVersion(loaded.current),
    );
    const committed = await this.#support.commit(loaded, tenantOptions, events, events);
    this.#publishChangedState(
      loaded,
      intake.route.entityId,
      committed === true ? undefined : committed,
    );
    await withoutDeliveryCommitFence(async () => {
      await this.#postEvents(events);
      await this.#postCommands(commands, this.#command);
    });
  }

  /**
   * Binds substitution results as Commands and requires nonempty output.
   *
   * @param assignee Invoked Command handler declaration.
   * @param produced Validated handler results.
   * @returns Bound Commands, or an empty list for assignment handlers.
   */
  #commandOutputs(
    assignee: RepositoryCommandAssignee,
    produced: readonly unknown[],
  ): readonly Command[] {
    if (assignee.handler.kind !== "command-substitution") return Object.freeze([]);
    const commands = this.#bindProducedCommands(produced);
    if (commands.length === 0) {
      throw new Error(
        "Repository Process Manager command substitutions must return at least one command.",
      );
    }
    return commands;
  }

  /**
   * Binds assignment results as Events.
   *
   * @param assignee Invoked Command handler declaration.
   * @param produced Validated handler results.
   * @param entityId Target Process Manager identifier.
   * @param version Process Manager Version before this dispatch.
   * @returns Bound Events, or an empty list for substitution handlers.
   */
  #eventOutputs(
    assignee: RepositoryCommandAssignee,
    produced: readonly unknown[],
    entityId: unknown,
    version: Version,
  ): readonly Event[] {
    return assignee.handler.kind === "command-assignment"
      ? this.#bindProducedEvents(produced, entityId, version)
      : Object.freeze([]);
  }

  /**
   * Publishes a state-change System Event when the Process Manager changed.
   *
   * @param loaded Process Manager before and after handling.
   * @param entityId Target Process Manager identifier.
   * @param record Prepared record when state changed.
   */
  #publishChangedState(
    loaded: Awaited<ReturnType<ProcessManagerExecutionSupport["load"]>>,
    entityId: unknown,
    record?: EntityRecord,
  ): void {
    if (RepositoryEntities.repositoryChanged(loaded.entity)) {
      EntityStateChangePublisher.command(
        this.#runtime,
        this.#repository,
        this.#command,
        entityId,
        loaded.current === undefined
          ? undefined
          : EntityRecords.unpack(this.#repository.stateSchema, loaded.current).state,
        loaded.current === undefined
          ? undefined
          : {
              archived: loaded.current.lifecycleFlags?.archived ?? false,
              deleted: loaded.current.lifecycleFlags?.deleted ?? false,
            },
        RepositoryEntities.repositoryState(loaded.entity) as Message,
        RepositoryEntities.repositoryLifecycle(loaded.entity),
        RepositoryEntities.repositoryVersion(loaded.entity),
        loaded.current,
        record,
      );
    }
  }

  /**
   * Binds query access for one Command handler invocation.
   *
   * @param entity Entity instance.
   * @param assignee Registered Command handler.
   * @param message Decoded Command message.
   * @param tenantId Tenant for query reads, when present.
   * @returns Validated handler signals.
   */
  async #invoke(
    entity: object,
    assignee: RepositoryCommandAssignee,
    message: unknown,
    tenantId: TenantId | undefined,
  ): Promise<readonly unknown[]> {
    const releaseQuery = ProcessManagerQueries.bind(
      entity,
      this.#runtime,
      this.#command.context?.actorContext,
      tenantId,
    );
    try {
      return await this.#invokeCommandHandler(entity, assignee, message);
    } finally {
      releaseQuery();
    }
  }

  /**
   * Invokes a Command handler and checks delivery before the Entity transaction commits.
   *
   * @param entity Entity instance to mutate.
   * @param assignee Registered Command handler.
   * @param message Decoded Command message.
   * @returns Validated handler signals after commit.
   */
  async #invokeCommandHandler(
    entity: object,
    assignee: RepositoryCommandAssignee,
    message: unknown,
  ): Promise<readonly unknown[]> {
    transactionalEntityAccess.start(entity);
    try {
      const produced = await EntityInvocation.invokeEntityMethod(
        entity,
        assignee.handler.methodName,
        message,
        assignee.handler.parameterCount,
        EntityInvocation.commandHandlerContext(this.#command),
      );
      const signals = this.#support.normalizeProducedSignals(produced);
      if (signals.length === 0)
        throw receptionObservation.recordPostHandlerFailure(
          new Error("Repository command handlers must return a signal."),
        );
      RepositoryHandlers.requireDeclaredOutputs(assignee.handler, signals);
      const commit = await commitFenced(entity, (current) =>
        transactionalEntityAccess.commit(
          current,
          assignee.handler.kind === "command-assignment" && signals.length > 0,
        ),
      );
      if (commit.status === "rejected")
        throw EntityInvocation.rejectedTransition(commit.validation.error);
      return signals;
    } catch (error) {
      transactionalEntityAccess.rollback(entity);
      throw error;
    }
  }

  /**
   * Binds assignment results as Entity Events.
   *
   * @param produced Domain Event messages from the handler.
   * @param entityId Target Entity identifier.
   * @param version Entity Version before this dispatch.
   * @returns Frozen Event envelope list.
   */
  #bindProducedEvents(
    produced: readonly unknown[],
    entityId: unknown,
    version: Version,
  ): readonly Event[] {
    return Object.freeze(
      produced.map((signal) => this.#bindProducedEvent(signal, entityId, version)),
    );
  }

  /**
   * Packs one declared Event with source and producer context.
   *
   * @param signal Domain Event message to pack.
   * @param entityId Target Entity identifier.
   * @param version Entity Version before this dispatch.
   * @returns Bound Event envelope.
   */
  #bindProducedEvent(signal: unknown, entityId: unknown, version: Version): Event {
    const typeName = EntityInvocation.messageTypeName(signal);
    const schema = this.#routing.producedEventSchemas.find(
      (candidate) => candidate.typeName === typeName,
    );

    if (schema === undefined) {
      throw new Error(`Repository Entity handler cannot pack Event message "${typeName}".`);
    }

    const metadata = this.#runtime.signalMetadata.eventFromCommand(this.#command, {
      version: version.number,
    });

    return create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, signal as never),
      context: RepositorySignals.eventContextWithProducer(
        metadata.context,
        this.#repository,
        entityId,
        version,
      ),
    });
  }

  /**
   * Packs declared substitution results as Commands from the source Command.
   *
   * @param produced Domain Command messages from the handler.
   * @returns Frozen Command envelope list.
   */
  #bindProducedCommands(produced: readonly unknown[]): readonly Command[] {
    return Object.freeze(
      produced.map((signal) => {
        const typeName = EntityInvocation.messageTypeName(signal);
        const schema = this.#routing.producedCommandSchemas.find(
          (candidate) => candidate.typeName === typeName,
        );
        if (schema === undefined) {
          throw new Error(`Repository Entity handler cannot pack Command message "${typeName}".`);
        }
        const metadata = this.#runtime.signalMetadata.commandFromCommand(this.#command);
        return create(CommandSchema, {
          id: metadata.id,
          message: RepositorySignals.packProduced(schema, signal as never),
          context: metadata.context,
        });
      }),
    );
  }

  /**
   * Publishes each produced Command in handler order.
   *
   * @param commands Bound Commands to publish.
   * @param source Source Command retained for the caller contract.
   * @returns Completion after all Commands are published.
   */
  async #postCommands(commands: readonly Command[], source: Command): Promise<void> {
    void source;
    for (const command of commands) {
      await this.#runtime.publisher.publishCommand(command);
    }
  }

  /**
   * Publishes the Process Manager Command's produced Events after its commit.
   *
   * @param events Bound Events to publish.
   * @returns Completion after each Event handoff attempt.
   */
  async #postEvents(events: readonly Event[]): Promise<void> {
    await Promise.all(
      events.map((event) => {
        return this.#runtime.publisher.publishEvent(event);
      }),
    );
  }
}

/**
 * Runs Process Manager or Agent Event handlers and persists their results.
 */
class ProcessManagerEventExecution {
  readonly #repository: EventRoutingRepository;

  readonly #routing: RepositoryRouting;

  readonly #runtime: RepositoryRuntime;

  readonly #event: Event;

  readonly #support: ProcessManagerExecutionSupport;

  /**
   * Captures Entity routing, runtime, and source Event.
   *
   * @param repository Entity repository receiving the Event.
   * @param routing Registered Event routes and schemas.
   * @param runtime Built context services.
   * @param event Source Event to execute.
   */
  constructor(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    event: Event,
  ) {
    this.#repository = repository;
    this.#routing = routing;
    this.#runtime = runtime;
    this.#event = event;
    this.#support = new ProcessManagerExecutionSupport(repository, runtime);
  }

  /**
   * Delivers a routed Event to the durable Entity inbox.
   *
   * @param acceptedRoute Route accepted before dispatch.
   * @returns Completion after inbox handoff.
   */
  async run(acceptedRoute: RepositoryEventRoute): Promise<void> {
    const intake = this.#readIntake(acceptedRoute);

    if (intake.reactors.length === 0 && intake.commanders.length === 0) {
      RepositoryRoutes.reportUnmatchedModelOutcome(
        this.#repository,
        this.#runtime,
        intake.route,
        this.#event,
      );
      return;
    }

    this.#validateSourceEventIdForFollowUps(intake);

    if (intake.route.entityIds.length === 1) {
      await InboxHandoff.handoffEntityEvent(
        this.#repository,
        this.#runtime,
        this.#event,
        intake.route.entityIds[0],
      );
      return;
    }

    await InboxHandoff.handoffEntityEvents(
      this.#repository,
      this.#runtime,
      this.#event,
      intake.route.entityIds,
    );
  }

  /**
   * Delivers a routed Event for one target under the duplicate-dispatch guard.
   *
   * @param entityId Target Entity identifier.
   * @param acceptedRoute Route accepted before deliver.
   * @returns Completion after guarded target execution.
   */
  async runTarget(entityId: unknown, acceptedRoute: RepositoryEventRoute): Promise<void> {
    const intake = this.#readIntake(acceptedRoute);

    if (intake.reactors.length === 0 && intake.commanders.length === 0) {
      return;
    }

    this.#validateSourceEventIdForFollowUps(intake);
    await this.#executeEntity(entityId, intake);
  }

  /**
   * Decodes the Event and selects matching reactors and Command producers.
   *
   * @param acceptedRoute Route accepted before execution.
   * @returns Decoded message, route, reactors, and Command producers.
   */
  #readIntake(acceptedRoute: RepositoryEventRoute): {
    readonly message: unknown;
    readonly route: RepositoryEventRoute;
    readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
    readonly commanders: readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];
  } {
    const eventMessage = EntityInvocation.requireSignalMessage(this.#event.message, "event");
    const eventSchema = RepositoryRoutes.schemaForTypeName(
      this.#routing.eventSchemas,
      AnyPacker.typeName(eventMessage),
      "event",
    );
    const message = EntityInvocation.unpackRequired(eventMessage, eventSchema, "event");
    const route = acceptedRoute;
    const reactors = this.#routing.eventReactors(route.messageFullTypeName, message);
    const commanders = this.#routing.commandReactions(route.messageFullTypeName, message);

    return Object.freeze({
      message,
      route,
      reactors: Object.freeze([...reactors]),
      commanders,
    });
  }

  /**
   * Invokes handlers, commits state, and publishes resulting Events and Commands.
   *
   * @param entityId Target Entity identifier.
   * @param intake Decoded Event and matching handlers.
   * @returns Completion after accepted results are registered for publication.
   */
  async #executeEntity(
    entityId: unknown,
    intake: {
      readonly message: unknown;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
      readonly commanders: readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];
    },
  ): Promise<void> {
    const tenantOptions = RepositoryTenants.standTenantOptions(this.#runtime.context, this.#event);
    const loaded = await RepositoryReception.required(() =>
      this.#support.load(entityId, tenantOptions),
    );
    if (!this.#acceptsLoadedEntity(loaded.entity)) return;
    const produced = await this.#invokeHandlers(
      entityId,
      loaded.entity,
      intake,
      tenantOptions.tenantId,
    );

    const events = this.#bindProducedEvents(
      produced.events,
      entityId,
      RepositoryEntities.priorVersion(loaded.current),
    );
    const commands = this.#bindProducedCommands(produced.commands);
    const committed = await this.#support.commit(loaded, tenantOptions, events, events);
    this.#publishChangedState(loaded, entityId, committed === true ? undefined : committed);
    await withoutDeliveryCommitFence(async () => {
      await this.#postEvents(events);
      await this.#postCommands(commands);
    });
  }

  /**
   * Checks the loaded Entity's imported-Event setting before invoking receptors.
   *
   * @param entity Restored Entity instance.
   * @returns Whether this Event can reach the instance.
   */
  #acceptsLoadedEntity(entity: unknown): boolean {
    return (
      this.#event.context?.external !== true ||
      !(entity instanceof Entity) ||
      entity.takesEventsOfOtherContexts()
    );
  }

  /**
   * Publishes a state-change System Event when the Entity changed.
   *
   * @param loaded Entity before and after handling.
   * @param entityId Target Entity identifier.
   * @param record Prepared record when state changed.
   */
  #publishChangedState(
    loaded: Awaited<ReturnType<ProcessManagerExecutionSupport["load"]>>,
    entityId: unknown,
    record?: EntityRecord,
  ): void {
    if (!RepositoryEntities.repositoryChanged(loaded.entity)) return;
    EntityStateChangePublisher.event(
      this.#runtime,
      this.#repository,
      this.#event,
      entityId,
      loaded.current === undefined
        ? undefined
        : EntityRecords.unpack(this.#repository.stateSchema, loaded.current).state,
      loaded.current === undefined
        ? undefined
        : {
            archived: loaded.current.lifecycleFlags?.archived ?? false,
            deleted: loaded.current.lifecycleFlags?.deleted ?? false,
          },
      RepositoryEntities.repositoryState(loaded.entity) as Message,
      RepositoryEntities.repositoryLifecycle(loaded.entity),
      RepositoryEntities.repositoryVersion(loaded.entity),
      loaded.current,
      record,
    );
  }

  /**
   * Validates source Event metadata when handlers can produce follow-ups.
   *
   * @param intake Matching reactors and Command producers.
   */
  #validateSourceEventIdForFollowUps(intake: {
    readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
    readonly commanders: readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];
  }): void {
    const emitsFollowUpEvents = intake.reactors.some(
      (reactor) => RepositoryHandlers.handlerEmittedSchemas(reactor.handler).length > 0,
    );

    if (!emitsFollowUpEvents && intake.commanders.length === 0) {
      return;
    }

    void this.#runtime.signalMetadata.originFromEvent(this.#event);
  }

  /**
   * Invokes Event handlers in one transaction with temporary query access.
   *
   * @param entityId Target Entity identifier.
   * @param entity Entity instance.
   * @param intake Decoded Event and matching handlers.
   * @param tenantId Tenant for query reads, when present.
   * @returns Validated Command and Event message lists.
   */
  async #invokeHandlers(
    entityId: unknown,
    entity: object,
    intake: {
      readonly message: unknown;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
      readonly commanders: readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];
    },
    tenantId: TenantId | undefined,
  ): Promise<{ readonly commands: readonly unknown[]; readonly events: readonly unknown[] }> {
    const eventContext = EntityInvocation.eventHandlerContext(this.#event);
    const commands: unknown[] = [];
    const events: unknown[] = [];
    const releaseQuery = ProcessManagerQueries.bind(
      entity,
      this.#runtime,
      this.#runtime.signalMetadata.originFromEvent(this.#event).actorContext,
      tenantId,
    );
    let started = false;
    try {
      transactionalEntityAccess.start(entity);
      started = true;
      await this.#invokeEventHandlers(entityId, entity, intake, eventContext, events, commands);
      await this.#commitEntity(entity, events.length > 0);
      const emitted = { commands: Object.freeze(commands), events: Object.freeze(events) };
      return Object.freeze(emitted);
    } catch (error) {
      if (started) transactionalEntityAccess.rollback(entity);
      throw error;
    } finally {
      releaseQuery();
    }
  }

  /**
   * Invokes reactors and Command producers, collecting their separate outputs.
   *
   * @param entityId Target Entity identifier.
   * @param entity Entity instance.
   * @param intake Decoded Event and matching handlers.
   * @param context Copied source Event context.
   * @param events Output list for Event messages.
   * @param commands Output list for Command messages.
   * @returns Completion after matching handlers run.
   */
  async #invokeEventHandlers(
    entityId: unknown,
    entity: object,
    intake: {
      readonly message: unknown;
      readonly reactors: readonly RegisteredHandlerMetadata<EventReactionHandlerMetadata>[];
      readonly commanders: readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[];
    },
    context: unknown,
    events: unknown[],
    commands: unknown[],
  ): Promise<void> {
    if (intake.reactors.length > 0) {
      if (this.#repository.entityFamily === "agent") {
        const diagnostic = HandlerDispatchPublisher.reactorEvent(
          this.#runtime,
          this.#repository,
          this.#event,
          entityId,
        );
        await RepositoryReception.required(() =>
          AgentHistoryReads.appendSystem(entity, diagnostic),
        );
        HandlerDispatchPublisher.publishReactor(this.#runtime, diagnostic);
      } else {
        HandlerDispatchPublisher.reactor(this.#runtime, this.#repository, this.#event, entityId);
      }
    }
    await this.#invokeHandlersInto(entity, intake.reactors, intake.message, context, events);
    await this.#invokeHandlersInto(entity, intake.commanders, intake.message, context, commands);
  }

  /**
   * Invokes each selected handler and appends its declared results.
   *
   * @param entity Entity instance.
   * @param handlers Handler registrations to invoke.
   * @param message Decoded source Event message.
   * @param context Copied source Event context.
   * @param output Result list to append to.
   * @returns Completion after all selected handlers run.
   */
  async #invokeHandlersInto(
    entity: object,
    handlers: readonly RegisteredHandlerMetadata<
      EventReactionHandlerMetadata | CommandReactionHandlerMetadata
    >[],
    message: unknown,
    context: unknown,
    output: unknown[],
  ): Promise<void> {
    for (const handler of handlers) {
      const produced = await EntityInvocation.invokeEntityMethod(
        entity,
        handler.handler.methodName,
        message,
        handler.handler.parameterCount,
        context,
      );
      const signals = this.#support.normalizeProducedSignals(produced);
      RepositoryHandlers.requireDeclaredOutputs(handler.handler, signals);
      output.push(...signals);
    }
  }

  /**
   * Checks delivery immediately before the Entity transaction commits and raises transition rejection.
   *
   * @param entity Entity instance to commit.
   * @param producedEvents Whether handlers produced Events.
   * @returns Completion after a successful commit.
   */
  async #commitEntity(entity: object, producedEvents: boolean): Promise<void> {
    const commit = await commitFenced(entity, (current) =>
      transactionalEntityAccess.commit(current, producedEvents),
    );
    if (commit.status === "rejected")
      throw EntityInvocation.rejectedTransition(commit.validation.error);
  }

  /**
   * Binds reactor results as Entity Events.
   *
   * @param produced Domain Event messages from handlers.
   * @param entityId Target Entity identifier.
   * @param version Entity Version before this dispatch.
   * @returns Frozen Event envelope list.
   */
  #bindProducedEvents(
    produced: readonly unknown[],
    entityId: unknown,
    version: Version,
  ): readonly Event[] {
    return Object.freeze(
      produced.map((signal) => this.#bindProducedEvent(signal, entityId, version)),
    );
  }

  /**
   * Packs one declared Event with source and producer context.
   *
   * @param signal Domain Event message to pack.
   * @param entityId Target Entity identifier.
   * @param version Entity Version before this dispatch.
   * @returns Bound Event envelope.
   */
  #bindProducedEvent(signal: unknown, entityId: unknown, version: Version): Event {
    const typeName = EntityInvocation.messageTypeName(signal);
    const schema = this.#routing.producedEventSchemas.find(
      (candidate) => candidate.typeName === typeName,
    );

    if (schema === undefined) {
      throw new Error(`Repository Entity handler cannot pack Event message "${typeName}".`);
    }

    const metadata = this.#runtime.signalMetadata.eventFromEvent(this.#event, {
      version: version.number,
    });

    return create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packProduced(schema, signal as never),
      context: RepositorySignals.eventContextWithProducer(
        metadata.context,
        this.#repository,
        entityId,
        version,
      ),
    });
  }

  /**
   * Packs Command reactions using metadata from the source Event.
   *
   * @param produced Domain Command messages from handlers.
   * @returns Frozen Command envelope list.
   */
  #bindProducedCommands(produced: readonly unknown[]): readonly Command[] {
    return Object.freeze(
      produced.map((signal) => {
        const typeName = EntityInvocation.messageTypeName(signal);
        const schema = this.#routing.producedCommandSchemas.find(
          (candidate) => candidate.typeName === typeName,
        );

        if (schema === undefined) {
          throw new Error(`Repository Entity handler cannot pack Command message "${typeName}".`);
        }

        const metadata = this.#runtime.signalMetadata.commandFromEvent(this.#event);

        return create(CommandSchema, {
          id: metadata.id,
          message: RepositorySignals.packProduced(schema, signal as never),
          context: metadata.context,
        });
      }),
    );
  }

  /**
   * Publishes each produced Command in handler order.
   *
   * @param commands Bound Commands to publish.
   * @returns Completion after each Command handoff attempt.
   */
  async #postCommands(commands: readonly Command[]): Promise<void> {
    for (const command of commands) {
      // spine-log-boundary: server.process_manager_command_follow_up
      await this.#runtime.publisher.publishCommand(command);
    }
  }

  /**
   * Publishes the Process Manager Event's produced Events after its commit.
   *
   * @param events Bound Events to publish.
   * @returns Completion after each Event handoff attempt.
   */
  async #postEvents(events: readonly Event[]): Promise<void> {
    await Promise.all(
      events.map((event) => {
        return this.#runtime.publisher.publishEvent(event);
      }),
    );
  }
}

/**
 * Internal structural provider seam shared by the memory, Datastore, and MySQL factories.
 */
interface EntityStorageFactory {
  /**
   * Opens current, state-history, and Event-history storage for one Entity type.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Generated Entity state message type.
   * @param input Entity storage location and schema.
   * @returns Open storage ports and a close operation.
   */
  createEntityStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): {
    readonly current: EntityRecordStorage<I>;
    readonly states: EntityStateHistoryPort<I, S>;
    readonly events: EntityEventHistoryPort<I>;

    /**
     * Closes the storage ports opened for this Entity.
     */
    close(): void;
  };
}

/**
 * Groups open Entity storage ports with their atomic commit port.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Generated Entity state message type.
 */
interface RepositoryEntityStorage<I, S extends Message> {
  readonly current: EntityRecordStorage<I>;
  readonly states: EntityStateHistoryPort<I, S>;
  readonly events: EntityEventHistoryPort<I>;
  readonly commits: EntityCommitStorage;
  readonly agentHistory?: AgentHistoryStorage<I>;
}

/**
 * Internal repository identity operations.
 */
const RepositoryIdentity = {
  /**
   * Validates constructor, family, and state metadata from repository options.
   *
   * @typeParam EntityType Concrete Entity constructor being registered.
   * @param options Repository configuration to validate.
   * @returns The validated Entity identity and descriptor metadata.
   */
  describeOptions<
    EntityType extends RepositoryEntityType & ConcreteRepositoryEntityType<EntityType>,
  >(options: RepositoryOptions<EntityType>): RepositoryDescription<EntityType> {
    const entityType = RepositoryIdentity.requireEntityType(options) as EntityType;
    const entityFamily = RepositoryIdentity.requireEntityFamily(entityType);
    const displayName = RepositoryIdentity.entityTypeName(entityType);
    const schema = RepositoryIdentity.readRepositorySchemaOption(
      options,
      displayName,
      entityFamily,
    ) as RepositoryStateSchema<EntityType>;
    const metadata = RepositoryIdentity.describeRepositoryEntityMetadata(
      displayName,
      entityFamily,
      schema,
    );
    if (getOption(schema, entity).kind !== RepositoryIdentity.protoKind(entityFamily)) {
      throw new RepositoryIdentityError(
        "ENTITY_SCHEMA_KIND_MISMATCH",
        `Repository entity type "${displayName}" does not match the supplied state schema.`,
      );
    }
    if (options.stateUpdateRouting !== undefined && entityFamily !== "projection") {
      throw new RepositoryIdentityError(
        "UNSUPPORTED_ENTITY_TYPE",
        "State-update routing is supported only by Projection repositories.",
      );
    }
    return { entityType, entityFamily, schema, metadata };
  },

  /**
   * Maps a concrete server Entity family to its generated Proto option.
   *
   * @param family Family declared by the repository.
   * @returns The expected kind in the Entity schema.
   */
  protoKind(family: EntityFamily): (typeof EntityOption_Kind)[keyof typeof EntityOption_Kind] {
    switch (family) {
      case "aggregate":
        return EntityOption_Kind.AGGREGATE;
      case "projection":
        return EntityOption_Kind.PROJECTION;
      case "process-manager":
        return EntityOption_Kind.PROCESS_MANAGER;
      case "agent":
        return EntityOption_Kind.AGENT;
    }
  },

  /**
   * Validates and returns a readable Entity class constructor in repository options.
   *
   * @param options Repository configuration to inspect.
   * @returns The supplied Entity constructor.
   */
  requireEntityType(options: unknown): RuntimeRepositoryEntityType {
    if (!RepositoryIdentity.isRepositoryOptionsObject(options)) {
      throw new RepositoryIdentityError(
        "UNSUPPORTED_ENTITY_TYPE",
        "Repository options must be a non-null object with an entity type class constructor " +
          "extending Aggregate, Projection, ProcessManager, or Agent.",
      );
    }
    const entityType = RepositoryIdentity.readEntityTypeOption(options);
    if (typeof entityType !== "function" || !RepositoryIdentity.isClassConstructor(entityType)) {
      throw new RepositoryIdentityError(
        "UNSUPPORTED_ENTITY_TYPE",
        `Repository entity type "${RepositoryIdentity.entityTypeName(entityType)}" must be a class constructor ` +
          "extending Aggregate, Projection, ProcessManager, or Agent.",
      );
    }
    return entityType;
  },

  /**
   * Validates and returns Aggregate, Projection, Process Manager, or Agent inheritance.
   *
   * @param entityType Validated class constructor.
   * @returns Aggregate, Projection, Process Manager, or Agent.
   */
  requireEntityFamily(entityType: RuntimeRepositoryEntityType): EntityFamily {
    const family = RepositoryIdentity.resolveRepositoryEntityFamily(entityType);
    if (family !== undefined) return family;
    throw new RepositoryIdentityError(
      "UNSUPPORTED_ENTITY_TYPE",
      `Repository entity type "${RepositoryIdentity.entityTypeName(entityType)}" must extend ` +
        "Aggregate, Projection, ProcessManager, or Agent.",
    );
  },

  /**
   * Creates a frozen identity snapshot from validated Entity metadata.
   *
   * @typeParam EntityType Concrete Entity constructor represented by the snapshot.
   * @param entityType Entity constructor.
   * @param entityFamily Aggregate, Projection, Process Manager, or Agent family.
   * @param metadata Descriptor-derived state metadata.
   * @returns Copy-safe repository identity snapshot.
   */
  createRepositorySnapshot<EntityType extends RepositoryEntityType>(
    entityType: EntityType,
    entityFamily: EntityFamily,
    metadata: EntityMetadata<RepositoryStateSchema<EntityType>>,
  ): RepositoryIdentitySnapshot<EntityType> {
    const metadataCopy = RepositoryIdentity.cloneEntityMetadata(metadata);

    return Object.freeze({
      entityType,
      entityFamily,
      stateSchema: metadataCopy.schema,
      metadata: metadataCopy,
      stateFullTypeName: metadataCopy.fullTypeName,
      idField: RepositoryIdentity.cloneFieldMetadata(metadataCopy.idField),
    });
  },

  /**
   * Copies a repository identity snapshot and its mutable metadata fields.
   *
   * @typeParam EntityType Concrete Entity constructor in the snapshot.
   * @param snapshot Identity snapshot to copy.
   * @returns Frozen copy of the snapshot.
   */
  cloneRepositorySnapshot<EntityType extends RepositoryEntityType>(
    snapshot: RepositoryIdentitySnapshot<EntityType>,
  ): RepositoryIdentitySnapshot<EntityType> {
    const metadata = RepositoryIdentity.cloneEntityMetadata(snapshot.metadata);

    return Object.freeze({
      entityType: snapshot.entityType,
      entityFamily: snapshot.entityFamily,
      stateSchema: metadata.schema,
      metadata,
      stateFullTypeName: metadata.fullTypeName,
      idField: RepositoryIdentity.cloneFieldMetadata(metadata.idField),
    });
  },

  /**
   * Checks that repository options are a non-null object.
   *
   * @param options Value supplied as repository options.
   * @returns Whether the value can expose option properties.
   */
  isRepositoryOptionsObject(options: unknown): options is object {
    return typeof options === "object" && options !== null;
  },

  /**
   * Reads the Entity constructor option and reports inaccessible properties.
   *
   * @param options Repository options object.
   * @returns Supplied Entity constructor value.
   */
  readEntityTypeOption(options: object): unknown {
    try {
      return (options as { readonly entityType: unknown }).entityType;
    } catch {
      throw new RepositoryIdentityError(
        "UNSUPPORTED_ENTITY_TYPE",
        "Repository options entityType must be readable and resolve to a class constructor " +
          "extending Aggregate, Projection, ProcessManager, or Agent.",
      );
    }
  },

  /**
   * Reads the state schema option and reports inaccessible properties.
   *
   * @param options Repository options object.
   * @param entityTypeDisplayName Constructor name for diagnostics.
   * @param entityFamily Resolved Entity family for diagnostics.
   * @returns Supplied state schema value.
   */
  readRepositorySchemaOption(
    options: object,
    entityTypeDisplayName: string,
    entityFamily: EntityFamily,
  ): unknown {
    try {
      return (options as { readonly schema: unknown }).schema;
    } catch {
      throw new RepositoryIdentityError(
        "ENTITY_SCHEMA_KIND_MISMATCH",
        `Repository entity type "${entityTypeDisplayName}" is a ${entityFamily}, but ` +
          "the supplied state schema could not be read.",
      );
    }
  },

  /**
   * Checks whether a value is a native class constructor.
   *
   * @param entityType Candidate Entity constructor.
   * @returns Whether the value has class syntax.
   */
  isClassConstructor(entityType: unknown): boolean {
    if (typeof entityType !== "function") {
      return false;
    }

    try {
      const source = Function.prototype.toString.call(entityType);
      return source.startsWith("class ");
    } catch {
      return false;
    }
  },

  /**
   * Resolves the runtime family of a repository Entity constructor.
   *
   * @param entityType Candidate Entity constructor.
   * @returns Its supported family, or `undefined`.
   * @internal
   */
  resolveRepositoryEntityFamily(entityType: unknown): EntityFamily | undefined {
    if (typeof entityType !== "function" || !RepositoryIdentity.isClassConstructor(entityType)) {
      return undefined;
    }
    const runtimeEntityType = entityType as RuntimeRepositoryEntityType;
    if (
      RepositoryIdentity.hasEntityFamilyInheritance(
        runtimeEntityType,
        Aggregate,
        Aggregate.prototype,
      )
    )
      return "aggregate";
    if (
      RepositoryIdentity.hasEntityFamilyInheritance(
        runtimeEntityType,
        Projection,
        Projection.prototype,
      )
    )
      return "projection";
    if (
      RepositoryIdentity.hasEntityFamilyInheritance(
        runtimeEntityType,
        ProcessManager,
        ProcessManager.prototype,
      )
    )
      return "process-manager";
    if (RepositoryIdentity.hasEntityFamilyInheritance(runtimeEntityType, Agent, Agent.prototype))
      return "agent";
    return undefined;
  },

  /**
   * Checks constructor and prototype inheritance against an Entity family.
   *
   * @param entityType Candidate constructor.
   * @param familyConstructor Entity family constructor.
   * @param familyPrototype Prototype for the same family.
   * @returns Whether both inheritance paths match.
   */
  hasEntityFamilyInheritance(
    entityType: RuntimeRepositoryEntityType,
    familyConstructor: object,
    familyPrototype: object,
  ): boolean {
    try {
      return (
        Object.prototype.isPrototypeOf.call(familyConstructor, entityType) &&
        Object.prototype.isPrototypeOf.call(familyPrototype, entityType.prototype)
      );
    } catch {
      return false;
    }
  },

  /**
   * Reads a safe diagnostic name from an Entity constructor.
   *
   * @param entityType Constructor value to describe.
   * @returns Its name, or an anonymous placeholder.
   */
  entityTypeName(entityType: unknown): string {
    if (
      (typeof entityType !== "object" && typeof entityType !== "function") ||
      entityType === null
    ) {
      return "(anonymous)";
    }

    const name = RepositoryIdentity.safeStringProperty(entityType, "name");
    return typeof name === "string" && name.length > 0 ? name : "(anonymous)";
  },

  /**
   * Reads one string property without propagating accessor errors.
   *
   * @param value Object to inspect.
   * @param propertyName Property to read.
   * @returns String value when readable, otherwise `undefined`.
   */
  safeStringProperty(value: object, propertyName: "name" | "typeName"): string | undefined {
    try {
      const property = (value as Record<typeof propertyName, unknown>)[propertyName];
      return typeof property === "string" ? property : undefined;
    } catch {
      return undefined;
    }
  },

  /**
   * Describes a generated state schema and wraps invalid metadata errors.
   *
   * @typeParam Schema Concrete generated state schema.
   * @param entityTypeDisplayName Constructor name for diagnostics.
   * @param entityFamily Resolved Entity family for diagnostics.
   * @param schema Generated state schema to inspect.
   * @returns Descriptor-derived Entity metadata.
   */
  describeRepositoryEntityMetadata<Schema extends DescriptorMessageSchema>(
    entityTypeDisplayName: string,
    entityFamily: EntityFamily,
    schema: Schema,
  ): EntityMetadata<Schema> {
    try {
      return describeEntityMetadata(schema);
    } catch {
      throw new RepositoryIdentityError(
        "ENTITY_SCHEMA_KIND_MISMATCH",
        `Repository entity type "${entityTypeDisplayName}" is a ${entityFamily}, but ` +
          "the supplied state schema does not expose supported entity metadata.",
      );
    }
  },

  /**
   * Copies descriptor-derived Entity metadata and nested field descriptions.
   *
   * @typeParam Schema Generated state schema represented by the metadata.
   * @param metadata Entity metadata to copy.
   * @returns Frozen metadata copy.
   */
  cloneEntityMetadata<Schema extends DescriptorMessageSchema>(
    metadata: EntityMetadata<Schema>,
  ): EntityMetadata<Schema> {
    const idField = RepositoryIdentity.cloneFieldMetadata(metadata.idField);
    const firstFieldRoutingHint: FirstFieldRoutingHint = Object.freeze({
      strategy: metadata.firstFieldRoutingHint.strategy,
      field: RepositoryIdentity.cloneFieldMetadata(metadata.firstFieldRoutingHint.field),
    });

    return Object.freeze({
      schema: metadata.schema,
      descriptor: metadata.descriptor,
      fullTypeName: metadata.fullTypeName,
      fileDescriptor: metadata.fileDescriptor,
      fileName: metadata.fileName,
      internal: metadata.internal,
      idField,
      firstFieldRoutingHint,
      columns: Object.freeze(
        metadata.columns.map((field) => RepositoryIdentity.cloneFieldMetadata(field)),
      ),
    });
  },

  /**
   * Copies one descriptor field description for an identity snapshot.
   *
   * @param field Descriptor field to copy.
   * @returns Frozen field description.
   */
  cloneFieldMetadata(field: DescriptorFieldMetadata): DescriptorFieldMetadata {
    return Object.freeze({
      descriptor: field.descriptor,
      name: field.name,
      localName: field.localName,
      jsonName: field.jsonName,
      number: field.number,
    });
  },
};
Object.freeze(RepositoryIdentity);

/**
 * Internal entity invocation operations.
 */
const EntityInvocation = {
  /**
   * Returns a rejected Entity transition as an exact reception failure.
   *
   * @param validationError The rejected transition detail.
   * @returns The original transition error for propagation.
   */
  rejectedTransition(
    validationError: ConstructorParameters<typeof TransitionValidationError>[0],
  ): TransitionValidationError {
    return receptionObservation.recordPostHandlerFailure(
      new TransitionValidationError(validationError),
    );
  },

  /**
   * Reads a generated message's type name or rejects malformed output.
   *
   * @param message Handler result to inspect.
   * @returns Its generated message type name.
   */
  messageTypeName(message: unknown): string {
    const typeName = (message as { readonly $typeName?: unknown }).$typeName;

    if (typeof typeName !== "string" || typeName.length === 0) {
      throw new Error("Repository aggregate execution requires a generated event message.");
    }

    return typeName;
  },

  /**
   * Invokes a registered Entity handler with its declared argument count.
   *
   * @param entity Entity instance containing the method.
   * @param methodName Registered handler method name.
   * @param message Decoded Command or Event message.
   * @param parameterCount One message parameter or message plus context.
   * @param context Handler context when declared.
   * @returns Raw handler result.
   */
  invokeEntityMethod(
    entity: object,
    methodName: string,
    message: unknown,
    parameterCount: HandlerParameterCount = 1,
    context?: unknown,
  ): unknown {
    const method = (entity as Record<string, unknown>)[methodName];

    if (typeof method !== "function") {
      throw new TypeError(`Repository entity execution requires method "${methodName}".`);
    }

    let result: unknown;
    try {
      result = Reflect.apply(method, entity, parameterCount === 2 ? [message, context] : [message]);
    } catch (error) {
      receptionObservation.recordHandlerFailure(error);
      throw error;
    }
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      return Promise.resolve(result).catch((error: unknown) => {
        receptionObservation.recordHandlerFailure(error);
        throw error;
      });
    }
    return result;
  },

  /**
   * Copies a Command context or creates an empty context when absent.
   *
   * @param command Source Command envelope.
   * @returns Context isolated from the source envelope.
   */
  commandHandlerContext(command: Command): NonNullable<Command["context"]> {
    return command.context === undefined
      ? create(CommandContextSchema)
      : clone(CommandContextSchema, command.context);
  },

  /**
   * Copies an Event context or creates an empty context when absent.
   *
   * @param event Source Event envelope.
   * @returns Context isolated from the source envelope.
   */
  eventHandlerContext(event: Event): NonNullable<Event["context"]> {
    return event.context === undefined
      ? create(EventContextSchema)
      : clone(EventContextSchema, event.context);
  },

  /**
   * Unpacks a required signal message with its registered schema.
   *
   * @param message Packed signal payload.
   * @param schema Registered generated message schema.
   * @param signalKind Signal name for failure diagnostics.
   * @returns Decoded generated message.
   */
  unpackRequired(
    message: NonNullable<Command["message"]>,
    schema: MessageSchema,
    signalKind: "command" | "event" | "state update",
  ): unknown {
    const unpacked = AnyPacker.tryUnpack(message, schema);

    if (unpacked === undefined) {
      throw new Error(`Repository ${signalKind} execution requires a readable message.`);
    }

    return unpacked;
  },

  /**
   * Validates that a signal carries a typed message payload.
   *
   * @param message Optional packed signal payload.
   * @param signalKind Signal name for failure diagnostics.
   * @returns Payload with a nonempty type name.
   */
  requireSignalMessage(
    message: Command["message"],
    signalKind: "command" | "event" | "state update",
  ): NonNullable<Command["message"]> {
    if (message === undefined || AnyPacker.typeName(message) === "") {
      throw new Error(`Repository ${signalKind} execution requires a valid message.typeUrl.`);
    }

    return message;
  },
};
Object.freeze(EntityInvocation);

/**
 * Internal repository entities operations.
 */
const RepositoryEntities = {
  /**
   * Opens Entity storage and binds diagnostic history to the restored instance.
   *
   * @param repository Entity repository registration.
   * @param runtime Storage factory and tenant mode.
   * @param tenantId Tenant identifier when multitenant.
   * @param entityId Entity identifier.
   * @param entity Restored Entity instance.
   * @returns Commit storage and its Entity storage specification.
   */
  bindStorage(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    tenantId: TenantId | undefined,
    entityId: unknown,
    entity: object,
  ): BoundRepositoryStorage {
    const storageInput = RepositoryStorage.entityStorageInput(
      repository,
      RepositoryTenants.storageContextForTenant(runtime.context, tenantId),
    );
    const storage = RepositoryStorage.openRepositoryEntityStorage(
      repository,
      runtime.storageFactory,
      storageInput,
    );
    RepositoryHistoryInternals.bindEntityHistory(
      repository,
      entity,
      storage,
      entityId,
      repository.stateSchema,
      storageInput.context.tenantId,
    );
    if (repository.entityFamily === "agent")
      this.bindAgentHistory(repository, entity, entityId, storageInput, storage.agentHistory);
    return {
      commits: storage.commits,
      events: storage.events,
      ...(storage.agentHistory === undefined ? {} : { agentHistory: storage.agentHistory }),
      storageInput,
    };
  },

  /**
   * Attaches the indexed history port to one restored Agent.
   *
   * @param repository Repository tracking the captured runtime.
   * @param entity Restored Agent instance.
   * @param entityId Typed Agent identifier.
   * @param input Entity storage scope.
   * @param history Mandatory Agent history port.
   */
  bindAgentHistory(
    repository: RepositoryView,
    entity: object,
    entityId: unknown,
    input: EntityStorageInput<unknown, Message>,
    history: AgentHistoryStorage<unknown> | undefined,
  ): void {
    if (history === undefined) throw new Error("Agent history storage is required.");
    const lifetime = RepositoryStorage.lifetime(repository);
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Agent history requires its active runtime.");
    AgentHistoryReads.bind(
      entity,
      this.agentHistoryBinding(repository, entity, entityId, input, history, runtime, lifetime),
    );
  },

  /**
   * Captures retained Agent history admission and outward filtering in one binding.
   *
   * @param repository Repository tracking the active runtime.
   * @param entity Restored Agent instance.
   * @param entityId Typed Agent identifier.
   * @param input Retained storage scope.
   * @param history Indexed Agent history handle.
   * @param runtime Current context services.
   * @param lifetime Repository storage lifetime.
   * @returns History binding with an invocation-time actor snapshot.
   */
  agentHistoryBinding(
    repository: RepositoryView,
    entity: object,
    entityId: unknown,
    input: EntityStorageInput<unknown, Message>,
    history: AgentHistoryStorage<unknown>,
    runtime: RepositoryRuntime,
    lifetime: RepositoryStorageLifetime,
  ): AgentHistoryBinding<unknown> {
    return {
      storage: history,
      entityId,
      onAdmit: async (onRead) => {
        if (repositoryRuntimes.get(repository) !== runtime)
          throw new Error("Agent history requires its active runtime.");
        await runtime.onAdmit(input.context.tenantId);
        return RepositoryStorage.track(repository, onRead, lifetime);
      },
      captureActor: () => entityHistoryAccess.currentActor(entity),
      filterPage: (page, view, request, actorContext) =>
        RepositoryAgentReads.visibleHistory(
          runtime.stand,
          page,
          entityId,
          view,
          request,
          input.context.tenantId,
          actorContext === undefined ? {} : { actorContext },
        ),
      scope: this.agentHistoryScope(input, entityId),
    };
  },

  /**
   * Returns the exact retained Agent repository and typed ID for cursor validation.
   * @param input Captured Agent storage scope.
   * @param entityId Typed Agent identifier.
   * @returns Stable scope encoded in history cursors.
   */
  agentHistoryScope(
    input: EntityStorageInput<unknown, Message>,
    entityId: unknown,
  ): AgentHistoryScope {
    return {
      context: input.context.name,
      tenant: JSON.stringify(input.context.tenantId ?? null),
      repository: input.sourceType.typeName,
      entity: input.id.key(entityId),
    };
  },

  /**
   * Restores an Entity from repository storage or creates a fresh instance at Version zero.
   *
   * @param repository Entity schema and constructor registration.
   * @param entityId Entity identifier.
   * @param stored Previous state and version, when present.
   * @param resetDeleted Whether rebuild replaces a deleted Projection.
   * @returns The Entity instance for one repository dispatch.
   */
  instantiate(
    repository: RepositoryView,
    entityId: unknown,
    stored:
      | {
          readonly state: unknown;
          readonly versionMessage: Version;
          readonly archived: boolean;
          readonly deleted: boolean;
        }
      | undefined,
    resetDeleted: boolean,
  ): object {
    const fresh = stored === undefined || resetDeleted;
    return RepositoryCreation.create(repository, {
      id: entityId,
      schema: repository.stateSchema,
      state: fresh
        ? create(repository.stateSchema, {
            [repository.idField.localName]: structuredClone(entityId),
          })
        : this.stateForInstance(repository, entityId, stored.state as Message),
      version: fresh ? create(VersionSchema) : stored.versionMessage,
      lifecycle: resetDeleted
        ? { archived: false, deleted: false }
        : { archived: stored?.archived ?? false, deleted: stored?.deleted ?? false },
    });
  },

  /**
   * Restores the routed ID on a detached handler state without changing the stored record.
   *
   * @param repository Repository with the state descriptor.
   * @param entityId ID selected by routing.
   * @param stored Last saved state.
   * @returns State for the handler, including the routed ID.
   */
  stateForInstance(repository: RepositoryView, entityId: unknown, stored: Message): Message {
    const state = clone(repository.stateSchema, stored as never);
    Reflect.set(state, repository.idField.localName, structuredClone(entityId));
    return state;
  },

  /**
   * Builds the loaded Entity view from repository storage.
   *
   * @param entity Restored Entity instance.
   * @param stored Previous state and version, when present.
   * @param commits Durable commit storage.
   * @param events Durable diagnostic Event history.
   * @param agentHistory Mandatory Agent history when this is an Agent.
   * @param storageInput Entity storage specification.
   * @param schema Entity state schema.
   * @param entityId Entity identifier.
   * @param storedRecord Previous record used to emit System Events.
   * @returns The loaded Entity and prior record.
   */
  loaded(
    entity: object,
    stored:
      | {
          readonly state: unknown;
          readonly versionMessage: Version;
          readonly archived: boolean;
          readonly deleted: boolean;
        }
      | undefined,
    commits: EntityCommitStorage,
    events: EntityEventHistoryPort<unknown>,
    agentHistory: AgentHistoryStorage<unknown> | undefined,
    storageInput: EntityStorageInput<unknown, Message>,
    schema: DescriptorMessageSchema,
    entityId: unknown,
    storedRecord?: EntityRecord,
  ): LoadedRepositoryEntity {
    return Object.freeze({
      commits,
      events,
      ...(agentHistory === undefined ? {} : { agentHistory }),
      current: storedRecord,
      entity,
      storageInput,
    });
  },

  /**
   * Returns the stored Version before this repository dispatch.
   *
   * @param current Prior stored Entity record, when one exists.
   * @returns Prior Version, or the initial zero Version for a fresh Entity.
   */
  priorVersion(current: EntityRecord | undefined): Version {
    return current?.version ?? create(VersionSchema);
  },

  /**
   * Reads the current state snapshot from a repository Entity.
   *
   * @param entity Entity instance to inspect.
   * @returns Its current state message.
   */
  repositoryState(entity: object): unknown {
    return (entity as { readonly state: unknown }).state;
  },

  /**
   * Reads the current Spine Version from a repository Entity.
   *
   * @param entity Entity instance to inspect.
   * @returns Its current Version snapshot.
   */
  repositoryVersion(entity: object): Version {
    return (entity as { readonly version: Version }).version;
  },

  /**
   * Reads archived and deleted flags from a repository Entity.
   *
   * @param entity Entity instance to inspect.
   * @returns Its current lifecycle flags.
   */
  repositoryLifecycle(entity: object): {
    readonly archived: boolean;
    readonly deleted: boolean;
  } {
    return (
      entity as { readonly lifecycle: { readonly archived: boolean; readonly deleted: boolean } }
    ).lifecycle;
  },

  /**
   * Checks whether the Entity transaction changed state or lifecycle.
   *
   * @param entity Entity instance to inspect.
   * @returns Whether the Entity reports a change.
   */
  repositoryChanged(entity: object): boolean {
    return (entity as { readonly changed?: unknown }).changed === true;
  },
};
Object.freeze(RepositoryEntities);

/**
 * Internal repository signals operations.
 */
const RepositorySignals = {
  /**
   * Packs one handler-produced signal and records only its validation failure.
   *
   * @typeParam Schema Generated schema for the signal.
   * @param schema Generated schema for the signal.
   * @param message Handler-produced message.
   * @returns Validated packed signal.
   */
  packProduced<Schema extends MessageSchema>(schema: Schema, message: MessageShape<Schema>): Any {
    try {
      return RepositorySignals.packValidated(schema, message);
    } catch (error) {
      throw receptionObservation.recordPostHandlerFailure(error);
    }
  },

  /**
   * Packs a repository-produced value after checking its domain constraints.
   *
   * @typeParam Schema Generated schema for the value.
   * @param schema Generated schema for the value.
   * @param message Repository-produced message to pack.
   * @returns Validated packed message.
   */
  packValidated<Schema extends MessageSchema>(schema: Schema, message: MessageShape<Schema>): Any {
    Validate.check(schema, message);
    return AnyPacker.pack(schema, message);
  },

  /**
   * Validates that a rejection type was declared by the invoked handler.
   *
   * @param handler Handler declaration that raised the rejection.
   * @param rejection Rejection to validate.
   */
  requireDeclaredRejection(handler: HandlerMetadata, rejection: RejectionThrowable): void {
    DeclaredRejections.require(
      handler.methodName,
      HandlerMetadataValues.thrownSchemas(handler),
      rejection,
    );
  },

  /**
   * Reads the producer version from an Event context.
   *
   * @param event Event carrying producer metadata.
   * @returns Version number as a bigint.
   */
  readEventVersion(event: Event): bigint {
    const number = event.context?.version?.number;

    if (number === undefined) {
      throw new Error("Repository aggregate execution requires readable event versions.");
    }

    return BigInt(number);
  },

  /**
   * Copies an Event context with the producing Entity identifier.
   *
   * @param context Event context to extend.
   * @param repository Producing Entity repository.
   * @param entityId Producing Entity identifier.
   * @param version Full pre-dispatch producer Version, when supplied.
   * @returns New Event context with producer metadata.
   */
  eventContextWithProducer(
    context: NonNullable<Event["context"]>,
    repository: RepositoryView,
    entityId: unknown,
    version?: Version,
  ): NonNullable<Event["context"]> {
    const producerId = EntityIds.packField(repository.idField.descriptor, entityId);
    return create(EventContextSchema, {
      ...context,
      producerId,
      ...(version === undefined ? {} : { version: clone(VersionSchema, version) }),
    });
  },

  /**
   * Builds a rejection Event and awaits one publication attempt.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository of the rejected Command.
   * @param command Command rejected by its handler.
   * @param entityId Target Entity identifier.
   * @param rejection Declared handler rejection.
   * @returns Completion after the rejection handoff attempt settles.
   */
  async postRejectionEvent(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
    rejection: RejectionThrowable,
  ): Promise<void> {
    const event = this.rejectionEvent(runtime, repository, command, entityId, rejection);
    await withoutDeliveryCommitFence(async () => {
      try {
        // spine-log-boundary: server.repository_rejection_follow_up
        await runtime.publisher.publishRejectionEvent(event);
      } catch (error) {
        runtime.publisher.reportFailure("event", event, error);
      }
    });
  },

  /**
   * Creates the original declared rejection envelope without publishing it.
   *
   * @param runtime Bounded Context storage and publication services.
   * @param repository Registered Entity repository for this operation.
   * @param command Original typed Command envelope.
   * @param entityId Typed recipient Entity identifier.
   * @param rejection Declared rejection from the selected handler.
   * @returns Original declared-rejection Event envelope.
   */
  rejectionEvent(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
    rejection: RejectionThrowable,
  ): Event {
    const metadata = runtime.signalMetadata.eventFromCommand(command, {});
    return create(EventSchema, {
      id: metadata.id,
      message: RepositorySignals.packValidated(rejection.schema, rejection.messageThrown()),
      context: create(EventContextSchema, {
        ...RepositorySignals.eventContextWithProducer(metadata.context, repository, entityId),
        rejection: create(RejectionEventContextSchema, {
          command: clone(CommandSchema, command),
          stacktrace: rejection.stack ?? "",
        }),
      }),
    });
  },

  /**
   * Validates a nonempty Command ID for Event origin metadata.
   *
   * @param command Source Command envelope.
   * @returns Its nonempty ID.
   */
  requireCommandId(command: Command): NonNullable<Command["id"]> {
    if (command.id === undefined || command.id.uuid.trim().length === 0) {
      throw new Error("Repository aggregate execution requires command.id to bind event origins.");
    }

    return command.id;
  },

  /**
   * Validates a nonempty Event ID for inbox deduplication.
   *
   * @param event Source Event envelope.
   * @returns Its nonempty ID.
   */
  requireEventId(event: Event): NonNullable<Event["id"]> {
    if (event.id === undefined || event.id.value.trim().length === 0) {
      throw new Error("Repository projection inbox handoff requires event.id.");
    }

    return event.id;
  },

  /**
   * Creates a Protobuf timestamp for this execution instant.
   *
   * @returns Timestamp derived from the current clock.
   */
  executionTimestamp(): Timestamp {
    return Time.currentTime();
  },
};

/**
 * Describes one committed Entity transition to publish on the System EventBus.
 */
interface EntityCommitChange {
  readonly repository: RepositoryView;
  readonly entityId: unknown;
  readonly oldState: Message | undefined;
  readonly oldLifecycle: EntityLifecycleFlags | undefined;
  readonly newState: Message;
  readonly lifecycle: EntityLifecycleFlags;
  readonly version: Version;
  readonly oldRecord: EntityRecord | undefined;
  readonly newRecord: EntityRecord | undefined;
}

/**
 * Identifies the signal that caused a committed Entity transition.
 */
interface EventOrigin {
  readonly id: NonNullable<ReturnType<typeof AnyPacker.pack>>;
  readonly typeName: string;
}

/**
 * Provides fields shared by Entity lifecycle event messages.
 */
interface SystemEventFields {
  readonly entity: MessageId;
  readonly signalId: MessageId[];
  readonly state: Any;
  readonly version: Version;
}

/**
 * Creates one System event payload after its envelope timestamp is known.
 */
interface SystemEventDraft {
  readonly schema: MessageSchema;
  readonly messageAt: (when: Timestamp | undefined) => Message;
}

/**
 * Builds and best-effort dispatches committed entity state notifications.
 */
class EntityStateChangePublishing {
  /**
   * Publishes System Events for an Entity change caused by a Command.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository of the changed Entity.
   * @param command Source Command.
   * @param entityId Changed Entity identifier.
   * @param oldState State before handling, when present.
   * @param oldLifecycle Lifecycle before handling, when present.
   * @param newState Accepted Entity state.
   * @param lifecycle Accepted lifecycle flags.
   * @param version Complete committed Entity version.
   * @param oldRecord Stored record before handling, when present.
   * @param newRecord Prepared record saved by the commit.
   */
  command(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
    oldState: Message | undefined,
    oldLifecycle: EntityLifecycleFlags | undefined,
    newState: Message,
    lifecycle: EntityLifecycleFlags,
    version: Version,
    oldRecord?: EntityRecord,
    newRecord?: EntityRecord,
  ): void {
    const metadata = () =>
      runtime.signalMetadata.eventFromCommand(command, { version: version.number });
    const fields = [
      repository,
      entityId,
      oldState,
      oldLifecycle,
      newState,
      lifecycle,
      version,
      oldRecord,
      newRecord,
    ] as const;
    const change = this.#change(...fields);
    this.#publish(runtime, metadata, this.#commandOrigin(command), change);
  }

  /**
   * Publishes System Events for an Entity change caused by an Event.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository of the changed Entity.
   * @param source Source Event.
   * @param entityId Changed Entity identifier.
   * @param oldState State before handling, when present.
   * @param oldLifecycle Lifecycle before handling, when present.
   * @param newState Accepted Entity state.
   * @param lifecycle Accepted lifecycle flags.
   * @param version Complete committed Entity version.
   * @param oldRecord Stored record before handling, when present.
   * @param newRecord Prepared record saved by the commit.
   */
  event(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    source: Event,
    entityId: unknown,
    oldState: Message | undefined,
    oldLifecycle: EntityLifecycleFlags | undefined,
    newState: Message,
    lifecycle: EntityLifecycleFlags,
    version: Version,
    oldRecord?: EntityRecord,
    newRecord?: EntityRecord,
  ): void {
    const metadata = () =>
      runtime.signalMetadata.eventFromEvent(source, { version: version.number });
    const fields = [
      repository,
      entityId,
      oldState,
      oldLifecycle,
      newState,
      lifecycle,
      version,
      oldRecord,
      newRecord,
    ] as const;
    const change = this.#change(...fields);
    this.#publish(runtime, metadata, this.#eventOrigin(source), change);
  }

  /**
   * Returns the originating Command's packed ID and payload type.
   *
   * @param command Source Command.
   * @returns Source ID and payload type.
   */
  #commandOrigin(command: Command): EventOrigin {
    return {
      id: RepositorySignals.packValidated(CommandIdSchema, command.id as never),
      typeName: AnyPacker.typeName(command.message),
    };
  }

  /**
   * Returns the originating Event's packed ID and payload type.
   *
   * @param source Source Event.
   * @returns Source ID and payload type.
   */
  #eventOrigin(source: Event): EventOrigin {
    return {
      id: RepositorySignals.packValidated(EventIdSchema, source.id as never),
      typeName: AnyPacker.typeName(source.message),
    };
  }

  /**
   * Describes one saved transition for shared System Event publication.
   *
   * @param repository Repository of the changed Entity.
   * @param entityId Target Entity ID.
   * @param oldState State before handling.
   * @param oldLifecycle Lifecycle before handling.
   * @param newState Saved state.
   * @param lifecycle Saved lifecycle.
   * @param version Saved Version.
   * @param oldRecord Stored record before handling.
   * @param newRecord Prepared saved record.
   * @returns Complete transition description.
   */
  #change(
    repository: RepositoryView,
    entityId: unknown,
    oldState: Message | undefined,
    oldLifecycle: EntityLifecycleFlags | undefined,
    newState: Message,
    lifecycle: EntityLifecycleFlags,
    version: Version,
    oldRecord: EntityRecord | undefined,
    newRecord: EntityRecord | undefined,
  ): EntityCommitChange {
    return {
      repository,
      entityId,
      oldState,
      oldLifecycle,
      newState,
      lifecycle,
      version,
      oldRecord,
      newRecord,
    };
  }

  /**
   * Packs and publishes each System Event describing the accepted change.
   *
   * @param runtime Context signal and publication services.
   * @param metadataFor Creates Event metadata from the source signal.
   * @param origin Source signal identifier and type name.
   * @param change Accepted Entity transition.
   */
  #publish(
    runtime: RepositoryRuntime,
    metadataFor: () => ReturnType<SignalMetadata["eventFromCommand"]>,
    origin: EventOrigin,
    change: EntityCommitChange,
  ): void {
    let drafts: readonly SystemEventDraft[];
    try {
      drafts = this.#drafts(origin, change);
    } catch (error) {
      runtime.publisher.reportFailure("system-event", undefined, error);
      return;
    }
    drafts.forEach((draft) => {
      this.#publishDraft(runtime, metadataFor, change, draft);
    });
  }

  /**
   * Publishes one independent System Event draft and reports its failure.
   *
   * @param runtime Publication services.
   * @param metadataFor Source metadata factory.
   * @param change Saved Entity transition.
   * @param draft System Event draft.
   */
  #publishDraft(
    runtime: RepositoryRuntime,
    metadataFor: () => ReturnType<SignalMetadata["eventFromCommand"]>,
    change: EntityCommitChange,
    draft: SystemEventDraft,
  ): void {
    let event = create(EventSchema);
    try {
      const metadata = metadataFor();
      runtime.registerSystemEventSchema(draft.schema);
      event = create(EventSchema, {
        id: metadata.id,
        message: RepositorySignals.packValidated(
          draft.schema,
          draft.messageAt(metadata.context.timestamp) as never,
        ),
        context: RepositorySignals.eventContextWithProducer(
          metadata.context,
          change.repository,
          change.entityId,
        ),
      });
      this.#post(runtime, event);
    } catch (error) {
      runtime.publisher.reportFailure("system-event", event, error);
    }
  }

  /**
   * Creates state and lifecycle System Events for a committed change.
   *
   * @param origin Source signal identifier and type name.
   * @param change Accepted Entity transition.
   * @returns Event drafts for the changed state or lifecycle.
   */
  #drafts(origin: EventOrigin, change: EntityCommitChange): readonly SystemEventDraft[] {
    const fields = this.#fields(origin, change);
    const archive = this.#archiveDraft(fields, change);
    const deletion = this.#deleteDraft(fields, change);
    return [...this.#stateDrafts(fields, change), archive, deletion].filter(
      (draft): draft is SystemEventDraft => draft !== undefined,
    );
  }

  /**
   * Packs fields shared by Entity state and lifecycle diagnostics.
   *
   * @param origin Source signal identifier and type name.
   * @param change Accepted Entity transition.
   * @returns Shared Entity, signal, state, and version fields.
   */
  #fields(origin: EventOrigin, change: EntityCommitChange): SystemEventFields {
    const entity = create(MessageIdSchema, {
      id: this.#packEntityId(change.repository, change.entityId),
      typeName: change.repository.stateSchema.typeName,
    });
    return {
      entity,
      signalId: [create(MessageIdSchema, { id: origin.id, typeName: origin.typeName })],
      state:
        change.newRecord?.state ??
        AnyPacker.pack(change.repository.stateSchema, change.newState as never),
      version: change.version,
    };
  }

  /**
   * Creates state Event drafts from prior and next state.
   *
   * @param fields Shared System Event fields.
   * @param change Accepted Entity transition.
   * @returns Zero, one, or two state Event drafts.
   */
  #stateDrafts(fields: SystemEventFields, change: EntityCommitChange): readonly SystemEventDraft[] {
    const drafts: SystemEventDraft[] = [];
    if (change.oldState === undefined) {
      drafts.push({
        schema: EntityLog.EntityCreatedSchema,
        messageAt: () =>
          create(EntityLog.EntityCreatedSchema, {
            entity: fields.entity,
            kind: RepositoryIdentity.protoKind(change.repository.entityFamily),
          }),
      });
    }
    if (change.oldState === undefined || !this.#sameState(change)) {
      drafts.push(this.#stateChangedDraft(fields, change));
    }
    return drafts;
  }

  /**
   * Builds an EntityStateChanged payload draft.
   *
   * @param fields Shared System Event fields.
   * @param change Accepted Entity transition.
   * @returns Draft that receives the envelope timestamp later.
   */
  #stateChangedDraft(fields: SystemEventFields, change: EntityCommitChange): SystemEventDraft {
    return {
      schema: EntityLog.EntityStateChangedSchema,
      messageAt: (when) =>
        create(EntityLog.EntityStateChangedSchema, {
          entity: fields.entity,
          ...(change.oldState === undefined
            ? {}
            : {
                oldState:
                  change.oldRecord?.state ??
                  AnyPacker.pack(change.repository.stateSchema, change.oldState as never),
              }),
          newState: fields.state,
          signalId: fields.signalId,
          when,
          newVersion: fields.version,
        }),
    };
  }

  /**
   * Creates an archive or unarchive Event when that flag changed.
   *
   * @param fields Shared System Event fields.
   * @param change Accepted Entity transition.
   * @returns Lifecycle Event draft, or `undefined`.
   */
  #archiveDraft(
    fields: SystemEventFields,
    change: EntityCommitChange,
  ): SystemEventDraft | undefined {
    const previous = change.oldLifecycle ?? { archived: false, deleted: false };
    if (previous.archived === change.lifecycle.archived) return undefined;
    return change.lifecycle.archived
      ? {
          schema: EntityLog.EntityArchivedSchema,
          messageAt: (when) =>
            create(EntityLog.EntityArchivedSchema, {
              entity: fields.entity,
              signalId: fields.signalId,
              when,
              version: fields.version,
              lastState: fields.state,
            }),
        }
      : {
          schema: EntityLog.EntityUnarchivedSchema,
          messageAt: (when) =>
            create(EntityLog.EntityUnarchivedSchema, {
              entity: fields.entity,
              signalId: fields.signalId,
              when,
              version: fields.version,
              state: fields.state,
            }),
        };
  }

  /**
   * Creates a deletion or restoration Event when that flag changed.
   *
   * @param fields Shared System Event fields.
   * @param change Accepted Entity transition.
   * @returns Lifecycle Event draft, or `undefined`.
   */
  #deleteDraft(
    fields: SystemEventFields,
    change: EntityCommitChange,
  ): SystemEventDraft | undefined {
    const previous = change.oldLifecycle ?? { archived: false, deleted: false };
    if (previous.deleted === change.lifecycle.deleted) return undefined;
    return change.lifecycle.deleted
      ? {
          schema: EntityLog.EntityDeletedSchema,
          messageAt: (when) =>
            create(EntityLog.EntityDeletedSchema, {
              entity: fields.entity,
              signalId: fields.signalId,
              when,
              version: fields.version,
              deletion: { case: "markedAsDeleted", value: true },
              lastState: fields.state,
            }),
        }
      : {
          schema: EntityLog.EntityRestoredSchema,
          messageAt: (when) =>
            create(EntityLog.EntityRestoredSchema, {
              entity: fields.entity,
              signalId: fields.signalId,
              when,
              version: fields.version,
              state: fields.state,
            }),
        };
  }

  /**
   * Schedules best-effort System Event publication and reports failure.
   *
   * @param runtime Context publication services.
   * @param event Packed System Event to publish.
   */
  #post(runtime: RepositoryRuntime, event: Event): void {
    try {
      // spine-log-boundary: server.repository_system_follow_up
      void runtime.publisher.publishSystemEvent(event);
    } catch (error) {
      runtime.publisher.reportFailure("system-event", event, error);
    }
  }

  /**
   * Compares packed record state bytes for a meaningful state change.
   *
   * @param change Committed state and its previous record.
   * @returns Whether their serialized bytes match.
   */
  #sameState(change: EntityCommitChange): boolean {
    const leftBytes =
      change.oldRecord?.state?.value ??
      toBinary(change.repository.stateSchema, change.oldState as never);
    const rightBytes =
      change.newRecord?.state?.value ??
      toBinary(change.repository.stateSchema, change.newState as never);
    return (
      leftBytes.length === rightBytes.length &&
      leftBytes.every((value, index) => value === rightBytes[index])
    );
  }

  /**
   * Packs an Entity identifier for System Event metadata.
   *
   * @param repository Repository carrying the ID schema.
   * @param entityId Changed Entity identifier.
   * @returns Packed identifier.
   */
  #packEntityId(repository: RepositoryView, entityId: unknown) {
    return EntityIds.packField(repository.idField.descriptor, entityId);
  }
}
const EntityStateChangePublisher = Object.freeze(new EntityStateChangePublishing());

/**
 * Builds and best-effort dispatches accepted handler diagnostics.
 */
class HandlerDispatchPublishing {
  /**
   * Publishes a best-effort CommandDispatchedToHandler diagnostic.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository receiving the Command.
   * @param command Source Command.
   * @param entityId Target Entity identifier.
   */
  command(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
  ): void {
    try {
      this.publishCommand(runtime, this.commandEvent(runtime, repository, command, entityId));
    } catch (error) {
      runtime.publisher.reportFailure("event", create(EventSchema), error);
    }
  }

  /**
   * Builds the genuine Command dispatch diagnostic before its publication.
   *
   * @param runtime Bounded Context signal metadata.
   * @param repository Receiving repository.
   * @param command Source Command.
   * @param entityId Target Entity identifier.
   * @returns Original System Event envelope.
   */
  commandEvent(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
  ): Event {
    const context = runtime.signalMetadata.eventContext({
      origin: runtime.signalMetadata.originFromCommand(command),
    });
    return create(EventSchema, {
      id: runtime.signalMetadata.eventId(),
      message: RepositorySignals.packValidated(
        EntityLog.CommandDispatchedToHandlerSchema,
        this.#message(repository, command, entityId, context.timestamp),
      ),
      context,
    });
  }

  /**
   * Sends the exact System envelope already retained for an Agent.
   *
   * @param runtime Bounded Context publication services.
   * @param event Original System Event envelope.
   */
  publishCommand(runtime: RepositoryRuntime, event: Event): void {
    this.#post(runtime, EntityLog.CommandDispatchedToHandlerSchema, event);
  }

  /**
   * Publishes a best-effort EventDispatchedToSubscriber diagnostic.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository receiving the Event.
   * @param event Source Event.
   * @param entityId Target Entity identifier.
   */
  subscriber(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    event: Event,
    entityId: unknown,
  ): void {
    this.#publishEvent(
      runtime,
      repository,
      event,
      entityId,
      EntityLog.EventDispatchedToSubscriberSchema,
    );
  }

  /**
   * Publishes a best-effort EventDispatchedToReactor diagnostic.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository receiving the Event.
   * @param event Source Event.
   * @param entityId Target Entity identifier.
   */
  reactor(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    event: Event,
    entityId: unknown,
  ): void {
    this.#publishEvent(
      runtime,
      repository,
      event,
      entityId,
      EntityLog.EventDispatchedToReactorSchema,
    );
  }

  /**
   * Builds the genuine Event-to-reactor diagnostic with its original envelope.
   *
   * @param runtime Bounded Context signal metadata.
   * @param repository Receiving repository.
   * @param source Source Event.
   * @param entityId Target Entity identifier.
   * @returns Original System Event envelope.
   */
  reactorEvent(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    source: Event,
    entityId: unknown,
  ): Event {
    const context = runtime.signalMetadata.eventContext({
      origin: runtime.signalMetadata.originFromEvent(source),
    });
    return create(EventSchema, {
      id: runtime.signalMetadata.eventId(),
      message: RepositorySignals.packValidated(
        EntityLog.EventDispatchedToReactorSchema,
        this.#eventMessage(
          EntityLog.EventDispatchedToReactorSchema,
          repository,
          source,
          entityId,
          context.timestamp,
        ) as EntityLog.EventDispatchedToReactor,
      ),
      context,
    });
  }

  /**
   * Publishes the same Event-to-reactor diagnostic retained by Agent history.
   *
   * @param runtime Bounded Context publication services.
   * @param event Original System Event envelope.
   */
  publishReactor(runtime: RepositoryRuntime, event: Event): void {
    this.#post(runtime, EntityLog.EventDispatchedToReactorSchema, event);
  }

  /**
   * Builds and publishes one subscriber or reactor dispatch diagnostic.
   *
   * @param runtime Context signal and publication services.
   * @param repository Repository receiving the Event.
   * @param event Source Event.
   * @param entityId Target Entity identifier.
   * @param schema Diagnostic message schema to emit.
   */
  #publishEvent(
    runtime: RepositoryRuntime,
    repository: RepositoryView,
    event: Event,
    entityId: unknown,
    schema:
      | typeof EntityLog.EventDispatchedToSubscriberSchema
      | typeof EntityLog.EventDispatchedToReactorSchema,
  ): void {
    try {
      const context = runtime.signalMetadata.eventContext({
        origin: runtime.signalMetadata.originFromEvent(event),
      });
      const diagnostic = create(EventSchema, {
        id: runtime.signalMetadata.eventId(),
        message: RepositorySignals.packValidated(
          schema,
          this.#eventMessage(schema, repository, event, entityId, context.timestamp) as never,
        ),
        context,
      });
      this.#post(runtime, schema, diagnostic);
    } catch (error) {
      runtime.publisher.reportFailure("event", create(EventSchema), error);
    }
  }

  /**
   * Packs a Command dispatch diagnostic with target and source metadata.
   *
   * @param repository Repository receiving the Command.
   * @param command Source Command.
   * @param entityId Target Entity identifier.
   * @param whenDispatched Dispatch timestamp, when available.
   * @returns Command dispatch diagnostic message.
   */
  #message(
    repository: RepositoryView,
    command: Command,
    entityId: unknown,
    whenDispatched: Timestamp | undefined,
  ): EntityLog.CommandDispatchedToHandler {
    return create(EntityLog.CommandDispatchedToHandlerSchema, {
      receiver: create(MessageIdSchema, {
        id: this.#packEntityId(repository, entityId),
        typeName: repository.stateSchema.typeName,
      }),
      payload: clone(CommandSchema, command),
      whenDispatched,
      entityType: create(EntityTypeNameSchema, {
        impl: { case: "javaClassName", value: repository.entityType.name },
      }),
    });
  }

  /**
   * Registers and schedules a System Event diagnostic for publication.
   *
   * @param runtime Context publication services.
   * @param schema Diagnostic message schema.
   * @param event Packed diagnostic Event.
   */
  #post(
    runtime: RepositoryRuntime,
    schema:
      | typeof EntityLog.CommandDispatchedToHandlerSchema
      | typeof EntityLog.EventDispatchedToSubscriberSchema
      | typeof EntityLog.EventDispatchedToReactorSchema,
    event: Event,
  ): void {
    try {
      runtime.registerSystemEventSchema(schema);
      // spine-log-boundary: server.repository_system_dispatch_follow_up
      void runtime.publisher.publishSystemEvent(event);
    } catch (error) {
      runtime.publisher.reportFailure("system-event", event, error);
    }
  }

  /**
   * Packs a target Entity identifier for dispatch diagnostics.
   *
   * @param repository Repository carrying the ID schema.
   * @param entityId Target Entity identifier.
   * @returns Packed identifier.
   */
  #packEntityId(repository: RepositoryView, entityId: unknown): Any {
    return EntityIds.packField(repository.idField.descriptor, entityId);
  }

  /**
   * Packs a subscriber or reactor dispatch diagnostic message.
   *
   * @param schema Diagnostic message schema to emit.
   * @param repository Repository receiving the Event.
   * @param event Source Event.
   * @param entityId Target Entity identifier.
   * @param whenDispatched Dispatch timestamp, when available.
   * @returns Matching subscriber or reactor diagnostic message.
   */
  #eventMessage(
    schema:
      | typeof EntityLog.EventDispatchedToSubscriberSchema
      | typeof EntityLog.EventDispatchedToReactorSchema,
    repository: RepositoryView,
    event: Event,
    entityId: unknown,
    whenDispatched: Timestamp | undefined,
  ): EntityLog.EventDispatchedToSubscriber | EntityLog.EventDispatchedToReactor {
    const fields = {
      receiver: create(MessageIdSchema, {
        id: this.#packEntityId(repository, entityId),
        typeName: repository.stateSchema.typeName,
      }),
      payload: clone(EventSchema, event),
      whenDispatched,
      entityType: create(EntityTypeNameSchema, {
        impl: { case: "javaClassName", value: repository.entityType.name },
      }),
    };
    return schema === EntityLog.EventDispatchedToSubscriberSchema
      ? create(EntityLog.EventDispatchedToSubscriberSchema, fields)
      : create(EntityLog.EventDispatchedToReactorSchema, fields);
  }
}

const HandlerDispatchPublisher = Object.freeze(new HandlerDispatchPublishing());
Object.freeze(RepositorySignals);

/**
 * Internal repository tenants operations.
 */
const RepositoryTenants = {
  /**
   * Validates an Event tenant before Projection inbox handoff.
   *
   * @param context Bounded context storage mode.
   * @param event Event entering Projection delivery.
   * @returns Validated tenant, or `undefined` for single-tenant contexts.
   */
  requireProjectionTenant(context: StorageMode, event: Event): TenantId | undefined {
    if (!context.multitenant) {
      return undefined;
    }

    const tenantId = RepositoryTenants.readEventTenant(event);

    if (tenantId === undefined) {
      throw new Error(
        `Multitenant projection inbox handoff for "${context.name}" requires tenantId.`,
      );
    }

    return RepositoryTenants.require(tenantId);
  },

  /**
   * Validates an Event tenant before Entity Inbox handoff.
   *
   * @param context Bounded context storage mode.
   * @param event Event entering Entity Inbox delivery.
   * @returns Validated tenant, or `undefined` for single-tenant contexts.
   */
  requireEntityEventTenant(context: StorageMode, event: Event): TenantId | undefined {
    if (!context.multitenant) {
      return undefined;
    }

    const tenantId = RepositoryTenants.readEventTenant(event);

    if (tenantId === undefined) {
      throw new Error(`Multitenant Entity Inbox handoff for "${context.name}" requires tenantId.`);
    }

    return RepositoryTenants.require(tenantId);
  },

  /**
   * Validates a Command tenant before Entity inbox handoff.
   *
   * @param context Bounded context storage mode.
   * @param command Command entering Entity delivery.
   * @returns Validated tenant, or `undefined` for single-tenant contexts.
   */
  requireCommandTenant(context: StorageMode, command: Command): TenantId | undefined {
    if (!context.multitenant) {
      return undefined;
    }

    const tenantId = RepositoryTenants.readCommandTenant(command);

    if (tenantId === undefined) {
      throw new Error(`Multitenant Entity Inbox handoff for "${context.name}" requires tenantId.`);
    }

    return RepositoryTenants.require(tenantId);
  },

  /**
   * Builds storage context from a Command actor tenant.
   *
   * @param context Bounded context storage mode.
   * @param command Command entering repository execution.
   * @returns Tenant-aware storage context.
   */
  storageContextForCommand(context: StorageMode, command: Command): StorageContext {
    const tenantId = RepositoryTenants.readCommandTenant(command);
    if (context.multitenant && tenantId === undefined)
      throw new Error(`Multitenant command for "${context.name}" requires tenantId.`);
    const effective = EffectiveTenants.current(context.multitenant, tenantId);
    if (!context.multitenant) return Object.freeze({ name: context.name, multitenant: false });
    return Object.freeze({
      name: context.name,
      multitenant: true,
      tenantId: effective,
    });
  },

  /**
   * Builds storage context from an Event origin tenant.
   *
   * @param context Bounded context storage mode.
   * @param event Event entering repository execution.
   * @returns Tenant-aware storage context.
   */
  storageContextForEvent(context: StorageMode, event: Event): StorageContext {
    const tenantId = RepositoryTenants.readEventTenant(event);
    if (context.multitenant && tenantId === undefined)
      throw new Error(`Multitenant event for "${context.name}" requires tenantId.`);
    const effective = EffectiveTenants.current(context.multitenant, tenantId);
    if (!context.multitenant) return Object.freeze({ name: context.name, multitenant: false });
    return Object.freeze({
      name: context.name,
      multitenant: true,
      tenantId: effective,
    });
  },

  /**
   * Builds storage context from an explicit tenant value.
   *
   * @param context Bounded context storage mode.
   * @param tenantId Tenant to select when multitenant.
   * @returns Tenant-aware storage context.
   */
  storageContextForTenant(context: StorageMode, tenantId: TenantId | undefined): StorageContext {
    if (context.multitenant && tenantId === undefined)
      throw new Error(`Multitenant storage for "${context.name}" requires tenantId.`);
    const effective = EffectiveTenants.current(context.multitenant, tenantId);
    if (!context.multitenant) return Object.freeze({ name: context.name, multitenant: false });
    return Object.freeze({
      name: context.name,
      multitenant: true,
      tenantId: effective,
    });
  },

  /**
   * Reads a copied tenant identifier from Command actor metadata.
   *
   * @param command Source Command.
   * @returns Tenant identifier when present.
   */
  readCommandTenant(command: Command): TenantId | undefined {
    return RepositoryTenants.tenantValue(command.context?.actorContext?.tenantId);
  },

  /**
   * Reads a tenant for a Stand Event update when available.
   *
   * @param context Bounded context storage mode.
   * @param event Source Event.
   * @returns Stand tenant options.
   */
  standTenantOptions(context: StorageMode, event: Event): { readonly tenantId?: TenantId } {
    if (!context.multitenant) {
      return {};
    }

    const tenantId = RepositoryTenants.readEventTenant(event);
    return tenantId === undefined ? {} : { tenantId };
  },

  /**
   * Reads a tenant for a Stand Command update when available.
   *
   * @param context Bounded context storage mode.
   * @param command Source Command.
   * @returns Stand tenant options.
   */
  commandStandOptions(context: StorageMode, command: Command): { readonly tenantId?: TenantId } {
    if (!context.multitenant) {
      return {};
    }

    const tenantId = RepositoryTenants.readCommandTenant(command);
    return tenantId === undefined ? {} : { tenantId };
  },

  /**
   * Reads a copied tenant identifier from Event origin metadata.
   *
   * @param event Source Event.
   * @returns Tenant identifier when present.
   */
  readEventTenant(event: Event): TenantId | undefined {
    switch (event.context?.origin.case) {
      case "importContext":
        return RepositoryTenants.tenantValue(event.context.origin.value.tenantId);
      case "pastMessage":
        return RepositoryTenants.tenantValue(event.context.origin.value.actorContext?.tenantId);
      default:
        return undefined;
    }
  },

  /**
   * Copies a tenant identifier when provided.
   *
   * @param tenantId Tenant identifier to isolate from its source.
   * @returns Copied tenant, or `undefined`.
   */
  tenantValue(tenantId: TenantId | undefined): TenantId | undefined {
    return tenantId === undefined ? undefined : clone(TenantIdSchema, tenantId);
  },

  /**
   * Validates and copies a tenant identifier through the storage boundary.
   *
   * @param tenantId Tenant identifier to validate.
   * @returns Validated tenant identifier.
   */
  require(tenantId: TenantId): TenantId {
    return TenantBoundary.from(tenantId).tenantId;
  },

  /**
   * Compares normalized tenant storage keys.
   *
   * @param left First tenant identifier.
   * @param right Second tenant identifier.
   * @returns Whether both identifiers select the same tenant.
   */
  equal(left: TenantId, right: TenantId): boolean {
    return TenantBoundary.from(left).key === TenantBoundary.from(right).key;
  },
};
Object.freeze(RepositoryTenants);

/**
 * Internal repository handlers operations.
 */
const RepositoryHandlers = {
  /**
   * Rejects outputs not declared by the invoked handler, even if a sibling declares them.
   *
   * @param handler Invoked handler declaration.
   * @param signals Returned domain messages to validate.
   */
  requireDeclaredOutputs(handler: HandlerMetadata, signals: readonly unknown[]): void {
    const schemas = HandlerMetadataValues.returnedSchemas(handler);
    for (const signal of signals) {
      let typeName: string;
      try {
        typeName = EntityInvocation.messageTypeName(signal);
      } catch (error) {
        throw receptionObservation.recordPostHandlerFailure(error);
      }
      if (!schemas.some((schema) => schema.typeName === typeName)) {
        throw receptionObservation.recordPostHandlerFailure(
          new Error(`Handler "${handler.methodName}" returned undeclared message "${typeName}".`),
        );
      }
    }
  },

  /**
   * Normalizes one or many handler metadata blocks to a frozen list.
   *
   * @param handlersOption Configured handler metadata.
   * @returns Frozen handler metadata list.
   */
  normalizeHandlers(handlersOption: RepositoryHandlersOption): readonly EntityHandlersMetadata[] {
    if (handlersOption === undefined) {
      return Object.freeze([]);
    }
    if (RepositoryHandlers.isHandlersArray(handlersOption)) {
      return Object.freeze([...handlersOption]);
    }
    return Object.freeze([handlersOption]);
  },

  /**
   * Groups Event-to-Command reactions by source Event type.
   *
   * @param handlers Entity handler metadata blocks.
   * @returns Reactions indexed by Event type name.
   */
  createCommandReactionMap(
    handlers: readonly EntityHandlersMetadata[],
  ): ReadonlyMap<string, readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[]> {
    const byEvent = new Map<string, RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[]>();
    const registry = new HandlerMetadataRegistry(handlers);

    for (const entry of registry.findHandlersByKind("command-reaction")) {
      RepositoryHandlers.pushMapValue(byEvent, entry.handler.messageFullTypeName, entry);
    }

    return byEvent;
  },

  /**
   * Builds Event field filters for handlers grouped by Event type.
   *
   * @typeParam Value Handler registration carrying schema and filter metadata.
   * @param byEvent Handler registrations indexed by Event type.
   * @param stringifiers Field conversion registry for message-valued filters.
   * @returns Compiled filter plans by Event type.
   */
  createEventFilterPlans<
    Value extends {
      readonly handler: {
        readonly schema: DescriptorMessageSchema;
        readonly where?: WhereOptions;
        readonly methodName?: string;
      };
    },
  >(
    byEvent: ReadonlyMap<string, readonly Value[]>,
    stringifiers: StringifierRegistry,
  ): ReadonlyMap<string, EventHandlerFilterPlan<Value>> {
    const plans = new Map<string, EventHandlerFilterPlan<Value>>();
    for (const [eventType, values] of byEvent) {
      plans.set(
        eventType,
        EventHandlerFilters.compile(
          values.map((value) => ({
            value,
            schema: value.handler.schema,
            ...(value.handler.methodName === undefined
              ? {}
              : { methodName: value.handler.methodName }),
            ...(value.handler.where === undefined ? {} : { where: value.handler.where }),
          })),
          stringifiers,
        ),
      );
    }
    return plans;
  },

  /**
   * Maps readiness-selected handlers by registered message type.
   *
   * @typeParam Value Handler registration returned by readiness lookup.
   * @param schemas Registered message schemas.
   * @param find Selects handlers for one type name.
   * @returns Handler lists indexed by message type name.
   */
  readinessMap<Value>(
    schemas: readonly MessageSchema[],
    find: (typeName: string) => readonly Value[],
  ): ReadonlyMap<string, readonly Value[]> {
    return new Map(schemas.map((schema) => [schema.typeName, find(schema.typeName)]));
  },

  /**
   * Reads the declared output schemas for one handler.
   *
   * @param handler Command or Event handler declaration.
   * @returns Generated schemas the handler may emit.
   */
  handlerEmittedSchemas(
    handler:
      | CommandAssignmentHandlerMetadata
      | import("../handler/handler-metadata.js").CommandSubstitutionHandlerMetadata
      | CommandReactionHandlerMetadata
      | EventReactionHandlerMetadata,
  ): readonly DescriptorMessageSchema[] {
    return HandlerMetadataValues.returnedSchemas(handler);
  },

  /**
   * Reads the declared rejection schemas for a Command handler.
   *
   * @param handler Assignment or substitution declaration.
   * @returns Generated rejection schemas the handler may throw.
   */
  handlerThrownSchemas(
    handler:
      | CommandAssignmentHandlerMetadata
      | import("../handler/handler-metadata.js").CommandSubstitutionHandlerMetadata,
  ): readonly DescriptorMessageSchema[] {
    return HandlerMetadataValues.thrownSchemas(handler);
  },

  /**
   * Checks whether handler metadata was supplied as a list.
   *
   * @param value Configured handler metadata.
   * @returns Whether it is a handler list.
   */
  isHandlersArray(value: RepositoryHandlersOption): value is readonly EntityHandlersMetadata[] {
    return Array.isArray(value);
  },

  /**
   * Validates handler metadata against the Entity constructor and family.
   *
   * @param entityType Repository Entity constructor.
   * @param metadata Descriptor-derived state metadata.
   * @param handlers Handler metadata blocks to validate.
   */
  validateHandlers(
    entityType: RepositoryEntityType,
    metadata: EntityMetadata,
    handlers: readonly EntityHandlersMetadata[],
  ): void {
    for (const handlersMetadata of handlers) {
      if (
        !HandlerMetadataValues.isAuthentic(handlersMetadata) ||
        handlersMetadata.entityType !== entityType ||
        handlersMetadata.entity.fullTypeName !== metadata.fullTypeName
      ) {
        throw new RepositoryIdentityError(
          "ENTITY_SCHEMA_KIND_MISMATCH",
          `Repository entity type "${entityType.name}" does not match the supplied handler metadata.`,
        );
      }

      if (
        getOption(metadata.schema, entity).kind !== EntityOption_Kind.PROCESS_MANAGER &&
        getOption(metadata.schema, entity).kind !== EntityOption_Kind.AGENT &&
        (handlersMetadata.commandSubstitutions.length > 0 ||
          handlersMetadata.commandReactions.length > 0)
      ) {
        throw new RepositoryIdentityError(
          "UNSUPPORTED_ENTITY_TYPE",
          "Only Process Manager and Agent repositories support @Command handlers.",
        );
      }
    }
  },

  /**
   * Returns unique generated schemas by type name.
   *
   * @param schemas Candidate message schemas.
   * @returns Frozen list retaining the last schema for each type name.
   */
  uniqueSchemas(schemas: readonly MessageSchema[]): readonly MessageSchema[] {
    const byTypeName = new Map<string, MessageSchema>();
    for (const schema of schemas) {
      byTypeName.set(schema.typeName, schema);
    }
    return Object.freeze([...byTypeName.values()]);
  },

  /**
   * Adds a value to a map entry, creating its list when absent.
   *
   * @typeParam Key Map key type.
   * @typeParam Value Map value type.
   * @param map Mutable map of value lists.
   * @param key Entry key to update.
   * @param value Value to append.
   */
  pushMapValue<Key, Value>(map: Map<Key, Value[]>, key: Key, value: Value): void {
    const values = map.get(key);

    if (values === undefined) {
      map.set(key, [value]);
      return;
    }

    values.push(value);
  },
};
Object.freeze(RepositoryHandlers);

/**
 * Internal repository routes operations.
 */
const RepositoryRoutes = {
  /**
   * Checks every class-aware route declaration against its receiving Entity.
   *
   * @param registered Entity constructor registered by the repository.
   * @param routes Route declaration options selected for the repository.
   */
  requireRoutingEntities(
    registered: RepositoryEntityType,
    routes: {
      readonly commandRouting?: object;
      readonly eventRouting?: object;
      readonly stateUpdateRouting?: object;
    },
  ): void {
    RepositoryRoutes.requireRoutingEntity(
      registered,
      CommandRoutingInternals.entityType(routes.commandRouting),
      "Command",
    );
    RepositoryRoutes.requireRoutingEntity(
      registered,
      EventRoutingInternals.entityType(routes.eventRouting),
      "Event",
    );
    RepositoryRoutes.requireRoutingEntity(
      registered,
      StateUpdateRoutingInternals.entityType(routes.stateUpdateRouting),
      "State-update",
    );
  },

  /**
   * Rejects class-aware declarations for a different registered Entity constructor.
   *
   * @param registered Entity constructor registered by the repository.
   * @param selected Constructor selected by class-aware declarations, if any.
   * @param kind Command, Event, or state-update route kind for diagnostics.
   */
  requireRoutingEntity(
    registered: RepositoryEntityType,
    selected: RepositoryEntityType | undefined,
    kind: string,
  ): void {
    if (selected !== undefined && selected !== registered) {
      throw new TypeError(
        `${kind} routing Entity class "${selected.name}" does not match "${registered.name}".`,
      );
    }
  },

  /**
   * Builds immutable routing from an Entity constructor and its declarations.
   *
   * @typeParam EntityType Concrete repository Entity constructor.
   * @param entityType Entity constructor receiving signals.
   * @param entityFamily Aggregate, Projection, or Process Manager family.
   * @param metadata Descriptor-derived state metadata.
   * @param handlersOption Registered Entity handler metadata.
   * @param producedEvents Additional Event schemas this repository may emit.
   * @param commandRouting Captured Command route declarations.
   * @param eventRouting Captured Event route declarations.
   * @param stateUpdateRouting Captured state-update route declarations.
   * @param stringifiers Field conversion registry for Event filters.
   * @returns Immutable routing and handler selection operations.
   */
  createRepositoryRouting<EntityType extends RepositoryEntityType>(
    entityType: EntityType,
    entityFamily: EntityFamily,
    metadata: EntityMetadata,
    handlersOption: RepositoryHandlersOption,
    producedEvents: readonly MessageSchema[],
    commandRouting: RoutingDeclarationSnapshot<CommandRoute<RepositoryEntityId<EntityType>>>,
    eventRouting: RoutingDeclarationSnapshot<EventRoute<RepositoryEntityId<EntityType>>>,
    stateUpdateRouting: RoutingDeclarationSnapshot<
      StateUpdateRoute<RepositoryEntityId<EntityType>>
    >,
    stringifiers: StringifierRegistry,
  ): RepositoryRouting<RepositoryEntityId<EntityType>> {
    return RepositoryRoutes.prepareRouting({
      entityType,
      entityFamily,
      metadata,
      handlersOption,
      producedEvents,
      commandRouting,
      eventRouting,
      stateUpdateRouting,
      stringifiers,
    });
  },

  /**
   * Validates handler declarations and assembles routing schemas and selectors.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param input Entity metadata, handlers, and captured routes.
   * @returns Immutable repository routing.
   */
  prepareRouting<Id>(input: RoutingInput<Id>): RepositoryRouting<Id> {
    const handlers = RepositoryHandlers.normalizeHandlers(input.handlersOption);
    RepositoryHandlers.validateHandlers(input.entityType, input.metadata, handlers);
    const readiness = RepositoryRoutes.readiness(handlers);
    const schemas = RepositoryRoutes.routingSchemas(
      handlers,
      input.producedEvents,
      input.entityFamily,
    );
    RepositoryRoutes.validateStateSchemas(input.entityFamily, input.metadata, schemas.state);
    const stateSubscriptions = RepositoryRoutes.stateSubscriptions(handlers);
    const filters = RepositoryRoutes.routingFilters(
      handlers,
      schemas.event,
      readiness.event,
      input.stringifiers,
    );
    const routes = RepositoryRoutes.routingMaps(
      schemas,
      input.commandRouting,
      input.eventRouting,
      input.stateUpdateRouting,
      input.metadata.idField,
    );
    return RepositoryRoutes.freezeRouting(
      schemas,
      readiness,
      stateSubscriptions,
      filters,
      routes,
      input.metadata.idField,
    );
  },

  /**
   * Builds Command and Event handler readiness lookups when handlers exist.
   *
   * @param handlers Registered Entity handler metadata.
   * @returns Readiness lookups, or absent lookups for no handlers.
   */
  readiness(handlers: readonly EntityHandlersMetadata[]): RoutingReadiness {
    return handlers.length === 0
      ? { command: undefined, event: undefined }
      : {
          command: CommandRegistrationReadiness.fromEntityHandlers(handlers),
          event: EventRegistrationReadiness.fromEntityHandlers(handlers),
        };
  },

  /**
   * Collects accepted and produced message schemas.
   *
   * @param handlers Registered Entity handler metadata.
   * @param producedEvents Additional Event schemas this repository may emit.
   * @param entityFamily Aggregate, Process Manager, Projection, or Agent family.
   * @returns Schema groups used to build routes.
   */
  routingSchemas(
    handlers: readonly EntityHandlersMetadata[],
    producedEvents: readonly MessageSchema[],
    entityFamily: EntityFamily,
  ): RoutingSchemas {
    const accepted = RepositoryRoutes.acceptedSchemas(handlers);
    const produced = RepositoryRoutes.producedSchemas(handlers, producedEvents);
    const outcomes =
      entityFamily === "agent" ? [ModelCallSucceededSchema, ModelCallFailedSchema] : [];
    return {
      ...accepted,
      event: RepositoryHandlers.uniqueSchemas([...accepted.event, ...outcomes]),
      ...produced,
    };
  },

  /**
   * Collects Command, Event, and state schemas accepted by handlers.
   *
   * @param handlers Registered Entity handler metadata.
   * @returns Deduplicated accepted schema groups.
   */
  acceptedSchemas(handlers: readonly EntityHandlersMetadata[]) {
    const command = RepositoryHandlers.uniqueSchemas(
      handlers.flatMap((handler) => [
        ...handler.commandAssignments.map((assignment) => assignment.schema),
        ...handler.commandSubstitutions.map((substitution) => substitution.schema),
      ]),
    );
    const event = RepositoryHandlers.uniqueSchemas(
      handlers.flatMap((handler) => [
        ...handler.commandReactions.map((reaction) => reaction.schema),
        ...handler.eventSubscriptions.map((subscription) => subscription.schema),
        ...handler.eventReactions.map((reaction) => reaction.schema),
      ]),
    );
    const state = RepositoryHandlers.uniqueSchemas(
      handlers.flatMap((handler) =>
        handler.stateSubscriptions.map((subscription) => subscription.schema),
      ),
    ) as readonly DescriptorMessageSchema[];
    return { command, event, state };
  },

  /**
   * Collects schemas for Events and Commands handlers may produce.
   *
   * @param handlers Registered Entity handler metadata.
   * @param explicitEvents Additional Event schemas configured on the repository.
   * @returns Deduplicated produced Event and Command schema groups.
   */
  producedSchemas(
    handlers: readonly EntityHandlersMetadata[],
    explicitEvents: readonly MessageSchema[],
  ) {
    const producedEvent = RepositoryHandlers.uniqueSchemas([
      ...explicitEvents,
      ...handlers.flatMap((handler) => [
        ...handler.commandAssignments.flatMap((value) =>
          RepositoryHandlers.handlerEmittedSchemas(value),
        ),
        ...handler.commandAssignments.flatMap((value) =>
          RepositoryHandlers.handlerThrownSchemas(value),
        ),
        ...handler.commandSubstitutions.flatMap((value) =>
          RepositoryHandlers.handlerThrownSchemas(value),
        ),
        ...handler.eventReactions.flatMap((value) =>
          RepositoryHandlers.handlerEmittedSchemas(value),
        ),
      ]),
    ]);
    const producedCommand = RepositoryHandlers.uniqueSchemas(
      handlers.flatMap((handler) => [
        ...handler.commandSubstitutions.flatMap((value) =>
          RepositoryHandlers.handlerEmittedSchemas(value),
        ),
        ...handler.commandReactions.flatMap((value) =>
          RepositoryHandlers.handlerEmittedSchemas(value),
        ),
      ]),
    );
    return { producedEvent, producedCommand };
  },

  /**
   * Rejects state subscriptions outside Projections or to the same state type.
   *
   * @param entityFamily Repository Entity family.
   * @param metadata Descriptor-derived state metadata.
   * @param schemas Subscribed Entity state schemas.
   */
  validateStateSchemas(
    entityFamily: EntityFamily,
    metadata: EntityMetadata,
    schemas: readonly DescriptorMessageSchema[],
  ): void {
    if (entityFamily !== "projection" && schemas.length > 0) {
      throw new Error("Entity state subscriptions are supported only by Projection repositories.");
    }
    if (schemas.some((schema) => schema.typeName === metadata.schema.typeName)) {
      throw new Error(
        "A Projection cannot subscribe to updates of its repository state because each " +
          "resulting update would be routed back to the same repository.",
      );
    }
  },

  /**
   * Builds Event filters for reactors, subscribers, and Command reactions.
   *
   * @param handlers Registered Entity handler metadata.
   * @param eventSchemas Accepted Event schemas.
   * @param readiness Event handler readiness lookup, when present.
   * @param stringifiers Field conversion registry for filters.
   * @returns Compiled Event filter groups.
   */
  routingFilters(
    handlers: readonly EntityHandlersMetadata[],
    eventSchemas: readonly MessageSchema[],
    readiness: EventRegistrationReadinessLookup | undefined,
    stringifiers: StringifierRegistry,
  ): RoutingFilters {
    const commandReactionMap = RepositoryHandlers.createCommandReactionMap(handlers);
    const subscribers = RepositoryHandlers.readinessMap(
      eventSchemas,
      (typeName) => readiness?.findEventSubscribers(typeName) ?? [],
    );
    const reactors = RepositoryHandlers.readinessMap(
      eventSchemas,
      (typeName) => readiness?.findEventReactors(typeName) ?? [],
    );
    return {
      commandReactionMap,
      commandReactions: RepositoryHandlers.createEventFilterPlans(commandReactionMap, stringifiers),
      eventSubscribers: RepositoryHandlers.createEventFilterPlans(subscribers, stringifiers),
      eventReactors: RepositoryHandlers.createEventFilterPlans(reactors, stringifiers),
    };
  },

  /**
   * Resolves captured custom routes for each accepted signal schema.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted signal and state schemas.
   * @param command Captured Command route declarations.
   * @param event Captured Event route declarations.
   * @param state Captured state-update route declarations.
   * @param idField Canonical target Entity ID field.
   * @returns Custom route maps by schema.
   */
  routingMaps<Id>(
    schemas: RoutingSchemas,
    command: RoutingDeclarationSnapshot<CommandRoute<Id>>,
    event: RoutingDeclarationSnapshot<EventRoute<Id>>,
    state: RoutingDeclarationSnapshot<StateUpdateRoute<Id>>,
    idField: DescriptorFieldMetadata,
  ): RoutingMaps<Id> {
    return {
      command: RepositoryRoutes.resolveCommandRoutes(schemas.command, command),
      event: RepositoryRoutes.resolveEventRoutes(schemas.event, event),
      state: RepositoryRoutes.resolveStateRoutes(schemas.state, state, idField),
    };
  },

  /**
   * Creates immutable schema sets, handler selectors, and signal route operations.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted and produced schema groups.
   * @param readiness Handler readiness lookups.
   * @param stateSubscriptions State subscribers by source type.
   * @param filters Compiled Event filter groups.
   * @param routes Custom route maps by schema.
   * @param idField Canonical target Entity ID field.
   * @returns Immutable repository routing.
   */
  freezeRouting<Id>(
    schemas: RoutingSchemas,
    readiness: RoutingReadiness,
    stateSubscriptions: ReadonlyMap<string, RepositoryStateSubscribers>,
    filters: RoutingFilters,
    routes: RoutingMaps<Id>,
    idField: DescriptorFieldMetadata,
  ): RepositoryRouting<Id> {
    return Object.freeze({
      commandSchemas: schemas.command,
      eventSchemas: schemas.event,
      producedEventSchemas: schemas.producedEvent,
      producedCommandSchemas: schemas.producedCommand,
      commandReadiness: readiness.command,
      eventReadiness: readiness.event,
      stateSchemas: schemas.state,
      stateSubscriptions,
      ...RepositoryRoutes.handlerSelectors(filters),
      ...RepositoryRoutes.routeSelectors(
        schemas,
        readiness,
        stateSubscriptions,
        filters,
        routes,
        idField,
      ),
    });
  },

  /**
   * Builds filter-aware selectors for Command reactions and Event handlers.
   *
   * @param filters Compiled Event filter groups.
   * @returns Functions that select matching handler registrations.
   */
  handlerSelectors(
    filters: RoutingFilters,
  ): Pick<RepositoryRouting, "commandReactions" | "eventReactors" | "eventSubscribers"> {
    return {
      commandReactions: (typeName, message) =>
        RepositoryRoutes.selectHandlers(filters.commandReactions, typeName, message),
      eventReactors: (typeName, message) =>
        RepositoryRoutes.selectHandlers(filters.eventReactors, typeName, message),
      eventSubscribers: (typeName, message) =>
        RepositoryRoutes.selectHandlers(filters.eventSubscribers, typeName, message),
    };
  },

  /**
   * Finds handlers matching Event message fields.
   *
   * @typeParam Value Handler registration selected by the filter.
   * @param filters Compiled filter plans indexed by Event type.
   * @param typeName Source Event type name.
   * @param message Decoded Event message.
   * @returns Matching handler registrations.
   */
  selectHandlers<Value>(
    filters: ReadonlyMap<string, EventHandlerFilterPlan<Value>>,
    typeName: string,
    message: unknown,
  ): readonly Value[] {
    return filters.get(typeName)?.select(message) ?? Object.freeze([]);
  },

  /**
   * Builds Command, Event, and state-update route functions.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted signal and state schemas.
   * @param readiness Handler readiness lookups.
   * @param stateSubscriptions State subscribers by source type.
   * @param filters Compiled Event filter groups.
   * @param routes Custom route maps by schema.
   * @param idField Canonical target Entity ID field.
   * @returns Route functions for repository dispatch.
   */
  routeSelectors<Id>(
    schemas: RoutingSchemas,
    readiness: RoutingReadiness,
    stateSubscriptions: ReadonlyMap<string, RepositoryStateSubscribers>,
    filters: RoutingFilters,
    routes: RoutingMaps<Id>,
    idField: DescriptorFieldMetadata,
  ): Pick<RepositoryRouting<Id>, "routeCommand" | "routeEvent" | "routeStateUpdate"> {
    return {
      routeCommand: RepositoryRoutes.commandSelector(schemas, readiness, routes, idField),
      routeEvent: RepositoryRoutes.eventSelector(schemas, readiness, filters, routes, idField),
      routeStateUpdate: RepositoryRoutes.stateSelector(
        schemas,
        stateSubscriptions,
        routes,
        idField,
      ),
    };
  },

  /**
   * Builds a Command route function from readiness and custom declarations.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted Command schemas.
   * @param readiness Command handler readiness lookup.
   * @param routes Custom route maps by schema.
   * @param idField Canonical target Entity ID field.
   * @returns Function that routes one Command.
   */
  commandSelector<Id>(
    schemas: RoutingSchemas,
    readiness: RoutingReadiness,
    routes: RoutingMaps<Id>,
    idField: DescriptorFieldMetadata,
  ): (
    command: Command,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ) => Promise<RepositoryCommandRoute<Id>> {
    return (command, reads) =>
      RepositoryRoutes.routeCommand(
        command,
        readiness.command,
        schemas.command,
        idField,
        routes.command,
        reads,
      );
  },

  /**
   * Builds an Event route function from readiness and custom declarations.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted Event schemas.
   * @param readiness Event handler readiness lookup.
   * @param filters Compiled Event filter groups.
   * @param routes Custom route maps by schema.
   * @param idField Canonical target Entity ID field.
   * @returns Function that routes one Event.
   */
  eventSelector<Id>(
    schemas: RoutingSchemas,
    readiness: RoutingReadiness,
    filters: RoutingFilters,
    routes: RoutingMaps<Id>,
    idField: DescriptorFieldMetadata,
  ): (
    event: Event,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ) => Promise<RepositoryEventRoute<Id>> {
    return (event, reads) =>
      RepositoryRoutes.routeEvent(
        event,
        readiness.event,
        filters.commandReactionMap,
        schemas.event,
        idField,
        routes.event,
        reads,
      );
  },

  /**
   * Builds a state-update route function for Projection subscriptions.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Subscribed state schemas.
   * @param subscriptions State subscribers by source type.
   * @param routes Custom state-update routes by schema.
   * @param idField Canonical target Entity ID field.
   * @returns Function that routes one state-change Event.
   */
  stateSelector<Id>(
    schemas: RoutingSchemas,
    subscriptions: ReadonlyMap<string, RepositoryStateSubscribers>,
    routes: RoutingMaps<Id>,
    idField: DescriptorFieldMetadata,
  ): (
    event: Event,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ) => Promise<RepositoryStateUpdateRoute<Id> | undefined> {
    return (event, reads) =>
      RepositoryRoutes.routeStateUpdate(
        event,
        schemas.state,
        subscriptions,
        idField,
        routes.state,
        reads,
      );
  },

  /**
   * Routes a Command to its registered assignee and target Entity ID.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param command Command envelope to route.
   * @param readiness Command handler readiness lookup.
   * @param schemas Accepted Command schemas.
   * @param targetIdField Canonical target Entity ID field.
   * @param commandRoutes Custom Command routes by schema.
   * @param reads Query access for this routing invocation.
   * @returns Deferred Command route for one target.
   */
  async routeCommand<Id>(
    command: Command,
    readiness: CommandRegistrationReadinessLookup | undefined,
    schemas: readonly MessageSchema[],
    targetIdField: DescriptorFieldMetadata,
    commandRoutes: ReadonlyMap<MessageSchema, CommandRoute<Id>>,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryCommandRoute<Id>> {
    const message = command.message;
    if (message === undefined || AnyPacker.typeName(message) === "") {
      throw new Error("Repository command routing requires a valid command.message.typeUrl.");
    }

    const schema = RepositoryRoutes.commandSchema(message, schemas, readiness);

    const candidateId = await RepositoryRoutes.commandCandidateId(
      message,
      schema,
      command.context,
      commandRoutes.get(schema),
      targetIdField,
      reads,
    );

    return Object.freeze({
      entityId: RepositoryRoutes.readRouteId(candidateId, targetIdField, "command") as Id,
      messageFullTypeName: schema.typeName,
      invocation: "deferred",
    });
  },

  /**
   * Resolves a registered Command schema with an assignee.
   *
   * @param message Packed Command payload.
   * @param schemas Registered Command schemas.
   * @param readiness Assignee registry.
   * @returns Schema with a registered assignee.
   */
  commandSchema(
    message: NonNullable<Command["message"]>,
    schemas: readonly MessageSchema[],
    readiness: CommandRegistrationReadinessLookup | undefined,
  ): MessageSchema {
    const schema = RepositoryRoutes.schemaForTypeName(
      schemas,
      AnyPacker.typeName(message),
      "command",
    );
    if (readiness?.findCommandAssignee(schema.typeName) === undefined)
      throw new Error(`Repository command routing has no assignee for "${schema.typeName}".`);
    return schema;
  },

  /**
   * Applies a custom Command route or checks its default first-field ID.
   *
   * @typeParam Id Repository ID type.
   * @param message Command payload.
   * @param schema Command schema.
   * @param context Command context.
   * @param route Custom route, if registered.
   * @param targetIdField Entity ID field.
   * @param reads Repository query access.
   * @returns Selected Entity ID.
   */
  async commandCandidateId<Id>(
    message: NonNullable<Command["message"]>,
    schema: MessageSchema,
    context: Command["context"],
    route: CommandRoute<Id> | undefined,
    targetIdField: DescriptorFieldMetadata,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<unknown> {
    if (route !== undefined)
      return RepositoryRoutes.callCommandRoute(route, message, schema, context, reads);
    const firstValue = RepositoryRoutes.readFirstFieldId(message, schema, "command");
    const first = schema.fields[0];
    if (first === undefined || !RepositoryRoutes.compatibleStateIdField(first, targetIdField))
      throw new Error(
        "Repository command routing requires a compatible first-field ID or explicit route.",
      );
    return firstValue;
  },

  /**
   * Resolves custom Command routes for registered schemas.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted Command schemas.
   * @param routing Captured Command route declarations.
   * @returns Custom Command routes by schema.
   */
  resolveCommandRoutes<Id>(
    schemas: readonly MessageSchema[],
    routing: RoutingDeclarationSnapshot<CommandRoute<Id>>,
  ): ReadonlyMap<MessageSchema, CommandRoute<Id>> {
    const routes = new Map<MessageSchema, CommandRoute<Id>>();
    RoutingDeclarations.validate(routing, schemas, "command");

    for (const schema of schemas) {
      const route = RoutingDeclarations.select(routing, schema);
      if (route !== undefined) routes.set(schema, route);
    }
    return routes;
  },

  /**
   * Calls a custom Command route with a decoded message and context.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param route Registered custom route.
   * @param message Packed Command payload.
   * @param schema Registered Command schema.
   * @param context Source Command context, when present.
   * @param reads Query access for this routing invocation.
   * @returns Candidate target Entity ID.
   */
  async callCommandRoute<Id>(
    route: CommandRoute<Id>,
    message: NonNullable<Command["message"]>,
    schema: MessageSchema,
    context: Command["context"] | undefined,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<Id> {
    const unpacked = AnyPacker.tryUnpack(message, schema);
    if (unpacked === undefined) {
      throw new Error("Repository command routing requires a readable Command message.");
    }
    return await route(unpacked, context ?? create(CommandContextSchema), reads);
  },

  /**
   * Routes an Event to interested Entity IDs using custom or default routing.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param event Event envelope to route.
   * @param readiness Event handler readiness lookup.
   * @param commandReactions Command reactions by Event type.
   * @param schemas Accepted Event schemas.
   * @param targetIdField Canonical target Entity ID field.
   * @param eventRoutes Custom Event routes by schema.
   * @param reads Query access for this routing invocation.
   * @returns Deferred Event route with target IDs.
   */
  async routeEvent<Id>(
    event: Event,
    readiness: EventRegistrationReadinessLookup | undefined,
    commandReactions: RepositoryCommandReactions,
    schemas: readonly MessageSchema[],
    targetIdField: DescriptorFieldMetadata,
    eventRoutes: ReadonlyMap<MessageSchema, EventRoute<Id>>,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryEventRoute<Id>> {
    const message = event.message;
    const typeName = AnyPacker.typeName(message);
    if (message === undefined || !typeName)
      throw new Error("Repository event routing requires a valid event.message.typeUrl.");
    const schema = RepositoryRoutes.schemaForTypeName(schemas, typeName, "event");
    if (!RepositoryRoutes.hasEventReceiver(schema.typeName, commandReactions, readiness))
      throw new Error(`Repository event routing has no receiver for "${schema.typeName}".`);
    const route = eventRoutes.get(schema);
    const entityIds =
      route === undefined
        ? [RepositoryRoutes.readEventEntityId(event, message, schema, targetIdField) as Id]
        : await RepositoryRoutes.callEventRoute(
            route,
            message,
            schema,
            event.context,
            targetIdField,
            reads,
          );
    return Object.freeze({
      entityIds: Object.freeze([...entityIds]),
      messageFullTypeName: schema.typeName,
      invocation: "deferred",
    });
  },

  /**
   * Routes only the exact typed Agent destination carried by a model outcome.
   *
   * @param repository Receiving Agent repository.
   * @param event Model reply or rejection Event.
   * @returns An exact target, no targets for another Agent type, or undefined for other Events.
   */
  modelOutcomeRoute(repository: RepositoryView, event: Event): RepositoryEventRoute | undefined {
    if (repository.entityFamily !== "agent" || event.message === undefined) return undefined;
    const schema = [ModelCallSucceededSchema, ModelCallFailedSchema].find(
      (candidate) => candidate.typeName === AnyPacker.typeName(event.message),
    );
    if (schema === undefined) return undefined;
    const routing = repositoryRoutings.get(repository);
    if (!routing?.eventSchemas.some((candidate) => candidate.typeName === schema.typeName))
      return undefined;
    const replied = AnyPacker.tryUnpack(event.message, ModelCallSucceededSchema);
    const failed = AnyPacker.tryUnpack(event.message, ModelCallFailedSchema);
    const call = replied?.call ?? failed?.call;
    if (call?.agent?.entityId === undefined || call.replyContext === undefined)
      throw new TypeError("Model outcome has no exact Agent destination.");
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Model outcome Agent repository is inactive.");
    const entityIds = RepositoryRoutes.modelOutcomeTargets(repository, runtime, event, call);
    return Object.freeze({
      entityIds: Object.freeze(entityIds),
      messageFullTypeName: schema.typeName,
      invocation: "deferred",
    });
  },

  /**
   * Checks trusted outcome metadata and decodes the exact typed Agent destination.
   *
   * @param repository Receiving Agent repository.
   * @param runtime Active Bounded Context runtime.
   * @param event Outcome Event with trusted actor metadata.
   * @param call Model call carried by the Event.
   * @returns One exact target or no targets for a different Agent state type.
   */
  modelOutcomeTargets(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    event: Event,
    call: ModelCall,
  ): readonly unknown[] {
    if (call.replyContext?.value !== runtime.context.name)
      throw new TypeError("Model outcome reply Bounded Context differs from recipient.");
    const tenant = RepositoryTenants.readEventTenant(event);
    if (
      (tenant === undefined) !== (call.tenant === undefined) ||
      (tenant !== undefined &&
        call.tenant !== undefined &&
        !equals(TenantIdSchema, tenant, call.tenant))
    )
      throw new TypeError("Model outcome tenant differs from trusted Event metadata.");
    if (AnyPacker.typeNameFrom(call.agent?.stateTypeName) !== repository.stateSchema.typeName)
      return [];
    const packedId = call.agent?.entityId;
    if (packedId === undefined) throw new TypeError("Model outcome Agent ID is absent.");
    const input = RepositoryStorage.entityStorageInput(
      repository,
      RepositoryTenants.storageContextForTenant(runtime.context, tenant),
    );
    const id = input.id.unpack(packedId);
    if (id === undefined || !PackedIdentity.equal(input.id.pack(id), packedId))
      throw new TypeError("Model outcome Agent identifier is not the registered typed ID.");
    return [id];
  },

  /**
   * Determines whether a model reply or rejection has its payload type name.
   *
   * @param event Domain Event to inspect.
   * @returns Whether the Event carries a model outcome.
   */
  isModelOutcome(event: Event): boolean {
    return [ModelCallSucceededSchema, ModelCallFailedSchema].some(
      (schema) => AnyPacker.typeName(event.message) === schema.typeName,
    );
  },

  /**
   * Records an outcome with a valid Agent destination but no matching handler.
   *
   * @param repository Receiving Entity repository.
   * @param runtime Bounded Context publication services.
   * @param route Exact Event destination.
   * @param event Unmatched model outcome.
   */
  reportUnmatchedModelOutcome(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    route: RepositoryEventRoute,
    event: Event,
  ): void {
    if (
      repository.entityFamily !== "agent" ||
      route.entityIds.length === 0 ||
      !RepositoryRoutes.isModelOutcome(event)
    )
      return;
    runtime.publisher.reportFailure(
      "event",
      event,
      new Error("Model outcome has no matching Agent handler."),
    );
  },

  /**
   * Checks whether any registered Event receptor accepts a message type.
   *
   * @param typeName Full generated Event type name.
   * @param reactions Command reactions registered by Event type.
   * @param readiness Event receptor readiness lookup.
   * @returns Whether at least one receptor accepts the type.
   */
  hasEventReceiver(
    typeName: string,
    reactions: ReadonlyMap<
      string,
      readonly RegisteredHandlerMetadata<CommandReactionHandlerMetadata>[]
    >,
    readiness: EventRegistrationReadinessLookup | undefined,
  ): boolean {
    return (
      (reactions.get(typeName)?.length ?? 0) > 0 ||
      (readiness?.findEventSubscribers(typeName).length ?? 0) > 0 ||
      (readiness?.findEventReactors(typeName).length ?? 0) > 0
    );
  },

  /**
   * Resolves custom Event routes for registered schemas.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Accepted Event schemas.
   * @param routing Captured Event route declarations.
   * @returns Custom Event routes by schema.
   */
  resolveEventRoutes<Id>(
    schemas: readonly MessageSchema[],
    routing: RoutingDeclarationSnapshot<EventRoute<Id>>,
  ): ReadonlyMap<MessageSchema, EventRoute<Id>> {
    const routes = new Map<MessageSchema, EventRoute<Id>>();
    RoutingDeclarations.validate(routing, schemas, "event");

    for (const schema of schemas) {
      const route = RoutingDeclarations.select(routing, schema);
      if (route !== undefined) routes.set(schema, route);
    }
    return routes;
  },

  /**
   * Groups state subscribers by source Entity type name.
   *
   * @param handlers Registered Entity handler metadata.
   * @returns Frozen subscriber lists indexed by state type.
   */
  stateSubscriptions(
    handlers: readonly EntityHandlersMetadata[],
  ): ReadonlyMap<string, readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[]> {
    const byType = new Map<string, RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[]>();
    for (const entityHandlers of handlers) {
      for (const handler of entityHandlers.stateSubscriptions) {
        RepositoryHandlers.pushMapValue(
          byType,
          handler.messageFullTypeName,
          Object.freeze({
            entityHandlers,
            entityType: entityHandlers.entityType,
            entity: entityHandlers.entity,
            handler,
          }),
        );
      }
    }
    return new Map(
      [...byType].map(([typeName, subscriptions]) => [typeName, Object.freeze([...subscriptions])]),
    );
  },

  /**
   * Resolves state-update routes and checks default ID compatibility.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param schemas Subscribed source Entity state schemas.
   * @param routing Captured state-update route declarations.
   * @param targetIdField Canonical Projection ID field.
   * @returns Custom state-update routes by schema.
   */
  resolveStateRoutes<Id>(
    schemas: readonly DescriptorMessageSchema[],
    routing: RoutingDeclarationSnapshot<StateUpdateRoute<Id>>,
    targetIdField: DescriptorFieldMetadata,
  ): ReadonlyMap<DescriptorMessageSchema, StateUpdateRoute<Id>> {
    const routes = new Map<DescriptorMessageSchema, StateUpdateRoute<Id>>();
    RoutingDeclarations.validate(routing, schemas, "state-update");
    for (const schema of schemas) {
      const route = RoutingDeclarations.select(routing, schema);
      if (route !== undefined) routes.set(schema, route);
      else if (
        !schema.fields.some((field) =>
          RepositoryRoutes.compatibleStateIdField(field, targetIdField),
        )
      ) {
        throw new Error(
          `Repository state-update routing has no compatible field in "${schema.typeName}".`,
        );
      }
    }
    return routes;
  },

  /**
   * Routes a System Event state update to interested Projections.
   *
   * @typeParam Id Projection identifier type.
   * @param event Entity state-change System Event.
   * @param schemas Subscribed source state schemas.
   * @param subscriptions State subscribers by source type.
   * @param targetIdField Canonical Projection ID field.
   * @param routes Custom state-update routes by schema.
   * @param reads Query access for this routing invocation.
   * @returns Route and decoded state, or `undefined` when uninterested.
   */
  async routeStateUpdate<Id>(
    event: Event,
    schemas: readonly DescriptorMessageSchema[],
    subscriptions: RepositoryStateSubscriptionMap,
    targetIdField: DescriptorFieldMetadata,
    routes: ReadonlyMap<DescriptorMessageSchema, StateUpdateRoute<Id>>,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<RepositoryStateUpdateRoute<Id> | undefined> {
    const operation = "Repository state-update routing";
    const update = RepositoryRoutes.decodeStateUpdate(event, schemas, operation);
    const candidates = subscriptions.get(update?.schema.typeName ?? "") ?? [];
    const interested = RepositoryRoutes.stateSubscribers(candidates);
    if (update === undefined || interested.length === 0) return undefined;
    const { schema, state } = update;
    const route = routes.get(schema);
    const candidateIds =
      route === undefined
        ? [RepositoryRoutes.firstCompatibleId(state, schema, targetIdField, "state update") as Id]
        : await RepositoryRoutes.callStateUpdateRoute(
            route,
            state,
            event.context,
            targetIdField,
            reads,
          );
    return Object.freeze({
      entityIds: Object.freeze([...candidateIds]),
      messageFullTypeName: schema.typeName,
      state,
      subscribers: interested,
      invocation: "deferred",
    });
  },

  /**
   * Finds subscribers registered for a source state type.
   *
   * @param candidates Subscribers registered for one source state type.
   * @returns Frozen matching subscriber list.
   */
  stateSubscribers(
    candidates: readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[],
  ): readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[] {
    return Object.freeze([...candidates]);
  },

  /**
   * Decodes the new Entity state carried by a state-change System Event.
   *
   * @param event Candidate System Event.
   * @param schemas Subscribed source state schemas.
   * @param operation Operation name for diagnostics.
   * @returns Decoded schema and state, or `undefined` for unrelated Events.
   */
  decodeStateUpdate(
    event: Event,
    schemas: readonly DescriptorMessageSchema[],
    operation: string,
  ): { readonly schema: DescriptorMessageSchema; readonly state: Message } | undefined {
    const message = event.message;
    if (AnyPacker.typeName(message) !== EntityLog.EntityStateChangedSchema.typeName) {
      throw new Error(`${operation} requires an EntityStateChanged System event.`);
    }
    const changed = AnyPacker.tryUnpack(message, EntityLog.EntityStateChangedSchema);
    const packedState = changed?.newState;
    if (packedState === undefined || AnyPacker.typeName(packedState) === "") {
      throw new Error(`${operation} requires EntityStateChanged.newState.`);
    }
    const schema = schemas.find(
      (candidate) => candidate.typeName === AnyPacker.typeName(packedState),
    );
    if (schema === undefined) return undefined;
    const state = AnyPacker.tryUnpack(packedState, schema);
    if (state === undefined) throw new Error(`${operation} requires a readable Entity state.`);
    return Object.freeze({ schema, state });
  },

  /**
   * Calls a custom state-update route and validates its target IDs.
   *
   * @typeParam Id Projection identifier type.
   * @param route Registered state-update route.
   * @param state Decoded source Entity state.
   * @param context Source Event context, when present.
   * @param targetIdField Canonical Projection ID field.
   * @param reads Query access for this routing invocation.
   * @returns Validated Projection target IDs.
   */
  async callStateUpdateRoute<Id>(
    route: StateUpdateRoute<Id>,
    state: Message,
    context: Event["context"] | undefined,
    targetIdField: DescriptorFieldMetadata,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<readonly Id[]> {
    const candidates = await route(state, context ?? create(EventContextSchema), reads);
    if (!Array.isArray(candidates))
      throw new Error("Repository state-update routing requires an array of Entity IDs.");
    const unique = new Map<string, Id>();
    for (const candidate of candidates) {
      const id = RepositoryRoutes.readRouteId(candidate, targetIdField, "state update") as Id;
      const key = InboxTargets.key(InboxMessages.inboxTargetId(id, targetIdField));
      if (!unique.has(key)) unique.set(key, structuredClone(id));
    }
    const recipients = Object.freeze([...unique.values()]);
    return recipients;
  },

  /**
   * Calls a custom Event route and validates its target IDs.
   *
   * @typeParam Id Repository Entity identifier type.
   * @param route Registered custom Event route.
   * @param message Packed Event payload.
   * @param schema Registered Event schema.
   * @param context Source Event context, when present.
   * @param targetIdField Canonical target Entity ID field.
   * @param reads Query access for this routing invocation.
   * @returns Validated target Entity IDs.
   */
  async callEventRoute<Id>(
    route: EventRoute<Id>,
    message: NonNullable<Event["message"]>,
    schema: MessageSchema,
    context: Event["context"] | undefined,
    targetIdField: DescriptorFieldMetadata,
    reads: RepositoryReadQueries<RepositoryEntityType>,
  ): Promise<readonly Id[]> {
    const unpacked = AnyPacker.tryUnpack(message, schema);
    if (unpacked === undefined) {
      throw new Error("Repository event routing requires a readable Event message.");
    }
    const candidates = await route(unpacked, context ?? create(EventContextSchema), reads);
    if (!Array.isArray(candidates)) {
      throw new Error("Repository event routing requires an array of Entity IDs.");
    }

    const unique = new Map<string, Id>();
    for (const candidate of candidates) {
      const id = RepositoryRoutes.readRouteId(candidate, targetIdField, "event") as Id;
      const key = InboxTargets.key(InboxMessages.inboxTargetId(id, targetIdField));
      if (!unique.has(key)) unique.set(key, structuredClone(id));
    }
    const recipients = Object.freeze([...unique.values()]);
    return recipients;
  },

  /**
   * Records a warning for a large final route without changing its recipients.
   *
   * @param signal Signal type selected by the route.
   * @param repository Receiving repository and its registered environment.
   * @param count Distinct validated recipient count.
   */
  warnLargeRoute(signal: string, repository: RepositoryView, count: number): void {
    if (count <= 1_000) return;
    const environment = repositoryRuntimes.get(repository)?.environment;
    if (environment === undefined) return;
    emitServerWarning(
      serverEnvironmentAccess.loggerFor(environment),
      `Routing ${signal} to ${String(count)} recipients in repository ${repository.stateFullTypeName}.`,
      { operation: "repository.route", count, entityType: repository.stateFullTypeName },
    );
  },

  /**
   * Finds a registered message schema by its type name.
   *
   * @param schemas Accepted message schemas.
   * @param typeName Packed message type name.
   * @param signalKind Signal name for diagnostics.
   * @returns Matching generated schema.
   */
  schemaForTypeName(
    schemas: readonly MessageSchema[],
    typeName: string,
    signalKind: "command" | "event" | "state update",
  ): MessageSchema {
    const schema = schemas.find((candidate) => candidate.typeName === typeName);

    if (schema === undefined) {
      throw new Error(`Repository ${signalKind} routing has no schema for "${typeName}".`);
    }

    return schema;
  },

  /**
   * Reads the default target ID from a decoded signal's first field.
   *
   * @param message Packed Command or Event payload.
   * @param schema Generated payload schema.
   * @param signalKind Signal name for validation.
   * @returns Nonempty first-field value.
   */
  readFirstFieldId(
    message: NonNullable<Command["message"]>,
    schema: MessageSchema,
    signalKind: "command" | "event",
  ): unknown {
    const unpacked = AnyPacker.tryUnpack(message, schema);
    const firstField = schema.fields[0];

    if (unpacked === undefined || firstField === undefined) {
      throw new Error(`Repository ${signalKind} routing requires a readable first field.`);
    }

    if (firstField.fieldKind === "list" || firstField.fieldKind === "map") {
      throw new Error(`Repository ${signalKind} routing requires a singular non-map first field.`);
    }

    const value = (unpacked as Record<string, unknown>)[firstField.localName];
    if (value === undefined || value === null || RepositoryRoutes.isBlankRouteId(value)) {
      throw new Error(`Repository ${signalKind} routing requires a non-empty first field.`);
    }
    if (signalKind === "command" && (value === 0 || value === false)) {
      throw new Error("Repository command routing requires a non-default first field.");
    }

    return value;
  },

  /**
   * Reads the first state field compatible with a Projection target ID.
   *
   * @param state Decoded source Entity state.
   * @param schema Source state schema.
   * @param targetIdField Canonical Projection ID field.
   * @param signalKind State-update name for validation.
   * @returns Validated Projection target ID.
   */
  firstCompatibleId(
    state: Message,
    schema: MessageSchema,
    targetIdField: DescriptorFieldMetadata,
    signalKind: "state update",
  ): unknown {
    const field = schema.fields.find((candidate) =>
      RepositoryRoutes.compatibleStateIdField(candidate, targetIdField),
    );
    if (field === undefined)
      throw new Error("Repository state-update routing requires a compatible state field.");
    const value = (state as Record<string, unknown>)[field.localName];
    return RepositoryRoutes.readRouteId(value, targetIdField, signalKind);
  },

  /**
   * Checks whether a source state field can route to the target ID type.
   *
   * @param field Candidate source state field.
   * @param targetIdField Canonical target Entity ID field.
   * @returns Whether message or primitive ID types match.
   */
  compatibleStateIdField(
    field: MessageSchema["fields"][number],
    targetIdField: DescriptorFieldMetadata,
  ): boolean {
    if (field.fieldKind === "list" || field.fieldKind === "map") return false;
    const target = targetIdField.descriptor;
    if (
      field.fieldKind === "message" &&
      target.fieldKind === "message" &&
      ![
        StringValueSchema,
        Int32ValueSchema,
        UInt32ValueSchema,
        Int64ValueSchema,
        UInt64ValueSchema,
      ].some((wrapper) => wrapper.typeName === field.message.typeName)
    )
      return field.message.typeName === target.message.typeName;
    if (field.fieldKind === "enum" || target.fieldKind === "enum")
      return (
        field.fieldKind === "enum" &&
        target.fieldKind === "enum" &&
        field.enum.typeName === target.enum.typeName
      );
    try {
      return entityIdKind(field) === entityIdKind(target);
    } catch {
      return false;
    }
  },

  /**
   * Checks whether a candidate route ID is blank text.
   *
   * @param value Candidate identifier value.
   * @returns Whether the value is an empty or whitespace string.
   */
  isBlankRouteId(value: unknown): boolean {
    const id = PrimitiveIds.readFinite(value);

    return typeof id === "string" && id.trim().length === 0;
  },

  /**
   * Reads a compatible producer ID or the Event payload's first-field ID.
   *
   * @param event Source Event envelope.
   * @param message Packed Event payload.
   * @param schema Generated Event schema.
   * @param targetIdField Canonical target Entity ID field.
   * @returns Validated target Entity ID.
   */
  readEventEntityId(
    event: Event,
    message: NonNullable<Event["message"]>,
    schema: MessageSchema,
    targetIdField: DescriptorFieldMetadata,
  ): unknown {
    const producerId = event.context?.producerId;
    if (producerId === undefined || AnyPacker.typeName(producerId).trim().length === 0) {
      throw new Error("Repository event routing requires a producer ID.");
    }
    const compatibleProducer = RepositoryRoutes.compatibleProducerId(producerId, targetIdField);
    if (compatibleProducer.compatible) {
      return RepositoryRoutes.readRouteId(compatibleProducer.id, targetIdField, "event");
    }
    const firstValue = RepositoryRoutes.readFirstFieldId(message, schema, "event");
    const first = schema.fields[0];
    if (first === undefined || !RepositoryRoutes.compatibleStateIdField(first, targetIdField))
      throw new Error(
        "Repository event routing requires a compatible first-field ID or explicit route.",
      );
    return RepositoryRoutes.readRouteId(firstValue, targetIdField, "event");
  },

  /**
   * Unpacks a producer ID when its type matches the target ID field.
   *
   * @param producerId Packed source producer identifier.
   * @param targetIdField Canonical target Entity ID field.
   * @returns Compatible decoded ID, or an incompatible marker.
   */
  compatibleProducerId(
    producerId: Any,
    targetIdField: DescriptorFieldMetadata,
  ): { readonly compatible: false } | { readonly compatible: true; readonly id: unknown } {
    const descriptor = targetIdField.descriptor;
    if (
      descriptor.fieldKind === "message" &&
      ![
        StringValueSchema,
        Int32ValueSchema,
        UInt32ValueSchema,
        Int64ValueSchema,
        UInt64ValueSchema,
      ].some((wrapper) => wrapper.typeName === descriptor.message.typeName)
    ) {
      const schema = descriptor.message as MessageSchema;
      if (AnyPacker.typeName(producerId) !== schema.typeName) return { compatible: false };
      const id = Identifiers.unpack(schema, producerId);
      if (id === undefined)
        throw new Error("Repository event routing requires a readable compatible producer ID.");
      return { compatible: true, id };
    }
    const kind = entityIdKind(descriptor);
    if (kind === "enum") return { compatible: false };
    const typeName = AnyPacker.typeName(producerId);
    if (kind === "string") {
      if (typeName !== StringValueSchema.typeName) return { compatible: false };
      const id = Identifiers.unpack("string", producerId);
      if (id === undefined)
        throw new Error("Repository event routing requires a readable compatible producer ID.");
      return { compatible: true, id };
    }
    return RepositoryRoutes.numericProducerId(producerId, kind, typeName);
  },

  /**
   * Reads a signed or unsigned producer without guessing ambiguous sign bits.
   *
   * @param producerId Packed producer ID.
   * @param kind Target ID kind.
   * @param typeName Producer wrapper type name.
   * @returns Compatible ID or fallback marker.
   */
  numericProducerId(
    producerId: Any,
    kind: ReturnType<typeof entityIdKind>,
    typeName: string,
  ): { readonly compatible: false } | { readonly compatible: true; readonly id: unknown } {
    const wide = kind === "int64" || kind === "uint64";
    const acceptedTypes: readonly string[] = wide
      ? [Int64ValueSchema.typeName, UInt64ValueSchema.typeName]
      : [Int32ValueSchema.typeName, UInt32ValueSchema.typeName];
    if (!acceptedTypes.includes(typeName)) return { compatible: false };
    const id =
      typeName === Int64ValueSchema.typeName
        ? Identifiers.unpack("int64", producerId)
        : typeName === UInt64ValueSchema.typeName
          ? Identifiers.unpack("uint64", producerId)
          : typeName === Int32ValueSchema.typeName
            ? Identifiers.unpack("int32", producerId)
            : Identifiers.unpack("uint32", producerId);
    if (id === undefined)
      throw new Error("Repository event routing requires a readable compatible producer ID.");
    const sameSign =
      (kind === "int32" && typeName === Int32ValueSchema.typeName) ||
      (kind === "uint32" && typeName === UInt32ValueSchema.typeName) ||
      (kind === "int64" && typeName === Int64ValueSchema.typeName) ||
      (kind === "uint64" && typeName === UInt64ValueSchema.typeName);
    if (sameSign) return { compatible: true, id };
    const unambiguous =
      typeof id === "bigint" ? id >= 0n && id <= (1n << 63n) - 1n : id >= 0 && id <= 2 ** 31 - 1;
    if (!unambiguous) return { compatible: false };
    return { compatible: true, id };
  },

  /**
   * Validates a candidate target ID against the Entity state ID field.
   *
   * @param value Candidate identifier.
   * @param targetIdField Canonical target Entity ID field.
   * @param signalKind Signal name for diagnostics.
   * @returns Validated message or primitive identifier.
   */
  readRouteId(
    value: unknown,
    targetIdField: DescriptorFieldMetadata,
    signalKind: "command" | "event" | "state update",
  ): unknown {
    const descriptor = targetIdField.descriptor;
    if (
      descriptor.fieldKind === "message" &&
      ![
        StringValueSchema,
        Int32ValueSchema,
        UInt32ValueSchema,
        Int64ValueSchema,
        UInt64ValueSchema,
      ].some((wrapper) => wrapper.typeName === descriptor.message.typeName)
    ) {
      return RepositoryRoutes.readMessageRouteId(
        value,
        descriptor.message as MessageSchema,
        signalKind,
      );
    }
    const kind = entityIdKind(descriptor);
    const id = RepositoryRoutes.readCompatiblePrimitiveId(value, kind);
    if (id === undefined)
      throw new Error(
        `Repository ${signalKind} routing requires an ID compatible with the Entity state.`,
      );
    EntityIds.packField(descriptor, id);
    return id;
  },

  /**
   * Validates a generated message-valued target ID.
   *
   * @param value Candidate identifier.
   * @param targetSchema Generated target ID schema.
   * @param signalKind Signal name for diagnostics.
   * @returns Validated and encodable ID message.
   */
  readMessageRouteId(
    value: unknown,
    targetSchema: MessageSchema,
    signalKind: "command" | "event" | "state update",
  ): Message {
    const id = MessageIds.read(value);
    if (id === undefined) {
      throw new Error(`Repository ${signalKind} routing requires a "${targetSchema.typeName}" ID.`);
    }
    if (id.$typeName !== targetSchema.typeName) {
      throw new Error(`Repository ${signalKind} routing requires a "${targetSchema.typeName}" ID.`);
    }
    try {
      Validate.check(targetSchema, id);
    } catch (error) {
      throw new Error(
        `Repository ${signalKind} routing requires a valid "${targetSchema.typeName}" ID.`,
        { cause: error },
      );
    }
    try {
      Identifiers.pack(targetSchema, id as never);
    } catch (error) {
      throw new Error(
        `Repository ${signalKind} routing requires an encodable "${targetSchema.typeName}" ID.`,
        { cause: error },
      );
    }

    return id;
  },

  /**
   * Reads a nonblank primitive ID within the target scalar's range.
   *
   * @param value Candidate identifier.
   * @param targetType Canonical ID field kind.
   * @returns Compatible primitive ID, or `undefined`.
   */
  readCompatiblePrimitiveId(
    value: unknown,
    targetType: ReturnType<typeof entityIdKind>,
  ): string | number | bigint | undefined {
    switch (targetType) {
      case "string":
        return typeof value === "string" && value.trim().length > 0 ? value : undefined;
      case "int32":
        return RepositoryRoutes.boundedNumber(value, -(2 ** 31), 2 ** 31);
      case "enum":
        return value === 0 ? undefined : RepositoryRoutes.boundedNumber(value, -(2 ** 31), 2 ** 31);
      case "uint32":
        return RepositoryRoutes.boundedNumber(value, 0, 2 ** 32);
      case "int64":
        return RepositoryRoutes.boundedBigint(value, -(1n << 63n), 1n << 63n);
      case "uint64":
        return RepositoryRoutes.boundedBigint(value, 0n, 1n << 64n);
      default:
        return undefined;
    }
  },

  /**
   * Reads an integral numeric ID within an exclusive upper bound.
   *
   * @param value Candidate ID.
   * @param min Inclusive lower bound.
   * @param max Exclusive upper bound.
   * @returns Validated number or undefined.
   */
  boundedNumber(value: unknown, min: number, max: number): number | undefined {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value < max
      ? value
      : undefined;
  },

  /**
   * Reads a bigint ID within an exclusive upper bound.
   *
   * @param value Candidate ID.
   * @param min Inclusive lower bound.
   * @param max Exclusive upper bound.
   * @returns Validated bigint or undefined.
   */
  boundedBigint(value: unknown, min: bigint, max: bigint): bigint | undefined {
    return typeof value === "bigint" && value >= min && value < max ? value : undefined;
  },
};
Object.freeze(RepositoryRoutes);

/**
 * Internal repository storage operations.
 */
const RepositoryStorage = {
  /**
   * Returns access to the repository's current records for a tenant.
   *
   * @param repository Registered repository.
   * @param runtime Resources retained by the repository.
   * @param context Bounded Context and tenant selecting the records.
   * @returns Current record storage used for reads and writes.
   */
  current(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    context: StorageContext,
  ): EntityRecordStorage<unknown> {
    return RepositoryStorage.repositoryReadEntityStorage(
      repository,
      runtime.storageFactory,
      RepositoryStorage.entityStorageInput(repository, context),
    ).current;
  },

  /**
   * Creates one repository runtime's retained storage registry.
   *
   * @returns Empty registry accepting storage work.
   */
  newLifetime(): RepositoryStorageLifetime {
    return {
      entities: new Map(),
      histories: new Map(),
      ports: new Set(),
      commits: new Set(),
      active: new Set(),
      open: true,
    };
  },

  /**
   * Returns the active storage registry for one registered repository.
   *
   * @param repository Registered repository.
   * @returns Its current retained-storage registry.
   */
  lifetime(repository: RepositoryView): RepositoryStorageLifetime {
    const lifetime = repositoryStorageLifetimes.get(repository);
    if (lifetime?.open !== true) throw new Error("Repository storage requires an active runtime.");
    return lifetime;
  },

  /**
   * Admits one complete physical storage operation before runtime closure.
   *
   * @typeParam T Result of the operation.
   * @param repository Registered repository.
   * @param work Work that acquires and uses retained storage.
   * @param expected Captured lifetime for a bound history reader, if any.
   * @returns The operation result or its original failure.
   */
  async track<T>(
    repository: RepositoryView,
    work: () => Promise<T>,
    expected?: RepositoryStorageLifetime,
  ): Promise<T> {
    const lifetime = this.lifetime(repository);
    if (expected !== undefined && lifetime !== expected)
      throw new Error("Repository history requires its active runtime.");
    const result = work();
    lifetime.active.add(result);
    return result.finally(() => {
      lifetime.active.delete(result);
    });
  },

  /**
   * Starts repository shutdown after new admissions are fenced.
   *
   * @param repository Repository being detached.
   * @returns Completion after admitted operations and every close attempt.
   */
  closeRuntime(repository: RepositoryView): Promise<void> {
    const lifetime = repositoryStorageLifetimes.get(repository);
    if (lifetime === undefined) return Promise.resolve();
    if (lifetime.closing !== undefined) return lifetime.closing;
    if (lifetime.idleOutcome !== undefined) {
      const error = lifetime.idleOutcome.error;
      return error === undefined ? Promise.resolve() : Promise.reject(error);
    }
    lifetime.open = false;
    lifetime.closing = this.drainLifetime(lifetime);
    return lifetime.closing;
  },

  /**
   * Rejects synchronous rollback while repository storage work remains active.
   *
   * @param repository Repository being rolled back.
   */
  assertIdle(repository: RepositoryView): void {
    const lifetime = repositoryStorageLifetimes.get(repository);
    if (lifetime !== undefined && (lifetime.active.size > 0 || lifetime.closing !== undefined))
      throw new Error("Repository idle cleanup requires no active storage work.");
  },

  /**
   * Closes retained resources synchronously during idle assembly rollback.
   *
   * @param repository Repository being rolled back.
   */
  closeRuntimeIdle(repository: RepositoryView): void {
    const lifetime = repositoryStorageLifetimes.get(repository);
    if (lifetime === undefined) return;
    if (lifetime.idleOutcome !== undefined) {
      if (lifetime.idleOutcome.error !== undefined) throw lifetime.idleOutcome.error;
      return;
    }
    lifetime.open = false;
    const errors: unknown[] = [];
    errors.push(...this.closeLifetimePortsIdle(lifetime));
    const failure = this.closeFailure(errors);
    lifetime.idleOutcome = failure === undefined ? {} : { error: failure };
    if (failure !== undefined) throw failure;
  },

  /**
   * Waits for admitted storage operations and releases all ports.
   *
   * @param lifetime Repository storage registry being closed.
   * @returns Completion after every close attempt.
   */
  async drainLifetime(lifetime: RepositoryStorageLifetime): Promise<void> {
    await Promise.allSettled([...lifetime.active]);
    const errors: unknown[] = [];
    errors.push(...(await this.closeLifetimePorts(lifetime)));
    const failure = this.closeFailure(errors);
    if (failure !== undefined) throw failure;
  },

  /**
   * Closes each retained physical port once.
   *
   * @param lifetime Repository storage registry being closed.
   * @returns Every close failure in attempt order.
   */
  async closeLifetimePorts(lifetime: RepositoryStorageLifetime): Promise<unknown[]> {
    const commits = [...lifetime.commits];
    lifetime.commits.clear();
    const ports = [...lifetime.ports];
    lifetime.ports.clear();
    const errors: unknown[] = [];
    const closing = commits.map((commit) => {
      try {
        return commit.close();
      } catch (error) {
        errors.push(error);
        return Promise.resolve();
      }
    });
    for (const result of await Promise.allSettled(closing))
      if (result.status === "rejected") errors.push(result.reason);
    for (const port of ports) {
      try {
        port.close();
      } catch (error) {
        errors.push(error);
      }
    }
    lifetime.entities.clear();
    lifetime.histories.clear();
    return errors;
  },

  /**
   * Closes ports synchronously during assembly rollback.
   *
   * @param lifetime The captured repository storage lifetime.
   * @returns Synchronous cleanup failures, if any.
   */
  closeLifetimePortsIdle(lifetime: RepositoryStorageLifetime): unknown[] {
    const commits = [...lifetime.commits];
    lifetime.commits.clear();
    const ports = [...lifetime.ports];
    lifetime.ports.clear();
    lifetime.entities.clear();
    lifetime.histories.clear();
    const errors: unknown[] = [];
    for (const commit of commits) {
      try {
        commit.closeIdle();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const port of ports) {
      try {
        port.close();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  },

  /**
   * Returns one close failure or aggregates multiple failures.
   *
   * @param errors Physical port cleanup failures.
   * @returns The reported cleanup failure, if any.
   */
  closeFailure(errors: readonly unknown[]): Error | undefined {
    if (errors.length === 0) return undefined;
    if (errors.length === 1) return errors[0] as Error;
    return new AggregateError(errors, "Repository storage close failed.");
  },

  /**
   * Opens provider Entity storage for one read scope without a commit handle.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Generated Entity state type.
   * @param factory Provider storage factory.
   * @param input Entity storage location and schema.
   * @returns The independently closeable Entity storage ports.
   */
  openReadEntityStorage<I, S extends Message>(
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): ReturnType<EntityStorageFactory["createEntityStorage"]> {
    const candidate = factory as StorageFactory & Partial<EntityStorageFactory>;
    if (candidate.createEntityStorage === undefined)
      throw new Error("StorageFactory does not provide Entity storage for repository reads.");
    return candidate.createEntityStorage(input);
  },

  /**
   * Returns the canonical tenant/model/history bucket for Entity storage.
   *
   * @typeParam I Typed Entity identifier.
   * @typeParam S Generated Entity state.
   * @param lifetime Active repository storage registry.
   * @param input Captured Entity storage configuration.
   * @returns Slots for one model and history configuration.
   */
  entityBucket<I, S extends Message>(
    lifetime: RepositoryStorageLifetime,
    input: EntityStorageInput<I, S>,
  ): Map<string | symbol, RetainedEntitySlot> {
    const key = JSON.stringify({
      context: input.context.name,
      state: input.sourceType.typeName,
      history: input.stateHistory,
    });
    let bucket = lifetime.entities.get(key);
    if (bucket === undefined) {
      bucket = new Map();
      lifetime.entities.set(key, bucket);
    }
    return bucket;
  },

  /**
   * Returns the canonical tenant/model bucket for Agent audit history.
   *
   * @typeParam I Typed Agent identifier.
   * @typeParam S Generated Agent state.
   * @param lifetime Active repository storage registry.
   * @param input Captured Agent storage configuration.
   * @returns Audit ports independent of the state-history switch.
   */
  historyBucket<I, S extends Message>(
    lifetime: RepositoryStorageLifetime,
    input: EntityStorageInput<I, S>,
  ): Map<string | symbol, AgentHistoryStorage<unknown>> {
    const key = JSON.stringify({ context: input.context.name, state: input.sourceType.typeName });
    let bucket = lifetime.histories.get(key);
    if (bucket === undefined) {
      bucket = new Map();
      lifetime.histories.set(key, bucket);
    }
    return bucket;
  },

  /**
   * Returns retained read-only Entity storage without acquiring a commit port.
   *
   * @typeParam I Typed Entity identifier.
   * @typeParam S Generated Entity state.
   * @param repository Registered repository.
   * @param factory Repository storage factory.
   * @param input Captured Entity storage configuration.
   * @returns Reusable current, state-history, and event-history ports.
   */
  repositoryReadEntityStorage<I, S extends Message>(
    repository: RepositoryView,
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): ReturnType<EntityStorageFactory["createEntityStorage"]> {
    const lifetime = this.lifetime(repository);
    const bucket = this.entityBucket(lifetime, input);
    const key = TenantBoundary.of(input.context).key;
    const existing = bucket.get(key);
    if (existing !== undefined) return existing.entity;
    const entity = this.openReadEntityStorage(factory, input);
    bucket.set(key, { entity });
    lifetime.ports.add(entity);
    return entity;
  },

  /**
   * Returns shared Agent audit history for one tenant and model.
   *
   * @typeParam I Typed Agent identifier.
   * @typeParam S Generated Agent state.
   * @param repository Registered Agent repository.
   * @param factory Repository storage factory.
   * @param input Captured Entity storage configuration.
   * @returns Reusable Agent audit-history port.
   */
  openRepositoryAgentHistory<I, S extends Message>(
    repository: RepositoryView,
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): AgentHistoryStorage<I> {
    const lifetime = this.lifetime(repository);
    const bucket = this.historyBucket(lifetime, input);
    const key = TenantBoundary.of(input.context).key;
    const existing = bucket.get(key);
    if (existing !== undefined) return existing;
    const history = AgentHistoryStorageFactories.create(factory, {
      context: input.context,
      stateTypeName: input.stateSchema.typeName,
      idText: input.id.key,
      unpackId: input.id.unpack,
      agent: (id: I) => AgentAttributes.id(input, id),
    });
    bucket.set(key, history);
    lifetime.ports.add(history);
    return history;
  },

  /**
   * Closes every acquired port, retaining the first failure and any later failures.
   *
   * @param ports Acquired ports in close order.
   * @param acquisitionError Earlier acquisition failure, if any.
   */
  closePorts(
    ports: readonly (RepositoryClosePort | EntityCommitStorage)[],
    acquisitionError?: unknown,
  ): void {
    const errors: unknown[] = acquisitionError === undefined ? [] : [acquisitionError];
    for (const port of ports) {
      try {
        if ("closeIdle" in port) port.closeIdle();
        else port.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Entity storage cleanup failed.");
  },

  /**
   * Returns one retained Entity storage handle per context, tenant, state type,
   * and captured state-history configuration.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Generated Entity state type.
   * @param repository Repository tracking open handles.
   * @param factory Provider storage factory.
   * @param input Entity storage location and schema.
   * @returns Shared Entity storage handle.
   */
  openRepositoryEntityStorage<I, S extends Message>(
    repository: RepositoryView,
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): RepositoryEntityStorage<I, S> {
    const lifetime = this.lifetime(repository);
    const bucket = this.entityBucket(lifetime, input);
    const key = TenantBoundary.of(input.context).key;
    const existing = bucket.get(key);
    if (existing?.full !== undefined) return existing.full as RepositoryEntityStorage<I, S>;
    return this.upgradeRepositoryEntityStorage(
      repository,
      factory,
      input,
      lifetime,
      bucket,
      key,
      existing,
    );
  },

  /**
   * Adds commit and Agent ports to a retained or newly acquired Entity port.
   *
   * @typeParam I Typed Entity identifier.
   * @typeParam S Generated Entity state.
   * @param repository Registered repository.
   * @param factory Repository storage factory.
   * @param input Captured Entity storage configuration.
   * @param lifetime Active repository registry.
   * @param bucket Entity slots for this model and history configuration.
   * @param key Canonical tenant key.
   * @param existing Read-only slot if one was opened earlier.
   * @returns Complete retained write storage.
   */
  upgradeRepositoryEntityStorage<I, S extends Message>(
    repository: RepositoryView,
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
    lifetime: RepositoryStorageLifetime,
    bucket: Map<string | symbol, RetainedEntitySlot>,
    key: string | symbol,
    existing?: RetainedEntitySlot,
  ): RepositoryEntityStorage<I, S> {
    const entity = existing?.entity ?? this.openReadEntityStorage(factory, input);
    let commits: EntityCommitStorage | undefined;
    try {
      const commit = EntityCommitStorageFactories.create(factory, input);
      commits = commit;
      const agentHistory =
        repository.entityFamily === "agent"
          ? this.openRepositoryAgentHistory(repository, factory, input)
          : undefined;
      const full = {
        ...entity,
        commits: commit,
        ...(agentHistory === undefined ? {} : { agentHistory }),
      } as unknown as RepositoryEntityStorage<I, S>;
      this.retainUpgradedSlot(lifetime, bucket, key, existing, full, entity, commit);
      return full;
    } catch (error) {
      const rollback: (RepositoryClosePort | EntityCommitStorage)[] =
        commits === undefined ? [] : [commits];
      if (existing === undefined) rollback.push(entity);
      this.closePorts(rollback, error);
      throw error;
    }
  },

  /**
   * Records a completed Entity storage upgrade in the current lifetime.
   *
   * @typeParam I Typed Entity identifier.
   * @typeParam S Generated Entity state.
   * @param lifetime Active repository registry.
   * @param bucket Entity slots for one model and history configuration.
   * @param key Canonical tenant key.
   * @param existing Previously retained read-only slot, if any.
   * @param full Completed Entity storage.
   * @param entity Shared Entity read port.
   * @param commit Newly acquired commit port.
   */
  retainUpgradedSlot<I, S extends Message>(
    lifetime: RepositoryStorageLifetime,
    bucket: Map<string | symbol, RetainedEntitySlot>,
    key: string | symbol,
    existing: RetainedEntitySlot | undefined,
    full: RepositoryEntityStorage<I, S>,
    entity: RepositoryReadEntityPort,
    commit: EntityCommitStorage,
  ): void {
    const slot = existing ?? { entity };
    slot.full = full;
    bucket.set(key, slot);
    lifetime.ports.add(entity);
    lifetime.commits.add(commit);
  },

  /**
   * Builds Entity storage input with configured state and Event history flags.
   *
   * @param repository Repository Entity registration.
   * @param context Tenant-aware storage context.
   * @returns Entity storage description for the provider.
   */
  entityStorageInput(
    repository: RepositoryView,
    context: StorageContext,
  ): EntityStorageInput<unknown, Message> {
    const snapshot = repositorySnapshots.get(repository);
    if (snapshot === undefined)
      throw new TypeError("Entity storage requires a Repository instance.");
    const descriptor = entityStorageDescriptor(
      context,
      repositorySpecScanner.scan(snapshot.entityType, snapshot.metadata),
      snapshot.metadata,
    ) as EntityStorageInput<unknown, Message>;
    const history = RepositoryStorage.historyConfiguration(repository);
    return {
      ...descriptor,
      stateHistory: history.stateHistory,
      eventHistory: snapshot.entityFamily === "aggregate" || history.processManagerEventHistory,
    };
  },

  /**
   * Validates history and duplicate-dispatch options for an Entity family.
   *
   * @param options Repository history and guard settings.
   * @param family Aggregate, Projection, or Process Manager family.
   * @returns Normalized history and guard configuration.
   */
  readHistoryConfiguration(
    options: {
      readonly stateHistory?: boolean;
      readonly processManagerEventHistory?: boolean;
      readonly doubleDispatchGuard?: { readonly depth: number };
    },
    family: EntityFamily,
  ): RepositoryHistoryConfiguration {
    const rawGuard: unknown = options.doubleDispatchGuard;
    if (rawGuard !== undefined && (typeof rawGuard !== "object" || rawGuard === null)) {
      throw new TypeError("Repository doubleDispatchGuard requires a depth object.");
    }
    const guard = rawGuard as { readonly depth?: unknown } | undefined;
    const depth = guard?.depth;
    if (guard !== undefined && depth === undefined) {
      throw new TypeError("Repository doubleDispatchGuard.depth is required.");
    }
    if (
      depth !== undefined &&
      (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth <= 0)
    ) {
      throw new RangeError("Repository doubleDispatchGuard.depth must be a positive safe integer.");
    }
    if (guard !== undefined && family !== "aggregate") {
      throw new Error("Repository doubleDispatchGuard is available only for Aggregates.");
    }
    return {
      stateHistory: options.stateHistory ?? false,
      processManagerEventHistory: options.processManagerEventHistory ?? false,
      dispatchGuardDepth: depth,
    };
  },

  /**
   * Reads history and guard settings captured for a repository.
   *
   * @param repository Repository to inspect.
   * @returns Its validated configuration.
   */
  historyConfiguration(repository: RepositoryView): RepositoryHistoryConfiguration {
    const configuration = repositoryHistoryConfigurations.get(repository);
    if (configuration === undefined)
      throw new Error("Repository history configuration is unavailable.");
    return configuration;
  },
};
Object.freeze(RepositoryStorage);

/**
 * Repository, tenant, and cached readers captured for one Entity history request.
 */
interface BoundHistoryReadScope {
  readonly repository: RepositoryView;
  readonly lifetime: RepositoryStorageLifetime;
  readonly stand: Stand;
  readonly storage: Pick<RepositoryReadEntityPort, "states" | "events">;
  readonly schema: DescriptorMessageSchema;
  readonly entityId: unknown;
  readonly tenantId: TenantId | undefined;
  readonly entity: object;
  readonly onAdmit: () => Promise<void>;
  readonly stateCache: { readonly read: (depth: number) => Promise<readonly EntityRecord[]> };
  readonly eventCache: { readonly read: (depth: number) => Promise<readonly Event[]> };
}

/**
 * Provides internal repository history operations.
 */
const RepositoryHistoryInternals = {
  /**
   * Updates the bound history caches after a successful dispatch.
   *
   * @param loaded Entity and enabled history stores.
   * @param record Committed Entity record.
   * @param diagnostics Complete batch of persisted Events in emission order.
   */
  committed(
    loaded: Pick<LoadedRepositoryEntity, "entity" | "storageInput">,
    record: EntityRecord,
    diagnostics: readonly Event[],
  ): void {
    const caches = entityHistoryCaches.get(loaded.entity);
    if (!caches) return;
    if (loaded.storageInput.stateHistory) caches.stateCache.append([record]);
    if (loaded.storageInput.eventHistory) {
      caches.eventCache.append(diagnostics.map((event) => clone(EventSchema, event)));
    }
  },

  /**
   * Clears cached pages after a provider reports a partial mandatory write.
   *
   * @param entity Instance that can no longer rely on its cached history.
   */
  uncertain(entity: object): void {
    const caches = entityHistoryCaches.get(entity);
    caches?.stateCache.clear();
    caches?.eventCache.clear();
  },

  /**
   * Binds state and Event history readers to one restored Entity instance.
   *
   * @param repository Registered repository admitting history reads.
   * @param entity Instance receiving the history accessors.
   * @param storage Entity storage used for reads and maintenance.
   * @param entityId Identifier used to select history records.
   * @param schema Schema used to unpack state records.
   * @param tenantId Captured tenant for later live membership checks.
   * @returns The Event cache shared with the bound Entity.
   */
  bindEntityHistory(
    repository: RepositoryView,
    entity: object,
    storage: Pick<RepositoryReadEntityPort, "states" | "events">,
    entityId: unknown,
    schema: DescriptorMessageSchema,
    tenantId?: TenantId,
  ): { readonly read: (depth: number) => Promise<readonly Event[]> } {
    const lifetime = RepositoryStorage.lifetime(repository);
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Repository history requires its active runtime.");
    const onAdmit = () => this.admitHistory(repository, runtime, tenantId);
    const { stateCache, eventCache } = this.boundHistoryCaches(storage, entityId, schema);
    entityHistoryCaches.set(entity, { stateCache, eventCache });
    entityHistoryAccess.bind(entity, {
      ...this.historyReaders({
        repository,
        lifetime,
        stand: runtime.stand,
        storage,
        schema,
        entityId,
        tenantId,
        entity,
        onAdmit,
        stateCache,
        eventCache,
      }),
      ...this.historyMaintenance(repository, lifetime, storage, onAdmit, stateCache, eventCache),
    });
    return eventCache;
  },

  /**
   * Connects history maintenance operations to the caches they must clear.
   *
   * @param repository Registered repository.
   * @param lifetime Captured storage lifetime.
   * @param storage State and Event history ports.
   * @param onAdmit Checks live membership.
   * @param stateCache State history cache.
   * @param eventCache Event history cache.
   * @returns Bound maintenance callbacks.
   */
  historyMaintenance(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    storage: Pick<RepositoryReadEntityPort, "states" | "events">,
    onAdmit: () => Promise<void>,
    stateCache: HistoryAccess<EntityRecord>,
    eventCache: HistoryAccess<Event>,
  ) {
    return {
      stateMaintenance: this.boundStateMaintenance(
        repository,
        lifetime,
        storage.states,
        onAdmit,
        stateCache,
      ),
      eventMaintenance: this.boundEventMaintenance(
        repository,
        lifetime,
        storage.events,
        onAdmit,
        eventCache,
      ),
    };
  },

  /**
   * Admits retained history provider work only while repository membership remains current.
   *
   * @param repository Repository whose runtime must remain current.
   * @param runtime Captured context runtime.
   * @param tenantId Bound tenant when multitenant.
   * @returns Completion after membership admission.
   */
  async admitHistory(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    tenantId?: TenantId,
  ): Promise<void> {
    if (repositoryRuntimes.get(repository) !== runtime)
      throw new Error("Repository history requires its active runtime.");
    await runtime.onAdmit(tenantId);
  },

  /**
   * Captures each protected history call's actor and request before admission awaits.
   *
   * @param scope Bound repository, caches, and admission work.
   * @returns State and Event read callbacks for the Entity.
   */
  historyReaders(scope: BoundHistoryReadScope) {
    return {
      stateAt: (time: Timestamp) => this.historyStateAt(scope, time),
      states: (depth: number) => this.historyStates(scope, depth),
      events: (depth: number) => this.historyEvents(scope, depth),
    };
  },

  /**
   * Captures an Entity's state-at request and actor before membership awaits.
   * @param scope Bound history resources.
   * @param time Caller-selected historical time.
   * @returns Historical state, if retained and visible.
   */
  async historyStateAt(
    scope: BoundHistoryReadScope,
    time: Timestamp,
  ): Promise<Message | undefined> {
    const actor = entityHistoryAccess.currentActor(scope.entity);
    const captured = clone(TimestampSchema, time);
    await scope.onAdmit();
    return this.readBoundStateAt(
      scope.repository,
      scope.lifetime,
      scope.stand,
      scope.storage,
      scope.schema,
      scope.entityId,
      captured,
      scope.tenantId,
      actor,
    );
  },

  /**
   * Captures an Entity state-history depth and actor before membership awaits.
   * @param scope Bound history resources.
   * @param depth Number of prior states requested.
   * @returns Visible historical states in retained order.
   */
  async historyStates(scope: BoundHistoryReadScope, depth: number): Promise<readonly Message[]> {
    const actor = entityHistoryAccess.currentActor(scope.entity);
    await scope.onAdmit();
    return this.readBoundStates(
      scope.repository,
      scope.lifetime,
      scope.stand,
      scope.schema,
      scope.stateCache,
      scope.entityId,
      depth,
      scope.tenantId,
      actor,
    );
  },

  /**
   * Captures an Entity Event-history depth and actor before membership awaits.
   * @param scope Bound history resources.
   * @param depth Number of prior Events requested.
   * @returns Visible retained Event envelopes.
   */
  async historyEvents(scope: BoundHistoryReadScope, depth: number): Promise<readonly Event[]> {
    const actor = entityHistoryAccess.currentActor(scope.entity);
    await scope.onAdmit();
    return this.readBoundEvents(
      scope.repository,
      scope.lifetime,
      scope.stand,
      scope.eventCache,
      scope.entityId,
      depth,
      scope.tenantId,
      actor,
    );
  },

  /**
   * Creates state and Event caches over retained history ports.
   *
   * @param storage Retained history ports.
   * @param entityId Captured Entity identifier.
   * @param schema State schema for record version decoding.
   * @returns Bound state and Event caches.
   */
  boundHistoryCaches(
    storage: Pick<RepositoryReadEntityPort, "states" | "events">,
    entityId: unknown,
    schema: DescriptorMessageSchema,
  ) {
    const stateCache = this.createHistoryCache(
      (depth, startingFromVersion) => storage.states.backward(entityId, depth, startingFromVersion),
      (record) => BigInt(EntityRecords.unpack(schema, record).versionMessage.number),
      { requireDescendingVersions: true },
    );
    const eventCache = this.createHistoryCache(
      (depth, startingFromVersion) => storage.events.backward(entityId, depth, startingFromVersion),
      (event) => RepositorySignals.readEventVersion(event),
      { cacheCompleteVersionGroups: true },
    );
    return { stateCache, eventCache };
  },

  /**
   * Admits complete state-history maintenance against a captured runtime.
   *
   * @param repository Repository with the bound Entity.
   * @param lifetime Runtime that provided the retained port.
   * @param states Retained state-history port.
   * @param onAdmit Checks current membership before physical work.
   * @param cache State history cache to clear after maintenance.
   * @returns Guarded maintenance methods.
   */
  boundStateMaintenance(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    states: EntityStateHistoryPort<unknown, Message>,
    onAdmit: () => Promise<void>,
    cache: HistoryAccess<EntityRecord>,
  ): Pick<EntityStateHistoryPort<unknown, Message>, "trim" | "truncate"> {
    return {
      trim: async (id, keep) => {
        await onAdmit();
        try {
          await RepositoryStorage.track(repository, () => states.trim(id, keep), lifetime);
        } finally {
          cache.clear();
        }
      },
      truncate: async (time) => {
        await onAdmit();
        try {
          await RepositoryStorage.track(repository, () => states.truncate(time), lifetime);
        } finally {
          cache.clear();
        }
      },
    };
  },

  /**
   * Admits complete Event-history maintenance against a captured runtime.
   *
   * @param repository Repository with the bound Entity.
   * @param lifetime Runtime that provided the retained port.
   * @param events Retained Event-history port.
   * @param onAdmit Checks current membership before physical work.
   * @param cache Event history cache to clear after maintenance.
   * @returns Guarded maintenance method.
   */
  boundEventMaintenance(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    events: EntityEventHistoryPort<unknown>,
    onAdmit: () => Promise<void>,
    cache: HistoryAccess<Event>,
  ): Pick<EntityEventHistoryPort<unknown>, "truncate"> {
    return {
      truncate: async (time) => {
        await onAdmit();
        try {
          await RepositoryStorage.track(repository, () => events.truncate(time), lifetime);
        } finally {
          cache.clear();
        }
      },
    };
  },

  /**
   * Reads one bound historical state within repository admission.
   *
   * @param repository Registered repository.
   * @param lifetime Captured repository storage lifetime.
   * @param stand Producing context's outward read policy.
   * @param storage Retained Entity read port.
   * @param schema Historical state schema.
   * @param entityId Captured Entity identifier.
   * @param time Historical instant.
   * @param tenantId Effective tenant of the bound Entity.
   * @param actorContext Actor metadata of an active handler, when present.
   * @returns Historical state, if present.
   */
  readBoundStateAt(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    stand: Stand,
    storage: Pick<RepositoryReadEntityPort, "states">,
    schema: DescriptorMessageSchema,
    entityId: unknown,
    time: Timestamp,
    tenantId?: TenantId,
    actorContext?: ActorContext,
  ): Promise<Message | undefined> {
    return RepositoryStorage.track(
      repository,
      async () => {
        const state = this.cloneHistoryState(await storage.states.stateAt(entityId, time));
        if (state === undefined) return undefined;
        const visible = await standAccess.filterState(stand, schema, state, {
          operation: { kind: "history", history: { source: "entity-state-at", entityId, time } },
          ...(tenantId === undefined ? {} : { effectiveTenant: tenantId }),
          ...(actorContext === undefined ? {} : { actorContext }),
        });
        return visible ?? undefined;
      },
      lifetime,
    );
  },

  /**
   * Reads a complete bound state-history page within repository admission.
   *
   * @param repository Registered repository.
   * @param lifetime Captured repository storage lifetime.
   * @param stand Producing context's outward read policy.
   * @param schema State schema used to unpack rows.
   * @param cache Bound state-history cache.
   * @param entityId Captured Entity identifier.
   * @param depth Requested history depth.
   * @param tenantId Effective tenant of the bound Entity.
   * @param actorContext Actor metadata of an active handler, when present.
   * @returns Frozen historical states.
   */
  readBoundStates(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    stand: Stand,
    schema: DescriptorMessageSchema,
    cache: { readonly read: (depth: number) => Promise<readonly EntityRecord[]> },
    entityId: unknown,
    depth: number,
    tenantId?: TenantId,
    actorContext?: ActorContext,
  ): Promise<readonly Message[]> {
    return RepositoryStorage.track(
      repository,
      async () => {
        const states = this.freezeHistoryStates(
          (await cache.read(depth)).map((record) => EntityRecords.unpack(schema, record).state),
        );
        const visible: Message[] = [];
        for (const state of states) {
          const next = await standAccess.filterState(stand, schema, state, {
            operation: { kind: "history", history: { source: "entity-states", entityId, depth } },
            ...(tenantId === undefined ? {} : { effectiveTenant: tenantId }),
            ...(actorContext === undefined ? {} : { actorContext }),
          });
          if (next !== null) visible.push(Object.freeze(next));
        }
        return Object.freeze(visible);
      },
      lifetime,
    );
  },

  /**
   * Reads a complete bound Event-history page within repository admission.
   *
   * @param repository Registered repository.
   * @param lifetime Captured repository storage lifetime.
   * @param stand Producing context's outward read policy.
   * @param cache Bound Event-history cache.
   * @param entityId Captured Entity identifier.
   * @param depth Requested history depth.
   * @param tenantId Effective tenant of the bound Entity.
   * @param actorContext Actor metadata of an active handler, when present.
   * @returns Frozen historical Events.
   */
  readBoundEvents(
    repository: RepositoryView,
    lifetime: RepositoryStorageLifetime,
    stand: Stand,
    cache: { readonly read: (depth: number) => Promise<readonly Event[]> },
    entityId: unknown,
    depth: number,
    tenantId?: TenantId,
    actorContext?: ActorContext,
  ): Promise<readonly Event[]> {
    return RepositoryStorage.track(
      repository,
      async () => {
        const events = this.freezeHistoryEvents(await cache.read(depth));
        const visible: Event[] = [];
        for (const event of events) {
          const next = await standAccess.filterEvent(stand, event, {
            operation: { kind: "history", history: { source: "entity-events", entityId, depth } },
            ...(tenantId === undefined ? {} : { effectiveTenant: tenantId }),
            ...(actorContext === undefined ? {} : { actorContext }),
          });
          if (next !== null) visible.push(Object.freeze(next));
        }
        return Object.freeze(visible);
      },
      lifetime,
    );
  },

  /**
   * Creates a history cache that serializes reads and extends prior results.
   *
   * @typeParam T State-record or Event type retained by the cache.
   * @param load Reads a backward page, optionally continuing from a version.
   * @param versionOf Reads the version used to continue a page.
   * @param options State ordering and complete Event-group cache rules.
   * @returns Read and clear operations for the new cache.
   * @internal Shared repository history-cache implementation, exercised by repository tests.
   */
  createHistoryCache<T>(
    load: (depth: number, startingFromVersion?: bigint) => Promise<readonly T[]>,
    versionOf: (entry: T) => bigint | undefined,
    options: {
      readonly requireDescendingVersions?: boolean;
      readonly cacheCompleteVersionGroups?: boolean;
    } = {},
  ): HistoryAccess<T> {
    return new RepositoryHistoryCache(load, versionOf, options).api();
  },

  /**
   * Copies a historical state and freezes the returned message object.
   *
   * @param state Historical state, absent when no record matched.
   * @returns An independent state copy, or undefined.
   */
  cloneHistoryState(state: Message | undefined): Message | undefined {
    return state === undefined ? undefined : Object.freeze(structuredClone(state));
  },

  /**
   * Copies historical states and freezes their outer objects and list.
   *
   * @param states Historical states read from storage.
   * @returns A frozen list of independent state copies.
   */
  freezeHistoryStates(states: readonly Message[]): readonly Message[] {
    return Object.freeze(states.map((state) => Object.freeze(structuredClone(state))));
  },

  /**
   * Copies historical Events and freezes their outer objects and list.
   *
   * @param events Historical Events read from storage.
   * @returns A frozen list of independent Event copies.
   */
  freezeHistoryEvents(events: readonly Event[]): readonly Event[] {
    return Object.freeze(events.map((event) => Object.freeze(clone(EventSchema, event))));
  },
};
Object.freeze(RepositoryHistoryInternals);

/**
 * Reads cached history and updates it after a successful commit.
 * @typeParam T Persisted state record or Event.
 */
interface HistoryAccess<T> {
  readonly read: (depth: number) => Promise<readonly T[]>;

  readonly clear: () => void;

  readonly append: (group: readonly T[]) => void;
}

/**
 * Reuses backward history pages during the lifetime of a restored Entity.
 *
 * @typeParam T State-record or Event type returned by the history reader.
 */
class RepositoryHistoryCache<T> {
  readonly #load: (depth: number, startingFromVersion?: bigint) => Promise<readonly T[]>;

  readonly #versionOf: (entry: T) => bigint | undefined;

  readonly #requireDescendingVersions: boolean;

  readonly #cacheCompleteVersionGroups: boolean;

  #entries: readonly T[] = Object.freeze([]);

  #exhausted = false;

  #continuation = Promise.resolve();

  #nextVersion: bigint | undefined;

  #newestVersion: bigint | undefined;

  #generation = 0;

  /**
   * Creates an empty cache with the supplied history paging rules.
   *
   * @param load Reads a backward page, optionally continuing from a version.
   * @param versionOf Extracts the continuation version from a history entry.
   * @param options State ordering and complete Event-group cache rules.
   */
  constructor(
    load: (depth: number, startingFromVersion?: bigint) => Promise<readonly T[]>,
    versionOf: (entry: T) => bigint | undefined,
    options: {
      readonly requireDescendingVersions?: boolean;
      readonly cacheCompleteVersionGroups?: boolean;
    },
  ) {
    this.#load = load;
    this.#versionOf = versionOf;
    this.#requireDescendingVersions = options.requireDescendingVersions ?? false;
    this.#cacheCompleteVersionGroups = options.cacheCompleteVersionGroups ?? false;
  }

  /**
   * Exposes bound history callbacks without exposing cache fields.
   *
   * @returns The operations used by Entity history accessors.
   */
  api(): HistoryAccess<T> {
    return Object.freeze({
      read: (depth: number) => this.read(depth),
      append: (group: readonly T[]) => {
        this.#prepend(group);
      },
      clear: () => {
        this.clear();
      },
    });
  }

  /**
   * Adds a committed version at the front and clears overlapping or replayed history.
   *
   * @param group All records for this version, oldest first.
   */
  #prepend(group: readonly T[]): void {
    if (group.length === 0) return;
    const version = this.#versionOf(group[0] as T);
    if (
      version === undefined ||
      (this.#newestVersion !== undefined && version <= this.#newestVersion) ||
      group.some((entry) => this.#versionOf(entry) !== version)
    ) {
      this.clear();
      return;
    }
    this.#generation += 1;
    this.#newestVersion = version;
    this.#nextVersion ??= version;
    this.#entries = Object.freeze([...group].reverse().concat(this.#entries));
  }

  /**
   * Clears cached entries and prevents pending reads from restoring stale pages.
   */
  clear(): void {
    this.#generation += 1;
    this.#entries = Object.freeze([]);
    this.#exhausted = false;
    this.#nextVersion = undefined;
    this.#newestVersion = undefined;
  }

  /**
   * Reads up to the requested number of entries, extending cached history as needed.
   *
   * @param depth Maximum number of entries to return, newest first.
   * @returns Cached and newly loaded entries, limited to the requested depth.
   */
  async read(depth: number): Promise<readonly T[]> {
    await this.#continuation;
    if (this.#isSatisfied(depth)) return this.#entries.slice(0, depth);
    let result: readonly T[] | undefined;
    const next = this.#continuation.then(async () => {
      if (this.#isSatisfied(depth)) return;
      result = await this.#extend(depth);
    });
    // spine-log-boundary: server.repository_history_prefetch
    this.#continuation = next.catch(() => undefined);
    await next;
    return result ?? this.#entries.slice(0, depth);
  }

  /**
   * Checks whether cached entries or known exhaustion satisfy a read.
   *
   * @param depth Requested number of entries.
   * @returns True when another storage read is unnecessary.
   */
  #isSatisfied(depth: number): boolean {
    return this.#entries.length >= depth || this.#exhausted;
  }

  /**
   * Loads the missing entries using the configured continuation rule.
   *
   * @param depth Total number of entries requested by the caller.
   * @returns A result containing uncached partial groups, or undefined to use the cache.
   */
  async #extend(depth: number): Promise<readonly T[] | undefined> {
    const generation = this.#generation;
    const requested = Math.max(1, depth - this.#entries.length);
    return this.#cacheCompleteVersionGroups
      ? this.#extendCompleteGroups(depth, requested, generation)
      : this.#extendVersioned(depth, requested, generation);
  }

  /**
   * Loads an extra entry so a partial terminal version group is not cached.
   *
   * @param depth Total number of entries requested by the caller.
   * @param requested Number of missing entries, excluding the look-ahead entry.
   * @param generation Cache generation at the start of this read.
   * @returns Requested entries, or undefined if the cache was cleared during loading.
   */
  async #extendCompleteGroups(
    depth: number,
    requested: number,
    generation: number,
  ): Promise<readonly T[] | undefined> {
    const loaded = await this.#load(requested + 1, this.#nextVersion);
    if (generation !== this.#generation) return undefined;
    const combined = [...this.#entries, ...loaded];
    const cacheable = this.#completeGroups(loaded, requested);
    this.#append(cacheable);
    this.#exhausted = loaded.length < requested + 1;
    return Object.freeze(combined.slice(0, depth));
  }

  /**
   * Removes a terminal version group when the page may contain only part of it.
   *
   * @param loaded Page including the look-ahead entry when available.
   * @param requested Number requested before adding the look-ahead entry.
   * @returns Entries whose version groups are complete in this page.
   */
  #completeGroups(loaded: readonly T[], requested: number): readonly T[] {
    const terminal = loaded.at(-1);
    const terminalVersion = terminal === undefined ? undefined : this.#versionOf(terminal);
    const length =
      loaded.length < requested + 1 || terminalVersion === undefined
        ? loaded.length
        : loaded.findIndex((entry) => this.#versionOf(entry) === terminalVersion);
    return loaded.slice(0, Math.max(0, length));
  }

  /**
   * Loads more version-ordered history, refreshing or clearing invalid continuations.
   *
   * @param depth Total number of entries requested by the caller.
   * @param requested Number of missing entries to load.
   * @param generation Cache generation at the start of this read.
   * @returns Undefined because accepted entries are read from the updated cache.
   */
  async #extendVersioned(depth: number, requested: number, generation: number): Promise<undefined> {
    const loaded = await this.#load(requested, this.#nextVersion);
    if (generation !== this.#generation) return undefined;
    const latest = loaded[0] === undefined ? undefined : this.#versionOf(loaded[0]);
    if (this.#hasInvalidPage(loaded)) {
      this.clear();
      return undefined;
    }
    if (this.#hasNewerPage(latest)) return this.#refresh(depth, generation);
    if (this.#hasInvalidContinuation(latest)) {
      this.clear();
      return undefined;
    }
    this.#append(loaded);
    this.#exhausted = loaded.length < requested;
    return undefined;
  }

  /**
   * Checks strict descending versions when required for state history.
   *
   * @param loaded Page to inspect for repeated or increasing versions.
   * @returns True when two readable adjacent versions violate the ordering rule.
   */
  #hasInvalidPage(loaded: readonly T[]): boolean {
    if (!this.#requireDescendingVersions) return false;
    for (let index = 1; index < loaded.length; index += 1) {
      const newer = this.#versionOf(loaded[index - 1] as T);
      const older = this.#versionOf(loaded[index] as T);
      if (newer !== undefined && older !== undefined && newer <= older) return true;
    }
    return false;
  }

  /**
   * Checks whether a continuation page is newer than the newest cached entry.
   *
   * @param latest First version in the loaded page, if readable.
   * @returns True when the cache must restart from the newest history.
   */
  #hasNewerPage(latest: bigint | undefined): boolean {
    return (
      this.#newestVersion !== undefined &&
      latest !== undefined &&
      latest > this.#newestVersion &&
      this.#nextVersion !== undefined
    );
  }

  /**
   * Checks that a state-history continuation starts below the oldest cached version.
   *
   * @param latest First version in the loaded page, if readable.
   * @returns True when the continuation overlaps or precedes the cached boundary.
   */
  #hasInvalidContinuation(latest: bigint | undefined): boolean {
    const oldest = this.#entries.at(-1);
    const oldestVersion = oldest === undefined ? undefined : this.#versionOf(oldest);
    return (
      this.#requireDescendingVersions &&
      oldestVersion !== undefined &&
      latest !== undefined &&
      latest >= oldestVersion
    );
  }

  /**
   * Reads history again from the newest entry after detecting a newer page.
   *
   * @param depth Maximum number of entries to reload.
   * @param generation Cache generation before this refresh clears the cache.
   * @returns Undefined because accepted entries are stored in the cache.
   */
  async #refresh(depth: number, generation: number): Promise<undefined> {
    this.clear();
    const refreshed = await this.#load(depth);
    if (generation + 1 !== this.#generation) return undefined;
    if (this.#hasInvalidPage(refreshed)) return undefined;
    this.#append(refreshed);
    this.#newestVersion = refreshed[0] === undefined ? undefined : this.#versionOf(refreshed[0]);
    this.#exhausted = refreshed.length < depth;
    return undefined;
  }

  /**
   * Adds an accepted page and records its oldest readable version.
   *
   * @param loaded Entries to add in storage order.
   */
  #append(loaded: readonly T[]): void {
    if (loaded[0] !== undefined) this.#newestVersion ??= this.#versionOf(loaded[0]);
    this.#entries = Object.freeze([...this.#entries, ...loaded]);
    const last = loaded.at(-1);
    this.#nextVersion = last === undefined ? this.#nextVersion : this.#versionOf(last);
  }
}

/**
 * Serializes guarded Aggregate delivery.
 */
const DispatchGuards = {
  /**
   * Serializes guarded delivery and checks recent emitted Events for its typed cause.
   *
   * @param repository Repository receiving the signal.
   * @param runtime Storage and tenant context for the dispatch.
   * @param signal Command or Event being delivered.
   * @param entityId Target Entity identifier.
   * @param dispatch Executes the target handler if the cause was not recorded.
   * @returns Completion or a terminal duplicate outcome.
   */
  async guardedEntityDispatch(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    signal: GuardedEntitySignal,
    entityId: unknown,
    dispatch: (check: (loaded: LoadedAggregate) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const depth = RepositoryStorage.historyConfiguration(repository).dispatchGuardDepth;
    const signalId = signal.case === "command" ? signal.value.id?.uuid : signal.value.id?.value;
    if (
      depth === undefined ||
      signalId === undefined ||
      signalId.length === 0 ||
      entityId === undefined
    )
      return dispatch(() => Promise.resolve());
    const key = DispatchGuards.laneKey(repository, runtime, signal, entityId);
    const { guard, guards } = DispatchGuards.guardLane(repository, key);
    guard.active += 1;
    return DispatchGuards.scheduleDispatch(
      repository,
      runtime,
      signal,
      entityId,
      depth,
      key,
      guard,
      guards,
      dispatch,
    );
  },

  /**
   * Schedules a checked dispatch after earlier work for the same Entity and tenant.
   *
   * @param repository Repository receiving the signal.
   * @param runtime Storage runtime for the selected tenant.
   * @param signal Incoming Command or Event.
   * @param entityId Target Entity identifier.
   * @param depth Number of emitted Events to inspect.
   * @param key Lane key for the Entity and tenant.
   * @param guard Serialized lane for the Entity.
   * @param guards Repository lane collection.
   * @param dispatch Executes the matching handler.
   * @returns Completion or a terminal duplicate outcome.
   */
  scheduleDispatch(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    signal: GuardedEntitySignal,
    entityId: unknown,
    depth: number,
    key: string,
    guard: DispatchGuard,
    guards: RepositoryDispatchGuards,
    dispatch: (check: (loaded: LoadedAggregate) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const next = guard.chain.then(async () => {
      await dispatch(async (loaded) => {
        if (
          await DispatchGuards.wasDispatched(
            repository,
            runtime,
            signal,
            entityId,
            depth,
            guard,
            loaded,
          )
        )
          throw new DuplicateDispatch(signal.case);
      });
    });
    // spine-log-boundary: server.repository_dispatch_guard
    guard.chain = next
      .catch(() => undefined)
      .finally(() => {
        DispatchGuards.finishLane(repository, key, guard, guards);
      });
    return next;
  },

  /**
   * Builds a tenant-separated key for one Entity dispatch lane.
   *
   * @param repository Repository receiving the signal.
   * @param runtime Tenant-aware storage runtime.
   * @param signal Incoming Command or Event.
   * @param entityId Target Entity identifier.
   * @returns Canonical tenant and Entity key.
   */
  laneKey(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    signal: GuardedEntitySignal,
    entityId: unknown,
  ): string {
    const context =
      signal.case === "command"
        ? RepositoryTenants.storageContextForCommand(runtime.context, signal.value)
        : RepositoryTenants.storageContextForEvent(runtime.context, signal.value);
    return DispatchGuards.keyForContext(repository, context, entityId);
  },

  /**
   * Builds the same lane key from a committed Aggregate's storage location.
   *
   * @param repository Aggregate repository.
   * @param context Tenant-aware storage location.
   * @param entityId Aggregate identifier.
   * @returns Key for the live dispatch lane.
   */
  keyForContext(repository: RepositoryView, context: StorageContext, entityId: unknown): string {
    const tenant =
      context.tenantId === undefined
        ? ""
        : Buffer.from(toBinary(TenantIdSchema, context.tenantId)).toString("base64");
    return `${tenant}:${DispatchGuards.canonicalEntityIdKey(repository, entityId)}`;
  },

  /**
   * Adds committed Events to an active lane's recent history.
   *
   * @param repository Aggregate repository.
   * @param context Tenant-aware storage location.
   * @param entityId Aggregate identifier.
   * @param events Events persisted by the Aggregate commit.
   * @param version Version persisted by the Aggregate commit.
   */
  recordCommitted(
    repository: RepositoryView,
    context: StorageContext,
    entityId: unknown,
    events: readonly Event[],
    version: bigint,
  ): void {
    const key = this.keyForContext(repository, context, entityId);
    const guard = repositoryDispatchGuards.get(repository)?.lanes.get(key);
    const depth = RepositoryStorage.historyConfiguration(repository).dispatchGuardDepth;
    if (depth === undefined) return;
    if (guard?.recent !== undefined) {
      guard.recent = Object.freeze([...events].reverse().concat(guard.recent).slice(0, depth));
      guard.version = version;
    }
    const evidence = this.drainEvidence(repository)?.get(key);
    if (evidence !== undefined) {
      this.drainEvidence(repository)?.set(key, {
        recent: Object.freeze([...events].reverse().concat(evidence.recent).slice(0, depth)),
        version,
      });
    }
  },

  /**
   * Clears an inactive Aggregate lane.
   *
   * @param repository Repository whose lane completed.
   * @param key Canonical lane key.
   * @param guard Completed lane.
   * @param guards Repository lane collection.
   */
  finishLane(
    repository: RepositoryView,
    key: string,
    guard: DispatchGuard,
    guards: RepositoryDispatchGuards,
  ): void {
    guard.active -= 1;
    if (guard.active === 0) {
      guards.lanes.delete(key);
    }
  },

  /**
   * Gets or creates the serialized dispatch queue for one Entity and tenant.
   *
   * @param repository Repository whose queues are being accessed.
   * @param key Canonical target and tenant key.
   * @returns The Entity queue and its repository collection.
   */
  guardLane(
    repository: RepositoryView,
    key: string,
  ): { guard: DispatchGuard; guards: RepositoryDispatchGuards } {
    let guards = repositoryDispatchGuards.get(repository);
    if (guards === undefined) {
      guards = { lanes: new Map() };
      repositoryDispatchGuards.set(repository, guards);
    }
    let guard = guards.lanes.get(key);
    if (guard === undefined) {
      guard = { chain: Promise.resolve(), active: 0 };
      guards.lanes.set(key, guard);
    }
    return { guard, guards };
  },

  /**
   * Finds evidence retained only until the current shard drain finishes.
   *
   * @param repository Aggregate repository.
   * @returns The current drain's evidence by Entity key.
   */
  drainEvidence(
    repository: RepositoryView,
  ): Map<string, { recent: readonly Event[]; version: bigint }> | undefined {
    const run = deliveryRunScopes.current();
    if (run === undefined) return undefined;
    let byRepository = drainDispatchEvidence.get(run);
    if (byRepository === undefined) {
      byRepository = new Map();
      drainDispatchEvidence.set(run, byRepository);
    }
    let evidence = byRepository.get(repository);
    if (evidence === undefined) {
      evidence = new Map();
      byRepository.set(repository, evidence);
    }
    return evidence;
  },

  /**
   * Checks the configured depth of committed emitted Events for the immediate typed cause.
   *
   * @param repository Repository receiving the signal.
   * @param runtime Storage runtime for the selected tenant.
   * @param signal Incoming Command or Event.
   * @param entityId Target Entity identifier.
   * @param depth Number of emitted Events to inspect.
   * @param guard Current serialized lane.
   * @param loaded Aggregate restored by the ordinary dispatch path.
   * @returns Whether one emitted Event records this exact cause.
   */
  async wasDispatched(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    signal: GuardedEntitySignal,
    entityId: unknown,
    depth: number,
    guard: DispatchGuard,
    loaded: LoadedAggregate,
  ): Promise<boolean> {
    const key = this.laneKey(repository, runtime, signal, entityId);
    const cached = this.drainEvidence(repository)?.get(key);
    const valid = cached?.version === loaded.version ? cached : undefined;
    if (valid !== undefined)
      return valid.recent.some((candidate) => this.sameCause(candidate, signal));
    if (guard.recent !== undefined && guard.version === loaded.version)
      return guard.recent.some((candidate) => this.sameCause(candidate, signal));
    const emitted = await this.durableHistory(loaded, depth);
    guard.recent = Object.freeze([...emitted]);
    guard.version = loaded.version;
    this.drainEvidence(repository)?.set(key, { recent: guard.recent, version: loaded.version });
    return emitted.some((candidate) => this.sameCause(candidate, signal));
  },

  /**
   * Reads recent Events through the bound cache, excluding versions with no durable state.
   *
   * @param loaded Aggregate restored from the durable state.
   * @param depth Number of durable Events to inspect.
   * @returns At most the requested number of committed Events.
   */
  async durableHistory(loaded: LoadedAggregate, depth: number): Promise<readonly Event[]> {
    if (loaded.version === 0n) return [];
    let requested = depth;
    for (;;) {
      const history = await loaded.eventCache.read(requested);
      const durable = history.filter(
        (event) => RepositorySignals.readEventVersion(event) <= loaded.version,
      );
      if (durable.length >= depth || history.length < requested) return durable.slice(0, depth);
      requested += depth - durable.length;
    }
  },

  /**
   * Compares an emitted Event's immediate typed cause to the incoming signal ID.
   *
   * @param emitted Committed output Event.
   * @param signal Incoming Command or Event.
   * @returns Whether the Event cites the signal with the matching ID type.
   */
  sameCause(emitted: Event, signal: GuardedEntitySignal): boolean {
    const origin = emitted.context?.origin;
    if (origin?.case !== "pastMessage") return false;
    const id = origin.value.message?.id;
    if (id === undefined) return false;
    return signal.case === "command"
      ? AnyPacker.tryUnpack(id, CommandIdSchema)?.uuid === signal.value.id?.uuid
      : AnyPacker.tryUnpack(id, EventIdSchema)?.value === signal.value.id?.value;
  },

  /**
   * Encodes an Entity identifier using its repository descriptor and Inbox key format.
   *
   * @param repository Repository supplying the identifier descriptor.
   * @param id Entity identifier to encode.
   * @returns A stable key for dispatch queues and diagnostic Event identifiers.
   */
  canonicalEntityIdKey(repository: RepositoryView, id: unknown): string {
    return InboxTargets.key(InboxMessages.inboxTargetId(id, repository.idField));
  },
};
Object.freeze(DispatchGuards);

/**
 * Packs target identifiers and reads typed signals from stored Inbox messages.
 */
const InboxMessages = {
  /**
   * Packs an Entity identifier into the Inbox target representation.
   *
   * @param entityId Message, string, or integer Entity identifier.
   * @param idField Descriptor identifying the Entity's ID field.
   * @returns The packed target identifier.
   */
  inboxTargetId(entityId: unknown, idField: DescriptorFieldMetadata): Any {
    return EntityIds.packField(idField.descriptor, entityId);
  },

  /**
   * Unpacks and validates a stored Inbox target against the repository's ID field.
   *
   * @param targetId Packed target identifier stored with the Inbox message.
   * @param idField Descriptor identifying the expected ID type.
   * @returns The identifier used to restore the target Entity.
   */
  targetEntityId(targetId: Any, idField: DescriptorFieldMetadata): unknown {
    const entityId = InboxMessages.unpackTargetId(targetId, idField.descriptor);
    if (entityId === undefined) {
      throw new Error(
        "Entity Inbox delivery stored target ID is incompatible with the repository.",
      );
    }
    return RepositoryRoutes.readRouteId(entityId, idField, "command");
  },

  /**
   * Unpacks a stored target according to the Entity ID field descriptor.
   *
   * @param targetId Packed Inbox target ID.
   * @param descriptor Entity ID descriptor.
   * @returns Unpacked ID or undefined.
   */
  unpackTargetId(targetId: Any, descriptor: DescriptorFieldMetadata["descriptor"]): unknown {
    if (
      descriptor.fieldKind === "message" &&
      ![
        StringValueSchema,
        Int32ValueSchema,
        UInt32ValueSchema,
        Int64ValueSchema,
        UInt64ValueSchema,
      ].some((wrapper) => wrapper.typeName === descriptor.message.typeName)
    ) {
      return Identifiers.unpack(descriptor.message as MessageSchema, targetId);
    } else if (descriptor.fieldKind === "enum") {
      const packed = AnyPacker.tryUnpack(targetId, EnumValueSchema);
      return descriptor.enum.values.find(
        (member) => member.name === packed?.name && member.number === packed.number,
      )?.number;
    }
    const kind = entityIdKind(descriptor);
    return kind === "string"
      ? Identifiers.unpack("string", targetId)
      : kind === "int32"
        ? Identifiers.unpack("int32", targetId)
        : kind === "uint32"
          ? Identifiers.unpack("uint32", targetId)
          : kind === "int64"
            ? Identifiers.unpack("int64", targetId)
            : Identifiers.unpack("uint64", targetId);
  },

  /**
   * Reads a Command from an Inbox message labeled for command handling.
   *
   * @param message Stored Inbox message to validate and unpack.
   * @returns The stored Command envelope.
   */
  readInboxCommand(message: InboxMessage): Command {
    if (message.label !== "HANDLE_COMMAND") {
      throw new Error(`Entity Inbox delivery does not handle "${message.label}" messages.`);
    }

    const command =
      message.signal === undefined ? undefined : AnyPacker.tryUnpack(message.signal, CommandSchema);

    if (command === undefined) {
      throw CommandValidationError.invalidPayload();
    }

    return command;
  },

  /**
   * Reads an Event labeled for an Entity reaction.
   *
   * @param message Stored Inbox message to validate and unpack.
   * @returns The stored Event envelope.
   */
  readEntityInboxEvent(message: InboxMessage): Event {
    return InboxMessages.readStoredEvent(
      message,
      "REACT_UPON_EVENT",
      "Entity Inbox delivery",
      "Entity Inbox delivery requires a readable stored event.",
    );
  },

  /**
   * Reads an Event labeled for a Projection update.
   *
   * @param message Stored Inbox message to validate and unpack.
   * @returns The stored Event envelope.
   */
  readProjectionInboxEvent(message: InboxMessage): Event {
    return InboxMessages.readStoredEvent(
      message,
      "UPDATE_SUBSCRIBER",
      "Projection inbox delivery",
      "Projection inbox delivery requires a readable stored event.",
    );
  },

  /**
   * Validates an Inbox operation label and decodes its stored Event bytes.
   *
   * @param message Stored Inbox message to inspect.
   * @param expectedLabel Operation label required by the caller.
   * @param deliverName Human-readable operation name used in label errors.
   * @param unreadableMessage Error text used when Event decoding fails.
   * @returns The stored Event envelope.
   */
  readStoredEvent(
    message: InboxMessage,
    expectedLabel: InboxMessage["label"],
    deliverName: string,
    unreadableMessage: string,
  ): Event {
    if (message.label !== expectedLabel) {
      throw new Error(`${deliverName} does not handle "${message.label}" messages.`);
    }

    const signal =
      message.signal === undefined
        ? undefined
        : create(AnySchema, {
            typeUrl: message.signal.typeUrl,
            value: new Uint8Array(message.signal.value),
          });
    const event = signal === undefined ? undefined : AnyPacker.tryUnpack(signal, EventSchema);

    if (event === undefined) {
      throw new Error(unreadableMessage);
    }

    return event;
  },
};
Object.freeze(InboxMessages);

/**
 * Validates and dispatches stored Inbox signals to their recorded Entity targets.
 */
const InboxDelivery = {
  /**
   * Dispatches a stored Aggregate Command after checking its tenant and payload.
   *
   * @param repository Aggregate repository receiving the Command.
   * @param routing Registered handlers and message schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async deliverAggregateCommand(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      throw new Error("Aggregate inbox delivery requires a bound repository runtime.");
    }
    if (message.label !== "HANDLE_COMMAND") {
      throw new Error(`Aggregate inbox delivery does not handle "${message.label}" messages.`);
    }

    const command = InboxMessages.readInboxCommand(message);
    InboxDelivery.validateDeliveryTenant(runtime.context, deliveryTenantId, command);
    InboxDelivery.validateDeliveredCommandPayload(routing, command);
    const route = InboxDelivery.deliverCommandRoute(repository, routing, message, command);

    await DispatchGuards.guardedEntityDispatch(
      repository,
      runtime,
      { case: "command", value: command },
      route.entityId,
      (check) =>
        new AggregateCommandExecution(repository, routing, runtime, command).run(route, check),
    );
  },

  /**
   * Delivers a stored Event to the recorded Aggregate target.
   *
   * @param repository Aggregate repository receiving the Event.
   * @param routing Registered Event handlers and message schemas.
   * @param message Stored Inbox row with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion after the guarded reactor and outgoing handoff attempts.
   */
  async deliverAggregateEvent(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) {
      throw new Error("Aggregate inbox delivery requires a bound repository runtime.");
    }
    const event = InboxMessages.readEntityInboxEvent(message);
    InboxDelivery.validateEventTenant(runtime.context, deliveryTenantId, event);
    InboxDelivery.validateDeliveredEventPayload(
      routing,
      event,
      "Aggregate inbox delivery requires a readable event payload.",
    );
    const route = InboxDelivery.deliverEventRoute(
      repository,
      routing,
      message,
      event,
      "Aggregate inbox delivery",
    );
    const [entityId] = route.entityIds;
    await new AggregateEventExecution(repository, routing, runtime, event).runTarget(
      entityId,
      route,
    );
  },

  /**
   * Routes Process Manager Command or Event deliver by its stored operation label.
   *
   * @param repository Process Manager repository receiving the signal.
   * @param routing Registered handlers and message schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async deliverPmInbox(
    repository: CommandRoutingRepository & EventRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    if (repository.entityFamily === "agent") {
      await InboxDelivery.deliverAgentInbox(repository, routing, message, deliveryTenantId);
      return undefined;
    }
    if (message.label === "HANDLE_COMMAND") {
      await InboxDelivery.deliverProcessManagerCommand(
        repository,
        routing,
        message,
        deliveryTenantId,
      );
      return;
    }
    if (message.label === "REACT_UPON_EVENT") {
      await InboxDelivery.deliverProcessManagerEvent(
        repository,
        routing,
        message,
        deliveryTenantId,
      );
      return undefined;
    }

    throw new Error(`Entity Inbox delivery does not handle "${message.label}" messages.`);
  },

  /**
   * Persists selected Agent work before the normal Inbox acknowledges delivery.
   *
   * @param repository Agent repository receiving the original signal.
   * @param routing Registered handler routes and schemas.
   * @param message Original durable Inbox message.
   * @param deliveryTenantId Tenant selected by delivery.
   * @returns When the fenced repository operation completes.
   */
  async deliverAgentInbox(
    repository: CommandRoutingRepository & EventRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) throw new Error("Agent Inbox delivery requires a bound runtime.");
    if (message.label === "HANDLE_COMMAND") {
      await InboxDelivery.deliverAgentCommand(
        repository,
        routing,
        runtime,
        message,
        deliveryTenantId,
      );
      return;
    }
    if (message.label !== "REACT_UPON_EVENT")
      throw new Error(`Agent Inbox delivery does not handle "${message.label}" messages.`);
    await InboxDelivery.deliverAgentEvent(repository, routing, runtime, message, deliveryTenantId);
  },

  /**
   * Admits a Command using its stored target and registered assignee.
   *
   * @param repository Agent repository.
   * @param routing Registered Command routes.
   * @param runtime Bounded Context services.
   * @param message Original Inbox row.
   * @param tenantId Delivery tenant.
   * @returns When the fenced repository operation completes.
   */
  async deliverAgentCommand(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    message: InboxMessage,
    tenantId?: TenantId,
  ): Promise<void> {
    const command = InboxMessages.readInboxCommand(message);
    InboxDelivery.validateDeliveryTenant(runtime.context, tenantId, command);
    InboxDelivery.validateDeliveredCommandPayload(routing, command);
    const route = InboxDelivery.deliverCommandRoute(repository, routing, message, command);
    const assignee = routing.commandReadiness?.findCommandAssignee(route.messageFullTypeName);
    if (assignee === undefined) throw new Error("Agent Command has no selected assignee.");
    await InboxDelivery.admitAgent(
      repository,
      runtime,
      message,
      tenantId,
      route.entityId,
      { case: "command", value: command },
      [assignee.registeredHandler],
    );
  },

  /**
   * Admits matching Event handlers from the stored target without rerouting.
   *
   * @param repository Agent repository.
   * @param routing Registered Event routes.
   * @param runtime Bounded Context services.
   * @param message Original Inbox row.
   * @param tenantId Delivery tenant.
   * @returns When the fenced repository operation completes.
   */
  async deliverAgentEvent(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    message: InboxMessage,
    tenantId?: TenantId,
  ): Promise<void> {
    const event = InboxDelivery.readAgentEvent(routing, runtime, message, tenantId);
    const route = InboxDelivery.deliverEventRoute(
      repository,
      routing,
      message,
      event,
      "Agent Inbox delivery",
    );
    const handlers = InboxDelivery.agentEventHandlers(routing, route.messageFullTypeName, event);
    if (handlers.length === 0) {
      RepositoryRoutes.reportUnmatchedModelOutcome(repository, runtime, route, event);
      return;
    }
    await InboxDelivery.admitAgent(
      repository,
      runtime,
      message,
      tenantId,
      route.entityIds[0],
      { case: "event", value: event },
      handlers,
    );
  },

  /**
   * Decodes an Agent Inbox Event and checks its tenant and registered payload.
   *
   * @param routing Registered Agent Event schemas.
   * @param runtime Active Bounded Context runtime.
   * @param message Original Inbox row.
   * @param tenantId Delivery tenant, when configured.
   * @returns Validated original Event envelope.
   */
  readAgentEvent(
    routing: RepositoryRouting,
    runtime: RepositoryRuntime,
    message: InboxMessage,
    tenantId: TenantId | undefined,
  ): Event {
    const event = InboxMessages.readEntityInboxEvent(message);
    InboxDelivery.validateEventTenant(runtime.context, tenantId, event);
    InboxDelivery.validateDeliveredEventPayload(
      routing,
      event,
      "Agent Inbox delivery requires an Event payload.",
    );
    return event;
  },

  /**
   * Restores selected Event and Command reactions from the original payload.
   *
   * @param routing Registered generated handler routing metadata.
   * @param typeName Generated message type name.
   * @param event Original typed Event envelope.
   * @returns Generated reactions selected for the accepted Event.
   */
  agentEventHandlers(
    routing: RepositoryRouting,
    typeName: string,
    event: Event,
  ): readonly RegisteredHandlerMetadata[] {
    const packed = EntityInvocation.requireSignalMessage(event.message, "event");
    const schema = RepositoryRoutes.schemaForTypeName(
      routing.eventSchemas,
      AnyPacker.typeName(packed),
      "event",
    );
    const value = EntityInvocation.unpackRequired(packed, schema, "event");
    return [
      ...routing.eventReactors(typeName, value),
      ...routing.commandReactions(typeName, value),
    ];
  },

  /**
   * Delivers one Agent receptor and its conditional save before Inbox acknowledgement.
   *
   * @param repository Registered Agent repository.
   * @param runtime Bounded Context services.
   * @param message Original Inbox row.
   * @param tenantId Selected delivery tenant.
   * @param entityId Exact typed target.
   * @param source Original Command or Event envelope.
   * @param handlers Selected handler metadata.
   * @returns Completion after the Agent turn settles.
   */
  async admitAgent(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    message: InboxMessage,
    tenantId: TenantId | undefined,
    entityId: unknown,
    source: AgentSource,
    handlers: readonly RegisteredHandlerMetadata[],
  ): Promise<void> {
    const invocation: AgentLiveInvocation = {
      stateType: repository.stateSchema.typeName,
      recipientId: message.inboxId.targetId,
      source,
    };
    const run = () =>
      new AgentLiveRunner(
        repository,
        runtime,
        tenantId,
        entityId,
        invocation,
        handlers,
        new AbortController().signal,
      ).run();
    await run();
  },

  /**
   * Dispatches a stored Process Manager Command after tenant and payload validation.
   *
   * @param repository Process Manager repository receiving the Command.
   * @param routing Registered handlers and message schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion after processing and outgoing handoff attempts.
   */
  async deliverProcessManagerCommand(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      throw new Error("Entity Inbox delivery requires a bound repository runtime.");
    }

    const command = InboxMessages.readInboxCommand(message);

    InboxDelivery.validateDeliveryTenant(runtime.context, deliveryTenantId, command);
    InboxDelivery.validateDeliveredCommandPayload(routing, command);
    const route = InboxDelivery.deliverCommandRoute(repository, routing, message, command);

    await new ProcessManagerCommandExecution(repository, routing, runtime, command).run(route);
  },

  /**
   * Dispatches a validated Event to the Process Manager target recorded in its Inbox.
   *
   * @param repository Process Manager repository receiving the Event.
   * @param routing Registered handlers and message schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion of dispatch to the recorded target.
   */
  async deliverProcessManagerEvent(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      throw new Error("Entity Inbox delivery requires a bound repository runtime.");
    }

    const event = InboxMessages.readEntityInboxEvent(message);

    InboxDelivery.validateEventTenant(runtime.context, deliveryTenantId, event);
    InboxDelivery.validateDeliveredEventPayload(
      routing,
      event,
      "Entity Inbox delivery requires a readable event payload.",
    );

    const route = InboxDelivery.deliverEventRoute(
      repository,
      routing,
      message,
      event,
      "Entity Inbox delivery",
    );
    const [entityId] = route.entityIds;

    await new ProcessManagerEventExecution(repository, routing, runtime, event).runTarget(
      entityId,
      route,
    );
  },

  /**
   * Dispatches a validated Event to the Projection target recorded in its Inbox.
   *
   * @param repository Projection repository receiving the Event.
   * @param routing Registered subscribers and message schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion of dispatch to the recorded target.
   */
  async deliverProjectionEvent(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    message: InboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      throw new Error("Projection inbox delivery requires a bound repository runtime.");
    }

    const event = InboxMessages.readProjectionInboxEvent(message);

    InboxDelivery.validateProjectionDeliveryTenant(runtime.context, deliveryTenantId, event);
    InboxDelivery.validateDeliveredEventPayload(routing, event);

    const route = InboxDelivery.deliverEventRoute(
      repository,
      routing,
      message,
      event,
      "Projection inbox delivery",
    );
    const [entityId] = route.entityIds;

    await new ProjectionEventExecution(repository, routing, runtime, event).runTarget(
      entityId,
      route,
    );
  },

  /**
   * Routes a Projection Inbox message to domain Event or Entity-state update deliver.
   *
   * @param repository Projection repository receiving the update.
   * @param routing Registered subscribers and message schemas.
   * @param message Stored Projection Inbox message.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion of the selected deliver operation.
   */
  async deliverProjectionMessage(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    message: ProjectionInboxMessage,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const event = InboxMessages.readProjectionInboxEvent(message);
    if (AnyPacker.typeName(event.message) === EntityLog.EntityStateChangedSchema.typeName) {
      await InboxDelivery.deliverProjectionStateUpdate(
        repository,
        routing,
        message,
        event,
        deliveryTenantId,
      );
      return;
    }
    await InboxDelivery.deliverProjectionEvent(repository, routing, message, deliveryTenantId);
  },

  /**
   * Dispatches an Entity-state update to the Projection target recorded in its Inbox.
   *
   * @param repository Projection repository receiving the state update.
   * @param routing Registered state subscribers and schemas.
   * @param message Stored Inbox message with the recorded target.
   * @param event Event envelope carrying the Entity-state update.
   * @param deliveryTenantId Tenant selected by delivery in a multitenant context.
   * @returns Completion of state-subscriber dispatch to the recorded target.
   */
  async deliverProjectionStateUpdate(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    message: ProjectionInboxMessage,
    event: Event,
    deliveryTenantId?: TenantId,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined)
      throw new Error("Projection inbox delivery requires a bound repository runtime.");
    InboxDelivery.validateProjectionDeliveryTenant(runtime.context, deliveryTenantId, event);
    const route = InboxDelivery.deliverStateUpdateRoute(repository, routing, message, event);
    const [entityId] = route.entityIds;
    const subscribers = route.subscribers;
    await ProjectionEventExecution.runStateTarget(
      repository,
      routing,
      runtime,
      event,
      entityId,
      route,
      subscribers,
    );
  },

  /**
   * Validates a stored Command against its schema and implicit identifier requirements.
   *
   * @param routing Registered Command schemas.
   * @param command Envelope whose payload must remain valid on deliver.
   */
  validateDeliveredCommandPayload(routing: RepositoryRouting, command: Command): void {
    const commandMessage = EntityInvocation.requireSignalMessage(command.message, "command");
    const commandSchema = RepositoryRoutes.schemaForTypeName(
      routing.commandSchemas,
      AnyPacker.typeName(commandMessage),
      "command",
    );
    const payload = AnyPacker.tryUnpack(commandMessage, commandSchema);

    if (payload === undefined) {
      throw CommandValidationError.invalidPayload();
    }

    try {
      Validate.check(commandSchema, payload);
    } catch (error) {
      if (error instanceof ValidationException) {
        throw new CommandValidationError(error.asMessage());
      }
      throw error;
    }
  },

  /**
   * Unpacks and validates a stored Event against its registered schema.
   *
   * @param routing Registered Event schemas.
   * @param event Envelope whose payload must remain valid on deliver.
   * @param invalidPayloadMessage Error text used when the payload cannot be unpacked.
   */
  validateDeliveredEventPayload(
    routing: RepositoryRouting,
    event: Event,
    invalidPayloadMessage = "Projection inbox delivery requires a readable event payload.",
  ): void {
    const eventMessage = EntityInvocation.requireSignalMessage(event.message, "event");
    const eventSchema = RepositoryRoutes.schemaForTypeName(
      routing.eventSchemas,
      AnyPacker.typeName(eventMessage),
      "event",
    );
    const payload = AnyPacker.tryUnpack(eventMessage, eventSchema);

    if (payload === undefined) {
      throw new Error(invalidPayloadMessage);
    }

    Validate.check(eventSchema, payload);
  },

  /**
   * Checks that a delivered Command's tenant matches its delivery tenant.
   *
   * @param context Context name and tenant mode; single-tenant contexts need no check.
   * @param deliveryTenantId Tenant selected by Inbox delivery.
   * @param command Stored Command containing the original actor context.
   */
  validateDeliveryTenant(
    context: StorageMode,
    deliveryTenantId: TenantId | undefined,
    command: Command,
  ): void {
    if (!context.multitenant) {
      return;
    }

    if (deliveryTenantId === undefined) {
      throw new Error(`Multitenant Entity Inbox delivery for "${context.name}" requires tenantId.`);
    }

    const envelopeTenantId = RepositoryTenants.readCommandTenant(command);

    if (envelopeTenantId === undefined) {
      throw new Error("Entity Inbox delivery requires stored command tenant metadata.");
    }
    if (!RepositoryTenants.equal(envelopeTenantId, deliveryTenantId)) {
      throw new Error("Entity Inbox delivery stored command tenant does not match.");
    }
  },

  /**
   * Checks that a delivered Projection Event's tenant matches its delivery tenant.
   *
   * @param context Context name and tenant mode; single-tenant contexts need no check.
   * @param deliveryTenantId Tenant selected by Inbox delivery.
   * @param event Stored Event containing the original tenant metadata.
   */
  validateProjectionDeliveryTenant(
    context: StorageMode,
    deliveryTenantId: TenantId | undefined,
    event: Event,
  ): void {
    if (!context.multitenant) {
      return;
    }

    if (deliveryTenantId === undefined) {
      throw new Error(
        `Multitenant projection inbox delivery for "${context.name}" requires tenantId.`,
      );
    }

    const envelopeTenantId = RepositoryTenants.readEventTenant(event);

    if (envelopeTenantId === undefined) {
      throw new Error("Projection inbox delivery requires stored event tenant metadata.");
    }
    if (!RepositoryTenants.equal(envelopeTenantId, deliveryTenantId)) {
      throw new Error("Projection inbox delivery stored event tenant does not match.");
    }
  },

  /**
   * Checks that a delivered Entity Event's tenant matches its delivery tenant.
   *
   * @param context Context name and tenant mode; single-tenant contexts need no check.
   * @param deliveryTenantId Tenant selected by Inbox delivery.
   * @param event Stored Event containing the original tenant metadata.
   */
  validateEventTenant(
    context: StorageMode,
    deliveryTenantId: TenantId | undefined,
    event: Event,
  ): void {
    if (!context.multitenant) {
      return;
    }

    if (deliveryTenantId === undefined) {
      throw new Error(`Multitenant Entity Inbox delivery for "${context.name}" requires tenantId.`);
    }

    const envelopeTenantId = RepositoryTenants.readEventTenant(event);

    if (envelopeTenantId === undefined) {
      throw new Error("Entity Inbox delivery requires stored event tenant metadata.");
    }
    if (!RepositoryTenants.equal(envelopeTenantId, deliveryTenantId)) {
      throw new Error("Entity Inbox delivery stored event tenant does not match.");
    }
  },

  /**
   * Restores a Command route from the stored target instead of running routing again.
   *
   * @param repository Repository whose Entity type must match the stored target.
   * @param routing Registered Command schemas.
   * @param message Inbox message recording the target type and identifier.
   * @param command Stored Command used to identify the registered handler schema.
   * @returns A deferred route to the recorded Entity identifier.
   */
  deliverCommandRoute(
    repository: RepositoryView,
    routing: RepositoryRouting,
    message: InboxMessage,
    command: Command,
  ): RepositoryCommandRoute {
    const expectedTargetTypeName = repository.stateSchema.typeName;

    if (message.inboxId.targetTypeName !== expectedTargetTypeName) {
      throw new Error(
        "Entity Inbox delivery stored target type does not match the routed repository.",
      );
    }

    const commandMessage = EntityInvocation.requireSignalMessage(command.message, "command");
    const schema = RepositoryRoutes.schemaForTypeName(
      routing.commandSchemas,
      AnyPacker.typeName(commandMessage),
      "command",
    );

    return Object.freeze({
      entityId: InboxMessages.targetEntityId(message.inboxId.targetId, repository.idField),
      messageFullTypeName: schema.typeName,
      invocation: "deferred",
    });
  },

  /**
   * Restores a single-target Event route from a stored Inbox message.
   *
   * @param repository Repository whose Entity type must match the stored target.
   * @param routing Registered Event schemas.
   * @param message Inbox message recording the target type and identifier.
   * @param event Stored Event used to identify the registered handler schema.
   * @param deliverName Operation name used when reporting a target-type mismatch.
   * @returns A deferred route containing exactly the recorded target identifier.
   */
  deliverEventRoute(
    repository: RepositoryView,
    routing: RepositoryRouting,
    message: InboxMessage,
    event: Event,
    deliverName: string,
  ): RepositoryEventRoute & { readonly entityIds: readonly [unknown] } {
    const expectedTargetTypeName = repository.stateSchema.typeName;

    if (message.inboxId.targetTypeName !== expectedTargetTypeName) {
      throw new Error(`${deliverName} stored target type does not match the routed repository.`);
    }

    const eventMessage = EntityInvocation.requireSignalMessage(event.message, "event");
    const schema = RepositoryRoutes.schemaForTypeName(
      routing.eventSchemas,
      AnyPacker.typeName(eventMessage),
      "event",
    );
    const entityId = InboxMessages.targetEntityId(message.inboxId.targetId, repository.idField);
    const entityIds: readonly [unknown] = Object.freeze([entityId]);
    return Object.freeze({
      entityIds,
      messageFullTypeName: schema.typeName,
      invocation: "deferred",
    });
  },

  /**
   * Restores a Projection state-update route and its origin-compatible subscribers.
   *
   * @param repository Repository whose Entity type must match the stored target.
   * @param routing Registered state schemas and subscribers.
   * @param message Inbox message recording the Projection target.
   * @param event Stored Entity-state update envelope.
   * @returns A deferred route with the unpacked state and matching subscribers.
   */
  deliverStateUpdateRoute(
    repository: RepositoryView,
    routing: RepositoryRouting,
    message: InboxMessage,
    event: Event,
  ): RepositoryStateUpdateRoute & { readonly entityIds: readonly [unknown] } {
    const expectedTargetTypeName = repository.stateSchema.typeName;
    if (message.inboxId.targetTypeName !== expectedTargetTypeName) {
      throw new Error(
        "Projection inbox delivery stored target type does not match the routed repository.",
      );
    }
    const update = RepositoryRoutes.decodeStateUpdate(
      event,
      routing.stateSchemas,
      "Projection inbox delivery",
    );
    if (
      update === undefined ||
      (routing.stateSubscriptions.get(update.schema.typeName)?.length ?? 0) === 0
    ) {
      throw new Error("Projection inbox delivery requires a readable stored Entity state update.");
    }
    const { schema, state } = update;
    const entityId = InboxMessages.targetEntityId(message.inboxId.targetId, repository.idField);
    const entityIds: readonly [unknown] = Object.freeze([entityId]);
    return Object.freeze({
      entityIds,
      messageFullTypeName: schema.typeName,
      state,
      subscribers: InboxDelivery.stateSubscribers(routing, schema),
      invocation: "deferred",
    });
  },

  /**
   * Finds stored state subscribers for the source state type.
   *
   * @param routing Registered state subscriptions.
   * @param schema Decoded state schema.
   * @returns Frozen subscriber list.
   */
  stateSubscribers(
    routing: RepositoryRouting,
    schema: DescriptorMessageSchema,
  ): readonly RegisteredHandlerMetadata<StateSubscriptionHandlerMetadata>[] {
    const candidates = routing.stateSubscriptions.get(schema.typeName) ?? [];
    return Object.freeze([...candidates]);
  },
};
Object.freeze(InboxDelivery);

/**
 * Records routed signals in the appropriate Entity or Projection Inbox.
 */
const InboxHandoff = {
  /**
   * Routes a Command and submits it to the target Entity's Inbox.
   *
   * @param repository Repository supplying the Command route and Entity type.
   * @param runtime Inbox, storage, tenant mode, and delivery strategy.
   * @param command Command envelope to retain and deliver.
   * @returns Completion after Inbox receipt and eligible delivery scheduling.
   * @param acceptedRoute Recipient route saved when the signal was accepted.
   */
  async handoffEntityCommand(
    repository: CommandRoutingRepository,
    runtime: RepositoryRuntime,
    command: Command,
    acceptedRoute?: RepositoryCommandRoute,
  ): Promise<void> {
    const route = acceptedRoute ?? (await repository.routeCommand(command));
    const commandId = RepositorySignals.requireCommandId(command);
    const deliveryTenantId = RepositoryTenants.requireCommandTenant(runtime.context, command);
    const delivery = serverEnvironmentAccess.coreDelivery(runtime.environment);

    await runtime.entityInbox.receive(
      delivery,
      {
        inboxId: {
          targetId: InboxMessages.inboxTargetId(route.entityId, repository.idField),
          targetTypeName: repository.stateSchema.typeName,
        },
        signalId: commandId.uuid,
        signal: AnyPacker.pack(CommandSchema, command),
        label: "HANDLE_COMMAND",
        status: "TO_DELIVER",
      },
      deliveryTenantId,
    );
  },

  /**
   * Delivers an Event to one Projection target through its Inbox.
   *
   * @param repository Repository supplying the Projection type and ID descriptor.
   * @param runtime Projection Inbox, storage, and tenant mode.
   * @param event Event envelope to retain and deliver.
   * @param entityId Routed Projection identifier.
   * @returns Completion after Inbox receipt and eligible delivery scheduling.
   */
  async handoffProjectionEvent(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    event: Event,
    entityId: unknown,
  ): Promise<void> {
    const eventId = RepositorySignals.requireEventId(event);
    const deliveryTenantId = RepositoryTenants.requireProjectionTenant(runtime.context, event);
    const delivery = serverEnvironmentAccess.coreDelivery(runtime.environment);

    await runtime.projectionInbox.receive(
      delivery,
      {
        inboxId: {
          targetId: InboxMessages.inboxTargetId(entityId, repository.idField),
          targetTypeName: repository.stateSchema.typeName,
        },
        signalId: eventId.value,
        signal: AnyPacker.pack(EventSchema, event),
        label: "UPDATE_SUBSCRIBER",
        status: "TO_DELIVER",
      },
      deliveryTenantId,
    );
  },

  /**
   * Delivers an Event to one Entity target using its Inbox.
   *
   * @param repository Repository supplying the Entity type and ID descriptor.
   * @param runtime Entity Inbox, storage, tenant mode, and delivery strategy.
   * @param event Event envelope to retain and deliver.
   * @param entityId Routed Entity identifier.
   * @returns Completion after Inbox receipt and eligible delivery scheduling.
   */
  async handoffEntityEvent(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    event: Event,
    entityId: unknown,
  ): Promise<void> {
    const eventId = RepositorySignals.requireEventId(event);
    const deliveryTenantId = RepositoryTenants.requireEntityEventTenant(runtime.context, event);
    const delivery = serverEnvironmentAccess.coreDelivery(runtime.environment);

    await runtime.entityInbox.receive(
      delivery,
      InboxHandoff.entityEventInboxInput(repository, eventId.value, event, entityId),
      deliveryTenantId,
    );
  },

  /**
   * Delivers an Event to all routed Entity targets through batch receipt.
   *
   * @param repository Repository supplying the Entity type and ID descriptor.
   * @param runtime Entity Inbox, storage, tenant mode, and delivery strategy.
   * @param event Event envelope shared by the target deliveries.
   * @param entityIds Routed Entity identifiers.
   * @returns Completion after batch Inbox receipts and eligible delivery scheduling.
   */
  async handoffEntityEvents(
    repository: RepositoryView,
    runtime: RepositoryRuntime,
    event: Event,
    entityIds: readonly unknown[],
  ): Promise<void> {
    const eventId = RepositorySignals.requireEventId(event);
    const deliveryTenantId = RepositoryTenants.requireEntityEventTenant(runtime.context, event);
    const delivery = serverEnvironmentAccess.coreDelivery(runtime.environment);
    for (let start = 0; start < entityIds.length; start += 1_000) {
      const inputs = entityIds
        .slice(start, start + 1_000)
        .map((entityId) =>
          InboxHandoff.entityEventInboxInput(repository, eventId.value, event, entityId),
        );
      await runtime.entityInbox.receiveAll(delivery, inputs, deliveryTenantId);
    }
  },

  /**
   * Builds a pending Entity Event delivery for a single target.
   *
   * @param repository Repository supplying the target type and ID descriptor.
   * @param signalId Identifier of the original Event.
   * @param event Event envelope to pack without repeating validation.
   * @param entityId Routed Entity identifier.
   * @returns Input for Entity Inbox receipt.
   */
  entityEventInboxInput(
    repository: RepositoryView,
    signalId: string,
    event: Event,
    entityId: unknown,
  ): EntityInboxInput {
    return {
      inboxId: {
        targetId: InboxMessages.inboxTargetId(entityId, repository.idField),
        targetTypeName: repository.stateSchema.typeName,
      },
      signalId,
      signal: AnyPacker.pack(EventSchema, event),
      label: "REACT_UPON_EVENT",
      status: "TO_DELIVER",
    };
  },
};
Object.freeze(InboxHandoff);

/**
 * Connects bus dispatchers and Inbox delivery to repository execution.
 */
const RepositoryDispatch = {
  /**
   * Creates the bus dispatchers supported by the repository's registered handlers.
   *
   * @param repository Repository providing Command and Event routes.
   * @param routing Registered handlers, schemas, and state-update routes.
   * @returns Command, Event, and system-Event dispatchers where applicable.
   */
  createRepositoryDispatchers(
    repository: CommandRoutingRepository & EventRoutingRepository,
    routing: RepositoryRouting,
  ): RepositoryDispatchers {
    const acceptedEventRoutes = new WeakMap<Event, RepositoryEventRoute>();
    const acceptedStateRoutes = new WeakMap<Event, RepositoryStateUpdateRoute | null>();
    return Object.freeze({
      command: RepositoryDispatch.commandDispatcher(repository, routing),
      event: RepositoryDispatch.eventDispatcher(repository, routing, acceptedEventRoutes),
      systemEvent: RepositoryDispatch.stateDispatcher(repository, routing, acceptedStateRoutes),
    });
  },

  /**
   * Creates a Command dispatcher when the repository accepts Commands.
   *
   * @param repository Repository providing Command routes.
   * @param routing Registered Command handlers and schemas.
   * @returns The dispatcher, or undefined when no Command schema is registered.
   */
  commandDispatcher(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
  ): CommandDispatcher | undefined {
    if (routing.commandSchemas.length === 0) return undefined;
    const dispatcher = Object.freeze({
      messageSchemas: () => routing.commandSchemas,
      dispatch: (command: Command): Promise<void> =>
        RepositoryDispatch.dispatchRepositoryCommand(repository, routing, command),
    });
    return dispatcher;
  },

  /**
   * Creates an Event dispatcher that preserves routes computed during acceptance.
   *
   * @param repository Repository providing Event routes.
   * @param routing Registered Event handlers and schemas.
   * @param accepted Cache of routes between Event acceptance and dispatch.
   * @returns The dispatcher, or undefined when no Event schema is registered.
   */
  eventDispatcher(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    accepted: WeakMap<Event, RepositoryEventRoute>,
  ): EventDispatcher | undefined {
    if (routing.eventSchemas.length === 0) return undefined;
    const dispatcher = Object.freeze({
      messageSchemas: () => routing.eventSchemas,
      externalEventSchemas: () => routing.eventSchemas,
      accept: async (event: Event): Promise<void> => {
        accepted.set(event, await repository.routeEvent(event));
      },
      dispatch: (event: Event): Promise<void> => {
        const route = accepted.get(event);
        accepted.delete(event);
        return RepositoryDispatch.dispatchRepositoryEvent(repository, routing, event, route);
      },
    });
    return dispatcher;
  },

  /**
   * Creates a system-Event dispatcher for registered Entity-state subscriptions.
   *
   * @param repository Repository receiving state updates.
   * @param routing State schemas, subscribers, and routes.
   * @param accepted Cached accepted routes; null records an ignored update.
   * @returns The dispatcher, or undefined when no state schema is registered.
   */
  stateDispatcher(
    repository: RepositoryView,
    routing: RepositoryRouting,
    accepted: WeakMap<Event, RepositoryStateUpdateRoute | null>,
  ): EventDispatcher | undefined {
    if (routing.stateSchemas.length === 0) return undefined;
    const hasSubscribers = routing.stateSubscriptions.size > 0;
    const schema = EntityLog.EntityStateChangedSchema;
    const dispatcher = Object.freeze({
      messageSchemas: () => Object.freeze([schema]),
      stateSchemas: () => routing.stateSchemas,
      externalEventSchemas: () => (hasSubscribers ? [schema] : []),
      accept: async (event: Event): Promise<void> => {
        accepted.set(event, (await repositoryAccess.routeStateUpdate(repository, event)) ?? null);
      },
      dispatch: (event: Event): Promise<void> =>
        RepositoryDispatch.dispatchAcceptedState(repository, routing, event, accepted),
    });
    return dispatcher;
  },

  /**
   * Dispatches a cached state-update route unless acceptance ignored the update.
   *
   * @param repository Repository receiving the state update.
   * @param routing State-update routes and subscribers.
   * @param event System Event carrying the state update.
   * @param accepted Cache populated during acceptance and cleared for this Event.
   * @returns Completion of dispatch, or immediate completion for an ignored update.
   */
  dispatchAcceptedState(
    repository: RepositoryView,
    routing: RepositoryRouting,
    event: Event,
    accepted: WeakMap<Event, RepositoryStateUpdateRoute | null>,
  ): Promise<void> {
    const route = accepted.get(event);
    accepted.delete(event);
    return route === null
      ? Promise.resolve()
      : RepositoryDispatch.dispatchRepositoryStateUpdate(repository, routing, event, route);
  },

  /**
   * Creates deliver access for an Aggregate or Process Manager with signal handlers.
   *
   * @param repository Repository providing signal routes and Entity identity.
   * @param routing Registered handlers and message schemas.
   * @returns The Inbox target and supported operation labels, when applicable.
   */
  createEntityInboxTarget(
    repository: CommandRoutingRepository & EventRoutingRepository,
    routing: RepositoryRouting,
  ): EntityInboxTarget | undefined {
    if (
      (repository.entityFamily !== "aggregate" &&
        repository.entityFamily !== "process-manager" &&
        repository.entityFamily !== "agent") ||
      (routing.commandSchemas.length === 0 && routing.eventSchemas.length === 0)
    ) {
      return undefined;
    }

    return Object.freeze({
      targetTypeName: repository.stateSchema.typeName,
      labels: Object.freeze([
        ...(routing.commandSchemas.length === 0 ? [] : (["HANDLE_COMMAND"] as const)),
        ...(routing.eventSchemas.length > 0 ? (["REACT_UPON_EVENT"] as const) : []),
      ]),
      deliver: (message: InboxMessage, deliveryTenantId?: TenantId): Promise<void> =>
        repository.entityFamily === "aggregate"
          ? message.label === "REACT_UPON_EVENT"
            ? InboxDelivery.deliverAggregateEvent(repository, routing, message, deliveryTenantId)
            : InboxDelivery.deliverAggregateCommand(repository, routing, message, deliveryTenantId)
          : InboxDelivery.deliverPmInbox(repository, routing, message, deliveryTenantId),
    });
  },

  /**
   * Creates deliver access for a Projection with Event or state subscribers.
   *
   * @param repository Repository providing Projection identity and Event routes.
   * @param routing Registered Event and state subscribers.
   * @returns The Projection Inbox target, when applicable.
   */
  createProjectionInboxTarget(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
  ): ProjectionInboxTarget | undefined {
    if (
      repository.entityFamily !== "projection" ||
      (routing.eventSchemas.length === 0 && routing.stateSchemas.length === 0)
    ) {
      return undefined;
    }

    return Object.freeze({
      targetTypeName: repository.stateSchema.typeName,
      deliver: (message: ProjectionInboxMessage, deliveryTenantId?: TenantId): Promise<void> =>
        InboxDelivery.deliverProjectionMessage(repository, routing, message, deliveryTenantId),
    });
  },

  /**
   * Creates direct Projection dispatch for ordinary delivery or rebuilding.
   *
   * @param repository Repository providing Projection identity and Event routes.
   * @param routing Registered Projection subscribers and schemas.
   * @returns A callback that validates routing only when no runtime is bound.
   */
  createProjectionDirectDispatch(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
  ): (event: Event, rebuild?: boolean) => Promise<void> {
    return (event: Event, rebuild?: boolean): Promise<void> => {
      const runtime = repositoryRuntimes.get(repository);

      if (runtime === undefined) {
        return repository.routeEvent(event).then(() => undefined);
      }

      return new ProjectionEventExecution(repository, routing, runtime, event, rebuild).runDirect();
    };
  },

  /**
   * Routes an Event to the execution path for the repository's Entity family.
   *
   * @param repository Repository providing Entity identity and Event routes.
   * @param routing Registered Event handlers and schemas.
   * @param event Event envelope to dispatch.
   * @param acceptedRoute Previously accepted route, if available.
   * @returns Completion of routing or runtime dispatch when a runtime is bound.
   */
  async dispatchRepositoryEvent(
    repository: EventRoutingRepository,
    routing: RepositoryRouting,
    event: Event,
    acceptedRoute?: RepositoryEventRoute,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      if (acceptedRoute === undefined) await repository.routeEvent(event);
      return;
    }

    const route = acceptedRoute ?? (await repository.routeEvent(event));

    switch (repository.entityFamily) {
      case "aggregate":
        await RepositoryDispatch.dispatchAggregateEvent(repository, runtime, event, route);
        return;
      case "process-manager":
      case "agent":
        await new ProcessManagerEventExecution(repository, routing, runtime, event).run(route);
        return;
      case "projection":
        await new ProjectionEventExecution(repository, routing, runtime, event).run(route);
        return;
    }
  },

  /**
   * Dispatches an Event to each routed Aggregate with its configured duplicate guard.
   *
   * @param repository Aggregate repository receiving the Event.
   * @param runtime Bound storage, publisher, and tenant context.
   * @param event Event envelope to dispatch.
   * @param route Accepted route listing target Aggregate identifiers.
   * @returns Completion of all target dispatches in route order.
   */
  async dispatchAggregateEvent(
    repository: EventRoutingRepository,
    runtime: RepositoryRuntime,
    event: Event,
    route: RepositoryEventRoute,
  ): Promise<void> {
    if (route.entityIds.length === 0) return;
    if (route.entityIds.length === 1) {
      await InboxHandoff.handoffEntityEvent(repository, runtime, event, route.entityIds[0]);
      return;
    }
    await InboxHandoff.handoffEntityEvents(repository, runtime, event, route.entityIds);
  },

  /**
   * Delivers a routed Entity-state update to each target Projection Inbox.
   *
   * @param repository Projection repository receiving the update.
   * @param routing Registered state schemas and subscribers.
   * @param event System Event carrying the state update.
   * @param acceptedRoute Previously accepted state-update route, if available.
   * @returns Completion of routing and any required Inbox receipts.
   */
  async dispatchRepositoryStateUpdate(
    repository: RepositoryView,
    routing: RepositoryRouting,
    event: Event,
    acceptedRoute?: RepositoryStateUpdateRoute,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);
    if (runtime === undefined) {
      if (acceptedRoute === undefined) await repositoryAccess.routeStateUpdate(repository, event);
      return;
    }
    const route = acceptedRoute ?? (await repositoryAccess.routeStateUpdate(repository, event));
    if (route === undefined) return;
    for (const entityId of route.entityIds) {
      await InboxHandoff.handoffProjectionEvent(repository, runtime, event, entityId);
    }
  },

  /**
   * Delivers Commands for Aggregates and Process Managers through their Entity Inboxes.
   *
   * @param repository Repository providing Command routes and Entity identity.
   * @param routing Registered Command handler metadata.
   * @param command Command envelope to dispatch.
   * @returns Completion of Inbox receipt, or routing validation without a bound runtime.
   */
  async dispatchRepositoryCommand(
    repository: CommandRoutingRepository,
    routing: RepositoryRouting,
    command: Command,
  ): Promise<void> {
    const runtime = repositoryRuntimes.get(repository);

    if (runtime === undefined) {
      await repository.routeCommand(command);
      return;
    }

    if (repository.entityFamily === "aggregate") {
      await InboxHandoff.handoffEntityCommand(repository, runtime, command);
      return;
    }

    if (repository.entityFamily === "process-manager" || repository.entityFamily === "agent") {
      await InboxHandoff.handoffEntityCommand(repository, runtime, command);
      return;
    }

    await repository.routeCommand(command);
  },
};
Object.freeze(RepositoryDispatch);

/**
 * Defines continuation-aware repository history caches.
 */
const repositoryHistory = {
  // prettier-ignore

  /**
   * Creates a cache that extends a repository history only when a caller requests more entries.
   *
   * @typeParam Entry The history entry type.
   * @param load Loads entries before an optional continuation version.
   * @param versionOf Reads the optional version carried by an entry.
   * @param options Selects strictly descending-version and complete-group behavior.
   * @returns A cache with read and clear operations.
   */
  createCache<Entry>(
    load: (depth: number, startingFromVersion?: bigint) => Promise<readonly Entry[]>,
    versionOf: (entry: Entry) => bigint | undefined,
    options: {
      readonly requireDescendingVersions?: boolean;
      readonly cacheCompleteVersionGroups?: boolean;
    } = {},
  ): HistoryAccess<Entry> {
    return RepositoryHistoryInternals.createHistoryCache(load, versionOf, options);
  },
};

Object.freeze(repositoryHistory);

/**
 * Defines continuation-aware repository history caches.
 */
export const RepositoryHistory: Readonly<typeof repositoryHistory> = repositoryHistory;
