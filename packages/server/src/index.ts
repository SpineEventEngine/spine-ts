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

export {
  BoundedContext,
  BoundedContextBuilder,
  type BoundedContextRuntime,
  type BoundedContextName,
  BoundedContextNameError,
  DuplicateEntityStateException,
  type BoundedContextSnapshot,
  type CommandEndpoint,
  ContextSpec,
  type ContextSpecSnapshot,
  type ReadCatchUpOptions,
  type ReadCatchUpResult,
  type EventEndpoint,
  type GeneratedRepositoryOptions,
  type TenantMode,
} from "./context/bounded-context.js";
export { ThirdPartyContext } from "./integration/third-party-context.js";
export {
  Application,
  ApplicationBuilder,
  type ApplicationBuildOptions,
} from "./server/application.js";
export type {
  TenantIndex,
  TenantIndexSetting,
  TenantIndexCursor,
  TenantIndexPage,
  TenantIndexRead,
  TenantIndexSignal,
} from "./context/tenant-index.js";
export { SINGLE_TENANT } from "./context/tenant-index.js";
export { TenantUnknownError } from "./context/tenant-unknown-error.js";
export {
  PersistentTenantIndex,
  type PersistentTenantIndexOptions,
} from "./context/persistent-tenant-index.js";

export {
  Stand,
  type StandOptions,
  type StandReadOptions,
  type StandReadResult,
  type StandRegisterOptions,
  type StandSubscribeOptions,
  type StandSubscription,
  type StandObserver,
  StandSubscriptionCapacityError,
  StandStateTypeError,
  type StandUpdate,
  type StandUpdateOptions,
} from "./stand/stand.js";
export {
  InMemorySubscriptionRegistry,
  StorageSubscriptionRegistry,
  StandConflictError,
  type StandActivateResult,
  type StandCleanupResult,
  type StandCreateResult,
  type StandDeleteResult,
  type StandSubscriptionEntry,
  type StandSubscriptionRegistry,
} from "./stand/subscription-registry.js";

export { SpineServices, type SpineServicesOptions } from "./services/spine-services.js";
export type {
  DirectReaderAuthenticator,
  ReaderAdmissionResult,
} from "./services/trusted-reader-ingress.js";
export {
  Server,
  type ListenerLifecycle,
  type RunningServer,
  type ServerOptions,
  type ServerQueryExecutionContext,
} from "./server/server.js";
export {
  ManagedServerApplication,
  type ManagedServerApplicationHandle,
  type ManagedServerApplicationOptions,
  type ManagedServerRestartOptions,
} from "./server/managed-server-application.js";
export { Environment, EnvironmentType } from "./server/environment.js";
export {
  ServerEnvironment,
  ServerEnvironmentBuilder,
  type ServerEnvironmentCloseable,
  type ServerEnvironmentDelivery,
  type ServerEnvironmentSettings,
  type DeliveryNotifications,
  type DeliveryShardObserver,
} from "./server/server-environment.js";
export type { ApplicationWorkSource } from "./delivery/application-work-observer.js";

export { CommandBus } from "./bus/command-bus.js";
export { AppQueryHandler, type AppQueryContext } from "./handler/app-query-handler.js";
export {
  ReadSideFilter,
  type ReadSideContext,
  type ReadSideField,
  type ReadSideOperation,
} from "./stand/read-side-filter.js";
export type { CommandDispatcher } from "./bus/command-dispatcher.js";
export { EventBus } from "./bus/event-bus.js";
export type { EventDispatcher } from "./bus/event-dispatcher.js";
export { DeliveryStorageCorruptionError } from "./delivery/delivery-storage-error.js";
export type {
  DeliveryInbox,
  DeliveryOperationOptions,
  DeliveryWorkRegistry,
  DeliveryWorkSession,
  ExclusiveDeliveryWorkSession,
  LeasedDeliveryWorkSession,
} from "./delivery/delivery-ports.js";
export { type DeliveryAttempt, type DeliveryEndpointMessage } from "./delivery/delivery.js";
export {
  DeliveryBuilder,
  DeliveryMonitor,
  type PublicDelivery as Delivery,
  type ApplicationDelivery,
  type DeliveryResult,
  type DeliveryRunOptions,
  type DeliveryStrategy,
  type LocalDeliveryConfig,
  LocalDeliveryFacility,
  UniformAcrossAllShards,
} from "./delivery/delivery-builder.js";
export {
  AlreadyPickedUp,
  FailedPickUp,
  FailedReception,
  type DeliveryStage,
  type DeliveryStatistics,
  type PickUpAction,
  type ReceptionAction,
} from "./delivery/delivery-monitor.js";
export {
  type DeliveryLabel,
  type DeliveryStatus,
  type InboxId,
  InboxMessageError,
  type InboxMessage,
  type InboxMessageId,
  type InboxReadContinuation,
  type InboxReadOptions,
} from "./delivery/inbox.js";
export { ShardIndex } from "./delivery/shard-index.js";
export {
  ShardedWorkRegistry,
  ShardSession,
  type ShardedWorkRegistryOptions,
} from "./delivery/sharded-work-registry.js";

export {
  Aggregate,
  Agent,
  Entity,
  type EntityFamily,
  type EntityLifecycleFlags,
  type EntityOptions,
  type EntityScopeReason,
  ProcessManager,
  Projection,
  TransactionalEntity,
  TransactionalEntityScopeError,
  type TransactionalEntityScopeOperation,
} from "./entity/entity.js";

export type { AgentModelCommands, ModelCallHistory } from "./agent/model-commands.js";

export type { AgentSource } from "./agent/agent-live-inputs.js";

export {
  type DeclaredEntityVisibility,
  type DescriptorFieldMetadata,
  DescriptorMetadataError,
  type DescriptorMetadataErrorCode,
  type DescriptorMessageSchema,
  describeEntityMetadata,
  type EntityKind,
  type EntityMetadata,
  type EntityVisibility,
  type FirstFieldRoutingHint,
  isEntitySchema,
} from "./entity/entity-metadata.js";

export { SpecScanner } from "./entity/spec-scanner.js";

export {
  createEntityTransaction,
  EntityTransaction,
  DraftStateError,
  EntityTransactionStateError,
  type EntityTransactionAcceptedCommit,
  type EntityTransactionCommitResult,
  type CommittedVersionMetadata,
  type DraftStateReason,
  type EntityTransactionLifecycleFlags,
  type EntityTransactionOperation,
  type EntityTransactionOptions,
  type EntityTransactionRejectedCommit,
  type EntityTransactionRollbackResult,
  type EntityTransactionStatus,
  type EntityTransactionMutator,
  type EntityTransactionVersionMetadata,
} from "./entity/entity-transaction.js";

export {
  type StateTransitionRequest,
  type StateTransitionResult,
  validateEntityStateTransition,
} from "./entity/entity-transition-validation.js";

export {
  type ActorContextInput,
  type CommandContextInput,
  type EventContextInput,
  SignalMetadata,
  type SignalMetadataOptions,
} from "./runtime/signal-metadata.js";

export {
  type ServerRuntimeLifecycle,
  type ServerRuntimeRejectedState,
  type ServerRuntimeState,
  ServerRuntimeStateError,
  type ServerRuntimeStateOperation,
  type ServerRuntimeWork,
  type RuntimeStateErrorCode,
  SingleProcessServerRuntime,
} from "./runtime/runtime.js";

export {
  acceptSignalIntake,
  failSignalIntake,
  type SignalIntakeAccepted,
  type SignalIntakeAcceptedFor,
  type SignalIntakeFailure,
  type SignalIntakeFailureCode,
  type SignalIntakeFailureDetails,
  type SignalIntakeFailureDiagnostics,
  type SignalIntakeResult,
  type SignalKind,
} from "./runtime/signal-intake.js";

export {
  CommandRegistrationReadiness,
  type CommandRegistrationAssigneeMetadata,
  type CommandRegistrationReadinessLookup,
} from "./handler/command-registration-readiness.js";

export {
  EventRegistrationReadiness,
  type EventRegistrationReadinessLookup,
  type EventRegistrationReactorMetadata,
  type EventRegistrationSubscriberMetadata,
} from "./handler/event-registration-readiness.js";

export { type MessageId, type PrimitiveId } from "./repository/primitive-id.js";
export { CommandRouting, type CommandRoute } from "./repository/command-routing.js";
export type { InterfaceRouteMessage } from "./repository/routing-declarations.js";
export { EventRouting, type EventRoute } from "./repository/event-routing.js";
export { StateUpdateRouting, type StateUpdateRoute } from "./repository/state-update-routing.js";

export {
  type AgentHistoryReader,
  type AgentReadScope,
  type ConcreteRepositoryEntityType,
  Repository,
  type RepositoryCommandRoute,
  type RepositoryEntityType,
  type RepositoryEntityId,
  type RepositoryEventRoute,
  RepositoryIdentityError,
  type RepositoryIdentityErrorCode,
  type RepositoryIdentitySnapshot,
  type RepositoryOptions,
  type RepositoryReadQueries,
  type RepositoryRouteInvocation,
  type RepositoryStateSchema,
  type RepositoryView,
} from "./repository/repository.js";

export {
  Assign,
  Command,
  type HandlerMethodDecorator,
  type HandlerMethodValue,
  React,
  Subscribe,
  Throws,
  Where,
  type RejectionDeclaration,
  type WhereOptions,
} from "./handler/handler-decorators.js";

// eslint-disable-next-line @typescript-eslint/no-deprecated -- The public marker is deprecated at its declaration.
export type { External } from "./handler/external.js";

export {
  AbstractAssignee,
  AsyncCommandHandler,
  AbstractCommander,
  AbstractEventReactor,
  AbstractEventSubscriber,
  AbstractSubscriber,
} from "./handler/standalone.js";

export {
  GeneratedRegistryDiscovery,
  GeneratedRegistryDiscoveryError,
  type GeneratedRegistryDiscoveryOptions,
  type RegistryDiscoveryErrorCode,
} from "./handler/generated-registry-discovery.js";

export {
  HandlerRegistryIngestionError,
  HandlerRegistryIngestor,
  type RegistryIngestionErrorCode,
} from "./handler/generated-handler-registry.js";

export {
  type BaseHandlerMetadata,
  type CommandAssignmentHandlerMetadata,
  type CommandSubstitutionHandlerMetadata,
  type CommandReactionHandlerMetadata,
  type EntityClass,
  type EntityHandlersMetadata,
  type EventReactionHandlerMetadata,
  type EventSubscriptionHandlerMetadata,
  type StateSubscriptionHandlerMetadata,
  type HandlerKind,
  type HandlerOrigin,
  type HandlerMetadata,
  EntityHandlers,
  HandlerMetadataError,
  type HandlerMetadataErrorCode,
  HandlerMetadataRegistry,
  HandlerMetadataRegistryError,
  type HandlerRegistryErrorCode,
  type HandlerMetadataRegistryLookup,
  type HandlerMethodName,
  type HandlerParameterCount,
  type HandlerRegistrationBuilder,
  type RegisteredHandlerMetadata,
} from "./handler/handler-metadata.js";
