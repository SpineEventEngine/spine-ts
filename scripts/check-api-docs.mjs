import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProgram,
  createSourceFile,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  SyntaxKind,
} from "typescript";
import {
  Application,
  ArgumentsReader,
  PackageJsonReader,
  TSConfigReader,
  TypeDocReader,
} from "typedoc";

const expectedProtoExports = [
  "ActorContext",
  "ActorContextSchema",
  "Command",
  "CommandContext",
  "CommandContextSchema",
  "CommandContext_Schedule",
  "CommandContext_ScheduleSchema",
  "CommandId",
  "CommandIdSchema",
  "CommandSchema",
  "CommandValidationError",
  "CommandValidationErrorSchema",
  "Command_SystemProperties",
  "Command_SystemPropertiesSchema",
  "column",
  "entity",
  "EntityOption",
  "EntityOptionSchema",
  "EntityOption_Kind",
  "EntityOption_KindSchema",
  "EntityOption_Visibility",
  "EntityOption_VisibilitySchema",
  "every_is",
  "EveryIsOption",
  "EveryIsOptionSchema",
  "FieldPath",
  "TemplateString",
  "ValidationError",
  "ConstraintViolation",
  "DayOfWeek",
  "DayOfWeekSchema",
  "EmailAddress",
  "EmailAddressSchema",
  "Enrichment",
  "EnrichmentSchema",
  "Enrichment_Container",
  "Enrichment_ContainerSchema",
  "Event",
  "EventContext",
  "EventContextSchema",
  "EventId",
  "EventIdSchema",
  "EventSchema",
  "EventStreamQuerySchema",
  "EventFilterSchema",
  "FieldFilterSchema",
  "EventValidationError",
  "EventValidationErrorSchema",
  "IsOption",
  "IsOptionSchema",
  "InternetDomain",
  "InternetDomainSchema",
  "is",
  "Language",
  "LanguageSchema",
  "LocalDate",
  "LocalDateSchema",
  "LocalDateTime",
  "LocalDateTimeSchema",
  "LocalTime",
  "LocalTimeSchema",
  "MessageId",
  "MessageIdSchema",
  "Month",
  "MonthSchema",
  "Origin",
  "OriginSchema",
  "RejectionEventContext",
  "RejectionEventContextSchema",
  "TenantId",
  "TenantIdSchema",
  "Tenant",
  "TenantSchema",
  "tenantFile",
  "UserId",
  "UserIdSchema",
  "Version",
  "VersionSchema",
  "YearMonth",
  "YearMonthSchema",
  "ZoneId",
  "ZoneIdSchema",
  "ZonedDateTime",
  "ZonedDateTimeSchema",
  "file_spine_options",
  "fieldPathFile",
  "actorContextFile",
  "file_spine_core_command",
  "file_spine_core_diagnostics",
  "file_spine_core_enrichment",
  "file_spine_core_event",
  "tenantIdFile",
  "userIdFile",
  "file_spine_core_version",
  "emailAddressFile",
  "internetDomainFile",
  "templateStringFile",
  "file_spine_time_time",
  "file_spine_ui_language",
  "validationErrorFile",
  "set_once",
  "FieldPathSchema",
  "TemplateStringSchema",
  "ValidationErrorSchema",
  "ConstraintViolationSchema",
];
const expectedIntegrationProtoExports = [
  "BoundedContextName",
  "BoundedContextNameSchema",
  "BoundedContextOnline",
  "BoundedContextOnlineSchema",
  "ChannelId",
  "ChannelIdSchema",
  "ExternalEventsWanted",
  "ExternalEventsWantedSchema",
  "ExternalEventType",
  "ExternalEventTypeSchema",
  "ExternalMessage",
  "ExternalMessageSchema",
  "ExternalMessageValidationError",
  "ExternalMessageValidationErrorSchema",
  "file_spine_core_bounded_context",
  "file_spine_server_integration_broker",
  "file_spine_server_transport_transport",
];
const expectedProtoToolsExports = [
  "manifestFormatVersion",
  "ApplicationCatalog",
  "ApplicationCatalogOptions",
  "applicationProtoAlias",
  "applicationProtoEsbuildPlugin",
  "applicationProtoPath",
  "applicationProtoVitePlugin",
  "ModelConfig",
  "ApplicationConfig",
  "SpineProtoConfig",
  "ProtoManifest",
  "ProtoConfig",
];
const expectedAuthExports = [
  "ApplicationSessionIssue",
  "ApplicationSessionIssuer",
  "AuthenticatedPrincipal",
  "Authenticator",
  "AuthorizationPolicy",
  "AuthorizedRequestContext",
  "Clock",
  "CookieCredential",
  "BearerCredential",
  "CommandRequestInput",
  "ContextResolver",
  "ConfiguredOidcProvider",
  "createGitHubProvider",
  "createGoogleProvider",
  "createOidcProvider",
  "discoverOidcProvider",
  "DynamicUnaryClient",
  "DynamicUnaryForwarder",
  "DynamicUnaryOptions",
  "ExternalIdentity",
  "GatewayAdmission",
  "UnaryGatewayCollaborators",
  "DynamicSubscriptionCreator",
  "GitHubProviderOptions",
  "IdentityMapping",
  "IncomingCommand",
  "IncomingAppQuery",
  "IncomingQuery",
  "IncomingRequest",
  "IncomingRequestInput",
  "IncomingSubscription",
  "IncomingSubscriptionActivation",
  "IncomingSubscriptionCancellation",
  "RequestCredential",
  "RequestDecoder",
  "ResolvedSession",
  "ResolvedApplicationIdentity",
  "SessionResolver",
  "InMemorySubscriptionBindings",
  "SubscriptionBindings",
  "SubscriptionAbortSignal",
  "SubscriptionBindingTransition",
  "SubscriptionTopicWire",
  "PublicSubscriptionWire",
  "BackendSubscriptionEnvelope",
  "createNativeGatewayServices",
  "NativeGatewayRequestContext",
  "NativeGatewayServices",
  "NativeGatewayServicesOptions",
  "NativeSubscriptionCreator",
  "OpaqueCredentialExtraction",
  "OpaqueCredentialRejection",
  "OpaqueSessionClock",
  "OpaqueSessionCookies",
  "OpaqueSessionCookiesOptions",
  "OpaqueSessionCreateResult",
  "OpaqueSessionHeaders",
  "OpaqueSessionLogoutResult",
  "OpaqueSessionStore",
  "MemoryOpaqueSessionStore",
  "OpaqueSessionRandom",
  "OpaqueSessionRotateResult",
  "OpaqueSessions",
  "OpaqueSessionsOptions",
  "PersistentOpaqueSessionStore",
  "PersistentOpaqueStoreOptions",
  "OidcAuthorizationCodeExchange",
  "OidcClientAuthentication",
  "OidcFlow",
  "OidcFlowCallbackInput",
  "OidcFlowCallbackResult",
  "OidcFlowClock",
  "OidcFlowExchangeInput",
  "OidcFlowExchangeResult",
  "OidcFlowOptions",
  "OidcFlowRandom",
  "OidcFlowStartInput",
  "OidcFlowStartResult",
  "OidcFlowStore",
  "OidcVerifiedIdentityProvider",
  "PersistentOidcFlowOptions",
  "PersistentOidcFlowStore",
  "OidcProviderOptions",
  "ProviderFetch",
  "SignedSessionClock",
  "SignedSessionIssueResult",
  "SignedSessionLogoutResult",
  "SignedSessionRandom",
  "SignedSessionRotationResult",
  "SignedSessionSigningKey",
  "SignedSessionVerificationKey",
  "SignedSessions",
  "SignedSessionsOptions",
  "SignedTokenRevocation",
  "PersistentTokenRevocations",
  "PersistentTokenRevocationsOptions",
  "SubscriptionCoordinator",
  "SubscriptionGatewayCollaborators",
  "OnSubscriptionDefinition",
  "SubscriptionGatewayLimits",
  "SubscriptionCreator",
  "SubscriptionGateway",
  "SubscriptionGatewayOptions",
  "SubscriptionGatewayRequest",
  "SubscriptionGatewayResult",
  "SubscriptionRelayLimits",
  "SubscriptionUpdateRelay",
  "SubscriptionUpdateSink",
  "SubscriptionUpdateWire",
  "TransportFactsInput",
  "TransportRequestContext",
  "UnaryForwarder",
  "UnaryGateway",
  "UnaryGatewayOptions",
  "UnaryGatewayRejection",
  "UnaryGatewayRequest",
  "UnaryGatewayResult",
  "IncomingRequests",
  "TransportFacts",
];
const expectedBaseExports = [
  "TypeRegistry",
  "TypeRegistryLookup",
  "KnownTypes",
  "KnownTypes.instance",
  "KnownTypes.descriptors",
  "KnownTypes.files",
  "FileOptionExtension",
  "MessageSchema",
  "MessageInterface",
  "MessageInterfaces",
  "MessageInterfaces.define",
  "MessageInterfaces.is",
  "TypeMetadata",
  "AnyPacker.typeName",
  "AnyPacker.typeNameFrom",
  "AnyPacker.pack",
  "AnyPacker.unpack",
  "AnyPacker.tryUnpack",
  "StringifierRegistry",
  "defaultStringifierRegistry",
];
const expectedTimeExports = ["Time", "TimeProvider"];
const expectedValidationExports = [
  "validate",
  "ValidatorRegistry",
  "DetectedViolation",
  "FieldViolation",
  "MessageViolation",
  "MessageValidator",
  "ValidationContext",
  "Validate",
  "MessageValidationResult",
  "ValidationException",
  "Validate.message",
  "Validate.check",
  "Validate.createError",
];
const expectedCoreExports = [
  "AppQueryResponses",
  "AppQueryResponseFor",
  "spineCoreRegistry",
  "RejectionThrowable",
  "RejectionThrowable.create",
  "RejectionThrowable.is",
  "SignalValidationOptions",
  "PackCommandInput",
  "PackEventInput",
  "SignalEnvelopes.command",
  "SignalEnvelopes.event",
];
const expectedCoreCodegenExports = [
  "EntityColumnDefinition",
  "EntityColumnDefinitionEntry",
  "EntityQueryDescription",
  "EntityQueryDraft",
  "GeneratedEntityColumns",
  "GeneratedEntityQueries",
  "GeneratedQueryBuilder",
];
const expectedObservationExports = [
  "EqualityCondition",
  "EventReceptor",
  "ObservationErrorOptions",
  "ObservationHandle",
  "ObservationOptions",
  "PostAndObserveOptions",
  "PostAndObserveResult",
  "Receptor",
  "StateId",
  "StateReceptor",
  "eq",
  "event",
  "state",
];
const expectedClientExports = [
  ...expectedObservationExports,
  "AppQueryClientResponse",
  "Client",
  "ClientKernel",
  "ClientOperationOptions",
  "ClientOptions",
  "CommandAcknowledgement",
  "PostAndSubscribeOptions",
  "PostAndSubscribeResult",
  "SubscriptionActivationOptions",
  "SubscriptionActivationTimeoutError",
  "ClientProtocolError",
  "ClientRequest",
  "ClientTransport",
  "CreateSubscriptionOptions",
  "EventSubscriptionOptions",
  "EntitySubscriptionOptions",
  "Subscription",
  "SubscriptionDelivery",
  "SubscriptionLifecycle",
  "EntityColumn",
  "EntityColumnDefinition",
  "EntityColumnDefinitionEntry",
  "EntityColumnOperator",
  "EntityColumnValue",
  "EntityColumnValueKind",
  "EntityColumns",
  "EntityComparison",
  "EntityComparisonPredicate",
  "EntityEqualityOperator",
  "EntityGroup",
  "EntityOrderingOperator",
  "EntityPredicate",
  "EntityQuery",
  "EntityQueryBuilder",
];
const expectedClientCodegenExports = [
  "EntityColumnDefinition",
  "EntityColumnDefinitionEntry",
  "GeneratedEntityColumns",
];
const expectedClientWebExports = [
  ...expectedObservationExports,
  "AppQueryClientResponse",
  "BearerBrowserSessionOptions",
  "BrowserClientOptions",
  "BrowserSession",
  "BrowserSessionContext",
  "BrowserSessionOptions",
  "Client",
  "ClientOperationOptions",
  "ClientOptions",
  "CommandAcknowledgement",
  "PostAndSubscribeOptions",
  "PostAndSubscribeResult",
  "SubscriptionActivationOptions",
  "SubscriptionActivationTimeoutError",
  "ClientProtocolError",
  "ClientRequest",
  "ClientTransport",
  "CreateSubscriptionOptions",
  "EntitySubscriptionOptions",
  "EventSubscriptionOptions",
  "OnRequestMetadata",
  "OnBrowserSessionContext",
  "Subscription",
  "SubscriptionDelivery",
  "SubscriptionLifecycle",
  "SubscriptionLifecycleState",
  "SubscriptionRetryPolicy",
  "SubscriptionRuntimeOptions",
  "SubscriptionScheduler",
];
const expectedClientReactExports = [
  "OnSubscriptionDelivery",
  "OnSubscriptionLifecycle",
  "RequestObservation",
  "SpineClientProvider",
  "SpineClientProviderProps",
  "SubscriptionObservation",
  "useEntityQuery",
  "useEntitySubscription",
  "useEventSubscription",
  "useRequest",
  "useSpineClient",
  "useSubscriptionDelivery",
  "useSubscriptionLifecycle",
];
const expectedDeliveryClientExports = [
  "DeliveryBuilder",
  "DeliveryClient",
  "DeliveryClientOptions",
  "DeliveryFindOneOptions",
  "DeliveryMutationOptions",
  "DeliveryOutcomeUnknownError",
  "DeliveryProtocolError",
  "DeliveryReadPageOptions",
  "DeliveryShardObservationError",
  "DeliveryShardObservationStream",
  "DeliveryWorkerId",
  "ReleasedShardSession",
  "RemoteDelivery",
  "RemoteDeliveryConfig",
  "RemoteShardObservation",
  "RemoteShardSession",
  "RemoteWorkRegistry",
];
const expectedDeliveryServerExports = [
  "InMemoryDelivery",
  "DeliveryCore",
  "DeliveryCoreOptions",
  "DeliveryServer",
  "DeliveryServerOptions",
];
const expectedDeploymentExports = [
  "ApplicationNode",
  "LeasedNodeRegistry",
  "LeasedNodeRegistryOptions",
  "NodeDiscovery",
  "NodeLease",
  "NodeScheduler",
  "NodeSnapshotReader",
  "ScheduledNodeDiscovery",
  "ScheduledNodeDiscoveryOptions",
  "StaticNodeDiscovery",
];
const expectedDeploymentGceExports = [
  "GceApplicationNode",
  "GceApplicationNodeOptions",
  "GceDeadlineFactory",
  "GceMetadata",
  "GceMetadataProvider",
  "GceMetadataService",
  "GceNodeDiscovery",
  "GceNodeDiscoveryOptions",
  "GceRegistrar",
  "GceRegistrarLifecycle",
  "GceRegistrarOptions",
  "GceRegistryReader",
  "GceScheduler",
];
const expectedDeploymentGkeExports = [
  "DnsLookup",
  "GkeDnsAddress",
  "GkeDnsResolver",
  "GkeNodeDiscovery",
  "GkeNodeDiscoveryOptions",
  "NodeDnsResolver",
];
const expectedStorageExports = [
  "ColumnMapping",
  "ColumnMappings",
  "ColumnTypeMapping",
  "ColumnTypes",
  "EventStore",
  "EventStoreContext",
  "EntityEventStorage",
  "EntityStateHistoryStorage",
  "InboxRecordEntry",
  "InboxRecordMutations",
  "InboxRecordStorageCapabilities",
  "InMemoryStorageBackend",
  "InMemoryRecordStorage",
  "InMemoryStorageFactory",
  "EventObserver",
  "NormalizedComparisonOperator",
  "NormalizedQueryEntry",
  "NormalizedQueryOrder",
  "NormalizedQueryPlan",
  "NormalizedQueryPredicate",
  "RecordColumn",
  "RecordColumnType",
  "RecordCriterion",
  "RecordEntry",
  "RecordFilter",
  "RecordIndex",
  "RecordOrder",
  "RecordPredicate",
  "RecordQuery",
  "RecordQueryBuilder",
  "RecordSpec",
  "RecordSpecOptions",
  "RecordStorage",
  "RecordStorageOptions",
  "Storage",
  "StorageContext",
  "StorageFactory",
  "StorageGroup",
  "StorageMode",
  "StorageQueryCapabilities",
  "StorageQueryFeature",
  "StorageQueryPolicy",
];
const expectedStorageProviderDocumentedExports = [
  "AgentCurrentData",
  "AgentHistoryConformance",
  "AgentHistoryConformanceAdapter",
  "AgentHistoryKeys",
  "AgentHistoryOrderKey",
  "AgentHistoryPage",
  "AgentHistoryPages",
  "AgentHistoryRead",
  "AgentHistoryRecords",
  "AgentHistorySql",
  "AgentHistoryStorage",
  "AgentHistoryStorageFactories",
  "AgentHistoryStorageFactory",
  "AgentHistoryStorageInput",
  "AgentHistoryView",
  "AgentAttributes",
  "EntityCommitInput",
  "EntityCommitSnapshots",
  "EntityCommitStorage",
  "EntityCommitStorageFactories",
  "EntityCommitStorageFactory",
  "EntityEventHistoryPort",
  "EntityHistoryConformance",
  "EntityHistoryConformanceAdapter",
  "EntityIdCodec",
  "EntityRecord",
  "EntityRecordStorage",
  "EntityStateHistoryPort",
  "EntityStorageConformance",
  "EntityStorageInput",
  "EntityStoragePreparationInput",
  "EventStoreGroups",
  "ActiveAgentRecord",
  "RecordPredicateTraversal",
  "ResolvedRecordFilter",
  "ResolvedRecordOrder",
  "ResolvedRecordPredicate",
  "ResolvedRecordQuery",
  "StoragePreparation",
  "StoragePreparationMode",
  "StoragePreparations",
  "TenantBoundary",
  "TenantCatalog",
  "TenantCatalogCursor",
  "TenantCatalogPage",
  "TenantCatalogProvider",
  "TenantCatalogRead",
  "TenantCatalogReads",
  "TenantCatalogSignal",
  "disabledEventHistoryPort",
  "disabledStateHistoryPort",
  "eventHistorySpec",
  "eventStoreAccess",
  "eventStoreRecordSpec",
  "stateHistorySpec",
];
const expectedStorageProviderDeclaredExports = [...expectedStorageProviderDocumentedExports].sort();
const expectedDatastoreStorageExports = [
  "CreateEntityStorage",
  "CreateRecordStorage",
  "DatastoreColumnMapping",
  "DatastoreEntityStorageHandle",
  "DatastoreIdColumn",
  "DatastoreStorageFactory",
  "DatastoreStorageFactoryBuilder",
  "DefaultNamespaceConverter",
  "NamespaceConverter",
  "PrepareDatastoreEntityStorage",
  "PrepareDatastoreRecordStorage",
  "RecordLayout",
];
const expectedMysqlStorageExports = [
  "CreateOperationFactory",
  "MysqlColumnSpec",
  "MysqlCreateOperation",
  "MysqlEntityStorageHandle",
  "MysqlStorageConfigurationError",
  "MysqlStorageConnectionError",
  "MysqlStorageDataError",
  "MysqlStorageFactory",
  "MysqlStorageFactoryBuilder",
  "MysqlStorageOptions",
  "MysqlTenantStorageOptions",
  "MysqlTenantResolver",
  "MysqlStorageOperationError",
  "MysqlStorageSchemaError",
  "MysqlTableSpec",
];
const expectedPostgresStorageExports = [
  "PostgresColumnSpec",
  "PostgresCreateOperation",
  "PostgresCreateOperationFactory",
  "PostgresDdlType",
  "PostgresEntityStorageHandle",
  "PostgresStorageConfigurationError",
  "PostgresStorageConnectionError",
  "PostgresStorageDataError",
  "PostgresStorageFactory",
  "PostgresStorageFactoryBuilder",
  "PostgresStorageFactoryOptions",
  "PostgresTenantStorageOptions",
  "PostgresTenantResolver",
  "PostgresStorageOperationError",
  "PostgresStorageSchemaError",
  "PostgresTableSpec",
];
const expectedTransportExports = [
  "ConsumerHandle",
  "ExternalMessageConsumer",
  "InMemoryTransportFactory",
  "MessageChannel",
  "Publisher",
  "Subscriber",
  "TransportFactory",
];
const expectedTestingExports = [
  "AiTestBackend",
  "AiTestGate",
  "AiTestRequest",
  "AiTestResponses",
  "BlackBox",
  "BlackBoxClosedError",
  "BlackBoxOptions",
  "BlackBoxScope",
  "BlackBoxTimeoutError",
];
const expectedServerExports = [
  "Application",
  "ApplicationBuilder",
  "ApplicationBuildOptions",
  "AppQueryContext",
  "AppQueryHandler",
  "Aggregate",
  "AbstractAssignee",
  "AgentModelCommands",
  "AgentSource",
  "AsyncCommandHandler",
  "AbstractCommander",
  "AbstractEventReactor",
  "AbstractEventSubscriber",
  "AbstractSubscriber",
  "Assign",
  "BaseHandlerMetadata",
  "BoundedContext",
  "BoundedContextBuilder",
  "BoundedContextRuntime",
  "BoundedContextName",
  "BoundedContextNameError",
  "DuplicateEntityStateException",
  "BoundedContextSnapshot",
  "CommandBus",
  "Command",
  "ModelCallHistory",
  "CommandEndpoint",
  "CommandDispatcher",
  "CommandAssignmentHandlerMetadata",
  "CommandSubstitutionHandlerMetadata",
  "CommandRegistrationAssigneeMetadata",
  "CommandRegistrationReadiness",
  "CommandRegistrationReadinessLookup",
  "CommandReactionHandlerMetadata",
  "CommandRoute",
  "CommandRouting",
  "InterfaceRouteMessage",
  "CommandContextInput",
  "ContextSpec",
  "ContextSpecSnapshot",
  "ReadCatchUpOptions",
  "ReadCatchUpResult",
  "ReadSideContext",
  "ReadSideField",
  "ReadSideFilter",
  "ReadSideOperation",
  "RejectionDeclaration",
  "AlreadyPickedUp",
  "Delivery",
  "DeliveryBuilder",
  "DeliveryInbox",
  "DeliveryWorkRegistry",
  "DeliveryWorkSession",
  "ExclusiveDeliveryWorkSession",
  "LeasedDeliveryWorkSession",
  "ManagedServerApplication",
  "ManagedServerApplicationHandle",
  "ManagedServerApplicationOptions",
  "ManagedServerRestartOptions",
  "DeliveryEndpointMessage",
  "DeliveryLabel",
  "DeliveryMonitor",
  "DeliveryResult",
  "DeliveryRunOptions",
  "DeliveryStage",
  "DeliveryStatistics",
  "DeliveryOperationOptions",
  "ApplicationDelivery",
  "ApplicationWorkSource",
  "DeliveryAttempt",
  "DeliveryNotifications",
  "DeliveryShardObserver",
  "LocalDeliveryConfig",
  "LocalDeliveryFacility",
  "DeliveryStorageCorruptionError",
  "DeliveryStrategy",
  "DeliveryStatus",
  "Throws",
  "FailedPickUp",
  "FailedReception",
  "PickUpAction",
  "ReceptionAction",
  "UniformAcrossAllShards",
  "DescriptorFieldMetadata",
  "DescriptorMessageSchema",
  "DescriptorMetadataErrorCode",
  "DescriptorMetadataError",
  "Entity",
  "EntityClass",
  "EntityFamily",
  "EntityHandlersMetadata",
  "EntityLifecycleFlags",
  "EntityOptions",
  "Environment",
  "EnvironmentType",
  "EventBus",
  "EventEndpoint",
  "EventDispatcher",
  "EventContextInput",
  "EventRoute",
  "EventRouting",
  "InboxId",
  "InboxMessage",
  "InboxMessageError",
  "InboxMessageId",
  "InboxPage",
  "InboxReadOptions",
  "ListenerLifecycle",
  "MessageId",
  "PrimitiveId",
  "ProcessManager",
  "Projection",
  "Agent",
  "AgentHistoryReader",
  "AgentReadScope",
  "ConcreteRepositoryEntityType",
  "Repository",
  "RepositoryEntityId",
  "RepositoryEntityType",
  "RepositoryIdentityError",
  "RepositoryIdentityErrorCode",
  "RepositoryIdentitySnapshot",
  "RepositoryOptions",
  "RepositoryReadQueries",
  "RepositoryCommandRoute",
  "RepositoryEventRoute",
  "RepositoryRouteInvocation",
  "RepositoryStateSchema",
  "RepositoryView",
  "RunningServer",
  "PersistentTenantIndex",
  "PersistentTenantIndexOptions",
  "Server",
  "ServerEnvironment",
  "ServerEnvironmentBuilder",
  "ServerEnvironmentCloseable",
  "ServerEnvironmentDelivery",
  "ServerEnvironmentSettings",
  "ServerOptions",
  "ServerQueryExecutionContext",
  "ServerRuntimeLifecycle",
  "ServerRuntimeRejectedState",
  "StateUpdateRoute",
  "StateUpdateRouting",
  "ThirdPartyContext",
  "ServerRuntimeState",
  "ServerRuntimeStateError",
  "RuntimeStateErrorCode",
  "ServerRuntimeStateOperation",
  "ServerRuntimeWork",
  "SingleProcessServerRuntime",
  "SpineServices",
  "SpineServicesOptions",
  "DirectReaderAuthenticator",
  "ReaderAdmissionResult",
  "SignalIntakeAccepted",
  "SignalIntakeAcceptedFor",
  "SignalIntakeFailure",
  "SignalIntakeFailureCode",
  "SignalIntakeFailureDetails",
  "SignalIntakeFailureDiagnostics",
  "SignalIntakeResult",
  "SignalKind",
  "SignalMetadata",
  "SignalMetadataOptions",
  "ShardIndex",
  "ShardSession",
  "ShardedWorkRegistry",
  "ShardedWorkRegistryOptions",
  "Stand",
  "InMemorySubscriptionRegistry",
  "StandActivateResult",
  "StandCleanupResult",
  "StandCreateResult",
  "StandDeleteResult",
  "StandSubscriptionEntry",
  "StandSubscriptionRegistry",
  "StorageSubscriptionRegistry",
  "StandOptions",
  "StandReadOptions",
  "StandReadResult",
  "StandStateTypeError",
  "EntityScopeReason",
  "TransactionalEntity",
  "TransactionalEntityScopeError",
  "TransactionalEntityScopeOperation",
  "TenantMode",
  "TenantIndex",
  "OnTenantChange",
  "TenantIndexAttachment",
  "TenantIndexSetting",
  "SINGLE_TENANT",
  "TenantIndexCursor",
  "TenantIndexPage",
  "TenantIndexRead",
  "TenantIndexSignal",
  "TenantUnknownError",
  "EntityTransaction",
  "EntityTransactionAcceptedCommit",
  "EntityTransactionCommitResult",
  "CommittedVersionMetadata",
  "DraftStateError",
  "DraftStateReason",
  "EntityTransactionLifecycleFlags",
  "EntityTransactionOperation",
  "EntityTransactionOptions",
  "EntityTransactionRejectedCommit",
  "EntityTransactionRollbackResult",
  "EntityTransactionStateError",
  "EntityTransactionStatus",
  "EntityTransactionMutator",
  "EntityTransactionVersionMetadata",
  "FirstFieldRoutingHint",
  "GeneratedRegistryDiscovery",
  "GeneratedRegistryDiscoveryError",
  "GeneratedRegistryDiscoveryOptions",
  "GeneratedRepositoryOptions",
  "RegistryDiscoveryErrorCode",
  "ActorContextInput",
  "EntityMetadata",
  "EventRegistrationReadiness",
  "EventRegistrationReadinessLookup",
  "EventRegistrationReactorMetadata",
  "EventRegistrationSubscriberMetadata",
  "EventReactionHandlerMetadata",
  "EventSubscriptionHandlerMetadata",
  "StateSubscriptionHandlerMetadata",
  "HandlerKind",
  "HandlerMetadata",
  "HandlerMetadataError",
  "HandlerMetadataErrorCode",
  "HandlerRegistryErrorCode",
  "HandlerMetadataRegistry",
  "HandlerMetadataRegistryError",
  "HandlerMetadataRegistryLookup",
  "HandlerMethodDecorator",
  "HandlerMethodName",
  "HandlerMethodValue",
  "HandlerOrigin",
  "HandlerParameterCount",
  "HandlerRegistryIngestionError",
  "HandlerRegistryIngestor",
  "HandlerRegistrationBuilder",
  "React",
  "RegisteredHandlerMetadata",
  "RegistryIngestionErrorCode",
  "Subscribe",
  "Where",
  "WhereOptions",
  "SpecScanner",
  "acceptSignalIntake",
  "createEntityTransaction",
  "EntityHandlers",
  "failSignalIntake",
  "isEntitySchema",
  "describeEntityMetadata",
];
const expectedBrowserServerExports = [
  "BrowserAdmission",
  "BrowserAuthRoute",
  "BrowserBackend",
  "BrowserCredentialAdmission",
  "BrowserCredentialReader",
  "BrowserServer",
  "BrowserServerCollaborators",
  "BrowserServerOptions",
  "DurableSubscriptionBindings",
  "DurableSubscriptionBindingsOptions",
  "StandaloneBrowserServerOptions",
  "isDurableSubscriptionBindings",
];
const expectedAiExports = [
  "AgentAi",
  "AiOperationFinished",
  "AiOperationFinishedSchema",
  "AiOperationStarted",
  "AiOperationStartedSchema",
  "AiOperationResult",
  "AiOperationResultSchema",
  "AiOperationFailure",
  "AiOperationFailureSchema",
  "AgentHistoryCursor",
  "AgentHistoryCursorSchema",
  "AgentHistoryEntry",
  "AgentHistoryEntrySchema",
  "AgentInvocationTerminated",
  "AgentInvocationTerminatedSchema",
  "CallToModelProviderFinished",
  "CallToModelProviderFinishedSchema",
  "CallToModelProviderStarted",
  "CallToModelProviderStartedSchema",
  "ModelSelectionChanged",
  "ModelSelectionChangedSchema",
  "AgentOperationRef",
  "AgentOperationRefSchema",
  "AiToolCallFinished",
  "AiToolCallFinishedSchema",
  "AiToolCallStarted",
  "AiToolCallStartedSchema",
  "AiAccountIdentity",
  "AiAccountIdentitySchema",
  "AiAnswer",
  "ModelProviderCallId",
  "ModelProviderCallIdSchema",
  "AiBackendRegistration",
  "AiCapabilityName",
  "AiCapabilityNameSchema",
  "AiCapabilityRevision",
  "AiCapabilityRevisionSchema",
  "AiConnectionIdentity",
  "AiConnectionIdentitySchema",
  "AiContentDigest",
  "AiContentDigestSchema",
  "AiControl",
  "AiDeadlineMillis",
  "AiDeadlineMillisSchema",
  "AiDecisionResult",
  "AiDefaultModels",
  "AiDiagnosticId",
  "AiDiagnosticIdSchema",
  "AiEndpointIdentity",
  "AiEndpointIdentitySchema",
  "AiExecutionMode",
  "AiFailure",
  "AiFailureCode",
  "AiInputByteLimit",
  "AiInputByteLimitSchema",
  "AiInvocationLimits",
  "AiJson",
  "AiLimits",
  "AiMappingRevision",
  "AiMappingRevisionSchema",
  "AiModel",
  "AiModelBase",
  "AiModelDefinition",
  "AiModelKind",
  "AiModelRequestLimit",
  "AiModelRequestLimitSchema",
  "AiOperationId",
  "AiOperationIdSchema",
  "AiOperationLimits",
  "AiOperationLimitsSchema",
  "AiOutcome",
  "AiOutputByteLimit",
  "AiOutputByteLimitSchema",
  "AiOutputTokenLimit",
  "AiOutputTokenLimitSchema",
  "AiProviderModelName",
  "AiProviderModelNameSchema",
  "AiProviderName",
  "AiProviderNameSchema",
  "AiQuestion",
  "AiRegistry",
  "AiRegistryOptions",
  "AiResult",
  "AiScope",
  "AiTokenCount",
  "AiTokenCountSchema",
  "AiToolCall",
  "AiToolCallId",
  "AiToolCallIdSchema",
  "AiToolCallLimit",
  "AiToolCallLimitSchema",
  "AiToolRef",
  "AiUsage",
  "AiUsageSchema",
  "AiValidationIssue",
  "AiValidationRevision",
  "AiValidationRevisionSchema",
  "ConversationHistoryRead",
  "ConversationId",
  "ConversationIdSchema",
  "ConversationRecord",
  "ConversationRecordId",
  "ConversationRecordIdSchema",
  "ConversationRecordSchema",
  "DecisionAlternativeKey",
  "DecisionAlternativeKeySchema",
  "DecisionAnswer",
  "DecisionAnswerSchema",
  "DecisionChoice",
  "DecisionChoiceSchema",
  "DecisionDistribution",
  "DecisionDistributionSchema",
  "DecisionProbability",
  "DecisionProbabilitySchema",
  "DecisionQuestion",
  "DecisionQuestionId",
  "DecisionQuestionIdSchema",
  "DecisionQuestionKind",
  "DecisionQuestionSchema",
  "DecisionRequest",
  "DecisionRequestSchema",
  "DecisionResponse",
  "DecisionResponseSchema",
  "DecisionRounding",
  "DecisionRoundingSchema",
  "GenerationRequest",
  "GenerationRequestSchema",
  "GenerationResponse",
  "GenerationResponseSchema",
  "HistoryPage",
  "HistoryRead",
  "Mcp",
  "McpServerDefinition",
  "McpServerId",
  "McpServerIdSchema",
  "McpServerRegistration",
  "McpToolName",
  "McpToolNameSchema",
  "McpToolPolicy",
  "McpTransport",
  "ModelName",
  "ModelNameSchema",
  "ModelPreference",
  "ModelPreferenceSchema",
  "ModelRef",
  "ModelRefSchema",
  "ModelRevision",
  "ModelRevisionSchema",
  "ModelToolCall",
  "ModelToolCallSchema",
  "ToolEffect",
  "ToolRequest",
  "ToolRequestSchema",
  "ToolResponse",
  "ToolResponseSchema",
];
// Re-exported Proto contracts are documented in the curated Agent Proto module.
const expectedAiDocumentedExports = [
  "AgentAi",
  "AiAnswer",
  "AiBackendRegistration",
  "AiConnectionIdentity",
  "AiControl",
  "AiDecisionResult",
  "AiDefaultModels",
  "AiFailure",
  "AiInvocationLimits",
  "AiJson",
  "AiLimits",
  "AiModel",
  "AiModelBase",
  "AiModelDefinition",
  "AiQuestion",
  "AiRegistry",
  "AiRegistryOptions",
  "AiResult",
  "AiScope",
  "AiToolCall",
  "AiToolRef",
  "AiValidationIssue",
  "ConversationHistoryRead",
  "HistoryPage",
  "HistoryRead",
  "Mcp",
  "McpServerDefinition",
  "McpServerRegistration",
  "McpToolPolicy",
  "McpTransport",
  "ModelRef",
];
const expectedAiAdapterExports = [
  "ModelProviderCallCompletion",
  "ModelProviderCallRequest",
  "ModelProviderCallResponse",
  "ModelProviderCallTicket",
  "AiBackendDefinition",
  "AiBackendExecution",
  "AiBackendOutcome",
  "AiBackendRegistration",
  "AiCandidateAdmission",
  "AiExecutionControl",
  "AiMcpAdvertisedTool",
  "AiMcpConnectionIdentity",
  "AiMcpMessageRequest",
  "AiMcpMessageTicket",
  "AiMcpProtocolControl",
  "AiMcpProtocolFactory",
  "AiMcpProtocolSession",
  "AiMcpResolvedConnection",
  "AiMcpResultContent",
  "AiMcpSetupFailure",
  "AiMcpToolDefinition",
  "AiMcpToolResult",
  "AiToolInvocation",
  "backendDefinition",
  "createBackendRegistration",
  "deriveOutputSchema",
];
const expectedAiRuntimeExports = [
  "AiCandidateResult",
  "AiDecisionAdmission",
  "AiDistributionRounding",
  "AiOutputSchema",
  "AiSelection",
  "admitDecision",
  "backendDefinition",
  "deriveOutputSchema",
  "freezeRegistry",
  "isAiModel",
  "mcpDefinition",
  "mcpRegistration",
  "mcpRegistrations",
  "modelRefKey",
  "parseCandidate",
  "registryOptions",
  "selectDeployment",
];
const expectedVercelAxExports = [
  "ChatgptPlanCredentialStore",
  "ChatgptPlanModelOptions",
  "ChatgptPlanRegistration",
  "ChatgptPlanSession",
  "ChatgptPlanSessionOptions",
  "ConnectedAccount",
  "PendingAuthorization",
  "PlanSessionModelOptions",
  "VercelAx",
  "VercelConnectControl",
  "VercelConnection",
  "VercelDecision",
  "VercelDecisionModel",
  "VercelModelOptions",
  "VercelProviderCapabilities",
];
const expectedAgentProtoExports = [
  "AnthropicAssistantContent",
  "AnthropicAssistantContentSchema",
  "AnthropicContentBlock",
  "AnthropicContentBlockSchema",
  "AnthropicRedactedThinking",
  "AnthropicRedactedThinkingSchema",
  "AnthropicThinking",
  "AnthropicThinkingSchema",
  "AiOperationFinished",
  "AiOperationFinishedSchema",
  "AiOperationStarted",
  "AiOperationStartedSchema",
  "AiOperationResult",
  "AiOperationResultSchema",
  "AiOperationFailure",
  "AiOperationFailureSchema",
  "AgentHistoryCursor",
  "AgentHistoryCursorSchema",
  "AgentHistoryEntry",
  "AgentHistoryEntrySchema",
  "ModelRequestRecord",
  "ModelRequestRecordSchema",
  "ModelOutcomeHandledRecord",
  "ModelOutcomeHandledRecordSchema",
  "ModelCallAbandonedRecord",
  "ModelCallAbandonedRecordSchema",
  "AgentInvocationTerminated",
  "AgentInvocationTerminatedSchema",
  "CallToModelProviderFinished",
  "CallToModelProviderFinishedSchema",
  "CallToModelProviderStarted",
  "CallToModelProviderStartedSchema",
  "ModelSelectionChanged",
  "ModelSelectionChangedSchema",
  "AgentOperationRef",
  "AgentOperationRefSchema",
  "AiToolCallFinished",
  "AiToolCallFinishedSchema",
  "AiToolCallStarted",
  "AiToolCallStartedSchema",
  "AiAccountIdentity",
  "AiAccountIdentitySchema",
  "ModelProviderCallId",
  "ModelProviderCallIdSchema",
  "AiCapabilityName",
  "AiCapabilityNameSchema",
  "AiCapabilityRevision",
  "AiCapabilityRevisionSchema",
  "AiConnectionIdentity",
  "AiConnectionIdentitySchema",
  "AiContentDigest",
  "AiContentDigestSchema",
  "AiDeadlineMillis",
  "AiDeadlineMillisSchema",
  "AiDiagnosticId",
  "AiDiagnosticIdSchema",
  "AiEndpointIdentity",
  "AiEndpointIdentitySchema",
  "AiExecutionMode",
  "AiExecutionModeSchema",
  "AiFailureCode",
  "AiFailureCodeSchema",
  "AiInputByteLimit",
  "AiInputByteLimitSchema",
  "AiMappingRevision",
  "AiMappingRevisionSchema",
  "AiModelKind",
  "AiModelKindSchema",
  "AiModelRequestLimit",
  "AiModelRequestLimitSchema",
  "AiOperationId",
  "AiOperationIdSchema",
  "AiOperationLimits",
  "AiOperationLimitsSchema",
  "AiOutcome",
  "AiOutcomeSchema",
  "AiOutputByteLimit",
  "AiOutputByteLimitSchema",
  "AiOutputTokenLimit",
  "AiOutputTokenLimitSchema",
  "AiProviderModelName",
  "AiProviderModelNameSchema",
  "AiProviderName",
  "AiProviderNameSchema",
  "AiTokenCount",
  "AiTokenCountSchema",
  "AiToolCallId",
  "AiToolCallIdSchema",
  "AiToolCallLimit",
  "AiToolCallLimitSchema",
  "AiUsage",
  "AiUsageSchema",
  "AiValidationRevision",
  "AiValidationRevisionSchema",
  "ConversationId",
  "ConversationIdSchema",
  "ConversationRecord",
  "ConversationRecordId",
  "ConversationRecordIdSchema",
  "ConversationRecordSchema",
  "DecisionAlternativeKey",
  "DecisionAlternativeKeySchema",
  "DecisionAnswer",
  "DecisionAnswerSchema",
  "DecisionChoice",
  "DecisionChoiceSchema",
  "DecisionDistribution",
  "DecisionDistributionSchema",
  "DecisionProbability",
  "DecisionProbabilitySchema",
  "DecisionQuestion",
  "DecisionQuestionId",
  "DecisionQuestionIdSchema",
  "DecisionQuestionKind",
  "DecisionQuestionKindSchema",
  "DecisionQuestionSchema",
  "DecisionRequest",
  "DecisionRequestSchema",
  "DecisionResponse",
  "DecisionResponseSchema",
  "DecisionRounding",
  "DecisionRoundingSchema",
  "GenerationRequest",
  "GenerationRequestSchema",
  "GenerationResponse",
  "GenerationResponseSchema",
  "McpServerId",
  "McpServerIdSchema",
  "McpToolName",
  "McpToolNameSchema",
  "ModelName",
  "ModelNameSchema",
  "ModelPreference",
  "ModelPreferenceSchema",
  "ModelRef",
  "ModelRefSchema",
  "ModelRevision",
  "ModelRevisionSchema",
  "ModelToolCall",
  "ModelToolCallSchema",
  "OpenAiAssistantContent",
  "OpenAiAssistantContentSchema",
  "OpenAiFunctionCallItem",
  "OpenAiFunctionCallItemSchema",
  "OpenAiMessageItem",
  "OpenAiMessageItemSchema",
  "OpenAiMessageItem_Phase",
  "OpenAiMessageItem_PhaseSchema",
  "OpenAiMessagePart",
  "OpenAiMessagePartSchema",
  "OpenAiOutputItem",
  "OpenAiOutputItemSchema",
  "OpenAiReasoningItem",
  "OpenAiReasoningItemSchema",
  "ToolEffect",
  "ToolEffectSchema",
  "ToolRequest",
  "ToolRequestSchema",
  "ToolResponse",
  "ToolResponseSchema",
  "choice",
  "file_spine_agent_content",
  "file_spine_agent_history",
  "file_spine_agent_interaction_events",
  "file_spine_agent_model",
  "max",
  "min",
  "pattern",
  "range",
  "required",
  "validate",
  "AgentId",
  "AgentIdSchema",
  "CallModel",
  "CallModelSchema",
  "ModelCall",
  "ModelCallSchema",
  "ModelCallFailed",
  "ModelCallFailedSchema",
  "ModelCallSucceeded",
  "ModelCallSucceededSchema",
  "file_spine_agent_agent_id",
  "file_spine_agent_commands",
  "file_spine_agent_events",
  "file_spine_agent_model_call",
  "file_spine_agent_rejections",
];
const publishedModuleInventories = [
  {
    packageName: "@spine-event-engine/ai",
    documentedModulePath: "packages/ai/src",
    sourcePath: "packages/ai/src/index.ts",
    expectedDeclaredExports: expectedAiExports,
    expectedDocumentedExports: expectedAiDocumentedExports,
  },
  {
    packageName: "@spine-event-engine/ai/spi/adapter",
    documentedModulePath: "packages/ai/src/spi/adapter",
    sourcePath: "packages/ai/src/spi/adapter.ts",
    expectedDeclaredExports: expectedAiAdapterExports,
    expectedDocumentedExports: expectedAiAdapterExports,
  },
  {
    packageName: "@spine-event-engine/ai/spi/runtime",
    documentedModulePath: "packages/ai/src/spi/runtime",
    sourcePath: "packages/ai/src/spi/runtime.ts",
    expectedDeclaredExports: expectedAiRuntimeExports,
    expectedDocumentedExports: expectedAiRuntimeExports,
  },
  {
    packageName: "@spine-event-engine/ai-vercel-ax",
    documentedModulePath: "packages/ai-vercel-ax/src",
    sourcePath: "packages/ai-vercel-ax/src/index.ts",
    expectedDeclaredExports: expectedVercelAxExports,
    expectedDocumentedExports: expectedVercelAxExports,
  },
  {
    packageName: "@spine-event-engine/proto/agent",
    documentedModulePath: "packages/proto/src/agent",
    sourcePath: "packages/proto/src/agent/index.ts",
    expectedDeclaredExports: expectedAgentProtoExports,
    expectedDocumentedExports: expectedAgentProtoExports,
  },

  {
    packageName: "@spine-event-engine/core/spi/subscription-lifecycle",
    documentedModulePath: "packages/core/src/spi/subscription-lifecycle",
    sourcePath: join("packages", "core", "src", "spi", "subscription-lifecycle.ts"),
    expectedDeclaredExports: [
      "SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS",
      "SUBSCRIPTION_RECONCILIATION_MS",
      "SubscriptionCleanupRetry",
    ],
    expectedDocumentedExports: [
      "SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS",
      "SUBSCRIPTION_RECONCILIATION_MS",
      "SubscriptionCleanupRetry",
    ],
  },
  {
    packageName: "@spine-event-engine/deployment/spi/backend-membership",
    documentedModulePath: "packages/deployment/src/spi/backend-membership",
    sourcePath: join("packages", "deployment", "src", "spi", "backend-membership.ts"),
    expectedDeclaredExports: [
      "BackendMemberClient",
      "BackendMembershipKernel",
      "BackendMembershipKernelOptions",
    ],
    expectedDocumentedExports: [
      "BackendMemberClient",
      "BackendMembershipKernel",
      "BackendMembershipKernelOptions",
    ],
  },
  {
    packageName: "@spine-event-engine/server/spi/handler-registry",
    documentedModulePath: "packages/server/src/spi/handler-registry",
    sourcePath: join("packages", "server", "src", "spi", "handler-registry.ts"),
    expectedDeclaredExports: [
      "SpineMetadata",
      "registerSpineMetadata",
      "GeneratedEntityHandlerGroup",
      "GeneratedEntityHandlers",
      "GeneratedHandlerKind",
      "GeneratedHandlerParameterCount",
      "GeneratedHandlerRecord",
      "GeneratedHandlerRecordInput",
      "GeneratedHandlerRegistry",
      "GeneratedReceiver",
      "GeneratedStandaloneHandlerGroup",
    ],
    expectedDocumentedExports: [
      "SpineMetadata",
      "registerSpineMetadata",
      "GeneratedEntityHandlerGroup",
      "GeneratedEntityHandlers",
      "GeneratedHandlerKind",
      "GeneratedHandlerParameterCount",
      "GeneratedHandlerRecord",
      "GeneratedHandlerRecordInput",
      "GeneratedHandlerRegistry",
      "GeneratedReceiver",
      "GeneratedStandaloneHandlerGroup",
    ],
  },
  {
    packageName: "@spine-event-engine/server/spi/delivery",
    documentedModulePath: "packages/server/src/spi/delivery",
    sourcePath: join("packages", "server", "src", "spi", "delivery.ts"),
    expectedDeclaredExports: ["InboxRetention", "deliveryPortAccess", "InboxMessageInput"],
    expectedDocumentedExports: ["InboxRetention", "deliveryPortAccess", "InboxMessageInput"],
  },
];
const protoIndexPath = join("packages", "proto", "src", "index.ts");
const boundedContextProtoPath = join(
  "packages",
  "proto",
  "generated",
  "spine",
  "core",
  "bounded_context_pb.ts",
);
const brokerProtoPath = join(
  "packages",
  "proto",
  "generated",
  "spine",
  "server",
  "integration",
  "broker_pb.ts",
);
const transportProtoPath = join(
  "packages",
  "proto",
  "generated",
  "spine",
  "server",
  "transport",
  "transport_pb.ts",
);
const protoToolsIndexPath = join("packages", "proto-tools", "src", "index.ts");
const authIndexPath = join("packages", "auth", "src", "index.ts");
const clientIndexPath = join("packages", "client-node", "src", "index.ts");
const clientCodegenIndexPath = join("packages", "client-node", "src", "codegen", "index.ts");
const clientWebIndexPath = join("packages", "client-web", "src", "index.ts");
const clientReactIndexPath = join("packages", "client-react", "src", "index.ts");
const deliveryClientIndexPath = join("packages", "delivery-client", "src", "index.ts");
const deliveryServerIndexPath = join("packages", "delivery-server", "src", "index.ts");
const deploymentIndexPath = join("packages", "deployment", "src", "index.ts");
const deploymentGceIndexPath = join("packages", "deployment-gce", "src", "index.ts");
const deploymentGkeIndexPath = join("packages", "deployment-gke", "src", "index.ts");
const storageIndexPath = join("packages", "storage", "src", "index.ts");
const storageProviderPath = join("packages", "storage", "src", "provider.ts");
const datastoreStorageIndexPath = join("packages", "storage-datastore", "src", "index.ts");
const mysqlStorageIndexPath = join("packages", "storage-mysql", "src", "index.ts");
const postgresStorageIndexPath = join("packages", "storage-postgres", "src", "index.ts");
const serverIndexPath = join("packages", "server", "src", "index.ts");
const browserServerIndexPath = join("packages", "server", "src", "browser", "index.ts");
const testingIndexPath = join("packages", "testing", "src", "index.ts");
const transportIndexPath = join("packages", "transport", "src", "index.ts");
const coreCodegenIndexPath = join("packages", "core", "src", "codegen", "index.ts");

const outputDir = mkdtempSync(join(tmpdir(), "spine-typedoc-json-"));
const jsonPath = join(outputDir, "api.json");
const referencePath = join(outputDir, "reference");
process.on("exit", () => rmSync(outputDir, { force: true, recursive: true }));

try {
  const application = await Application.bootstrapWithPlugins({}, [
    new ArgumentsReader(0, ["--options", "typedoc.json"]),
    new TypeDocReader(),
    new PackageJsonReader(),
    new TSConfigReader(),
    new ArgumentsReader(300).ignoreErrors(),
  ]);
  if (application.logger.hasErrors()) throw new Error("TypeDoc option loading failed.");

  const project = await application.convert();
  if (project === undefined || application.logger.hasErrors())
    throw new Error("TypeDoc conversion failed.");
  if (application.options.getValue("treatWarningsAsErrors") && application.logger.hasWarnings())
    throw new Error("TypeDoc conversion produced warnings.");

  const warningCount = application.logger.warningCount;
  application.validate(project);
  const validationProducedWarnings =
    application.logger.warningCount !== warningCount ||
    application.logger.validationWarningCount !== 0;
  if (application.logger.hasErrors()) throw new Error("TypeDoc validation failed.");
  if (
    validationProducedWarnings &&
    (application.options.getValue("treatWarningsAsErrors") ||
      application.options.getValue("treatValidationWarningsAsErrors"))
  )
    throw new Error("TypeDoc validation produced warnings.");

  await application.generateJson(project, jsonPath);
  await application.generateDocs(project, referencePath);
  if (application.logger.hasErrors()) throw new Error("TypeDoc output generation failed.");
  if (application.options.getValue("treatWarningsAsErrors") && application.logger.hasWarnings())
    throw new Error("TypeDoc output generation produced warnings.");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const apiDocs = JSON.parse(readFileSync(jsonPath, "utf8"));
const documentedNames = new Set();
const serverModuleNames = collectDirectModuleNames(apiDocs, "packages/server/src");
const browserServerModuleNames = collectDirectModuleNames(apiDocs, "packages/server/src/browser");
const authModuleNames = collectDirectModuleNames(apiDocs, "packages/auth/src");
const clientModuleNames = collectDirectModuleNames(apiDocs, "packages/client-node/src");
const clientCodegenModuleNames = collectDirectModuleNames(
  apiDocs,
  "packages/client-node/src/codegen",
);
const clientWebModuleNames = collectDirectModuleNames(apiDocs, "packages/client-web/src");
const clientReactModuleNames = collectDirectModuleNames(apiDocs, "packages/client-react/src");
const deliveryClientModuleNames = collectDirectModuleNames(apiDocs, "packages/delivery-client/src");
const deliveryServerModuleNames = collectDirectModuleNames(apiDocs, "packages/delivery-server/src");
const deploymentModuleNames = collectDirectModuleNames(apiDocs, "packages/deployment/src");
const deploymentGceModuleNames = collectDirectModuleNames(apiDocs, "packages/deployment-gce/src");
const deploymentGkeModuleNames = collectDirectModuleNames(apiDocs, "packages/deployment-gke/src");
const storageModuleNames = collectDirectModuleNames(apiDocs, "packages/storage/src");
const storageProviderModuleNames = collectDirectModuleNames(
  apiDocs,
  "packages/storage/src/provider",
);
const datastoreStorageModuleNames = collectDirectModuleNames(
  apiDocs,
  "packages/storage-datastore/src",
);
const mysqlStorageModuleNames = collectDirectModuleNames(apiDocs, "packages/storage-mysql/src");
const postgresStorageModuleNames = collectDirectModuleNames(
  apiDocs,
  "packages/storage-postgres/src",
);
const testingModuleNames = collectDirectModuleNames(apiDocs, "packages/testing/src");
const transportModuleNames = collectDirectModuleNames(apiDocs, "packages/transport/src");
const coreCodegenModuleNames = collectDirectModuleNames(apiDocs, "packages/core/src/codegen");
const documentedModuleExports = publishedModuleInventories.map((inventory) => ({
  ...inventory,
  documentedExports: collectDirectModuleNames(apiDocs, inventory.documentedModulePath),
}));

function collectNames(value) {
  if (Array.isArray(value)) {
    for (const child of value) {
      collectNames(child);
    }
    return;
  }

  if (value === null || typeof value !== "object") {
    return;
  }

  if (typeof value.name === "string") {
    documentedNames.add(value.name);

    const members =
      Array.isArray(value.children) && value.children.length > 0
        ? value.children
        : value.type?.type === "reflection" && Array.isArray(value.type.declaration?.children)
          ? value.type.declaration.children
          : value.type?.type === "reference" &&
              value.type.name === "Readonly" &&
              value.type.typeArguments?.length === 1 &&
              value.type.typeArguments[0]?.type === "reflection" &&
              Array.isArray(value.type.typeArguments[0].declaration?.children)
            ? value.type.typeArguments[0].declaration.children
            : [];

    for (const member of members) {
      if (typeof member.name === "string") {
        documentedNames.add(`${value.name}.${member.name}`);
      }
    }
  }

  for (const child of Object.values(value)) {
    collectNames(child);
  }
}

collectNames(apiDocs);

function collectDirectModuleNames(value, moduleName) {
  const module = findNamedChild(value, moduleName);
  if (module === undefined || !Array.isArray(module.children)) {
    return new Set();
  }
  return new Set(
    module.children.map((child) => child.name).filter((name) => typeof name === "string"),
  );
}

function findNamedChild(value, name) {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if (value.name === name) {
    return value;
  }
  if (!Array.isArray(value.children)) {
    return undefined;
  }
  for (const child of value.children) {
    const match = findNamedChild(child, name);
    if (match !== undefined) {
      return match;
    }
  }
  return undefined;
}

const forbiddenPublicMembers = [
  {
    owner: "BoundedContext",
    member: "constructor",
    reason: "public constructor",
    matches: (value) => value.flags?.isProtected !== true && value.flags?.isPrivate !== true,
  },
  {
    owner: "BoundedContextBuilder",
    member: "constructor",
    reason: "public constructor",
    matches: (value) => value.flags?.isProtected !== true && value.flags?.isPrivate !== true,
  },
  {
    owner: "ContextSpec",
    member: "constructor",
    reason: "public constructor",
    matches: (value) => value.flags?.isProtected !== true && value.flags?.isPrivate !== true,
  },
  {
    owner: "BoundedContext",
    member: "fromSpecSnapshot",
    reason: "removed factory",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "BoundedContextBuilder",
    member: "rename",
    reason: "removed builder method",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "BoundedContextBuilder",
    member: "build",
    reason: "Application assembles Bounded Context builders",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "BoundedContextBuilder",
    member: "withTenantIndex",
    reason: "Application selects the tenant index",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "BoundedContext",
    member: "multitenant",
    reason: "removed factory spelling",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "Server",
    member: "add",
    reason: "Server accepts a built Application",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "ServerEnvironment",
    member: "instance",
    reason: "environment setup is explicit",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "ServerEnvironment",
    member: "when",
    reason: "environment setup is explicit",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "ContextSpec",
    member: "singleTenant",
    reason: "removed factory",
    matches: (value) => value.flags?.isStatic === true && Array.isArray(value.signatures),
  },
  {
    owner: "ContextSpec",
    member: "multitenant",
    reason: "removed factory",
    matches: (value) => value.flags?.isStatic === true && Array.isArray(value.signatures),
  },
  {
    owner: "Repository",
    member: "hasInstance",
    reason: "repository brand authority is framework-internal",
    matches: (value) => value.flags?.isStatic === true && Array.isArray(value.signatures),
  },
  {
    owner: "Repository",
    member: "snapshotOf",
    reason: "repository snapshot authority is framework-internal",
    matches: (value) => value.flags?.isStatic === true && Array.isArray(value.signatures),
  },
  {
    owner: "Repository",
    member: "isRegistered",
    reason: "registration state is context-owned",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "Repository",
    member: "registeredContextName",
    reason: "registration state is context-owned",
    matches: () => true,
  },
  {
    owner: "Repository",
    member: "registerWith",
    reason: "registration is context-owned",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: "Repository",
    member: "prepareRegistration",
    reason: "repository preparation is context-owned",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: undefined,
    member: "isRepositoryInstance",
    reason: "repository brand helper is not public API",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: undefined,
    member: "BoundedContextRegistration",
    reason: "bounded-context registration details are not public API",
    matches: (value) => typeof value.kind === "number",
  },
  {
    owner: undefined,
    member: "RepositoryAccess",
    reason: "repository authority is framework-internal",
    matches: (value) => typeof value.kind === "number",
  },
  {
    owner: undefined,
    member: "repositoryAccess",
    reason: "repository authority is framework-internal",
    matches: (value) => typeof value.kind === "number" || Array.isArray(value.signatures),
  },
  {
    owner: undefined,
    member: "prepareRepository",
    reason: "repository preparation helper is not public API",
    matches: (value) => Array.isArray(value.signatures),
  },
  {
    owner: undefined,
    member: "RepositoryPreparationToken",
    reason: "repository preparation token is not public API",
    matches: (value) => typeof value.kind === "number",
  },
  {
    owner: undefined,
    member: "repositoryRegistrationAccess",
    reason: "repository registration access is not public API",
    matches: (value) => typeof value.kind === "number" || Array.isArray(value.signatures),
  },
  {
    owner: undefined,
    member: "RepositoryRegistrationAccess",
    reason: "repository registration access is not public API",
    matches: (value) => typeof value.kind === "number",
  },
  {
    owner: undefined,
    member: "PreparedRepository",
    reason: "repository preparation details are not public API",
    matches: (value) => typeof value.kind === "number",
  },
  {
    owner: "SingleProcessServerRuntime",
    member: "enqueueFollowUp",
    reason: "follow-up scheduling authority is framework-internal",
    matches: (value) => Array.isArray(value.signatures),
  },
];

function collectForbiddenMembers(value, ownerName, matches) {
  if (Array.isArray(value)) {
    for (const child of value) {
      collectForbiddenMembers(child, ownerName, matches);
    }
    return;
  }

  if (value === null || typeof value !== "object") {
    return;
  }

  const nextOwnerName =
    typeof value.kind === "number" &&
    typeof value.name === "string" &&
    [
      "BoundedContext",
      "BoundedContextBuilder",
      "Server",
      "ServerEnvironment",
      "ContextSpec",
      "Repository",
      "SingleProcessServerRuntime",
    ].includes(value.name)
      ? value.name
      : ownerName;

  if (typeof value.name === "string") {
    for (const forbidden of forbiddenPublicMembers) {
      if (
        (forbidden.owner === undefined || forbidden.owner === nextOwnerName) &&
        forbidden.member === value.name &&
        forbidden.matches(value)
      ) {
        const label =
          forbidden.owner === undefined
            ? forbidden.member
            : `${forbidden.owner}.${forbidden.member}`;
        matches.push(`${label} (${forbidden.reason})`);
      }
    }
  }

  for (const child of Object.values(value)) {
    collectForbiddenMembers(child, nextOwnerName, matches);
  }
}

const forbiddenMatches = [];
collectForbiddenMembers(apiDocs, undefined, forbiddenMatches);

for (const [name, required] of [
  ["base", expectedBaseExports],
  ["time", expectedTimeExports],
  ["validation", expectedValidationExports],
  [
    "core/codegen/entity-state",
    ["AggregateState", "AgentState", "ProjectionState", "ProcessManagerState"],
  ],
]) {
  const path =
    name === "core/codegen/entity-state" ? "core/src/codegen/entity-state" : name + "/src";
  const names = collectDirectModuleNames(apiDocs, "packages/" + path);
  const missing = required.filter((symbol) =>
    symbol.includes(".") ? !documentedNames.has(symbol) : !names.has(symbol),
  );
  if (missing.length) {
    throw new Error(`Missing TypeDoc exports for ${name}: ${missing.join(", ")}`);
  }
}
const missingCoreExports = expectedCoreExports.filter((name) => !documentedNames.has(name));
const missingCoreCodegenExports = expectedCoreCodegenExports.filter(
  (name) => !coreCodegenModuleNames.has(name),
);
const forbiddenTypeDocNames = [
  "BuiltInEntityConstructor",
  "BuiltInEntityConstructorBase",
  "EntityConstructor",
  "EntityStaticMarkerBase",
  "EntityStaticMarkerBaseClass",
  "HasErasedRepositoryConstructorParameters",
  "RepositoryEntityTypeCarriesConcreteConstructorParameters",
  "RepositoryEntityTypeConstraint",
  "SingleConcreteRepositoryEntityType",
  "RepositorySchemaForInstance",
  "RepositoryConcreteEntityTypeConstraint",
  "RepositorySchemaFromEntityInstance",
  "repositoryEntityTypeConstraint",
  "spineTsEntityConstructor",
  "__repositoryEntityTypeMustBeASingleConcreteConstructor",
  "__repositoryEntityTypeMustCarryConcreteStateSchema",
  "__spineTsBuiltInEntityConstructor",
  "__spineTsEntityConstructorBrand",
  "EntityConstructorBrand",
  "onBackgroundFailure",
];
const forbiddenTypeDocNamePatterns = [
  /\bEntity\w*Marker\w*\b/u,
  /\b\w*EntityConstructor\w*Brand\w*\b/u,
  /\bspineTs\w*\b/u,
];
const forbiddenStorageTypeDocNames = [
  "RecordIdSchema",
  "RecordMaskApi",
  "RecordQueryApi",
  "RecordSpecInput",
  "StorageObject",
  "createEventStore",
];
const declaredServerExports = collectNamedExports(serverIndexPath);
const declaredBrowserServerExports = collectNamedExports(browserServerIndexPath);
const declaredAuthExports = collectNamedExports(authIndexPath);
const declaredProtoToolsExports = collectNamedExports(protoToolsIndexPath);
const declaredClientExports = collectNamedExports(clientIndexPath);
const declaredClientCodegenExports = collectNamedExports(clientCodegenIndexPath);
const declaredClientWebExports = collectNamedExports(clientWebIndexPath);
const declaredDeliveryClientExports = collectNamedExports(deliveryClientIndexPath);
const declaredDeliveryServerExports = collectNamedExports(deliveryServerIndexPath);
const declaredDeploymentExports = collectNamedExports(deploymentIndexPath);
const declaredDeploymentGceExports = collectNamedExports(deploymentGceIndexPath);
const declaredDeploymentGkeExports = collectNamedExports(deploymentGkeIndexPath);
const declaredStorageExports = collectNamedExports(storageIndexPath);
const declaredStorageProviderExports = collectModuleExports(storageProviderPath);
const declaredDatastoreStorageExports = collectNamedExports(datastoreStorageIndexPath);
const declaredMysqlStorageExports = collectNamedExports(mysqlStorageIndexPath);
const declaredPostgresStorageExports = collectNamedExports(postgresStorageIndexPath);
const declaredTestingExports = collectNamedExports(testingIndexPath);
const declaredTransportExports = collectNamedExports(transportIndexPath);
const declaredCoreCodegenExports = collectNamedExports(coreCodegenIndexPath);
const missingDeclaredCoreCodegenExports = expectedCoreCodegenExports.filter(
  (name) => !declaredCoreCodegenExports.includes(name),
);
const unexpectedCoreCodegenExports = declaredCoreCodegenExports.filter(
  (name) => !expectedCoreCodegenExports.includes(name),
);
const declaredModuleExports = documentedModuleExports.map((inventory) => ({
  ...inventory,
  declaredExports: collectModuleExports(inventory.sourcePath),
}));
const declaredIntegrationProtoExports = new Set([
  ...collectNamedExports(boundedContextProtoPath),
  ...collectNamedExports(brokerProtoPath),
  ...collectNamedExports(transportProtoPath),
]);
const missingIntegrationProtoExports = expectedIntegrationProtoExports.filter(
  (name) => !declaredIntegrationProtoExports.has(name),
);
const unexpectedIntegrationProtoExports = [...declaredIntegrationProtoExports].filter(
  (name) => !expectedIntegrationProtoExports.includes(name),
);
const missingTransportExports = expectedTransportExports.filter(
  (name) => !transportModuleNames.has(name),
);
const missingDeclaredTransportExports = expectedTransportExports.filter(
  (name) => !declaredTransportExports.includes(name),
);
const unexpectedTransportExports = declaredTransportExports.filter(
  (name) => !expectedTransportExports.includes(name),
);
const missingServerExports = expectedServerExports.filter((name) => !serverModuleNames.has(name));
const missingBrowserServerExports = expectedBrowserServerExports.filter(
  (name) => !browserServerModuleNames.has(name),
);
const missingDeclaredBrowserServerExports = expectedBrowserServerExports.filter(
  (name) => !declaredBrowserServerExports.includes(name),
);
const unexpectedDeclaredBrowserServerExports = declaredBrowserServerExports.filter(
  (name) => !expectedBrowserServerExports.includes(name),
);
const missingAuthExports = expectedAuthExports.filter((name) => !authModuleNames.has(name));
const missingDeclaredAuthExports = expectedAuthExports.filter(
  (name) => !declaredAuthExports.includes(name),
);
const unexpectedAuthExports = declaredAuthExports.filter(
  (name) => !expectedAuthExports.includes(name),
);
const missingDeclaredProtoToolsExports = expectedProtoToolsExports.filter(
  (name) => !declaredProtoToolsExports.includes(name),
);
const unexpectedProtoToolsExports = declaredProtoToolsExports.filter(
  (name) => !expectedProtoToolsExports.includes(name),
);
const missingClientExports = expectedClientExports.filter((name) => !clientModuleNames.has(name));
const missingClientCodegenExports = expectedClientCodegenExports.filter(
  (name) => !clientCodegenModuleNames.has(name),
);
const missingDeclaredClientCodegenExports = expectedClientCodegenExports.filter(
  (name) => !declaredClientCodegenExports.includes(name),
);
const unexpectedClientCodegenExports = declaredClientCodegenExports.filter(
  (name) => !expectedClientCodegenExports.includes(name),
);
const missingClientWebExports = expectedClientWebExports.filter(
  (name) => !clientWebModuleNames.has(name),
);
const declaredClientReactExports = collectNamedExports(clientReactIndexPath);
const missingClientReactExports = expectedClientReactExports.filter(
  (name) => !clientReactModuleNames.has(name),
);
const missingDeclaredClientReactExports = expectedClientReactExports.filter(
  (name) => !declaredClientReactExports.includes(name),
);
const unexpectedClientReactExports = declaredClientReactExports.filter(
  (name) => !expectedClientReactExports.includes(name),
);
const missingDeclaredClientWebExports = expectedClientWebExports.filter(
  (name) => !declaredClientWebExports.includes(name),
);
const unexpectedClientWebExports = declaredClientWebExports.filter(
  (name) => !expectedClientWebExports.includes(name),
);
const missingDeclaredClientExports = expectedClientExports.filter(
  (name) => !declaredClientExports.includes(name),
);
const unexpectedClientExports = declaredClientExports.filter(
  (name) => !expectedClientExports.includes(name),
);
const missingDeliveryClientExports = expectedDeliveryClientExports.filter(
  (name) => !deliveryClientModuleNames.has(name),
);
const missingDeclaredDeliveryClientExports = expectedDeliveryClientExports.filter(
  (name) => !declaredDeliveryClientExports.includes(name),
);
const unexpectedDeliveryClientExports = declaredDeliveryClientExports.filter(
  (name) => !expectedDeliveryClientExports.includes(name),
);
const missingDeliveryServerExports = expectedDeliveryServerExports.filter(
  (name) => !deliveryServerModuleNames.has(name),
);
const missingDeclaredDeliveryServerExports = expectedDeliveryServerExports.filter(
  (name) => !declaredDeliveryServerExports.includes(name),
);
const unexpectedDeliveryServerExports = declaredDeliveryServerExports.filter(
  (name) => !expectedDeliveryServerExports.includes(name),
);
const missingDeploymentExports = expectedDeploymentExports.filter(
  (name) => !deploymentModuleNames.has(name),
);
const missingDeclaredDeploymentExports = expectedDeploymentExports.filter(
  (name) => !declaredDeploymentExports.includes(name),
);
const unexpectedDeploymentExports = declaredDeploymentExports.filter(
  (name) => !expectedDeploymentExports.includes(name),
);
const missingDeploymentGceExports = expectedDeploymentGceExports.filter(
  (name) => !deploymentGceModuleNames.has(name),
);
const missingDeclaredDeploymentGceExports = expectedDeploymentGceExports.filter(
  (name) => !declaredDeploymentGceExports.includes(name),
);
const unexpectedDeploymentGceExports = declaredDeploymentGceExports.filter(
  (name) => !expectedDeploymentGceExports.includes(name),
);
const missingDeploymentGkeExports = expectedDeploymentGkeExports.filter(
  (name) => !deploymentGkeModuleNames.has(name),
);
const missingDeclaredDeploymentGkeExports = expectedDeploymentGkeExports.filter(
  (name) => !declaredDeploymentGkeExports.includes(name),
);
const unexpectedDeploymentGkeExports = declaredDeploymentGkeExports.filter(
  (name) => !expectedDeploymentGkeExports.includes(name),
);
const missingDeclaredServerExports = expectedServerExports.filter(
  (name) => !declaredServerExports.includes(name),
);
const missingStorageExports = expectedStorageExports.filter(
  (name) => !storageModuleNames.has(name),
);
const missingDeclaredStorageExports = expectedStorageExports.filter(
  (name) => !declaredStorageExports.includes(name),
);
const missingStorageProviderExports = expectedStorageProviderDocumentedExports.filter(
  (name) => !storageProviderModuleNames.has(name),
);
const missingDeclaredStorageProviderExports = expectedStorageProviderDeclaredExports.filter(
  (name) => !declaredStorageProviderExports.includes(name),
);
const unexpectedServerExports = declaredServerExports.filter(
  (name) => !expectedServerExports.includes(name),
);
const forbiddenServerExports = [
  "DeliveryControlledRun",
  "DeliveryRunControl",
  "DeliveryRunPort",
  "DeliveryScheduler",
];
const forbiddenDeclaredServerExports = forbiddenServerExports.filter((name) =>
  declaredServerExports.includes(name),
);
const forbiddenDocumentedServerExports = forbiddenServerExports.filter((name) =>
  serverModuleNames.has(name),
);
const unexpectedStorageExports = declaredStorageExports.filter(
  (name) => !expectedStorageExports.includes(name),
);
const unexpectedStorageProviderExports = declaredStorageProviderExports.filter(
  (name) => !expectedStorageProviderDeclaredExports.includes(name),
);
const unexpectedDocumentedStorageProviderExports = [...storageProviderModuleNames].filter(
  (name) => !expectedStorageProviderDocumentedExports.includes(name),
);
const providerOnlyStorageContracts = [
  "TenantBoundary",
  "TenantCatalog",
  "TenantCatalogCursor",
  "TenantCatalogPage",
  "TenantCatalogProvider",
  "TenantCatalogRead",
  "TenantCatalogReads",
  "TenantCatalogSignal",
];
const leakedStorageRootContracts = providerOnlyStorageContracts.filter(
  (name) => storageModuleNames.has(name) || declaredStorageExports.includes(name),
);
const missingDatastoreStorageExports = expectedDatastoreStorageExports.filter(
  (name) => !datastoreStorageModuleNames.has(name),
);
const missingDeclaredDatastoreStorageExports = expectedDatastoreStorageExports.filter(
  (name) => !declaredDatastoreStorageExports.includes(name),
);
const unexpectedDatastoreStorageExports = declaredDatastoreStorageExports.filter(
  (name) => !expectedDatastoreStorageExports.includes(name),
);
const missingMysqlStorageExports = expectedMysqlStorageExports.filter(
  (name) => !mysqlStorageModuleNames.has(name),
);
const missingDeclaredMysqlStorageExports = expectedMysqlStorageExports.filter(
  (name) => !declaredMysqlStorageExports.includes(name),
);
const unexpectedMysqlStorageExports = declaredMysqlStorageExports.filter(
  (name) => !expectedMysqlStorageExports.includes(name),
);
const missingPostgresStorageExports = expectedPostgresStorageExports.filter(
  (name) => !postgresStorageModuleNames.has(name),
);
const missingDeclaredPostgresStorageExports = expectedPostgresStorageExports.filter(
  (name) => !declaredPostgresStorageExports.includes(name),
);
const unexpectedPostgresStorageExports = declaredPostgresStorageExports.filter(
  (name) => !expectedPostgresStorageExports.includes(name),
);
const missingTestingExports = expectedTestingExports.filter(
  (name) => !testingModuleNames.has(name),
);
const missingDeclaredTestingExports = expectedTestingExports.filter(
  (name) => !declaredTestingExports.includes(name),
);
const unexpectedTestingExports = declaredTestingExports.filter(
  (name) => !expectedTestingExports.includes(name),
);

const missingExports = expectedProtoExports.filter((name) => !documentedNames.has(name));

if (missingExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/proto exports: ${missingExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingIntegrationProtoExports.length > 0) {
  console.error(
    "Generated integration Proto modules are missing expected root exports: " +
      missingIntegrationProtoExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedIntegrationProtoExports.length > 0) {
  console.error(
    "Generated integration Proto module exports changed without updating docs expectations: " +
      unexpectedIntegrationProtoExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredProtoToolsExports.length > 0 || unexpectedProtoToolsExports.length > 0) {
  console.error(
    "@spine-event-engine/proto-tools exports changed without updating docs expectations: " +
      [...missingDeclaredProtoToolsExports, ...unexpectedProtoToolsExports].join(", "),
  );
  process.exit(1);
}

if (missingAuthExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/auth exports: ${missingAuthExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingDeclaredAuthExports.length > 0 || unexpectedAuthExports.length > 0) {
  console.error(
    "@spine-event-engine/auth root export inventory mismatch: " +
      [...missingDeclaredAuthExports, ...unexpectedAuthExports].join(", "),
  );
  process.exit(1);
}

if (missingCoreExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/core exports: ${missingCoreExports.join(", ")}`,
  );
  process.exit(1);
}

if (
  missingCoreCodegenExports.length > 0 ||
  missingDeclaredCoreCodegenExports.length > 0 ||
  unexpectedCoreCodegenExports.length > 0
) {
  console.error(
    "@spine-event-engine/core/codegen export inventory mismatch: " +
      [
        ...missingCoreCodegenExports,
        ...missingDeclaredCoreCodegenExports,
        ...unexpectedCoreCodegenExports,
      ].join(", "),
  );
  process.exit(1);
}

if (missingClientExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/client-node exports: ${missingClientExports.join(", ")}`,
  );
  process.exit(1);
}

if (
  missingClientCodegenExports.length > 0 ||
  missingDeclaredClientCodegenExports.length > 0 ||
  unexpectedClientCodegenExports.length > 0
) {
  console.error(
    "@spine-event-engine/client-node/codegen export inventory mismatch: " +
      [
        ...missingClientCodegenExports,
        ...missingDeclaredClientCodegenExports,
        ...unexpectedClientCodegenExports,
      ].join(", "),
  );
  process.exit(1);
}

if (missingClientWebExports.length > 0 || missingDeclaredClientWebExports.length > 0) {
  console.error(
    "@spine-event-engine/client-web is missing expected exports: " +
      [...missingClientWebExports, ...missingDeclaredClientWebExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedClientWebExports.length > 0) {
  console.error(
    "@spine-event-engine/client-web exports changed without updating docs expectations: " +
      unexpectedClientWebExports.join(", "),
  );
  process.exit(1);
}

if (missingClientReactExports.length > 0 || missingDeclaredClientReactExports.length > 0) {
  console.error(
    "@spine-event-engine/client-react is missing expected exports: " +
      [...missingClientReactExports, ...missingDeclaredClientReactExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedClientReactExports.length > 0) {
  console.error(
    "@spine-event-engine/client-react exports changed without updating docs expectations: " +
      unexpectedClientReactExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredClientExports.length > 0) {
  console.error(
    `@spine-event-engine/client-node root is missing expected exports: ${missingDeclaredClientExports.join(", ")}`,
  );
  process.exit(1);
}

if (unexpectedClientExports.length > 0) {
  console.error(
    "@spine-event-engine/client-node root exports changed without updating docs expectations: " +
      unexpectedClientExports.join(", "),
  );
  process.exit(1);
}

if (missingDeliveryClientExports.length > 0 || missingDeclaredDeliveryClientExports.length > 0) {
  console.error(
    "@spine-event-engine/delivery-client is missing expected exports: " +
      [...missingDeliveryClientExports, ...missingDeclaredDeliveryClientExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedDeliveryClientExports.length > 0) {
  console.error(
    "@spine-event-engine/delivery-client exports changed without updating docs expectations: " +
      unexpectedDeliveryClientExports.join(", "),
  );
  process.exit(1);
}
if (missingDeliveryServerExports.length > 0 || missingDeclaredDeliveryServerExports.length > 0) {
  console.error(
    "@spine-event-engine/delivery-server is missing expected exports: " +
      [...missingDeliveryServerExports, ...missingDeclaredDeliveryServerExports].join(", "),
  );
  process.exit(1);
}
if (unexpectedDeliveryServerExports.length > 0) {
  console.error(
    "@spine-event-engine/delivery-server exports changed without updating docs expectations: " +
      unexpectedDeliveryServerExports.join(", "),
  );
  process.exit(1);
}

if (missingDeploymentExports.length > 0 || missingDeclaredDeploymentExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment is missing expected exports: " +
      [...missingDeploymentExports, ...missingDeclaredDeploymentExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedDeploymentExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment root exports changed without updating docs expectations: " +
      unexpectedDeploymentExports.join(", "),
  );
  process.exit(1);
}

if (missingDeploymentGceExports.length > 0 || missingDeclaredDeploymentGceExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment-gce is missing expected exports: " +
      [...missingDeploymentGceExports, ...missingDeclaredDeploymentGceExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedDeploymentGceExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment-gce root exports changed without updating docs expectations: " +
      unexpectedDeploymentGceExports.join(", "),
  );
  process.exit(1);
}

if (missingDeploymentGkeExports.length > 0 || missingDeclaredDeploymentGkeExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment-gke is missing expected exports: " +
      [...missingDeploymentGkeExports, ...missingDeclaredDeploymentGkeExports].join(", "),
  );
  process.exit(1);
}

if (unexpectedDeploymentGkeExports.length > 0) {
  console.error(
    "@spine-event-engine/deployment-gke root exports changed without updating docs expectations: " +
      unexpectedDeploymentGkeExports.join(", "),
  );
  process.exit(1);
}

if (missingServerExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/server exports: ${missingServerExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingDeclaredServerExports.length > 0) {
  console.error(
    `@spine-event-engine/server root is missing expected exports: ${missingDeclaredServerExports.join(", ")}`,
  );
  process.exit(1);
}

if (unexpectedServerExports.length > 0) {
  console.error(
    "@spine-event-engine/server root exports changed without updating docs expectations: " +
      unexpectedServerExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredBrowserServerExports.length > 0) {
  console.error(
    "@spine-event-engine/server/browser is missing expected exports: " +
      missingDeclaredBrowserServerExports.join(", "),
  );
  process.exit(1);
}

if (missingBrowserServerExports.length > 0) {
  console.error(
    "TypeDoc JSON is missing expected @spine-event-engine/server/browser exports: " +
      missingBrowserServerExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedDeclaredBrowserServerExports.length > 0) {
  console.error(
    "@spine-event-engine/server/browser exports changed without updating docs expectations: " +
      unexpectedDeclaredBrowserServerExports.join(", "),
  );
  process.exit(1);
}

for (const inventory of declaredModuleExports) {
  const missingDocumentedExports = inventory.expectedDocumentedExports.filter(
    (name) => !inventory.documentedExports.has(name),
  );
  const unexpectedDocumentedExports = [...inventory.documentedExports].filter(
    (name) => !inventory.expectedDocumentedExports.includes(name),
  );
  const missingDeclaredExports = inventory.expectedDeclaredExports.filter(
    (name) => !inventory.declaredExports.includes(name),
  );
  const unexpectedDeclaredExports = inventory.declaredExports.filter(
    (name) => !inventory.expectedDeclaredExports.includes(name),
  );

  if (missingDocumentedExports.length > 0 || unexpectedDocumentedExports.length > 0) {
    console.error(
      `TypeDoc JSON ${inventory.packageName} exports changed without updating docs expectations: ${[
        ...missingDocumentedExports.map((name) => `missing ${name}`),
        ...unexpectedDocumentedExports.map((name) => `unexpected ${name}`),
      ].join(", ")}`,
    );
    process.exit(1);
  }

  if (missingDeclaredExports.length > 0 || unexpectedDeclaredExports.length > 0) {
    console.error(
      `${inventory.packageName} source exports changed without updating docs expectations: ${[
        ...missingDeclaredExports.map((name) => `missing ${name}`),
        ...unexpectedDeclaredExports.map((name) => `unexpected ${name}`),
      ].join(", ")}`,
    );
    process.exit(1);
  }
}

if (forbiddenDeclaredServerExports.length > 0 || forbiddenDocumentedServerExports.length > 0) {
  console.error(
    "@spine-event-engine/server must not expose internal scheduler/run-control API: " +
      [...forbiddenDeclaredServerExports, ...forbiddenDocumentedServerExports].join(", "),
  );
  process.exit(1);
}

if (missingStorageExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/storage exports: ${missingStorageExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingDeclaredStorageExports.length > 0) {
  console.error(
    `@spine-event-engine/storage root is missing expected exports: ${missingDeclaredStorageExports.join(
      ", ",
    )}`,
  );
  process.exit(1);
}

if (unexpectedStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage root exports changed without updating docs expectations: " +
      unexpectedStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingStorageProviderExports.length > 0) {
  console.error(
    "TypeDoc JSON is missing expected @spine-event-engine/storage/provider exports: " +
      missingStorageProviderExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredStorageProviderExports.length > 0) {
  console.error(
    "@spine-event-engine/storage/provider is missing expected exports: " +
      missingDeclaredStorageProviderExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedStorageProviderExports.length > 0) {
  console.error(
    "@spine-event-engine/storage/provider exports changed without updating docs expectations: " +
      unexpectedStorageProviderExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedDocumentedStorageProviderExports.length > 0) {
  console.error(
    "TypeDoc JSON has unexpected @spine-event-engine/storage/provider exports: " +
      unexpectedDocumentedStorageProviderExports.join(", "),
  );
  process.exit(1);
}

if (leakedStorageRootContracts.length > 0) {
  console.error(
    "@spine-event-engine/storage must expose tenant contracts only from ./provider: " +
      leakedStorageRootContracts.join(", "),
  );
  process.exit(1);
}

if (missingDatastoreStorageExports.length > 0) {
  console.error(
    "TypeDoc JSON is missing expected @spine-event-engine/storage-datastore exports: " +
      missingDatastoreStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredDatastoreStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-datastore root is missing expected exports: " +
      missingDeclaredDatastoreStorageExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedDatastoreStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-datastore root exports changed without updating docs expectations: " +
      unexpectedDatastoreStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingMysqlStorageExports.length > 0) {
  console.error(
    "TypeDoc JSON is missing expected @spine-event-engine/storage-mysql exports: " +
      missingMysqlStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredMysqlStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-mysql root is missing expected exports: " +
      missingDeclaredMysqlStorageExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedMysqlStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-mysql root exports changed without updating docs expectations: " +
      unexpectedMysqlStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingPostgresStorageExports.length > 0) {
  console.error(
    "TypeDoc JSON is missing expected @spine-event-engine/storage-postgres exports: " +
      missingPostgresStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingDeclaredPostgresStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-postgres root is missing expected exports: " +
      missingDeclaredPostgresStorageExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedPostgresStorageExports.length > 0) {
  console.error(
    "@spine-event-engine/storage-postgres root exports changed without updating docs expectations: " +
      unexpectedPostgresStorageExports.join(", "),
  );
  process.exit(1);
}

if (missingTransportExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/transport exports: ${missingTransportExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingDeclaredTransportExports.length > 0) {
  console.error(
    "@spine-event-engine/transport root is missing expected exports: " +
      missingDeclaredTransportExports.join(", "),
  );
  process.exit(1);
}

if (unexpectedTransportExports.length > 0) {
  console.error(
    "@spine-event-engine/transport root exports changed without updating docs expectations: " +
      unexpectedTransportExports.join(", "),
  );
  process.exit(1);
}

if (missingTestingExports.length > 0) {
  console.error(
    `TypeDoc JSON is missing expected @spine-event-engine/testing exports: ${missingTestingExports.join(", ")}`,
  );
  process.exit(1);
}

if (missingDeclaredTestingExports.length > 0) {
  console.error(
    `@spine-event-engine/testing root is missing expected exports: ${missingDeclaredTestingExports.join(
      ", ",
    )}`,
  );
  process.exit(1);
}

if (unexpectedTestingExports.length > 0) {
  console.error(
    "@spine-event-engine/testing root exports changed without updating docs expectations: " +
      unexpectedTestingExports.join(", "),
  );
  process.exit(1);
}

if (forbiddenMatches.length > 0) {
  console.error(
    `TypeDoc JSON exposes removed or non-public @spine-event-engine/server API surface: ${[
      ...new Set(forbiddenMatches),
    ].join(", ")}`,
  );
  process.exit(1);
}

const apiDocsText = JSON.stringify(apiDocs);
// Match complete identifiers; ConversationRecordIdSchema is a different public contract.
const forbiddenStorageTypeDocNameMatches = forbiddenStorageTypeDocNames.filter((name) =>
  new RegExp(`\\b${name}\\b`, "u").test(apiDocsText),
);
const forbiddenTypeDocNameMatches = forbiddenTypeDocNames.filter((name) =>
  apiDocsText.includes(name),
);
const forbiddenTypeDocPatternMatches = forbiddenTypeDocNamePatterns
  .filter((pattern) => pattern.test(apiDocsText))
  .map((pattern) => pattern.toString());

if (forbiddenStorageTypeDocNameMatches.length > 0) {
  console.error(
    `TypeDoc JSON exposes internal or removed @spine-event-engine/storage symbols: ${[
      ...new Set(forbiddenStorageTypeDocNameMatches),
    ].join(", ")}`,
  );
  process.exit(1);
}

if (forbiddenTypeDocNameMatches.length > 0 || forbiddenTypeDocPatternMatches.length > 0) {
  console.error(
    `TypeDoc JSON exposes internal @spine-event-engine/server repository type machinery: ${[
      ...forbiddenTypeDocNameMatches,
      ...forbiddenTypeDocPatternMatches,
    ].join(", ")}`,
  );
  process.exit(1);
}

const protoIndexSource = readFileSync(protoIndexPath, "utf8");
const requiredIntegrationProtoReexports = [
  "../generated/spine/core/bounded_context_pb.js",
  "../generated/spine/server/integration/broker_pb.js",
  "../generated/spine/server/transport/transport_pb.js",
];

for (const modulePath of requiredIntegrationProtoReexports) {
  if (!protoIndexSource.includes(`export * from "${modulePath}";`)) {
    console.error(`@spine-event-engine/proto root is missing exact re-export ${modulePath}.`);
    process.exit(1);
  }
}

if (/export\s+\*\s+from\s+["']\.\/generated\//.test(protoIndexSource)) {
  console.error(
    "@spine-event-engine/proto root must not use broad generated re-exports; expose curated aliases instead.",
  );
  process.exit(1);
}

console.log(
  [
    `TypeDoc JSON includes ${expectedProtoExports.length} expected @spine-event-engine/proto exports`,
    `${expectedIntegrationProtoExports.length} exact generated integration Proto exports`,
    `${expectedAuthExports.length} expected @spine-event-engine/auth exports`,
    `${expectedCoreExports.length} expected @spine-event-engine/core exports`,
    `${expectedCoreCodegenExports.length} exact @spine-event-engine/core/codegen exports`,
    `${expectedClientExports.length} expected @spine-event-engine/client-node exports`,
    `${expectedClientCodegenExports.length} exact @spine-event-engine/client-node/codegen exports`,
    `${expectedClientWebExports.length} expected @spine-event-engine/client-web exports`,
    `${expectedClientReactExports.length} expected @spine-event-engine/client-react exports`,
    `${expectedDeliveryClientExports.length} expected @spine-event-engine/delivery-client exports`,
    `${expectedDeliveryServerExports.length} expected @spine-event-engine/delivery-server exports`,
    `${expectedDeploymentExports.length} expected @spine-event-engine/deployment exports`,
    `${expectedDeploymentGceExports.length} expected @spine-event-engine/deployment-gce exports`,
    `${expectedDeploymentGkeExports.length} expected @spine-event-engine/deployment-gke exports`,
    `${expectedServerExports.length} expected @spine-event-engine/server exports`,
    `${expectedStorageExports.length} expected @spine-event-engine/storage exports`,
    `${expectedStorageProviderDocumentedExports.length} documented and ` +
      `${expectedStorageProviderDeclaredExports.length} declared ` +
      "@spine-event-engine/storage/provider exports",
    `${expectedTransportExports.length} expected @spine-event-engine/transport exports`,
    `${expectedTestingExports.length} expected @spine-event-engine/testing exports.`,
  ].join(", "),
);

function collectNamedExports(indexPath) {
  const source = createSourceFile(
    indexPath,
    readFileSync(indexPath, "utf8"),
    ScriptTarget.Latest,
    true,
  );
  const names = new Set();

  for (const statement of source.statements) {
    if (statement.kind === SyntaxKind.ExportDeclaration) {
      const exportClause = statement.exportClause;

      if (exportClause === undefined || exportClause.kind !== SyntaxKind.NamedExports) {
        continue;
      }

      for (const element of exportClause.elements) {
        names.add(element.name.text);
      }
      continue;
    }

    if (hasExportModifier(statement) && statement.name?.kind === SyntaxKind.Identifier) {
      names.add(statement.name.text);
      continue;
    }

    if (hasExportModifier(statement) && statement.kind === SyntaxKind.VariableStatement) {
      for (const declaration of statement.declarationList.declarations) {
        if (declaration.name.kind === SyntaxKind.Identifier) {
          names.add(declaration.name.text);
        }
      }
    }
  }

  return [...names].sort();
}

function collectModuleExports(modulePath) {
  const program = createProgram([modulePath], {
    module: ModuleKind.NodeNext,
    moduleResolution: ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
    target: ScriptTarget.ESNext,
  });
  const source = program.getSourceFile(modulePath);
  const symbol =
    source === undefined ? undefined : program.getTypeChecker().getSymbolAtLocation(source);

  return symbol === undefined
    ? []
    : program
        .getTypeChecker()
        .getExportsOfModule(symbol)
        .map((value) => value.getName())
        .sort();
}

function hasExportModifier(statement) {
  return (
    statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword) ?? false
  );
}
