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

import { create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { StringValueSchema, type Any } from "@bufbuild/protobuf/wkt";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Identifiers, TypeUrl, AnyPacker, SignalEnvelopes } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  CommandContextSchema,
  CommandIdSchema,
  CommandSchema,
  type Event,
  EventContextSchema,
  type EventContext,
  EventIdSchema,
  EventSchema,
  TenantIdSchema,
  type TenantId,
  UserIdSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import {
  EventStore,
  InMemoryStorageBackend,
  InMemoryStorageFactory,
  InMemoryRecordStorage,
  StorageGroup,
  type RecordSpec,
  type RecordStorage,
  type StorageContext,
  StorageFactory,
} from "@spine-event-engine/storage";
import { InboxMessageSchema } from "@spine-event-engine/proto/delivery";
import {
  StoragePreparations,
  type StoragePreparation,
  type EntityRecordStorage,
} from "@spine-event-engine/storage/provider";
import { beforeEach, describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import {
  registerSpineMetadata,
  spineMetadataFor,
  spineMetadataTestAccess,
  type SpineMetadata,
} from "../../src/handler/spine-metadata-inventory.js";

import {
  Aggregate,
  Application,
  type ApplicationBuilder,
  type ApplicationBuildOptions,
  AbstractAssignee,
  AsyncCommandHandler,
  AbstractCommander,
  AbstractEventReactor,
  AbstractEventSubscriber,
  BoundedContext,
  BoundedContextBuilder,
  BoundedContextNameError,
  EventRouting,
  ProcessManager,
  Projection,
  Repository,
  Server,
  SingleProcessServerRuntime,
  UniformAcrossAllShards,
  type CommandEndpoint,
  type CommandDispatcher,
  type EventEndpoint,
  type EventDispatcher,
  type RepositoryView,
  type EntityOptions,
} from "../../src/index.js";
import { boundedContextAccess } from "../../src/context/bounded-context.js";
import {
  SINGLE_TENANT,
  type TenantIndex,
  type TenantIndexSetting,
} from "../../src/context/tenant-index.js";
import { TestTenantIndex, requireTenantDirectory } from "../tenant-index-fixture.js";
import { StandaloneHandlerRuntime } from "../../src/runtime/standalone-handler-runtime.js";
import type { DeliveryStrategy } from "../../src/delivery/delivery-builder.js";
import { Inbox, type InboxMessage } from "../../src/delivery/inbox.js";
import { Delivery as CoreDelivery } from "../../src/delivery/delivery.js";
import { ShardIndex } from "../../src/delivery/shard-index.js";
import { serverEnvironmentAccess } from "../../src/server/server-environment.js";
import {
  ServerEnvironment,
  type ServerEnvironmentSettings,
} from "../../src/server/server-environment.js";
import { EnvironmentType } from "../../src/server/environment.js";
import { IntegrationBroker } from "../../src/integration/integration-broker.js";
import * as metadataSpi from "../../src/spi/handler-registry.js";
import type { GeneratedEntityHandlerGroup } from "../../src/handler/generated-handler-registry.js";
import {
  InMemorySubscriptionRegistry,
  StorageSubscriptionRegistry,
} from "../../src/stand/subscription-registry.js";
import { Stand } from "../../src/stand/stand.js";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import {
  type AssignReviewTask,
  AssignReviewTaskSchema,
  type ScheduleReviewTask,
  ScheduleReviewTaskSchema,
} from "../../test-fixtures/generated/handler-registry/commands_pb.js";
import {
  type ReviewStarted,
  ReviewStartedSchema,
  type ReviewTaskAssigned,
  ReviewTaskAssignedSchema,
} from "../../test-fixtures/generated/handler-registry/events_pb.js";
import {
  type ProcessManagerState,
  ProcessManagerStateSchema,
} from "../../test-fixtures/generated/entity-metadata/visibility_pb.js";
import { tenant } from "../tenant-fixture.js";

beforeEach(() => {
  spineMetadataTestAccess.clear();
  registeredReceiverClasses.clear();
});

interface TestSetup {
  settings: ServerEnvironmentSettings;
  index: TestTenantIndex;
  readonly applications: Application[];
  readonly environments: ServerEnvironment[];
  readonly failedBuilders: ApplicationBuilder[];
  readonly failedEnvironments: ServerEnvironment[];
}

function createTestSetup(): TestSetup {
  const setup: TestSetup = {
    settings: {},
    index: new TestTenantIndex(),
    applications: [],
    environments: [],
    failedBuilders: [],
    failedEnvironments: [],
  };
  onTestFinished(async () => {
    for (const application of setup.applications.reverse()) await application.close();
    for (const builder of setup.failedBuilders.reverse()) await builder.close();
    for (const environment of setup.failedEnvironments.reverse()) await environment.close();
  });
  return setup;
}

function environmentFor(setup: TestSetup): ServerEnvironment {
  const environment = setup.environments.at(-1);
  if (environment === undefined) throw new Error("Expected a built test Application.");
  return environment;
}

function applicationFor(setup: TestSetup): Application {
  const application = setup.applications.at(-1);
  if (application === undefined) throw new Error("Expected a built test Application.");
  return application;
}

async function buildContext(
  builder: BoundedContextBuilder,
  setup: TestSetup,
  index: TenantIndex = setup.index,
  options: ApplicationBuildOptions = {},
): Promise<BoundedContext> {
  const [context] = await buildContexts([builder], setup, index, options);
  if (context === undefined) throw new Error("Expected a built Bounded Context.");
  return context;
}

async function buildContexts(
  builders: readonly BoundedContextBuilder[],
  setup: TestSetup,
  index: TenantIndex = setup.index,
  options: ApplicationBuildOptions = {},
): Promise<readonly BoundedContext[]> {
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use(setup.settings);
    })
    .build();
  setup.environments.push(environment);
  const applicationBuilder = Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(index);
  for (const builder of builders) applicationBuilder.add(builder);
  let application: Application;
  try {
    application = await applicationBuilder.build(options);
  } catch (error) {
    setup.failedBuilders.push(applicationBuilder);
    setup.failedEnvironments.push(environment);
    throw error;
  }
  setup.applications.push(application);
  return application.contexts();
}

function aggregateLeaves(error: unknown): unknown[] {
  if (error instanceof AggregateError)
    return error.errors.flatMap((cause: unknown) => aggregateLeaves(cause));
  return [error];
}

function configureStorage(setup: TestSetup, storageFactory: StorageFactory): Promise<void> {
  setup.settings = { storageFactory };
  setup.index = new TestTenantIndex();
  return Promise.resolve();
}

function preparationProbe(factory: StorageFactory) {
  const provider = StoragePreparations.for(factory);
  const originalPrepareEntity = provider.prepareEntity.bind(provider);
  const originalPrepareRecord = provider.prepareRecord.bind(provider);
  const delegate: StoragePreparation = {
    supportsRecordIndexes: provider.supportsRecordIndexes === true,
    prepareEntity: originalPrepareEntity,
    prepareRecord: originalPrepareRecord,
    prepareAgentHistory: provider.prepareAgentHistory.bind(provider),
    prepareAgentCommit: provider.prepareAgentCommit.bind(provider),
  };
  const prepareEntity = vi.spyOn(delegate, "prepareEntity");
  const prepareRecord = vi.spyOn(delegate, "prepareRecord");
  StoragePreparations.register(factory, delegate);
  return { prepareEntity, prepareRecord, originalPrepareEntity, originalPrepareRecord };
}

function configureDelivery(
  setup: TestSetup,
  storageFactory: StorageFactory,
  strategy: DeliveryStrategy,
): Promise<void> {
  setup.settings = { storageFactory, deliveryStrategy: strategy };
  setup.index = new TestTenantIndex();
  return Promise.resolve();
}

interface InternalSystemPairing {
  readonly domain: {
    readonly name: { readonly value: string };
    readonly tenantMode: "single-tenant" | "multitenant";
  };
  readonly system: {
    readonly name: { readonly value: string };
    readonly multitenant: boolean;
    readonly storesEvents: boolean;
  };
}

interface InternalDeliveryEndpoint {
  readonly label: "HANDLE_COMMAND" | "UPDATE_SUBSCRIBER" | "REACT_UPON_EVENT";
  readonly targetTypeUrl: string;
  readonly shard: { readonly index: number; readonly ofTotal: number };
}

interface InternalDeliveryDescriptor {
  endpoints(): readonly InternalDeliveryEndpoint[];
  deliver(message: InboxMessage, tenantId?: string): Promise<void>;
}

type ProjectState = Message<"ProjectState"> & {
  id: string;
  name: string;
  archived: boolean;
};

const { NativeSubscribedProjectStateSchema, ProjectOverviewStateSchema, ProjectStateSchema } =
  await import("../../test-fixtures/generated/entity-metadata/project_states_pb.js");

type NativeSubscribedProjectState =
  import("../../test-fixtures/generated/entity-metadata/project_states_pb.js").NativeSubscribedProjectState;

class TaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {}
class DuplicateTaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {}
class DeliveryTaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  assignTask(command: AssignReviewTask): ReviewStarted {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, { id: command.id, name: command.name, archived: false }),
      ),
    );
    return create(ReviewStartedSchema, { id: command.id });
  }
}
class GeneratedTaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  assignProjection(command: AssignReviewTask): ReviewTaskAssigned {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: command.name,
          archived: false,
        }),
      ),
    );

    return create(ReviewTaskAssignedSchema, { id: command.id, name: command.name });
  }
}

class GeneratedSubscribedTaskAggregate extends Aggregate<
  string,
  typeof NativeSubscribedProjectStateSchema
> {
  assignProjection(command: AssignReviewTask): ReviewTaskAssigned {
    this.update((draft) =>
      Object.assign(
        draft,
        create(NativeSubscribedProjectStateSchema, {
          id: command.id,
          name: command.name,
          archived: false,
        }),
      ),
    );
    return create(ReviewTaskAssignedSchema, { id: command.id, name: command.name });
  }
}
class TaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  onProjection(event: ProcessManagerState): void {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: event.queue,
          priority: 1,
        }),
      ),
    );
  }

  onSubscribedProject(state: NativeSubscribedProjectState): void {
    this.update((draft) => {
      draft.id = state.id;
      draft.name = state.name;
      draft.priority = 1;
    });
  }
}
class TaskProcessManager extends ProcessManager<string, typeof ProcessManagerStateSchema> {}
class StandaloneAssignee extends AbstractAssignee {
  assign(): ReviewTaskAssigned {
    return create(ReviewTaskAssignedSchema, { id: "event-1", name: "assigned" });
  }
}
class OtherStandaloneAssignee extends AbstractAssignee {
  assign(): ReviewTaskAssigned {
    return create(ReviewTaskAssignedSchema, { id: "event-2", name: "other" });
  }
}
class DeferredStandaloneAssignee extends AsyncCommandHandler {
  readonly calls: string[] = [];
  readonly firstStarted = Promise.withResolvers<undefined>();
  readonly followUpStarted = Promise.withResolvers<undefined>();
  readonly pending = new Map<string, () => void>();

  assign(command: AssignReviewTask): Promise<ReviewTaskAssigned> {
    this.calls.push(command.id);
    if (command.id === "first") this.firstStarted.resolve(undefined);
    if (command.id === "followup") this.followUpStarted.resolve(undefined);
    return new Promise((resolve) => {
      this.pending.set(command.id, () => {
        resolve(
          create(ReviewTaskAssignedSchema, {
            id: command.id,
            name: command.name,
          }),
        );
      });
    });
  }
}
class FollowUpStandaloneCommander extends AbstractCommander {
  react(event: ReviewTaskAssigned): AssignReviewTask | undefined {
    return event.id === "first"
      ? create(AssignReviewTaskSchema, { id: "followup", name: "Second" })
      : undefined;
  }
}
class EntityOutcomeCommander extends AbstractCommander {
  react(event: ReviewStarted): AssignReviewTask | undefined {
    return event.id === "first"
      ? create(AssignReviewTaskSchema, { id: "followup", name: "From Entity" })
      : undefined;
  }
}
class StandaloneCommander extends AbstractCommander {
  substitute(command: ScheduleReviewTask): AssignReviewTask {
    return create(AssignReviewTaskSchema, { id: command.id, name: command.name });
  }
}
class DependencyInjectedStandaloneCommander extends AbstractCommander {
  constructor(readonly dependency: string) {
    super();
  }

  substitute(command: ScheduleReviewTask): AssignReviewTask {
    return create(AssignReviewTaskSchema, {
      id: command.id,
      name: `${command.name} ${this.dependency}`,
    });
  }
}
class CollidingStandaloneCommander extends AbstractCommander {
  substitute(command: AssignReviewTask): AssignReviewTask {
    return create(AssignReviewTaskSchema, { id: command.id, name: command.name });
  }
}
class SiblingStandaloneCommander extends AbstractCommander {
  substitute(): readonly AssignReviewTask[] {
    return [
      create(AssignReviewTaskSchema, { id: "failing-produced-command", name: "Failing" }),
      create(AssignReviewTaskSchema, { id: "later-produced-command", name: "Later" }),
    ];
  }
}
class StandaloneReactor extends AbstractEventReactor {
  calls = 0;
  react(_event: ReviewTaskAssigned, _context: EventContext): void {
    void _event;
    void _context;
    this.calls += 1;
  }
}
class StandaloneSubscriber extends AbstractEventSubscriber {
  calls = 0;
  subscribe(_event: ReviewTaskAssigned, _context: EventContext): void {
    void _event;
    void _context;
    this.calls += 1;
  }
}
class ProducingStandaloneReactor extends AbstractEventReactor {
  react(): ReviewStarted {
    return create(ReviewStartedSchema, { id: "produced-event" });
  }
}
class StateOutputSubscriber extends AbstractEventSubscriber {
  subscribe(_state: ProjectState): ReviewTaskAssigned {
    void _state;
    return create(ReviewTaskAssignedSchema, { id: "illegal", name: "illegal output" });
  }
}
class GeneratedTaskProcessManager extends ProcessManager<string, typeof ProcessManagerStateSchema> {
  assignTask(command: AssignReviewTask): ReviewTaskAssigned {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProcessManagerStateSchema, {
          id: command.id,
          queue: `${command.name} assigned`,
        }),
      ),
    );

    return create(ReviewTaskAssignedSchema, {
      id: command.id,
      name: `${command.name} event`,
    });
  }
}
class ConfiguredTaskAssignment extends GeneratedTaskProcessManager {
  constructor(
    options: EntityOptions<string, typeof ProcessManagerStateSchema>,
    readonly service: string,
  ) {
    super(options);
  }

  override assignTask(command: AssignReviewTask): ReviewTaskAssigned {
    const event = super.assignTask(command);
    this.update((draft) => {
      draft.queue += this.service;
    });
    return event;
  }
}

class DeliveryTaskProcessManager extends ProcessManager<string, typeof ProcessManagerStateSchema> {
  assignTask(command: ScheduleReviewTask): ReviewStarted {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProcessManagerStateSchema, {
          id: command.id,
          queue: `${command.name} command delivered`,
        }),
      ),
    );
    return create(ReviewStartedSchema, { id: command.id });
  }

  reactToProjection(event: ReviewTaskAssigned): ReviewStarted {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProcessManagerStateSchema, {
          id: event.id,
          queue: `${event.name} event delivered`,
        }),
      ),
    );
    return create(ReviewStartedSchema, { id: event.id });
  }
}

const inboxReadFailure = new Error("Inbox read unavailable before dispatch");

class FailingInboxReadStorageFactory extends InMemoryStorageFactory {
  #failInboxQueries = false;

  failInboxQueries(): void {
    this.#failInboxQueries = true;
  }

  allowInboxQueries(): void {
    this.#failInboxQueries = false;
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    if (recordSpec.sourceType.typeName !== InboxMessageSchema.typeName) return storage;
    const queryEntries = storage.queryEntries.bind(storage);
    vi.spyOn(storage, "queryEntries").mockImplementation((query) => {
      if (this.#failInboxQueries) {
        return Promise.reject(inboxReadFailure);
      }
      return queryEntries(query);
    });
    return storage;
  }
}

class FreshRecoveryProcessManager extends ProcessManager<string, typeof ProcessManagerStateSchema> {
  assignTask(command: AssignReviewTask): ReviewTaskAssigned {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProcessManagerStateSchema, {
          id: command.id,
          queue: `${command.name} recovered`,
        }),
      ),
    );
    return create(ReviewTaskAssignedSchema, {
      id: command.id,
      name: command.name,
    });
  }
}

function internalSystemPairing(context: BoundedContext): InternalSystemPairing {
  return (
    boundedContextAccess as unknown as {
      systemPairing(context: BoundedContext): InternalSystemPairing;
    }
  ).systemPairing(context);
}

function internalTenantIndex(context: BoundedContext): TenantIndexSetting {
  return boundedContextAccess.tenantIndex(context);
}

function internalDeliveryDescriptor(context: BoundedContext): InternalDeliveryDescriptor {
  return (
    boundedContextAccess as unknown as {
      delivery(context: BoundedContext): InternalDeliveryDescriptor;
    }
  ).delivery(context);
}

describe("BoundedContext assembly", () => {
  it("requires creation options for generated classes with required constructor services", () => {
    const assertGeneratedCreationTypes = () => {
      // @ts-expect-error the generated repository cannot construct the required service alone.
      BoundedContext.singleTenant("Tasks").add(ConfiguredTaskAssignment);
      BoundedContext.singleTenant("Tasks").add(ConfiguredTaskAssignment, {
        onCreate: (options) => new ConfiguredTaskAssignment(options, "ready"),
      });
      BoundedContext.singleTenant("Tasks").add(ConfiguredTaskAssignment, {
        onCreate: () =>
          // @ts-expect-error generated onCreate must return the registered class.
          new GeneratedTaskProcessManager(
            {} as EntityOptions<string, typeof ProcessManagerStateSchema>,
          ),
      });
    };
    expectTypeOf(assertGeneratedCreationTypes).not.toBeAny();
  });

  it("uses generated onCreate for a Process Manager constructor service", async () => {
    const setup = createTestSetup();
    registerGeneratedMetadata([
      {
        entityType: ConfiguredTaskAssignment,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const seen: number[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(ConfiguredTaskAssignment, {
          onCreate(options) {
            seen.push(options.version?.number ?? -1);
            return new ConfiguredTaskAssignment(options, " via client");
          },
        }),
      setup,
    );

    try {
      await context
        .commandBus()
        .post(createAggregateCommand("generated-service-1", "generated-service"));
      await context
        .commandBus()
        .post(createAggregateCommand("generated-service-2", "generated-service"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(seen).toEqual([0, 1]);
      await expect(
        context
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: ["generated-service"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ queue: "Task Ready assigned via client" });
    } finally {
      await context.close();
    }
  });
  it("installs the environment logger before a completed build is exposed", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.singleTenant("Logger"), setup);
    try {
      expect(boundedContextAccess.loggerFor(context)).toBeDefined();
    } finally {
      await context.close();
    }
  });

  it("rejects empty or blank context names", () => {
    expect(() => BoundedContext.singleTenant("\t\n")).toThrow(BoundedContextNameError);
    expect(() => BoundedContext.multiTenant("")).toThrow(BoundedContextNameError);
    expect(() => BoundedContext.singleTenant("__spine/Tasks/tenants")).toThrow(
      BoundedContextNameError,
    );
  });

  it("builds single-tenant and multitenant contexts with names and tenant mode", async () => {
    const setup = createTestSetup();
    const singleTenant = await buildContext(BoundedContext.singleTenant("Tasks"), setup);
    const multitenant = await buildContext(BoundedContext.multiTenant("Customers"), setup);

    expect(singleTenant.name.value).toBe("Tasks");
    expect(singleTenant.tenantMode).toBe("single-tenant");
    expect(singleTenant.isMultitenant).toBe(false);
    expect(singleTenant.spec.multitenant).toBe(false);

    expect(multitenant.name.value).toBe("Customers");
    expect(multitenant.tenantMode).toBe("multitenant");
    expect(multitenant.isMultitenant).toBe(true);
    expect(multitenant.spec.multitenant).toBe(true);
  });

  it("derives internal system pairing metadata for built domain contexts", async () => {
    const setup = createTestSetup();
    const singleTenant = await buildContext(BoundedContext.singleTenant("Tasks"), setup);
    const multitenant = await buildContext(BoundedContext.multiTenant("Customers"), setup);

    const singlePairing = internalSystemPairing(singleTenant);
    const multitenantPairing = internalSystemPairing(multitenant);

    expect(singlePairing.domain.name.value).toBe("Tasks");
    expect(singlePairing.domain.tenantMode).toBe("single-tenant");
    expect(singlePairing.system.name.value).toBe("Tasks_System");
    expect(singlePairing.system.multitenant).toBe(false);
    expect(singlePairing.system.storesEvents).toBe(false);

    expect(multitenantPairing.domain.name.value).toBe("Customers");
    expect(multitenantPairing.domain.tenantMode).toBe("multitenant");
    expect(multitenantPairing.system.name.value).toBe("Customers_System");
    expect(multitenantPairing.system.multitenant).toBe(true);
    expect(multitenantPairing.system.storesEvents).toBe(false);
  });

  it("persists only paired system events when explicitly enabled", async () => {
    const setup = createTestSetup();
    const context = await buildContext(
      BoundedContext.singleTenant("AuditedTasks").persistSystemEvents(),
      setup,
    );

    expect(internalSystemPairing(context).system.storesEvents).toBe(true);
  });

  it("defers event record storage until an event operation selects its tenant", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.singleTenant("AcquisitionOrder").persistSystemEvents(),
      setup,
    );

    expect(storageFactory.creations.map((creation) => creation.context.name)).not.toContain(
      "AcquisitionOrder_System",
    );
    await context.close();
  });

  it("does not register a synthetic tenant for a single-tenant context", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.singleTenant("Tasks"), setup);

    expect(context.tenantMode).toBe("single-tenant");
    expect(context.tenantIndex).toBe(SINGLE_TENANT);
    expect(internalTenantIndex(context)).toBe(SINGLE_TENANT);
  });

  it("keeps the shared index usable after context close", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.multiTenant("Tasks"), setup);
    const tenantIndex = setup.applications.at(-1)?.tenantIndex();
    if (tenantIndex === undefined) throw new Error("Expected configured test index.");

    await context.close();

    await tenantIndex.keep(tenant("after-close"));
    await expect(tenantIndex.contains(tenant("after-close"))).resolves.toBe(true);
  });

  it("stores multitenant index entries through the configured storage factory", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const selectedIndex = new TestTenantIndex();
    const first = await buildContext(BoundedContext.multiTenant("Customers"), setup, selectedIndex);
    const firstIndex = requireTenantDirectory(internalTenantIndex(first));

    expect(firstIndex).toBe(selectedIndex);

    await firstIndex.keep(tenant("tenant-b"));
    await firstIndex.keep(tenant("tenant-a"));
    await firstIndex.keep(tenant("tenant-a"));

    await expect(firstIndex.all()).resolves.toEqual([tenant("tenant-a"), tenant("tenant-b")]);

    const recovered = await buildContext(
      BoundedContext.multiTenant("Customers"),
      setup,
      selectedIndex,
    );
    const recoveredIndex = requireTenantDirectory(internalTenantIndex(recovered));

    await expect(recoveredIndex.all()).resolves.toEqual([tenant("tenant-a"), tenant("tenant-b")]);
  });

  it("uses the environment delivery and tenant index across sibling contexts", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const selectedIndex = new TestTenantIndex();
    const [single, multitenant] = await buildContexts(
      [BoundedContext.singleTenant("Tasks"), BoundedContext.multiTenant("Customers")],
      setup,
      selectedIndex,
    );
    if (single === undefined || multitenant === undefined)
      throw new Error("Expected both Bounded Contexts.");

    await requireTenantDirectory(internalTenantIndex(multitenant)).keep(tenant("tenant-b"));
    await requireTenantDirectory(internalTenantIndex(multitenant)).keep(tenant("tenant-a"));

    expect(environmentFor(setup).storageFactory).toBe(storageFactory);
    expect(single.tenantIndex).toBe(SINGLE_TENANT);
    await expect(requireTenantDirectory(multitenant.tenantIndex).all()).resolves.toEqual([
      tenant("tenant-a"),
      tenant("tenant-b"),
    ]);
  });

  it("describes configured supported delivery endpoints and their shards", async () => {
    const setup = createTestSetup();
    registerGeneratedMetadata([
      {
        entityType: GeneratedTaskProcessManager,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      {
        entityType: TaskProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onProjection",
            input: { schema: ProcessManagerStateSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedTaskProcessManager)
        .add(TaskProjection),
      setup,
    );

    expect(internalDeliveryDescriptor(context).endpoints()).toEqual([
      {
        label: "HANDLE_COMMAND",
        targetTypeUrl: TypeUrl.from(ProcessManagerStateSchema),
        shard: { index: 0, ofTotal: 1 },
      },
      {
        label: "UPDATE_SUBSCRIBER",
        targetTypeUrl: TypeUrl.from(ProjectOverviewStateSchema),
        shard: { index: 0, ofTotal: 1 },
      },
    ]);

    await context.commandBus().post(createAggregateCommand("command-ready"));

    await context.commandBus().post(createAggregateCommand("command-attached", "task-attached"));
    await waitForCondition(
      async () =>
        (await context
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: ["task-attached"] })
          .then((rows) => rows[0]?.state)) !== undefined,
      "shared environment delivery",
    );
  });

  it("passes custom routing when adding an Entity class with generated handlers", async () => {
    const setup = createTestSetup();
    registerGeneratedMetadata([
      {
        entityType: TaskProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onProjection",
            input: { schema: ProcessManagerStateSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const eventRouting = EventRouting.create<string>().route(ReviewTaskAssignedSchema, () => [
      "custom-target",
    ]);
    await expect(
      buildContext(
        BoundedContext.singleTenant("CustomRouting")

          .add(TaskProjection, { eventRouting }),
        setup,
      ),
    ).rejects.toThrow(
      'unregistered exact route for "spine.server.testing.handlerregistry.ReviewTaskAssigned"',
    );
  });

  it("rejects generated options for an explicitly assembled repository", () => {
    const builder = BoundedContext.singleTenant("ExplicitRepository");
    const invalidAdd = builder as unknown as {
      add(entry: unknown, options: object): unknown;
    };
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });

    expect(() => invalidAdd.add(repository, {})).toThrow(
      "Explicit Repository instances do not accept generated options.",
    );
  });

  it("matches standalone generated metadata by exact registered constructor", async () => {
    const setup = createTestSetup();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
    ]);

    await expect(
      buildContext(
        BoundedContext.singleTenant("StandaloneExact")

          .addAssignee(new OtherStandaloneAssignee()),
        setup,
      ),
    ).rejects.toThrow("Generated metadata for OtherStandaloneAssignee is missing");
  });

  it("rejects duplicate standalone instances during generated assembly", async () => {
    const setup = createTestSetup();
    const instance = new StandaloneAssignee();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
    ]);

    await expect(
      buildContext(
        BoundedContext.singleTenant("StandaloneDuplicate")

          .addAssignee(instance)
          .addAssignee(instance),
        setup,
      ),
    ).rejects.toThrow("Standalone command receptors conflict");
  });

  it("installs assignee and commander through their public registration paths", async () => {
    const setup = createTestSetup();
    const assignee = new StandaloneAssignee();
    const commander = new StandaloneCommander();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
      standaloneReceiver(
        StandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StandalonePaths")

        .addAssignee(assignee)
        .addCommandDispatcher(commander),
      setup,
    );

    try {
      await context.commandBus().post(createAggregateCommand("standalone-assignee"));
      await context.commandBus().post(createScheduleReviewTask("standalone-commander"));
    } finally {
      await context.close();
    }
  });

  it("rejects an assignee and commander generated for the same Command before intake", async () => {
    const setup = createTestSetup();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
      standaloneReceiver(
        CollidingStandaloneCommander,
        "command-substitution",
        "substitute",
        AssignReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
    ]);

    await expect(
      buildContext(
        BoundedContext.singleTenant("StandaloneMixedReceptor")

          .addAssignee(new StandaloneAssignee())
          .addCommandDispatcher(new CollidingStandaloneCommander()),
        setup,
      ),
    ).rejects.toThrow("Standalone command receptors conflict");
  });

  it("installs reactor and subscriber through the public Event dispatcher path", async () => {
    const setup = createTestSetup();
    const reactor = new StandaloneReactor();
    const subscriber = new StandaloneSubscriber();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneReactor,
        "event-reaction",
        "react",
        ReviewTaskAssignedSchema,
        [],
      ),
      standaloneReceiver(
        StandaloneSubscriber,
        "event-subscription",
        "subscribe",
        ReviewTaskAssignedSchema,
        [],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StandaloneEvents")

        .addEventDispatcher(reactor)
        .addEventDispatcher(subscriber),
      setup,
    );
    try {
      await context.eventBus().post(createReviewTaskAssigned("standalone-event"));
      expect(reactor.calls).toBe(1);
      expect(subscriber.calls).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("delivers standalone-produced Commands and Events through this context buses", async () => {
    const setup = createTestSetup();
    const commands: string[] = [];
    const events: string[] = [];
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
      standaloneReceiver(
        ProducingStandaloneReactor,
        "event-reaction",
        "react",
        ReviewTaskAssignedSchema,
        [ReviewStartedSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StandaloneProducedSignals")

        .addCommandDispatcher(new StandaloneCommander())
        .addCommandDispatcher(
          createCommandDispatcher([AssignReviewTaskSchema], (command) => {
            commands.push(command.id?.uuid ?? "missing");
          }),
        )
        .addEventDispatcher(new ProducingStandaloneReactor())
        .addEventDispatcher(
          createEventDispatcher([ReviewStartedSchema], (event) => {
            events.push(event.id?.value ?? "missing");
          }),
        ),
      setup,
    );

    try {
      await context.commandBus().post(createScheduleReviewTask("standalone-command"));
      await context.eventBus().post(createReviewTaskAssigned("standalone-event"));
    } finally {
      await context.close();
    }

    expect(commands).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it("matches a dependency-injected standalone commander by its registered constructor", async () => {
    const setup = createTestSetup();
    const names: string[] = [];
    const commander = new DependencyInjectedStandaloneCommander("dependency");
    registerStandaloneMetadata([
      standaloneReceiver(
        DependencyInjectedStandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("DependencyInjectedStandalone")

        .addCommandDispatcher(commander)
        .addCommandDispatcher(
          createCommandDispatcher([AssignReviewTaskSchema], (command) => {
            if (command.message === undefined)
              throw new Error("Expected a produced AssignReviewTask payload.");
            const message = AnyPacker.tryUnpack(command.message, AssignReviewTaskSchema);
            if (message === undefined) throw new Error("Expected a produced AssignReviewTask.");
            names.push(message.name);
          }),
        ),
      setup,
    );

    try {
      await context.commandBus().post(createScheduleReviewTask("standalone-command"));
    } finally {
      await context.close();
    }

    expect(names).toEqual(["Task Ready dependency"]);
  });

  it("drains a produced Command when close starts before its bus dispatch", async () => {
    const setup = createTestSetup();
    const commands: string[] = [];
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StandaloneCloseDrain")

        .addCommandDispatcher(new StandaloneCommander())
        .addCommandDispatcher(
          createCommandDispatcher([AssignReviewTaskSchema], (command) => {
            commands.push(command.id?.uuid ?? "missing");
          }),
        ),
      setup,
    );

    let closing: Promise<void> | undefined;
    const observer = boundedContextAccess.observeProducedSignals(context, {
      onCommand: () => {
        closing ??= context.close();
      },
    });
    try {
      await context.commandBus().post(createScheduleReviewTask("closing-command"));
      await closing;
    } finally {
      observer.close();
      await context.close();
    }

    expect(commands).toHaveLength(1);
  });

  it("drains an async Command through an Event recipient and another async Command", async () => {
    const setup = createTestSetup();
    const assignee = new DeferredStandaloneAssignee();
    registerStandaloneMetadata([
      standaloneReceiver(
        DeferredStandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
      standaloneReceiver(
        FollowUpStandaloneCommander,
        "command-reaction",
        "react",
        ReviewTaskAssignedSchema,
        [AssignReviewTaskSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("AsyncCloseChain")
        .addAssignee(assignee)
        .addCommandDispatcher(new FollowUpStandaloneCommander()),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("async-first", "first"));
      await assignee.firstStarted.promise;
      let closed = false;
      const close = context.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      assignee.pending.get("first")?.();
      await assignee.followUpStarted.promise;
      expect(closed).toBe(false);
      assignee.pending.get("followup")?.();
      await close;
      expect(assignee.calls).toEqual(["first", "followup"]);
    } finally {
      for (const release of assignee.pending.values()) release();
      await context.close();
    }
  });

  it.each(["context", "application", "server"] as const)(
    "drains an async Event through a Process Manager and a second async Command on %s close",
    async (closeThrough) => {
      const setup = createTestSetup();
      const assignee = new DeferredStandaloneAssignee();
      createGeneratedRegistryFixture([deliveryProcessManagerRegistry(DeliveryTaskProcessManager)]);
      registerStandaloneMetadata([
        standaloneReceiver(
          DeferredStandaloneAssignee,
          "command-assignment",
          "assign",
          AssignReviewTaskSchema,
          [ReviewTaskAssignedSchema],
        ),
        standaloneReceiver(
          EntityOutcomeCommander,
          "command-reaction",
          "react",
          ReviewStartedSchema,
          [AssignReviewTaskSchema],
        ),
      ]);
      const context = await buildContext(
        BoundedContext.singleTenant("AsyncEntityCloseChain")
          .addAssignee(assignee)
          .add(DeliveryTaskProcessManager, {
            eventRouting: EventRouting.create<string>().route(ReviewTaskAssignedSchema, (event) => [
              event.id,
            ]),
          })
          .addCommandDispatcher(new EntityOutcomeCommander()),
        setup,
      );
      const server =
        closeThrough === "server"
          ? await Server.atPort(0).setApplication(applicationFor(setup)).start()
          : undefined;
      try {
        await context.commandBus().post(createAggregateCommand("async-entity-first", "first"));
        await assignee.firstStarted.promise;
        let closed = false;
        const close = (async () => {
          if (server !== undefined) await server.close();
          if (closeThrough === "context") await context.close();
          else await applicationFor(setup).close();
        })().then(() => {
          closed = true;
        });
        assignee.pending.get("first")?.();
        await assignee.followUpStarted.promise;
        expect(closed).toBe(false);
        assignee.pending.get("followup")?.();
        await close;
        expect(assignee.calls).toEqual(["first", "followup"]);
      } finally {
        for (const release of assignee.pending.values()) release();
        await server?.close();
        await context.close();
      }
    },
  );

  it("drains an ordinary Entity Command handed off before close", async () => {
    const setup = createTestSetup();
    const backend = new InMemoryStorageBackend();
    await configureStorage(setup, new InMemoryStorageFactory(backend));
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
      {
        receiverKind: "entity",
        receiverType: DeliveryTaskAggregate,
        ...aggregateDeliveryRegistry(DeliveryTaskAggregate),
      },
    ]);
    const build = () =>
      buildContext(
        BoundedContext.singleTenant("OrdinaryHandoffClose")

          .addCommandDispatcher(new StandaloneCommander())
          .add(DeliveryTaskAggregate),
        setup,
      );
    const first = await build();
    const durable = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const receiveStarted = Promise.withResolvers<undefined>();
    const releaseReceive = Promise.withResolvers<undefined>();
    const receive = Inbox.prototype.receive.bind(durable.inbox);
    const delayedReceive = vi
      .spyOn(Inbox.prototype, "receive")
      .mockImplementation(async (input) => {
        receiveStarted.resolve(undefined);
        await releaseReceive.promise;
        return receive(input);
      });
    let closing: Promise<void> | undefined;
    const observer = boundedContextAccess.observeProducedSignals(first, {
      onCommand: () => {
        closing ??= first.close();
      },
    });
    try {
      const posted = first.commandBus().post(createScheduleReviewTask("pending", "pending-task"));
      await receiveStarted.promise;
      expect(closing).toBeDefined();
      releaseReceive.resolve(undefined);
      await posted;
      await closing;
      const reopened = await build();
      try {
        expect(
          (
            await reopened
              .stand()
              .queryVersioned(ProjectStateSchema, { ids: ["pending-task"] })
              .then((rows) => rows[0]?.state)
          )?.name,
        ).toBe("Task Ready");
      } finally {
        await reopened.close();
      }
    } finally {
      releaseReceive.resolve(undefined);
      delayedReceive.mockRestore();
      observer.close();
      await first.close();
    }
  });

  it("contains one standalone-produced Command failure without suppressing its later sibling", async () => {
    const setup = createTestSetup();
    const delivered: string[] = [];
    const unhandled: unknown[] = [];
    registerStandaloneMetadata([
      standaloneReceiver(
        SiblingStandaloneCommander,
        "command-substitution",
        "substitute",
        ScheduleReviewTaskSchema,
        [AssignReviewTaskSchema],
      ),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StandaloneSiblingFailure")

        .addCommandDispatcher(new SiblingStandaloneCommander())
        .addCommandDispatcher(
          createCommandDispatcher([AssignReviewTaskSchema], (command) => {
            const message =
              command.message === undefined
                ? undefined
                : AnyPacker.tryUnpack(command.message, AssignReviewTaskSchema);
            if (message?.id === "failing-produced-command")
              throw new Error("expected produced failure");
            delivered.push(message?.id ?? "missing");
          }),
        ),
      setup,
    );
    const observeUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", observeUnhandled);
    try {
      await context.commandBus().post(createScheduleReviewTask("sibling-source"));
      await context.close();
      await Promise.resolve();
    } finally {
      process.off("unhandledRejection", observeUnhandled);
      await context.close();
    }

    expect(delivered).toEqual(["later-produced-command"]);
    expect(unhandled).toEqual([]);
  });

  it("rejects signals returned by a standalone state subscriber", async () => {
    const runtime = new StandaloneHandlerRuntime([
      {
        group: standaloneReceiver(
          StateOutputSubscriber,
          "state-subscription",
          "subscribe",
          ProjectStateSchema,
          [],
        ) as never,
        instance: new StateOutputSubscriber(),
        publisher: {} as never,
      },
    ]);
    const dispatcher = runtime.stateDispatcher();
    if (dispatcher === undefined) throw new Error("Expected a state dispatcher.");

    await expect(
      dispatcher.dispatch(
        createEntityStateChangedEvent(
          ProjectStateSchema,
          create(ProjectStateSchema, {
            id: "state-output",
            name: "State",
            archived: false,
          }),
        ),
      ),
    ).rejects.toThrow('Standalone subscriber "subscribe" must not return signals.');
  });

  it("rejects a raw command dispatcher that collides with generated standalone metadata", async () => {
    const setup = createTestSetup();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
    ]);
    await expect(
      buildContext(
        BoundedContext.singleTenant("StandaloneCollision")

          .addAssignee(new StandaloneAssignee())
          .addCommandDispatcher({
            messageSchemas: () => [AssignReviewTaskSchema],
            dispatch: () => Promise.resolve(),
          }),
        setup,
      ),
    ).rejects.toThrow();
  });

  it("enumerates every configured entity inbox shard from the context delivery strategy", async () => {
    const setup = createTestSetup();
    const strategy = UniformAcrossAllShards.forNumber(3);
    await configureDelivery(setup, new InMemoryStorageFactory(), strategy);
    registerGeneratedMetadata([
      {
        entityType: GeneratedTaskProcessManager,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedTaskProcessManager),
      setup,
    );

    expect(internalDeliveryDescriptor(context).endpoints()).toEqual([
      ...[0, 1, 2].map((index) => ({
        label: "HANDLE_COMMAND" as const,
        targetTypeUrl: TypeUrl.from(ProcessManagerStateSchema),
        shard: { index, ofTotal: 3 },
      })),
    ]);
  });

  it("protects durable target bytes from a custom delivery strategy", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    const strategy: DeliveryStrategy = {
      shardCount: 1,
      shardFor: (targetId) => {
        targetId.value.fill(0);
        return ShardIndex.single();
      },
    };
    await configureDelivery(setup, storageFactory, strategy);
    registerGeneratedMetadata([
      {
        entityType: GeneratedTaskProcessManager,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("StrategyClone")

        .add(GeneratedTaskProcessManager),
      setup,
    );

    try {
      await context.commandBus().post(createAggregateCommand("strategy-clone", "original-id"));
      const rows = await serverEnvironmentAccess
        .coreDelivery(environmentFor(setup))
        .inbox.read(ShardIndex.single());

      expect(rows.map((row) => Identifiers.unpack("string", row.inboxId.targetId))).toContain(
        "original-id",
      );
    } finally {
      await context.close();
    }
  });

  it("delivers nonzero-shard Aggregate and Process Manager descriptor rows", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    const strategy = UniformAcrossAllShards.forNumber(3);
    await configureDelivery(setup, storageFactory, strategy);
    createGeneratedRegistryFixture([
      aggregateDeliveryRegistry(DeliveryTaskAggregate),
      deliveryProcessManagerRegistry(DeliveryTaskProcessManager),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("DescriptorDelivery")

        .add(DeliveryTaskAggregate)
        .add(DeliveryTaskProcessManager),
      setup,
    );
    try {
      const descriptor = internalDeliveryDescriptor(context);
      const aggregateType = TypeUrl.from(ProjectStateSchema);
      const processManagerType = TypeUrl.from(ProcessManagerStateSchema);
      const aggregateId = targetForShard(strategy, aggregateType, 1, "aggregate");
      const commandId = targetForShard(strategy, processManagerType, 2, "pm-command");
      const eventId = targetForShard(strategy, processManagerType, 1, "pm-event");
      const aggregateCommand = createAggregateCommand("aggregate-row", aggregateId);
      const processManagerCommand = createScheduleReviewTask("pm-command-row", commandId);
      const processManagerEvent = createReviewTaskAssigned("pm-event-row", eventId);

      const aggregateRow = await persistDescriptorRow({
        environment: environmentFor(setup),
        descriptor,
        storageFactory,
        targetTypeUrl: aggregateType,
        targetId: aggregateId,
        signalId: "aggregate-row",
        label: "HANDLE_COMMAND",
        signal: AnyPacker.pack(CommandSchema, aggregateCommand),
        shard: strategy.shardFor(Identifiers.pack("string", aggregateId), aggregateType),
      });
      const processManagerCommandRow = await persistDescriptorRow({
        environment: environmentFor(setup),
        descriptor,
        storageFactory,
        targetTypeUrl: processManagerType,
        targetId: commandId,
        signalId: "pm-command-row",
        label: "HANDLE_COMMAND",
        signal: AnyPacker.pack(CommandSchema, processManagerCommand),
        shard: strategy.shardFor(Identifiers.pack("string", commandId), processManagerType),
      });
      const processManagerEventRow = await persistDescriptorRow({
        environment: environmentFor(setup),
        descriptor,
        storageFactory,
        targetTypeUrl: processManagerType,
        targetId: eventId,
        signalId: "pm-event-row",
        label: "REACT_UPON_EVENT",
        signal: AnyPacker.pack(EventSchema, processManagerEvent),
        shard: strategy.shardFor(Identifiers.pack("string", eventId), processManagerType),
      });

      await descriptor.deliver(aggregateRow);
      await descriptor.deliver(processManagerCommandRow);
      await descriptor.deliver(processManagerEventRow);

      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: [aggregateId] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: aggregateId,
        name: "Task Ready",
      });
      await expect(
        context
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: [commandId] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: commandId,
        queue: "Task Ready command delivered",
      });
      await expect(
        context
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: [eventId] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: eventId,
        queue: "Task event delivered",
      });
    } finally {
      await context.close();
    }
  });

  it("rejects forged Aggregate and Process Manager descriptor shards before handlers run", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    const strategy = UniformAcrossAllShards.forNumber(3);
    await configureDelivery(setup, storageFactory, strategy);
    createGeneratedRegistryFixture([
      aggregateDeliveryRegistry(DeliveryTaskAggregate),
      deliveryProcessManagerRegistry(DeliveryTaskProcessManager),
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("ForgedDescriptorShard")

        .add(DeliveryTaskAggregate)
        .add(DeliveryTaskProcessManager),
      setup,
    );

    try {
      const descriptor = internalDeliveryDescriptor(context);
      const aggregateType = TypeUrl.from(ProjectStateSchema);
      const processManagerType = TypeUrl.from(ProcessManagerStateSchema);
      const aggregateId = targetForShard(strategy, aggregateType, 1, "forged-aggregate");
      const processManagerId = targetForShard(strategy, processManagerType, 2, "forged-pm");
      const aggregateRow = await persistDescriptorRow({
        environment: environmentFor(setup),
        descriptor,
        storageFactory,
        targetTypeUrl: aggregateType,
        targetId: aggregateId,
        signalId: "forged-aggregate",
        label: "HANDLE_COMMAND",
        signal: AnyPacker.pack(
          CommandSchema,
          createProjectionCommand("forged-aggregate", aggregateId),
        ),
        shard: new ShardIndex(0, 3),
      });
      const processManagerRow = await persistDescriptorRow({
        environment: environmentFor(setup),
        descriptor,
        storageFactory,
        targetTypeUrl: processManagerType,
        targetId: processManagerId,
        signalId: "forged-pm",
        label: "HANDLE_COMMAND",
        signal: AnyPacker.pack(
          CommandSchema,
          createScheduleReviewTask("forged-pm", processManagerId),
        ),
        shard: new ShardIndex(0, 3),
      });

      await expect(descriptor.deliver(aggregateRow)).rejects.toThrow(
        "Entity Inbox delivery stored shard does not match the routed target.",
      );
      await expect(descriptor.deliver(processManagerRow)).rejects.toThrow(
        "Entity Inbox delivery stored shard does not match the routed target.",
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: [aggregateId] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(
        context
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: [processManagerId] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("recovers every configured Process Manager shard and label through a fresh descriptor", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    const strategy = UniformAcrossAllShards.forNumber(3);
    await configureDelivery(setup, storageFactory, strategy);
    const contextName = "FreshMultiShardDescriptor";
    createGeneratedRegistryFixture([deliveryProcessManagerRegistry(DeliveryTaskProcessManager)]);
    let first: BoundedContext | undefined;
    let recovered: BoundedContext | undefined;

    try {
      first = await buildContext(
        BoundedContext.singleTenant(contextName)

          .add(DeliveryTaskProcessManager),
        setup,
      );
      const firstDescriptor = internalDeliveryDescriptor(first);
      const targetTypeUrl = TypeUrl.from(ProcessManagerStateSchema);
      const rows: InboxMessage[] = [];

      for (const label of ["HANDLE_COMMAND", "REACT_UPON_EVENT"] as const) {
        for (const index of [0, 1, 2]) {
          const targetId = targetForShard(
            strategy,
            targetTypeUrl,
            index,
            `${label}-${String(index)}`,
          );
          const signalId = `${label}-${String(index)}`;
          const signal =
            label === "HANDLE_COMMAND"
              ? AnyPacker.pack(CommandSchema, createScheduleReviewTask(signalId, targetId))
              : AnyPacker.pack(EventSchema, createReviewTaskAssigned(signalId, targetId));
          rows.push(
            await persistDescriptorRow({
              environment: environmentFor(setup),
              descriptor: firstDescriptor,
              storageFactory,
              targetTypeUrl,
              targetId,
              signalId,
              label,
              signal,
              shard: strategy.shardFor(Identifiers.pack("string", targetId), targetTypeUrl),
            }),
          );
        }
      }
      await first.close();
      first = undefined;

      recovered = await buildContext(
        BoundedContext.singleTenant(contextName)

          .add(DeliveryTaskProcessManager),
        setup,
      );
      const recoveryContext = requireRecoveryContext(recovered);
      const descriptor = internalDeliveryDescriptor(recoveryContext);
      expect(descriptor.endpoints()).toEqual(
        ["HANDLE_COMMAND", "REACT_UPON_EVENT"].flatMap((label) =>
          [0, 1, 2].map((index) => ({
            label,
            targetTypeUrl,
            shard: { index, ofTotal: 3 },
          })),
        ),
      );
      {
        await waitForCondition(
          async () =>
            (
              await Promise.all(
                rows.map((row) =>
                  recoveryContext
                    .stand()
                    .queryVersioned(ProcessManagerStateSchema, {
                      ids: [Identifiers.unpack("string", row.inboxId.targetId)],
                    })
                    .then((rows) => rows[0]?.state),
                ),
              )
            ).every((state) => state !== undefined),
          "fresh multi-shard descriptor recovery",
        );
        await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
        for (const row of rows) {
          const completed = await serverEnvironmentAccess
            .coreDelivery(environmentFor(setup))
            .inbox.readMessage(row.id);
          expect(completed?.status).toBe("DELIVERED");
          expect(completed?.keepUntil).toBeInstanceOf(Date);
        }
      }
    } finally {
      await first?.close();
      await recovered?.close();
    }
  });

  it("retains a dynamic-tenant row after an Inbox read fault for fresh-runtime recovery", async () => {
    const setup = createTestSetup();
    const storageFactory = new FailingInboxReadStorageFactory();
    await configureDelivery(setup, storageFactory, UniformAcrossAllShards.singleShard());
    const selectedIndex = new TestTenantIndex();
    const tenantId = tenant("tenant-first-row");
    const contextName = "FreshRecoveryTasks";
    createGeneratedRegistryFixture([processManagerRegistry(FreshRecoveryProcessManager)]);
    createGeneratedRegistryFixture([processManagerRegistry(FreshRecoveryProcessManager)]);
    let first: BoundedContext | undefined;
    let recovered: BoundedContext | undefined;

    try {
      await selectedIndex.keep(tenantId);
      first = await buildContext(
        BoundedContext.multiTenant(contextName)

          .add(FreshRecoveryProcessManager)
          .addEventDispatcher(createEventDispatcher([ReviewTaskAssignedSchema], () => undefined)),
        setup,
        selectedIndex,
      );

      storageFactory.failInboxQueries();
      await expect(
        first
          .commandBus()
          .post(createAggregateCommand("dynamic-command", "dynamic-task", "tenant-first-row")),
      ).resolves.toBeUndefined();
      const durable = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      await expect(durable.whenIdle()).rejects.toBe(inboxReadFailure);
      storageFactory.allowInboxQueries();
      const pending = await durable.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER"],
      });
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        inboxId: { targetId: Identifiers.pack("string", "dynamic-task") },
        signalId: "dynamic-command",
        version: 1n,
      });
      await expect(
        first
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: ["dynamic-task"] }, { tenantId })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await first.close();
      first = undefined;

      recovered = await buildContext(
        BoundedContext.multiTenant(contextName)

          .add(FreshRecoveryProcessManager)
          .addEventDispatcher(createEventDispatcher([ReviewTaskAssignedSchema], () => undefined)),
        setup,
        selectedIndex,
      );
      await waitForCondition(
        async () =>
          (await recovered
            ?.stand()
            .queryVersioned(ProcessManagerStateSchema, { ids: ["dynamic-task"] }, { tenantId })
            .then((rows) => rows[0]?.state)) !== undefined,
        "fresh dynamic-tenant recovery",
      );
      await expect(
        recovered
          .stand()
          .queryVersioned(ProcessManagerStateSchema, { ids: ["dynamic-task"] }, { tenantId })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ queue: "Task Ready recovered" });
      await expect(
        durable.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
      ).resolves.toHaveLength(1);
    } finally {
      await first?.close();
      await recovered?.close();
    }
  });

  it("rejects blank multitenant index entries", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.multiTenant("Customers"), setup);
    const tenantIndex = requireTenantDirectory(internalTenantIndex(context));

    await expect(tenantIndex.keep(tenant(" \t "))).rejects.toThrow(/non-empty/);
  });

  it("keeps tenant discovery in the factory catalog without a TenantId record family", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const customers = await buildContext(
      BoundedContext.multiTenant("Customers"),
      setup,
      new TestTenantIndex(),
    );
    const tenantIndex = requireTenantDirectory(internalTenantIndex(customers));

    await tenantIndex.keep(tenant("tenant-a"));

    await expect(tenantIndex.all()).resolves.toEqual([tenant("tenant-a")]);
    expect(
      storageFactory.creations.some(
        (creation) => creation.context.name === "__spine/Customers/tenants",
      ),
    ).toBe(false);
  });

  it("exposes stable commandBus() and eventBus() endpoints from the built context", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.singleTenant("Tasks"), setup);

    expectTypeOf(context.commandBus()).toEqualTypeOf<CommandEndpoint>();
    expectTypeOf(context.eventBus()).toEqualTypeOf<EventEndpoint>();
    expect(typeof context.commandBus().post).toBe("function");
    expect(typeof context.commandBus().acceptedCommandTypes).toBe("function");
    expect(typeof context.eventBus().post).toBe("function");
    expect(typeof context.eventBus().acceptedEventTypes).toBe("function");
    expect("register" in context.commandBus()).toBe(false);
    expect("register" in context.eventBus()).toBe(false);
    expect(context.commandBus()).toBe(context.commandBus());
    expect(context.eventBus()).toBe(context.eventBus());
  });

  it("owns a stable stand with repository state types registered", async () => {
    const setup = createTestSetup();
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const stand = context.stand();

    expect(stand).toBe(context.stand());
    expect(stand.stateTypes()).toEqual([TypeUrl.from(ProjectOverviewStateSchema)]);

    await stand.update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-1",
        name: "Task",
        priority: 1,
      }),
    );

    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      id: "task-1",
      name: "Task",
      priority: 1,
    });
  });

  it("registers command dispatchers added to the builder", async () => {
    const setup = createTestSetup();
    const observed: string[] = [];
    const dispatcher = createCommandDispatcher([AssignReviewTaskSchema], (command) => {
      observed.push(command.id?.uuid ?? "missing");
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
      setup,
    );

    await context.commandBus().post(createProjectionCommand("command-1"));

    expect(observed).toEqual(["command-1"]);
  });

  it("checks the live receiving tenant before direct command or event dispatch", async () => {
    const setup = createTestSetup();
    const index = new TestTenantIndex();
    const commands: string[] = [];
    const events: string[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .addCommandDispatcher(
          createCommandDispatcher([AssignReviewTaskSchema], (command) => {
            commands.push(command.id?.uuid ?? "missing");
          }),
        )
        .addEventDispatcher(
          createEventDispatcher([ReviewTaskAssignedSchema], (event) => {
            events.push(event.id?.value ?? "missing");
          }),
        ),
      setup,
      index,
    );

    await expect(
      context.commandBus().post(createAggregateCommand("unknown", "task-1", "a")),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    await expect(
      context.eventBus().post(createProjectionEvent("unknown", "task-1", tenant("a"))),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    expect(commands).toEqual([]);
    expect(events).toEqual([]);
    context.stand().register(ProjectOverviewStateSchema);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] }, { tenantId: tenant("a") })
        .then((rows) => rows[0]?.state),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    await expect(
      context.stand().queryVersioned(ProjectOverviewStateSchema, {}, { tenantId: tenant("a") }),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    const lookupFailure = new Error("tenant directory unavailable");
    vi.spyOn(index, "contains").mockRejectedValueOnce(lookupFailure);
    await expect(
      context.commandBus().post(createAggregateCommand("failed-lookup", "task-1", "a")),
    ).rejects.toBe(lookupFailure);
    await index.keep(tenant("a"));
    await context.commandBus().post(createAggregateCommand("known", "task-1", "a"));
    await context.eventBus().post(createProjectionEvent("known", "task-1", tenant("a")));
    expect(commands).toEqual(["known"]);
    expect(events).toEqual(["known"]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] }, { tenantId: tenant("a") })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("does not consult a configured company index for single-tenant work", async () => {
    const setup = createTestSetup();
    const index = new TestTenantIndex();
    const lookup = vi.spyOn(index, "contains").mockRejectedValue(new Error("unexpected lookup"));
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(
        createCommandDispatcher([AssignReviewTaskSchema], (command) => {
          observed.push(command.id?.uuid ?? "missing");
        }),
      ),
      setup,
      index,
    );

    await context.commandBus().post(createAggregateCommand("single", "task-1"));
    expect(observed).toEqual(["single"]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not register command dispatchers removed before build", async () => {
    const setup = createTestSetup();
    const dispatcher = createCommandDispatcher([AssignReviewTaskSchema], () => undefined);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .addCommandDispatcher(dispatcher)
        .removeCommandDispatcher(dispatcher),
      setup,
    );

    await expect(context.commandBus().post(createProjectionCommand("command-2"))).rejects.toThrow(
      `No command dispatcher registered for "${TypeUrl.from(AssignReviewTaskSchema)}".`,
    );
  });

  it("registers event dispatchers added to the builder", async () => {
    const setup = createTestSetup();
    const observed: string[] = [];
    const dispatcher = createEventDispatcher([ReviewTaskAssignedSchema], (event) => {
      observed.push(event.id?.value ?? "missing");
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").addEventDispatcher(dispatcher),
      setup,
    );

    await context.eventBus().post(createProjectionEvent("event-1"));

    expect(observed).toEqual(["event-1"]);
  });

  it("does not expose internal event types accepted by framework dispatchers", async () => {
    const setup = createTestSetup();
    const dispatcher = createEventDispatcher(
      [EventSchema, ReviewTaskAssignedSchema],
      () => undefined,
    );
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").addEventDispatcher(dispatcher),
      setup,
    );

    expect(context.eventBus().acceptedEventTypes()).toEqual([
      TypeUrl.from(ReviewTaskAssignedSchema),
    ]);
  });

  it("rejects package-local event subscriptions for non-context values", () => {
    expect(() =>
      boundedContextAccess.subscribeToEvent(
        {} as BoundedContext,
        TypeUrl.from(ReviewTaskAssignedSchema),
        { onEvent: () => undefined },
      ),
    ).toThrow("Event subscription requires a built BoundedContext instance.");
  });

  it("accepts a registered Event schema after its only dispatcher was removed", async () => {
    const setup = createTestSetup();
    const observed: string[] = [];
    const dispatcher = createEventDispatcher([ReviewTaskAssignedSchema], (event) => {
      observed.push(event.id?.value ?? "missing");
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .addEventDispatcher(dispatcher)
        .removeEventDispatcher(dispatcher),
      setup,
    );

    await expect(
      context.eventBus().post(createProjectionEvent("event-2")),
    ).resolves.toBeUndefined();

    expect(observed).toEqual([]);
  });

  it("stores events in the context EventStore before dispatch", async () => {
    const setup = createTestSetup();
    const observed: string[] = [];
    const storageFactory = new ObservingStorageFactory(observed);
    await configureStorage(setup, storageFactory);
    const dispatcher = createEventDispatcher([ReviewTaskAssignedSchema], (event) => {
      observed.push(`dispatch:${event.id?.value ?? "missing"}`);
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").addEventDispatcher(dispatcher),
      setup,
    );

    await context.eventBus().post(createProjectionEvent("event-3"));

    expect(observed).toEqual(["store:event-3", "dispatch:event-3"]);
  });

  it("rejects event dispatcher classification before acquiring event storage", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const dispatcher = createEventDispatcher([ReviewTaskAssignedSchema], () => undefined);
    const brokenDispatcher = {
      messageSchemas: () => {
        throw new Error("Cannot read event schemas.");
      },
      dispatch: (event: Event): Promise<void> => Promise.resolve(void event),
    } satisfies EventDispatcher;

    await expect(
      buildContext(
        BoundedContext.singleTenant("Tasks")
          .addEventDispatcher(dispatcher)
          .addEventDispatcher(brokenDispatcher),
        setup,
      ),
    ).rejects.toThrow("Cannot read event schemas.");

    expect(storageFactory.storages).toHaveLength(0);
  });

  it("does not acquire an event store before dispatcher classification fails", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([], [1]);
    await configureStorage(setup, storageFactory);
    const brokenDispatcher = {
      messageSchemas: () => {
        throw new Error("Cannot read event schemas.");
      },
      dispatch: (event: Event): Promise<void> => Promise.resolve(void event),
    } satisfies EventDispatcher;

    let thrown: unknown;
    try {
      await buildContext(
        BoundedContext.singleTenant("Tasks").addEventDispatcher(brokenDispatcher),
        setup,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ message: "Cannot read event schemas." });
    expect(storageFactory.storages).toHaveLength(0);
  });

  it("registers repositories added to the builder with the built context", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    const firstRepositories = context.registeredRepositories();
    const secondRepositories = context.registeredRepositories();

    expectTypeOf(firstRepositories).toEqualTypeOf<readonly RepositoryView[]>();
    expect(firstRepositories).toHaveLength(1);
    expect(firstRepositories[0]).not.toBe(repository);
    expect(firstRepositories[0]?.entityType).toBe(TaskAggregate);
    expect(firstRepositories[0]?.stateFullTypeName).toBe(ProjectStateSchema.typeName);
    expect(secondRepositories).toEqual(firstRepositories);
    expect(secondRepositories).not.toBe(firstRepositories);
    expect(secondRepositories[0]).not.toBe(firstRepositories[0]);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
  });

  it("builds generated repositories from entity classes with build", async () => {
    const setup = createTestSetup();
    registerGeneratedMetadata([
      {
        entityType: GeneratedSubscribedTaskAggregate,
        stateSchema: NativeSubscribedProjectStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignProjection",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      {
        entityType: TaskProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onSubscribedProject",
            input: { schema: NativeSubscribedProjectStateSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedSubscribedTaskAggregate)
        .add(TaskProjection),
      setup,
    );

    expect(context.registeredRepositories().map((repository) => repository.entityType)).toEqual([
      GeneratedSubscribedTaskAggregate,
      TaskProjection,
    ]);
    expect(context.commandBus().acceptedCommandTypes()).toEqual([
      TypeUrl.from(AssignReviewTaskSchema),
    ]);

    await expect(context.commandBus().post(createAggregateCommand("command-4"))).resolves.toBe(
      undefined,
    );
  });

  it("executes a generated process-manager repository assembled through build", async () => {
    const setup = createTestSetup();
    const observed: Event[] = [];
    registerGeneratedMetadata([
      {
        entityType: GeneratedTaskProcessManager,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedTaskProcessManager)
        .addEventDispatcher(
          createEventDispatcher([ReviewTaskAssignedSchema], (event) => {
            observed.push(event);
          }),
        ),
      setup,
    );

    await expect(
      context.commandBus().post(
        SignalEnvelopes.command({
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "user-1" }),
            }),
          }),
          schema: AssignReviewTaskSchema,
          message: create(AssignReviewTaskSchema, {
            id: "generated-pm",
            name: "Generated PM",
          }),
        }),
      ),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(ProcessManagerStateSchema, { ids: ["generated-pm"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProcessManagerStateSchema, {
        id: "generated-pm",
        queue: "Generated PM assigned",
      }),
    );
    await waitForCondition(
      () => observed.length === 1,
      "generated process-manager produced event dispatch",
    );
    expect(observed).toHaveLength(1);
    expect(observed[0]?.id?.value).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(observed[0]?.id?.value).not.toBe("command-generated-pm-1");
    const message = observed[0]?.message;
    if (message === undefined) {
      throw new Error("Expected a generated process-manager produced event.");
    }
    expect(message.typeUrl).toBe(TypeUrl.from(ReviewTaskAssignedSchema));
  });

  it("advertises producer-only event schemas without creating external routes", async () => {
    const setup = createTestSetup();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    registerGeneratedMetadata([
      {
        entityType: GeneratedTaskProcessManager,
        stateSchema: ProcessManagerStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: AssignReviewTaskSchema, origin: "domestic" },
            outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedTaskProcessManager),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, storageFactory);

    expect(context.eventBus().acceptedEventTypes()).toEqual([
      TypeUrl.from(ReviewTaskAssignedSchema),
    ]);

    await context.commandBus().post(
      SignalEnvelopes.command({
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "user-1" }),
          }),
        }),
        schema: AssignReviewTaskSchema,
        message: create(AssignReviewTaskSchema, {
          id: "producer-only",
          name: "Producer only",
        }),
      }),
    );

    await waitForCondition(
      async () => (await eventStore.read()).length === 1,
      "producer-only event",
    );
    await expect(eventStore.read()).resolves.toMatchObject([
      { message: { typeUrl: TypeUrl.from(ReviewTaskAssignedSchema) } },
    ]);
  });

  it("requires imported generated metadata before direct entity-class assembly", async () => {
    const setup = createTestSetup();
    await expect(
      buildContext(BoundedContext.singleTenant("Tasks").add(GeneratedTaskAggregate), setup),
    ).rejects.toThrow(/generated metadata.*bootstrap/i);
  });

  it("builds an explicitly selected Entity after passive metadata registration", async () => {
    const setup = createTestSetup();
    expect(Object.keys(metadataSpi)).toEqual(["registerSpineMetadata"]);
    expectTypeOf(metadataSpi).toEqualTypeOf<{
      registerSpineMetadata: typeof registerSpineMetadata;
    }>();
    const register: unknown = Reflect.get(metadataSpi, "registerSpineMetadata");
    expect(register).toBeTypeOf("function");
    (register as (value: unknown, moduleId: string) => void)(
      {
        receivers: [
          {
            receiverKind: "entity",
            receiverType: GeneratedTaskAggregate,
            stateSchema: ProjectStateSchema,
            handlers: [],
          },
        ],
      },
      "test:direct-context",
    );

    const context = await buildContext(
      BoundedContext.singleTenant("PassiveTaskMetadata").add(GeneratedTaskAggregate),
      setup,
    );
    await context.close();
  });

  it("rejects malformed passive metadata at import time", () => {
    expect(() => {
      registerSpineMetadata(
        { receivers: [{ receiverType: GeneratedTaskAggregate }] } as never,
        "test:malformed",
      );
    }).toThrow();
  });

  it("requires a nonempty metadata module ID", () => {
    expect(() => {
      registerSpineMetadata({ receivers: [] }, " ");
    }).toThrow("Spine metadata module ID is required");
  });

  it("rejects conflicting modules without replacing the first class description", () => {
    const first = {
      receiverKind: "entity" as const,
      receiverType: GeneratedTaskAggregate,
      stateSchema: ProjectStateSchema,
      handlers: [],
    };
    registerSpineMetadata({ receivers: [first] }, "test:first-module");

    expect(() => {
      registerSpineMetadata({ receivers: [{ ...first, handlers: [] }] }, "test:second-module");
    }).toThrow(/conflicts between test:first-module and test:second-module/);
    expect(spineMetadataFor([GeneratedTaskAggregate]).receivers).toEqual([first]);
  });

  it("does not match a same-named constructor from another module", async () => {
    const setup = createTestSetup();
    {
      class GeneratedTaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {}
      registerSpineMetadata(
        {
          receivers: [
            {
              receiverKind: "entity",
              receiverType: GeneratedTaskAggregate,
              stateSchema: ProjectStateSchema,
              handlers: [],
            },
          ],
        },
        "test:other-module",
      );
    }

    await expect(
      buildContext(BoundedContext.singleTenant("ExactMetadata").add(GeneratedTaskAggregate), setup),
    ).rejects.toThrow("Generated metadata for GeneratedTaskAggregate is missing");
  });

  it("rejects a stale state schema for the selected class", async () => {
    const setup = createTestSetup();
    registerSpineMetadata(
      {
        receivers: [
          {
            receiverKind: "entity",
            receiverType: GeneratedTaskAggregate,
            stateSchema: ProjectOverviewStateSchema,
            handlers: [],
          },
        ],
      },
      "test:stale-state",
    );

    await expect(
      buildContext(BoundedContext.singleTenant("StaleMetadata").add(GeneratedTaskAggregate), setup),
    ).rejects.toThrow();
  });

  it("rejects a selected class absent from imported metadata", async () => {
    const setup = createTestSetup();
    await expect(
      buildContext(BoundedContext.singleTenant("Tasks").add(GeneratedTaskAggregate), setup),
    ).rejects.toThrow(/Generated metadata for GeneratedTaskAggregate is missing/);
  });

  it("does not register repositories removed before build", async () => {
    const setup = createTestSetup();
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(repository).remove(repository),
      setup,
    );

    expect(context.registeredRepositories()).toEqual([]);
  });

  it("keeps repeated add of the same repository idempotent for one built context", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(repository).add(repository),
      setup,
    );

    const repositories = context.registeredRepositories();
    expect(repositories).toHaveLength(1);
    expect(repositories[0]?.stateFullTypeName).toBe(ProjectStateSchema.typeName);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
  });

  it("rejects registering one repository instance with two built contexts", async () => {
    const setup = createTestSetup();
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });

    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    await expect(
      buildContext(BoundedContext.singleTenant("Customers").add(repository), setup),
    ).rejects.toThrow("already registered with Bounded Context");
  });

  it("rejects the same Entity state in distinct Bounded Contexts during Application assembly", async () => {
    const setup = createTestSetup();
    const factory = new ObservingStorageFactory([]);
    await configureStorage(setup, factory);
    await expect(
      buildContexts(
        [
          BoundedContext.singleTenant("Tasks").add(
            new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
          ),
          BoundedContext.singleTenant("Customers").add(
            new Repository({ entityType: DuplicateTaskAggregate, schema: ProjectStateSchema }),
          ),
        ],
        setup,
      ),
    ).rejects.toThrow(
      "Entity state type.googleapis.com/entity_metadata.ProjectState is registered in both Tasks and Customers.",
    );
    expect(factory.creationsFor(ProjectStateSchema.typeName)).toEqual([]);

    await configureStorage(setup, new InMemoryStorageFactory());
    const first = await buildContext(
      BoundedContext.singleTenant("Tasks").add(
        new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
      ),
      setup,
    );
    const environment = environmentFor(setup);
    const stateType = TypeUrl.from(ProjectStateSchema);
    expect(serverEnvironmentAccess.contextsServing(environment, stateType)).toEqual(["Tasks"]);
    await first.close();
    expect(serverEnvironmentAccess.contextsServing(environment, stateType)).toEqual([]);
  });

  it("holds the state reservation until asynchronous context cleanup settles", async () => {
    const setup = createTestSetup();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const registry = new ObservingSubscriptionRegistry();
    const closeRegistry = registry.close.bind(registry);
    vi.spyOn(registry, "close").mockImplementation(async () => {
      entered.resolve(undefined);
      await release.promise;
      await closeRegistry();
    });
    const first = await buildContext(
      BoundedContext.singleTenant("First")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema })),
      setup,
    );
    const environment = environmentFor(setup);
    const stateType = TypeUrl.from(ProjectStateSchema);
    const closing = first.close();
    await entered.promise;
    expect(serverEnvironmentAccess.contextsServing(environment, stateType)).toEqual(["First"]);
    release.resolve(undefined);
    await closing;
    expect(serverEnvironmentAccess.contextsServing(environment, stateType)).toEqual([]);
    const next = await buildContext(
      BoundedContext.singleTenant("Second").add(
        new Repository({ entityType: DuplicateTaskAggregate, schema: ProjectStateSchema }),
      ),
      setup,
    );
    await next.close();
  });

  it("awaits the first subscription pass before eager build completes", async () => {
    const setup = createTestSetup();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const registry = new InMemorySubscriptionRegistry();
    vi.spyOn(registry, "snapshot").mockImplementation(async () => {
      entered.resolve(undefined);
      await release.promise;
      return [];
    });
    const building = buildContext(
      BoundedContext.singleTenant("EagerMonitor").withSubscriptionRegistry(registry),
      setup,
    );
    try {
      await entered.promise;
      let settled = false;
      void building.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      release.resolve(undefined);
      await (await building).close();
    }
  });

  it("defers the initial subscription pass when both build flags are false", async () => {
    const setup = createTestSetup();
    const registry = new ObservingSubscriptionRegistry();
    const context = await buildContext(
      BoundedContext.singleTenant("LazyMonitor").withSubscriptionRegistry(registry),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      expect(registry.snapshotCalls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("prepares a lazy model before its first valid Stand read", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const prepareEntity = preparation.prepareEntity;
    const context = await buildContext(
      BoundedContext.singleTenant("LazyRead").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      expect(prepareEntity).not.toHaveBeenCalled();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      expect(prepareEntity).toHaveBeenCalledOnce();
    } finally {
      await context.close();
    }
  });

  it("uses an explicit compatibility check as readiness without starting monitoring", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const prepareEntity = preparation.prepareEntity;
    const registry = new ObservingSubscriptionRegistry();
    const context = await buildContext(
      BoundedContext.singleTenant("CheckedBeforeInput")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      await context.runtime.checkStructureCompatibility();
      expect(prepareEntity).toHaveBeenCalledOnce();
      expect(prepareEntity.mock.calls[0]?.[1]).toBe("check");
      expect(registry.snapshotCalls).toBe(0);
      await context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["checked-task"] })
        .then((rows) => rows[0]?.state);
      expect(registry.snapshotCalls).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("accepts structurally valid explicit tenants without directory membership", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("known"));
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const contains = vi.spyOn(index, "contains");
    const context = await buildContext(
      BoundedContext.multiTenant("ExplicitTenantValidation").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      contains.mockClear();
      await context.runtime.createStorageStructures(tenant("known"), tenant("unknown"));
      expect(contains).not.toHaveBeenCalled();
      expect(prepareEntity.mock.calls.map(([input]) => input.context.tenantId)).toEqual([
        tenant("known"),
        tenant("unknown"),
      ]);
    } finally {
      await context.close();
    }
  });

  it("rejects environment preparation without a completed context", async () => {
    const setup = createTestSetup();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, () => undefined)
      .build();
    expect("createStorageStructures" in environment).toBe(false);
    expect("checkStructureCompatibility" in environment).toBe(false);
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .setTenantIndex(setup.index)
      .add(
        BoundedContext.singleTenant("NowCompleted").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
      )
      .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
    setup.applications.push(application);
    setup.environments.push(environment);
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    try {
      await applicationFor(setup).checkStructureCompatibility();
      await context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["prepared-after-build"] })
        .then((rows) => rows[0]?.state);
    } finally {
      await context.close();
    }
  });

  it("prepares explicit Application tenants across sibling Bounded Contexts", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("first"));
    await index.keep(tenant("second"));
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const [first, second] = await buildContexts(
      [
        BoundedContext.multiTenant("FirstOverride").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        BoundedContext.multiTenant("SecondOverride").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    if (first === undefined || second === undefined)
      throw new Error("Expected two Bounded Contexts.");
    try {
      await applicationFor(setup).createStorageStructures(tenant("first"), tenant("missing"));
      expect(
        prepareEntity.mock.calls.map(([input, mode]) => ({
          context: input.context.name,
          tenantId: input.context.tenantId,
          mode,
        })),
      ).toEqual([
        { context: "FirstOverride", tenantId: tenant("first"), mode: "create" },
        { context: "SecondOverride", tenantId: tenant("first"), mode: "create" },
        { context: "FirstOverride", tenantId: tenant("missing"), mode: "create" },
        { context: "SecondOverride", tenantId: tenant("missing"), mode: "create" },
      ]);
      prepareEntity.mockClear();
      await applicationFor(setup).checkStructureCompatibility(tenant("first"));
      expect(
        prepareEntity.mock.calls.map(([input, mode]) => ({
          context: input.context.name,
          tenantId: input.context.tenantId,
          mode,
        })),
      ).toEqual([
        { context: "FirstOverride", tenantId: tenant("first"), mode: "check" },
        { context: "SecondOverride", tenantId: tenant("first"), mode: "check" },
      ]);
      prepareEntity.mockClear();
      const supplied = tenant("first");
      const checking = applicationFor(setup).checkStructureCompatibility(
        supplied,
        tenant("second"),
      );
      supplied.kind = { case: "value", value: "mutated" };
      await checking;
      expect(
        prepareEntity.mock.calls.map(([input, mode]) => ({
          context: input.context.name,
          tenantId: input.context.tenantId,
          mode,
        })),
      ).toEqual([
        { context: "FirstOverride", tenantId: tenant("first"), mode: "check" },
        { context: "SecondOverride", tenantId: tenant("first"), mode: "check" },
        { context: "FirstOverride", tenantId: tenant("second"), mode: "check" },
        { context: "SecondOverride", tenantId: tenant("second"), mode: "check" },
      ]);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("skips single-tenant siblings for an explicit tenant and includes them in default preparation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("selected"));
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const [multitenant, single] = await buildContexts(
      [
        BoundedContext.multiTenant("SelectedTenant").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        BoundedContext.singleTenant("SingleSibling").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    if (multitenant === undefined || single === undefined)
      throw new Error("Expected two Bounded Contexts.");
    try {
      await applicationFor(setup).checkStructureCompatibility(tenant("selected"));
      expect(
        prepareEntity.mock.calls.map(([input, mode]) => ({
          context: input.context.name,
          tenantId: input.context.tenantId,
          mode,
        })),
      ).toEqual([{ context: "SelectedTenant", tenantId: tenant("selected"), mode: "check" }]);
      prepareEntity.mockClear();
      await applicationFor(setup).createStorageStructures();
      expect(
        prepareEntity.mock.calls
          .map(([input, mode]) => ({
            context: input.context.name,
            tenantId: input.context.tenantId,
            mode,
          }))
          .sort((left, right) => left.context.localeCompare(right.context)),
      ).toEqual([
        { context: "SelectedTenant", tenantId: tenant("selected"), mode: "create" },
        { context: "SingleSibling", tenantId: undefined, mode: "create" },
      ]);
    } finally {
      await multitenant.close();
      await single.close();
    }
  });

  it("preserves distinct check and create modes when preparation overlaps", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const prepareEntity = preparation.prepareEntity.mockImplementation(async (input, mode) => {
      entered.resolve(undefined);
      await release.promise;
      await original(input, mode);
    });
    const context = await buildContext(
      BoundedContext.singleTenant("JoinedExplicitCheck").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    prepareEntity.mockClear();
    const checking = context.runtime.checkStructureCompatibility();
    await entered.promise;
    const creating = context.runtime.createStorageStructures();
    try {
      expect(prepareEntity).toHaveBeenCalledOnce();
      expect(prepareEntity.mock.calls[0]?.[1]).toBe("check");
      release.resolve(undefined);
      await Promise.all([checking, creating]);
      expect(prepareEntity.mock.calls.map(([, mode]) => mode)).toEqual(["check", "create"]);
    } finally {
      release.resolve(undefined);
      await context.close();
    }
  });

  it("drains an admitted explicit check before context close releases storage", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      entered.resolve(undefined);
      await release.promise;
      await original(input, mode);
    });
    const context = await buildContext(
      BoundedContext.singleTenant("HeldExplicitCheck").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    const checking = context.runtime.checkStructureCompatibility();
    await entered.promise;
    const closing = context.close();
    try {
      await expect(context.runtime.createStorageStructures()).rejects.toThrow("closing");
      release.resolve(undefined);
      await checking;
      await closing;
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([checking, closing]);
    }
  });

  it("captures explicit tenant identity before caller mutation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("captured"));
    const context = await buildContext(
      BoundedContext.multiTenant("CapturedExplicitTenant").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    const supplied = tenant("captured");
    try {
      const preparing = context.runtime.checkStructureCompatibility(supplied);
      supplied.kind = { case: "value", value: "mutated" };
      await preparing;
      await expect(index.contains(tenant("mutated"))).resolves.toBe(false);
    } finally {
      await context.close();
    }
  });

  it("returns a rejected promise for a malformed explicit tenant", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("valid"));
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.multiTenant("MalformedExplicitTenant").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      const invalid = tenant("");
      let operation = Promise.resolve();
      expect(() => {
        operation = context.runtime.checkStructureCompatibility(invalid);
      }).not.toThrow();
      await expect(Promise.all([operation])).rejects.toThrow("non-empty");
      expect(prepareEntity).not.toHaveBeenCalled();
      await expect(index.contains(invalid)).rejects.toThrow("non-empty");
      await context.runtime.checkStructureCompatibility(tenant("valid"));
      expect(prepareEntity).toHaveBeenCalledOnce();
    } finally {
      await context.close();
    }
  });

  it("keeps admitted explicit preparation independent of later directory changes", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("departing"));
    const contains = index.contains.bind(index);
    let present = true;
    vi.spyOn(index, "contains").mockImplementation(async (id) => present && contains(id));
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareRecord;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    preparation.prepareRecord.mockImplementation(async (...args) => {
      entered.resolve(undefined);
      await release.promise;
      return original(...args);
    });
    const prepareEntity = preparation.prepareEntity;
    const context = await buildContext(
      BoundedContext.multiTenant("DepartingTenant").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    const preparing = context.runtime.createStorageStructures(tenant("departing"));
    await entered.promise;
    try {
      present = false;
      release.resolve(undefined);
      await expect(preparing).resolves.toBeUndefined();
      expect(prepareEntity).toHaveBeenCalledOnce();
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([preparing, context.close()]);
    }
  });

  it("checks every current tenant through finite index pages", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    for (let number = 0; number < 65; number += 1)
      await index.keep(tenant(`paged-${String(number)}`));
    const pages = vi.spyOn(index, "page");
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.multiTenant("PagedExplicitTenants").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      await context.runtime.checkStructureCompatibility();
      expect(pages).toHaveBeenCalledTimes(2);
      expect(prepareEntity).toHaveBeenCalledTimes(65);
      expect(prepareEntity.mock.calls.every((call) => call[1] === "check")).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("starts monitoring explicitly without preparing every tenant", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("monitor-only"));
    const registry = new ObservingSubscriptionRegistry();
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.multiTenant("ExplicitMonitoring")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      await context.runtime.startSubscriptionMonitoring();
      expect(registry.snapshotCalls).toBe(1);
      expect(prepareEntity).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("retains a selected Bounded Context during explicit preparation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("held"));
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const context = await buildContext(
      BoundedContext.multiTenant("HeldEnvironmentLookup").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      entered.resolve(undefined);
      await release.promise;
      await original(input, mode);
    });
    const preparing = applicationFor(setup).createStorageStructures(tenant("held"));
    await entered.promise;
    const closing = context.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      release.resolve(undefined);
      await preparing;
      await closing;
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([preparing, closing]);
    }
  });

  it("keeps the Application usable after failed explicit structure preparation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const failure = new Error("explicit preparation failed");
    preparationProbe(factory).prepareEntity.mockRejectedValueOnce(failure);
    const context = await buildContext(
      BoundedContext.singleTenant("FailedExplicitCheck").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    await expect(context.runtime.createStorageStructures()).rejects.toBe(failure);
    await expect(context.runtime.createStorageStructures()).resolves.toBeUndefined();
    await expect(context.runtime.startSubscriptionMonitoring()).resolves.toBeUndefined();
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["after-retry"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("keeps sibling Bounded Contexts usable after an Application preparation failure", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const [first, second] = await buildContexts(
      [
        BoundedContext.singleTenant("FirstPreparedContext").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        BoundedContext.singleTenant("SecondPreparedContext").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    if (first === undefined || second === undefined)
      throw new Error("Expected sibling Bounded Contexts.");
    const failure = new Error("environment preparation failed");
    preparation.prepareEntity.mockRejectedValueOnce(failure);
    await expect(applicationFor(setup).createStorageStructures()).rejects.toBe(failure);
    await expect(applicationFor(setup).createStorageStructures()).resolves.toBeUndefined();
    await expect(first.runtime.checkStructureCompatibility()).resolves.toBeUndefined();
    await expect(second.runtime.checkStructureCompatibility()).resolves.toBeUndefined();
  });

  it.each([
    { createStorageStructures: true, startSubscriptionMonitoring: false },
    { createStorageStructures: false, startSubscriptionMonitoring: true },
  ])("keeps build preparation flags independent: %o", async (options) => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const registry = new ObservingSubscriptionRegistry();
    const context = await buildContext(
      BoundedContext.singleTenant("IndependentBuildFlags")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
      setup,
      undefined,
      options,
    );
    try {
      expect(prepareEntity).toHaveBeenCalledTimes(options.createStorageStructures ? 1 : 0);
      expect(registry.snapshotCalls).toBe(options.startSubscriptionMonitoring ? 1 : 0);
    } finally {
      await context.close();
    }
  });

  it("prepares only the first selected tenant after lazy multitenant build", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("tenant-a"));
    await index.keep(tenant("tenant-b"));
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.multiTenant("LazyTenants").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      expect(prepareEntity).not.toHaveBeenCalled();
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectOverviewStateSchema,
            { ids: ["unknown"] },
            {
              tenantId: tenant("tenant-missing"),
            },
          )
          .then((rows) => rows[0]?.state),
      ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
      expect(prepareEntity).not.toHaveBeenCalled();
      await context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-a"] },
          { tenantId: tenant("tenant-a") },
        )
        .then((rows) => rows[0]?.state);
      expect(prepareEntity).toHaveBeenCalledOnce();
      expect(prepareEntity.mock.calls[0]?.[0].context.tenantId).toEqual(tenant("tenant-a"));
      await index.keep(tenant("tenant-c"));
      await context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-c"] },
          { tenantId: tenant("tenant-c") },
        )
        .then((rows) => rows[0]?.state);
      expect(prepareEntity).toHaveBeenCalledTimes(2);
      expect(prepareEntity.mock.calls[1]?.[0].context.tenantId).toEqual(tenant("tenant-c"));
    } finally {
      await context.close();
    }
  });

  it("rejects an invalid Command before preparing its lazy model", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.singleTenant("InvalidLazyCommand").add(
        new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      const command = createAggregateCommand("invalid-lazy-command");
      command.message = undefined;
      await expect(context.commandBus().post(command)).rejects.toThrow(
        "Command validation failed.",
      );
      expect(prepareEntity).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("prepares a lazy Event recipient before imported Event dispatch", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const dispatched = vi.fn();
    const context = await buildContext(
      BoundedContext.singleTenant("LazyImportedEvent")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }))
        .addEventDispatcher(createEventDispatcher([ReviewTaskAssignedSchema], dispatched)),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      expect(prepareEntity).not.toHaveBeenCalled();
      await context.eventBus().post(createProjectionEvent("lazy-imported-event"));
      expect(prepareEntity).toHaveBeenCalledOnce();
      expect(dispatched).toHaveBeenCalledOnce();
    } finally {
      await context.close();
    }
  });

  it("retries the first lazy monitor failure before dispatching a later Event", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const registry = new InMemorySubscriptionRegistry();
    const failure = new Error("first subscription snapshot failed");
    const snapshot = vi.spyOn(registry, "snapshot").mockRejectedValueOnce(failure);
    const dispatched = vi.fn();
    const context = await buildContext(
      BoundedContext.singleTenant("LazyMonitorRetry")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }))
        .addEventDispatcher(createEventDispatcher([ReviewTaskAssignedSchema], dispatched)),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      await expect(
        context.eventBus().post(createProjectionEvent("first-monitor-event")),
      ).rejects.toBe(failure);
      expect(dispatched).not.toHaveBeenCalled();
      await context.eventBus().post(createProjectionEvent("second-monitor-event"));
      expect(dispatched).toHaveBeenCalledOnce();
      expect(snapshot).toHaveBeenCalledTimes(2);
    } finally {
      await context.close();
    }
  });

  it("rejects an invalid imported Event before lazy provider preparation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const prepareEntity = preparationProbe(factory).prepareEntity;
    const context = await buildContext(
      BoundedContext.singleTenant("InvalidLazyEvent")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }))
        .addEventDispatcher(createEventDispatcher([ReviewTaskAssignedSchema], () => undefined)),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      const event = createProjectionEvent("invalid-lazy-event");
      event.message = undefined;
      await expect(context.eventBus().post(event)).rejects.toThrow(
        "EventBus requires event.message.typeUrl.",
      );
      expect(prepareEntity).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("coalesces concurrent first reads and retries a failed preparation", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const failure = new Error("temporary model preparation failure");
    const prepareEntity = preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (prepareEntity.mock.calls.length === 1) {
        entered.resolve(undefined);
        await release.promise;
      }
      await original(input, mode);
    });
    const context = await buildContext(
      BoundedContext.singleTenant("ConcurrentLazyRead").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      const first = context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state);
      const second = context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-2"] })
        .then((rows) => rows[0]?.state);
      const firstRejected = expect(first).rejects.toBe(failure);
      const secondRejected = expect(second).rejects.toBe(failure);
      await entered.promise;
      expect(prepareEntity).toHaveBeenCalledOnce();
      release.reject(failure);
      await firstRejected;
      await secondRejected;
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-3"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      expect(prepareEntity).toHaveBeenCalledTimes(2);
    } finally {
      await context.close();
    }
  });

  it("retries failed shared subscription preparation on the next lazy read", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareRecord;
    const failure = new Error("shared registry preparation failed");
    const prepare = preparation.prepareRecord.mockRejectedValueOnce(failure);
    const context = await buildContext(
      BoundedContext.singleTenant("RetrySharedRegistry").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    try {
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["first"] })
          .then((rows) => rows[0]?.state),
      ).rejects.toBe(failure);
      prepare.mockImplementation(original);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["second"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(prepare.mock.calls[0]?.[1].recordType.typeName).toBe(
        prepare.mock.calls[1]?.[1].recordType.typeName,
      );
    } finally {
      await context.close();
    }
  });

  it("drains an admitted lazy read before context close releases its model", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const registry = new ObservingSubscriptionRegistry();
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      entered.resolve(undefined);
      await release.promise;
      await original(input, mode);
    });
    const context = await buildContext(
      BoundedContext.singleTenant("ClosingLazyRead")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    const reading = context
      .stand()
      .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
      .then((rows) => rows[0]?.state);
    await entered.promise;
    const closing = context.close();
    let closed = false;
    void closing.then(
      () => {
        closed = true;
      },
      () => {
        closed = true;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    release.resolve(undefined);
    await expect(reading).resolves.toBeUndefined();
    await closing;
    expect(registry.snapshotCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-2"] })
        .then((rows) => rows[0]?.state),
    ).rejects.toThrow();
  });

  it("does not publish an Application after required eager model preparation fails", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const preparation = preparationProbe(factory);
    const original = preparation.originalPrepareEntity;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const failure = new Error("required model preparation failed");
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) {
        entered.resolve(undefined);
        await release.promise;
        throw failure;
      }
      await original(input, mode);
    });
    const building = buildContexts(
      [
        BoundedContext.singleTenant("ReadySibling").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        BoundedContext.singleTenant("FailingSibling").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
    );
    const rejected = expect(building).rejects.toBe(failure);
    try {
      await entered.promise;
      expect(
        serverEnvironmentAccess
          .openContexts(environmentFor(setup))
          .map((context) => context.name.value),
      ).toContain("ReadySibling");
      expect(setup.applications).toEqual([]);
      release.resolve(undefined);
      await rejected;
      expect(serverEnvironmentAccess.openContexts(environmentFor(setup))).toEqual([]);
      const failedBuilder = setup.failedBuilders.pop();
      if (failedBuilder !== undefined) await failedBuilder.close();
      const failedEnvironment = setup.failedEnvironments.pop();
      if (failedEnvironment !== undefined)
        await expect(failedEnvironment.close()).rejects.toBe(failure);
      const fresh = createTestSetup();
      const recovered = await buildContext(
        BoundedContext.singleTenant("AfterFailedPreparation"),
        fresh,
      );
      expect(recovered.name.value).toBe("AfterFailedPreparation");
    } finally {
      release.resolve(undefined);
    }
  });

  it("does not start a later eager tenant after an earlier required preparation fails", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("tenant-a"));
    await index.keep(tenant("tenant-b"));
    const page = vi.spyOn(index, "page");
    const preparation = preparationProbe(factory);
    const failure = new Error("required family failed");
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) throw failure;
      await preparation.originalPrepareEntity(input, mode);
    });
    await expect(
      buildContexts(
        [
          BoundedContext.singleTenant("FatalDuringPage").add(
            new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
          ),
          BoundedContext.multiTenant("PagedDuringFatal").add(
            new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
          ),
        ],
        setup,
        index,
      ),
    ).rejects.toBe(failure);
    expect(page).not.toHaveBeenCalled();
    expect(preparation.prepareEntity).toHaveBeenCalledOnce();
    expect(setup.applications).toEqual([]);
    expect(serverEnvironmentAccess.openContexts(environmentFor(setup))).toEqual([]);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder !== undefined) await failedBuilder.close();
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment !== undefined)
      await expect(failedEnvironment.close()).rejects.toBe(failure);
  });

  it("does not page a later Bounded Context after required preparation fails", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("tenant-a"));
    const page = vi.spyOn(index, "page");
    const preparation = preparationProbe(factory);
    const failure = new Error("different required family failed");
    preparation.prepareEntity.mockRejectedValueOnce(failure);
    const registry = new StorageSubscriptionRegistry(
      { name: "PageAfterFatal:subscriptions", multitenant: false },
      factory,
      new StorageGroup("subscriptions_PageAfterFatal"),
    );
    await expect(
      buildContexts(
        [
          BoundedContext.singleTenant("PageFatalTrigger").add(
            new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
          ),
          BoundedContext.multiTenant("PageAfterFatal")
            .withSubscriptionRegistry(registry)
            .add(
              new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
            ),
        ],
        setup,
        index,
      ),
    ).rejects.toBe(failure);
    expect(page).not.toHaveBeenCalled();
    expect(setup.applications).toEqual([]);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder !== undefined) await failedBuilder.close();
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment !== undefined)
      await expect(failedEnvironment.close()).rejects.toBe(failure);
  });

  it("fences a partial Bounded Context read while failed Application cleanup waits", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const registry = new ObservingSubscriptionRegistry();
    const closeRegistry = registry.close.bind(registry);
    const entered = Promise.withResolvers<BoundedContext>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(registry, "close").mockImplementation(async () => {
      const sibling = serverEnvironmentAccess
        .openContexts(environmentFor(setup))
        .find((context) => context.name.value === "FatalReadSibling");
      if (sibling === undefined) throw new Error("Expected partial Bounded Context.");
      entered.resolve(sibling);
      await release.promise;
      await closeRegistry();
    });
    const failure = new Error("required Entity preparation failed");
    const preparation = preparationProbe(factory);
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) throw failure;
      await preparation.originalPrepareEntity(input, mode);
    });
    const building = buildContexts(
      [
        BoundedContext.singleTenant("FatalReadSibling")
          .withSubscriptionRegistry(registry)
          .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
        BoundedContext.singleTenant("FatalReadFailure").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
    );
    const rejected = expect(building).rejects.toBe(failure);
    try {
      const sibling = await entered.promise;
      await expect(
        sibling
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
          .then((rows) => rows[0]?.state),
      ).rejects.toThrow(/closing|closed/);
      release.resolve(undefined);
      await rejected;
      expect(setup.applications).toEqual([]);
      const failedBuilder = setup.failedBuilders.pop();
      if (failedBuilder !== undefined) await failedBuilder.close();
      const failedEnvironment = setup.failedEnvironments.pop();
      if (failedEnvironment !== undefined)
        await expect(failedEnvironment.close()).rejects.toBe(failure);
    } finally {
      release.resolve(undefined);
    }
  });

  it("finishes admitted preparation before failed Application facility cleanup", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const order: string[] = [];
    const preparation = preparationProbe(factory);
    const failure = new Error("required model preparation failed");
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) {
        entered.resolve(undefined);
        await release.promise;
        order.push("preparation-settled");
        await preparation.originalPrepareEntity(input, mode);
      } else if (input.stateSchema.typeName === ProjectOverviewStateSchema.typeName) {
        throw failure;
      } else {
        await preparation.originalPrepareEntity(input, mode);
      }
    });
    const factoryClose = factory.close.bind(factory);
    vi.spyOn(factory, "close").mockImplementation(async () => {
      order.push("factory-close");
      await factoryClose();
    });
    const building = buildContexts(
      [
        BoundedContext.singleTenant("LoadingDuringFatal").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
        BoundedContext.singleTenant("FailingDuringLoad").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
      ],
      setup,
    );
    const rejected = expect(building).rejects.toBe(failure);
    try {
      await entered.promise;
      expect(order).toEqual([]);
      expect(setup.applications).toEqual([]);
      release.resolve(undefined);
      await rejected;
      expect(order).toEqual(["preparation-settled", "factory-close"]);
      const failedBuilder = setup.failedBuilders.pop();
      if (failedBuilder !== undefined) await failedBuilder.close();
      const failedEnvironment = setup.failedEnvironments.pop();
      if (failedEnvironment !== undefined)
        await expect(failedEnvironment.close()).rejects.toBe(failure);
      expect(order).toEqual(["preparation-settled", "factory-close"]);
    } finally {
      release.resolve(undefined);
    }
  });

  it("aggregates required startup and completed sibling cleanup failures", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const registry = new ObservingSubscriptionRegistry();
    const cleanup = new Error("completed sibling close failed");
    vi.spyOn(registry, "close").mockRejectedValueOnce(cleanup);
    const failure = new Error("required eager family failed");
    const preparation = preparationProbe(factory);
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) throw failure;
      await preparation.originalPrepareEntity(input, mode);
    });
    const result = await buildContexts(
      [
        BoundedContext.singleTenant("CompletedBeforeFatal")
          .withSubscriptionRegistry(registry)
          .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema })),
        BoundedContext.singleTenant("TriggersCompletedClose").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
    ).catch((error: unknown) => error);
    expect(aggregateLeaves(result)).toEqual([failure, cleanup]);
    expect(setup.applications).toEqual([]);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder === undefined) throw new Error("Expected failed Application builder.");
    await failedBuilder.close();
    expect(registry.closeCalls).toBe(1);
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment !== undefined) {
      const reported = await failedEnvironment.close().catch((error: unknown) => error);
      expect(aggregateLeaves(reported)).toEqual([failure, cleanup]);
    }
  });

  it("reports required preparation and factory cleanup failures without activating later contexts", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const failure = new Error("first required family failed");
    const cleanup = new Error("factory cleanup failed");
    const preparation = preparationProbe(factory);
    preparation.prepareEntity.mockRejectedValueOnce(failure);
    const closeFactory = factory.close.bind(factory);
    const factoryCloseSpy = vi.spyOn(factory, "close").mockImplementationOnce(async () => {
      await closeFactory();
      throw cleanup;
    });
    const result = await buildContexts(
      [
        BoundedContext.singleTenant("FirstRequiredFailure").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
        BoundedContext.singleTenant("SecondRequiredFailure").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
      ],
      setup,
    ).catch((error: unknown) => error);
    expect(aggregateLeaves(result)).toContain(failure);
    expect(preparation.prepareEntity).toHaveBeenCalledOnce();
    expect(setup.applications).toEqual([]);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder !== undefined) await failedBuilder.close();
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment === undefined) throw new Error("Expected failed ServerEnvironment.");
    const closeError = await failedEnvironment.close().catch((error: unknown) => error);
    expect(aggregateLeaves(closeError)).toEqual([failure, cleanup]);
    expect(factoryCloseSpy).toHaveBeenCalledTimes(2);
    const retried = await failedEnvironment.close().catch((error: unknown) => error);
    expect(aggregateLeaves(retried)).toEqual([failure]);
    expect(factoryCloseSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps a directory enumeration failure local to its eager build", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const index = new TestTenantIndex();
    await index.keep(tenant("known"));
    const failure = new Error("tenant directory page failed");
    vi.spyOn(index, "page").mockRejectedValueOnce(failure);
    await expect(
      buildContext(
        BoundedContext.multiTenant("DirectoryFailure").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        setup,
        index,
      ),
    ).rejects.toBe(failure);
    const later = await buildContext(
      BoundedContext.multiTenant("DirectoryRecovered").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
      index,
    );
    await later.close();
  });

  it("preserves a completed sibling cleanup error with the required startup cause", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const startup = new Error("required family failed");
    const cleanup = new Error("sibling Stand close failed");
    const preparation = preparationProbe(factory);
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) throw startup;
      await preparation.originalPrepareEntity(input, mode);
    });
    const close: unknown = Reflect.get(Stand.prototype, "close");
    if (typeof close !== "function") throw new Error("Expected Stand close method.");
    const closeSpy = vi.spyOn(Stand.prototype, "close").mockImplementationOnce(async function (
      this: Stand,
    ) {
      await Reflect.apply(close, this, []);
      throw cleanup;
    });
    try {
      const result = await buildContexts(
        [
          BoundedContext.singleTenant("CleanupErrorSibling").add(
            new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
          ),
          BoundedContext.singleTenant("CleanupErrorFailure").add(
            new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
          ),
        ],
        setup,
      ).catch((error: unknown) => error);
      expect(aggregateLeaves(result)).toEqual([startup, cleanup]);
      expect(serverEnvironmentAccess.openContexts(environmentFor(setup))).toEqual([]);
      const failedBuilder = setup.failedBuilders.pop();
      if (failedBuilder !== undefined) await failedBuilder.close();
      const failedEnvironment = setup.failedEnvironments.pop();
      if (failedEnvironment !== undefined) {
        const reported = await failedEnvironment.close().catch((error: unknown) => error);
        expect(aggregateLeaves(reported)).toEqual([startup, cleanup]);
      }
    } finally {
      closeSpy.mockRestore();
    }
  });

  it("keeps shared storage open for an admitted sibling delivery during fatal cleanup", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let delivery: Promise<void> | undefined;
    let sibling: BoundedContext | undefined;
    const closed = vi.spyOn(factory, "close");
    const closeStarted = Promise.withResolvers<undefined>();
    const originalClose: unknown = Reflect.get(BoundedContext.prototype, "close");
    if (typeof originalClose !== "function") throw new Error("Expected context close method.");
    const closeSpy = vi.spyOn(BoundedContext.prototype, "close").mockImplementation(function (
      this: BoundedContext,
    ) {
      if (this.name.value === "AdmittedFatalSibling") closeStarted.resolve(undefined);
      return Reflect.apply(originalClose, this, []) as Promise<void>;
    });
    const failure = new Error("required startup preparation failed");
    const preparation = preparationProbe(factory);
    preparation.prepareEntity.mockImplementation(async (input, mode) => {
      if (input.stateSchema.typeName === ProjectStateSchema.typeName) {
        sibling = serverEnvironmentAccess
          .openContexts(environmentFor(setup))
          .find((context) => context.name.value === "AdmittedFatalSibling");
        if (sibling === undefined) throw new Error("Expected partial Bounded Context.");
        delivery = boundedContextAccess.trackDelivery(sibling, async () => {
          entered.resolve(undefined);
          await release.promise;
          await factory.checkConnection();
        });
        await entered.promise;
        throw failure;
      }
      await preparation.originalPrepareEntity(input, mode);
    });
    const closing = buildContexts(
      [
        BoundedContext.singleTenant("AdmittedFatalSibling").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
        ),
        BoundedContext.singleTenant("AdmittedFatalFailure").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
      ],
      setup,
    );
    try {
      await entered.promise;
      await closeStarted.promise;
      if (sibling === undefined) throw new Error("Expected partial Bounded Context.");
      await expect(
        sibling
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["new-read"] })
          .then((rows) => rows[0]?.state),
      ).rejects.toThrow("closing");
      expect(closed).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await delivery;
      await closing.catch(() => undefined);
      closeSpy.mockRestore();
    }
    await expect(closing).rejects.toBe(failure);
    expect(closed).toHaveBeenCalledOnce();
    expect(setup.applications).toEqual([]);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder !== undefined) await failedBuilder.close();
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment !== undefined)
      await expect(failedEnvironment.close()).rejects.toBe(failure);
  });

  it("does not publish a Bounded Context until gated integration opens", async () => {
    const setup = createTestSetup();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const open: unknown = Reflect.get(IntegrationBroker.prototype, "open");
    if (typeof open !== "function") throw new Error("Expected integration open method.");
    const spy = vi.spyOn(IntegrationBroker.prototype, "open").mockImplementation(async function (
      this: IntegrationBroker,
    ) {
      entered.resolve(undefined);
      await release.promise;
      await Reflect.apply(open, this, []);
    });
    try {
      const building = buildContext(
        BoundedContext.singleTenant("GatedReady").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
        setup,
      );
      await entered.promise;
      const environment = environmentFor(setup);
      expect(setup.applications).toEqual([]);
      expect(serverEnvironmentAccess.openContexts(environment)).toEqual([]);
      release.resolve(undefined);
      const context = await building;
      expect(serverEnvironmentAccess.openContexts(environment)).toContain(context);
      await context.close();
      expect(serverEnvironmentAccess.openContexts(environment)).toEqual([]);
    } finally {
      release.resolve(undefined);
      spy.mockRestore();
    }
  });

  it("closes shared facilities after required integration and rollback both fail", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const registry = new ObservingSubscriptionRegistry();
    const closeRegistry = registry.close.bind(registry);
    const startup = new Error("integration open failed");
    const rollback = new Error("partial subscription close failed");
    const open = vi.spyOn(IntegrationBroker.prototype, "open").mockRejectedValueOnce(startup);
    vi.spyOn(registry, "close").mockImplementationOnce(async () => {
      await closeRegistry();
      throw rollback;
    });
    const closeFactory = vi.spyOn(factory, "close");
    try {
      const result = buildContext(
        BoundedContext.singleTenant("FailingIntegration").withSubscriptionRegistry(registry),
        setup,
      );
      const failed = await result.catch((error: unknown) => error);
      expect(aggregateLeaves(failed)).toEqual([startup, rollback]);
      const failedBuilder = setup.failedBuilders.pop();
      if (failedBuilder === undefined) throw new Error("Expected a failed Application builder.");
      await failedBuilder.close();
      await environmentFor(setup).close();
      expect(closeFactory).toHaveBeenCalledOnce();
      expect(serverEnvironmentAccess.openContexts(environmentFor(setup))).toEqual([]);
      await expect(
        buildContext(BoundedContext.singleTenant("AfterIntegrationFailure"), setup),
      ).rejects.toThrow();
    } finally {
      open.mockRestore();
    }
  });

  it("waits for failed pre-context bus shutdown and retains its cleanup error", async () => {
    const setup = createTestSetup();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const cleanup = new Error("bus close failed");
    const close: unknown = Reflect.get(SingleProcessServerRuntime.prototype, "close");
    if (typeof close !== "function") throw new Error("Expected runtime close method.");
    let gated = false;
    const spy = vi
      .spyOn(SingleProcessServerRuntime.prototype, "close")
      .mockImplementation(async function (this: SingleProcessServerRuntime) {
        if (!gated) {
          gated = true;
          entered.resolve(undefined);
          await release.promise;
          await Reflect.apply(close, this, []);
          throw cleanup;
        }
        await Reflect.apply(close, this, []);
      });
    const instance = new StandaloneAssignee();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
    ]);
    try {
      let settled = false;
      const result = buildContext(
        BoundedContext.singleTenant("BusCleanup")

          .addAssignee(instance)
          .addAssignee(instance),
        setup,
      ).then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      await entered.promise;
      expect(settled).toBe(false);
      release.resolve(undefined);
      const failure = await result;
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toContain(cleanup);
    } finally {
      release.resolve(undefined);
      spy.mockRestore();
    }
  });

  it("preserves registration and asynchronous cleanup failures", async () => {
    const setup = createTestSetup();
    const registry = new ObservingSubscriptionRegistry();
    const cleanup = new Error("registry close failed");
    vi.spyOn(registry, "close").mockRejectedValueOnce(cleanup);
    const instance = new StandaloneAssignee();
    registerStandaloneMetadata([
      standaloneReceiver(
        StandaloneAssignee,
        "command-assignment",
        "assign",
        AssignReviewTaskSchema,
        [ReviewTaskAssignedSchema],
      ),
    ]);
    const failure = await buildContext(
      BoundedContext.singleTenant("RegistrationFailure")
        .withSubscriptionRegistry(registry)
        .addAssignee(instance)
        .addAssignee(instance),
      setup,
    ).catch((error: unknown) => error);
    expect(aggregateLeaves(failure)).toContain(cleanup);
    expect(
      aggregateLeaves(failure).some(
        (error) =>
          error instanceof Error && error.message.includes("Standalone command receptors conflict"),
      ),
    ).toBe(true);
    const failedBuilder = setup.failedBuilders.pop();
    if (failedBuilder !== undefined) await failedBuilder.close();
    const failedEnvironment = setup.failedEnvironments.pop();
    if (failedEnvironment !== undefined) await failedEnvironment.close();
  });

  it("does not open repository storage during registration", async () => {
    const setup = createTestSetup();
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);

    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    expect(context.registeredRepositories()).toHaveLength(1);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toEqual([]);
  });

  it("returns only this context's exact registered repository without opening storage", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    expectTypeOf(context.getRepository(TaskAggregate)).toEqualTypeOf<
      Repository<typeof TaskAggregate>
    >();
    expect(context.getRepository(TaskAggregate)).toBe(repository);
    const SameName = class TaskAggregate extends Aggregate<string, typeof ProjectStateSchema> {};
    expect(() => context.getRepository(SameName)).toThrow(/not registered/);
    expect(() => context.getRepository(DuplicateTaskAggregate)).toThrow(/not registered/);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toEqual([]);
    const closing = context.close();
    expect(() => context.getRepository(TaskAggregate)).toThrow(/closing|closed/);
    await closing;
    const other = await buildContext(
      BoundedContext.singleTenant("Other").add(
        new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
      ),
      setup,
    );
    expect(repository).not.toBe(other.getRepository(TaskAggregate));
    await other.close();
  });

  it("retrieves the actual repository assembled from generated handlers", async () => {
    const setup = createTestSetup();
    registerGeneratedMetadata([
      { entityType: GeneratedTaskAggregate, stateSchema: ProjectStateSchema, handlers: [] },
    ]);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")

        .add(GeneratedTaskAggregate),
      setup,
    );
    expect(context.getRepository(GeneratedTaskAggregate).entityType).toBe(GeneratedTaskAggregate);
    await context.close();
  });

  it("rejects duplicate repository states during Application preflight", async () => {
    const setup = createTestSetup();
    const firstTaskRepository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const secondTaskRepository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const duplicateStateRepository = new Repository({
      entityType: DuplicateTaskAggregate,
      schema: ProjectStateSchema,
    });

    await expect(
      buildContext(
        BoundedContext.singleTenant("Tasks").add(firstTaskRepository).add(secondTaskRepository),
        setup,
      ),
    ).rejects.toThrow(
      "Entity state type.googleapis.com/entity_metadata.ProjectState is registered in both Tasks and Tasks.",
    );

    await expect(
      buildContext(
        BoundedContext.singleTenant("Tasks").add(firstTaskRepository).add(duplicateStateRepository),
        setup,
      ),
    ).rejects.toThrow(
      "Entity state type.googleapis.com/entity_metadata.ProjectState is registered in both Tasks and Tasks.",
    );
  });

  it("rejects structural repository lookalikes before registration", () => {
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const structuralRepository = {
      entityType: repository.entityType,
      entityFamily: repository.entityFamily,
      stateSchema: repository.stateSchema,
      metadata: repository.metadata,
      stateFullTypeName: repository.stateFullTypeName,
      idField: repository.idField,
      snapshot: repository.snapshot,
    } as unknown as Repository<typeof TaskAggregate>;

    expect(() => BoundedContext.singleTenant("Tasks").add(structuralRepository)).toThrow(
      "BoundedContextBuilder.add(repository) requires a Repository instance.",
    );
  });

  it("uses captured repository metadata instead of virtual getters for registration", async () => {
    const setup = createTestSetup();
    const projectionMetadata = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    }).metadata;
    class SpoofingRepository extends Repository<typeof TaskAggregate> {
      constructor() {
        super({
          entityType: TaskAggregate,
          schema: ProjectStateSchema,
        });
      }

      override get metadata(): Repository<typeof TaskAggregate>["metadata"] {
        return projectionMetadata as unknown as Repository<typeof TaskAggregate>["metadata"];
      }

      override get stateFullTypeName(): Repository<typeof TaskAggregate>["stateFullTypeName"] {
        return ProjectOverviewStateSchema.typeName as Repository<
          typeof TaskAggregate
        >["stateFullTypeName"];
      }
    }

    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const spoofingRepository = new SpoofingRepository();
    const projectionRepository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(spoofingRepository).add(projectionRepository),
      setup,
    );

    const repositories = context.registeredRepositories();
    expect(repositories.map((repository) => repository.stateFullTypeName)).toEqual([
      ProjectStateSchema.typeName,
      ProjectOverviewStateSchema.typeName,
    ]);
    expect(repositories[0]).not.toBe(spoofingRepository);
    expect(repositories[1]).not.toBe(projectionRepository);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
  });

  it("defers repository provider failures until an operation selects storage", async () => {
    const setup = createTestSetup();
    const storageFactory = new FailingStorageFactory(6, ProjectOverviewStateSchema.typeName);
    await configureStorage(setup, storageFactory);
    const aggregateRepository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const projectionRepository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });

    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(aggregateRepository).add(projectionRepository),
      setup,
    );

    expect(context.registeredRepositories()).toHaveLength(2);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
    expect(storageFactory.creationsFor(ProjectOverviewStateSchema.typeName)).toHaveLength(0);
  });

  it("aborts retained domain and System buses when dispatcher registration throws", async () => {
    const setup = createTestSetup();
    for (const schema of [ProjectOverviewStateSchema, EntityLog.EntityStateChangedSchema]) {
      const storageFactory = new ObservingStorageFactory([]);
      await configureStorage(setup, storageFactory);
      let schemaReads = 0;
      const dispatcher: EventDispatcher = {
        messageSchemas: () => {
          schemaReads++;
          if (schemaReads > 2) throw new Error(`Registration failed for ${schema.typeName}.`);
          return [schema];
        },
        dispatch: () => Promise.resolve(),
      };

      await expect(
        buildContext(BoundedContext.singleTenant("Tasks").addEventDispatcher(dispatcher), setup),
      ).rejects.toThrow(`Registration failed for ${schema.typeName}.`);
      expect(storageFactory.storages.every((storage) => !storage.isOpen())).toBe(true);
    }
  });

  it("preserves a dispatcher registration failure without opening System event storage", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([], [1]);
    await configureStorage(setup, storageFactory);
    const primary = new Error("System dispatcher registration failed.");
    let schemaReads = 0;
    const dispatcher: EventDispatcher = {
      messageSchemas: () => {
        schemaReads++;
        if (schemaReads > 2) throw primary;
        return [EntityLog.EntityStateChangedSchema];
      },
      dispatch: () => Promise.resolve(),
    };

    let failure: unknown;
    try {
      await buildContext(
        BoundedContext.singleTenant("Tasks").persistSystemEvents().addEventDispatcher(dispatcher),
        setup,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(primary);
    expect(storageFactory.creationsFor(EventSchema.typeName)).toHaveLength(0);
  });

  it("reports dispatcher registration and awaited EventStore cleanup failures together", async () => {
    const setup = createTestSetup();
    const primary = new Error("dispatcher registration failed");
    const cleanup = new Error("EventStore cleanup failed");
    const closeStore: unknown = Reflect.get(EventStore.prototype, "close");
    if (typeof closeStore !== "function") throw new Error("Expected EventStore close method.");
    const close = vi.spyOn(EventStore.prototype, "close").mockImplementationOnce(async function (
      this: EventStore,
    ) {
      await Reflect.apply(closeStore, this, []);
      throw cleanup;
    });
    let schemaReads = 0;
    const dispatcher: EventDispatcher = {
      messageSchemas: () => {
        schemaReads++;
        if (schemaReads > 2) throw primary;
        return [EntityLog.EntityStateChangedSchema];
      },
      dispatch: () => Promise.resolve(),
    };

    try {
      let failure: unknown;
      try {
        await buildContext(
          BoundedContext.singleTenant("Tasks").persistSystemEvents().addEventDispatcher(dispatcher),
          setup,
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(AggregateError);
      const errors = (failure as AggregateError).errors.flatMap((error: unknown): unknown[] =>
        error instanceof AggregateError ? (error.errors as unknown[]) : [error],
      );
      expect(errors).toEqual(expect.arrayContaining([primary, cleanup]));
    } finally {
      close.mockRestore();
    }
  });

  it("builds without preparing storage for every registered repository", async () => {
    const setup = createTestSetup();
    const storageFactory = new FailingStorageFactory(7, ProcessManagerStateSchema.typeName, [5]);
    await configureStorage(setup, storageFactory);
    const aggregateRepository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const projectionRepository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });
    const processManagerRepository = new Repository({
      entityType: TaskProcessManager,
      schema: ProcessManagerStateSchema,
    });

    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(aggregateRepository)
        .add(projectionRepository)
        .add(processManagerRepository),
      setup,
    );

    expect(context.registeredRepositories()).toHaveLength(3);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
    expect(storageFactory.creationsFor(ProjectOverviewStateSchema.typeName)).toHaveLength(0);
    expect(storageFactory.creationsFor(ProcessManagerStateSchema.typeName)).toHaveLength(0);
  });

  it("keeps add and remove chainable while maintaining the registration list", () => {
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const builder = BoundedContext.singleTenant("Tasks");

    expect(builder.add(repository)).toBe(builder);
    expect(builder.remove(repository)).toBe(builder);
    expect(builder).toBeInstanceOf(BoundedContextBuilder);
  });

  it("closes owned buses, stand, event store, repository storage, and tenant index once", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([]);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const context = await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);

    await context.close();
    await context.close();

    await expect(
      context.commandBus().post(createProjectionCommand("command-closed")),
    ).rejects.toMatchObject({
      operation: "enqueue",
      state: "closed",
    });
    expect(() => context.stand().stateTypes()).toThrow("Stand is closed.");
    expect(storageFactory.storages.every((storage) => !storage.isOpen())).toBe(true);
    expect(storageFactory.isOpen()).toBe(true);
  });

  it("keeps the provider tenant catalog independent of repository registration", async () => {
    const setup = createTestSetup();
    const storageFactory = new FailingStorageFactory(6, ProjectStateSchema.typeName);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });

    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(repository),
      setup,
      new TestTenantIndex(),
    );
    const tenantIndex = requireTenantDirectory(internalTenantIndex(context));

    await tenantIndex.keep(tenant("tenant-a"));
    await expect(tenantIndex.all()).resolves.toEqual([tenant("tenant-a")]);
    expect(storageFactory.creationsFor(ProjectStateSchema.typeName)).toHaveLength(0);
  });

  it("closes a custom subscription registry on failed Application assembly", async () => {
    const setup = createTestSetup();
    const registry = new ObservingSubscriptionRegistry();
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const existing = await buildContext(
      BoundedContext.singleTenant("Existing").add(repository),
      setup,
    );
    const builder = BoundedContext.singleTenant("Tasks")
      .withSubscriptionRegistry(registry)
      .add(repository);

    try {
      await expect(buildContext(builder, setup)).rejects.toThrow(
        "already registered with Bounded Context",
      );
      expect(registry.closeCalls).toBe(1);

      const rebuilt = await buildContext(
        BoundedContext.singleTenant("Tasks").add(
          new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
        ),
        setup,
      );
      expect(boundedContextAccess.subscriptionRegistry(rebuilt)).not.toBe(registry);
      await rebuilt.close();
    } finally {
      await existing.close();
    }
  });

  it("starts one Stand registry reconciliation after repository registration", async () => {
    const setup = createTestSetup();
    const registry = new ObservingSubscriptionRegistry();
    const context = await buildContext(
      BoundedContext.singleTenant("StandReconciliation").withSubscriptionRegistry(registry),
      setup,
    );

    await vi.waitFor(() => {
      expect(registry.snapshotCalls).toBe(1);
    });
    await context.close();
  });

  it("waits for in-flight direct Stand updates before closing subscriptions", async () => {
    const setup = createTestSetup();
    const storageFactory = new DelayingStorageFactory();
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewStateSchema,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const deliveries: string[] = [];
    context.stand().subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        if (update.kind === "state") deliveries.push(update.state.name);
      },
      error: () => undefined,
    });

    const update = context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-in-flight",
        name: "In Flight",
        priority: 1,
      }),
    );
    await storageFactory.writeStarted;
    const close = context.stand().close();

    expect(() => context.stand().stateTypes()).toThrow("Stand is closed.");

    storageFactory.releaseWrite();
    await update;
    await close;

    expect(deliveries).toEqual(["In Flight"]);
    await expect(
      context.stand().update(
        ProjectOverviewStateSchema,
        create(ProjectOverviewStateSchema, {
          id: "task-rejected",
          name: "Rejected",
          priority: 1,
        }),
      ),
    ).rejects.toThrow("Stand is closed.");
  });

  it("keeps resources open until an entered delivery settles", async () => {
    const setup = createTestSetup();
    await configureStorage(setup, new InMemoryStorageFactory());
    const repository = new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema });
    const context = await buildContext(
      BoundedContext.singleTenant("EnteredDeliveryClose").add(repository),
      setup,
    );
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const delivery = boundedContextAccess.trackDelivery(context, async () => {
      entered.resolve(undefined);
      await release.promise;
    });
    await entered.promise;
    const closing = context.close();
    let settled = false;
    void closing.then(() => {
      settled = true;
    });
    try {
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(setup.applications).toHaveLength(1);
    } finally {
      release.resolve(undefined);
      await Promise.all([delivery, closing]);
    }
    const next = await buildContext(
      BoundedContext.singleTenant("SameStateAfterClosing").add(
        new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema }),
      ),
      setup,
    );
    await next.close();
  });

  it("leaves a newly notified shared row pending while one recipient closes", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    createGeneratedRegistryFixture([aggregateDeliveryRegistry(DeliveryTaskAggregate)]);
    const closingContext = await buildContext(
      BoundedContext.singleTenant("ClosingRecipient")

        .add(DeliveryTaskAggregate),
      setup,
    );
    const sibling = await buildContext(
      BoundedContext.singleTenant("HealthySibling").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewStateSchema }),
      ),
      setup,
    );
    const durable = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const row = await persistDescriptorRow({
      environment: environmentFor(setup),
      descriptor: internalDeliveryDescriptor(closingContext),
      storageFactory: factory,
      targetTypeUrl: TypeUrl.from(ProjectStateSchema),
      targetId: "pending-close",
      signalId: "pending-close-command",
      label: "HANDLE_COMMAND",
      signal: AnyPacker.pack(
        CommandSchema,
        createAggregateCommand("pending-close-command", "pending-close"),
      ),
      shard: ShardIndex.single(),
    });
    const release = Promise.withResolvers<undefined>();
    const closeStand = vi.spyOn(Stand.prototype, "close").mockImplementation(() => release.promise);
    const closing = closingContext.close();
    try {
      durable.wake(row.shard);
      await durable.whenIdle();
      expect(
        (await durable.inbox.read(row.shard, { statuses: ["TO_DELIVER"] })).some(
          (message) => message.id.value === row.id.value,
        ),
      ).toBe(true);
      expect(
        await sibling
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["pending-close"] })
          .then((rows) => rows[0]?.state),
      ).toBeUndefined();
    } finally {
      release.resolve(undefined);
      await closing;
      closeStand.mockRestore();
      await sibling.close();
    }
  });

  it("keeps a persisted ordinary Inbox row pending when lazy preparation fails", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    createGeneratedRegistryFixture([aggregateDeliveryRegistry(DeliveryTaskAggregate)]);
    const context = await buildContext(
      BoundedContext.singleTenant("LazyInboxDelivery")

        .add(DeliveryTaskAggregate),
      setup,
      undefined,
      { createStorageStructures: false, startSubscriptionMonitoring: false },
    );
    const durable = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const row = await persistDescriptorRow({
      environment: environmentFor(setup),
      descriptor: internalDeliveryDescriptor(context),
      storageFactory: factory,
      targetTypeUrl: TypeUrl.from(ProjectStateSchema),
      targetId: "pending-preparation",
      signalId: "pending-preparation-command",
      label: "HANDLE_COMMAND",
      signal: AnyPacker.pack(
        CommandSchema,
        createAggregateCommand("pending-preparation-command", "pending-preparation"),
      ),
      shard: ShardIndex.single(),
    });
    const failure = new Error("temporary delivery preparation failure");
    preparationProbe(factory).prepareEntity.mockRejectedValueOnce(failure);
    try {
      await expect(
        boundedContextAccess.trackDelivery(context, () =>
          boundedContextAccess.delivery(context).deliver(row, undefined),
        ),
      ).rejects.toBe(failure);
      expect(
        (await durable.inbox.read(row.shard, { statuses: ["TO_DELIVER"] })).some(
          (message) => message.id.value === row.id.value,
        ),
      ).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("delivers a retained Inbox row when its recipient finishes startup", async () => {
    const setup = createTestSetup();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    createGeneratedRegistryFixture([aggregateDeliveryRegistry(DeliveryTaskAggregate)]);
    const seedDelivery = new CoreDelivery({
      context: { name: "__System_Delivery__", multitenant: false },
      storageFactory: factory,
    });
    const command = createAggregateCommand("retained-before-start", "retained-target");
    const written = await seedDelivery.inbox.receive({
      inboxId: {
        targetTypeUrl: TypeUrl.from(ProjectStateSchema),
        targetId: Identifiers.pack("string", "retained-target"),
      },
      signalId: command.id?.uuid ?? "retained-before-start",
      label: "HANDLE_COMMAND",
      signal: AnyPacker.pack(CommandSchema, command),
      shard: ShardIndex.single(),
      status: "TO_DELIVER",
      whenReceived: timestampFromDate(new Date("2026-08-04T12:00:00.000Z")),
      version: 1n,
    });
    expect(written.signalId).toBe(command.id?.uuid);

    await seedDelivery.close();
    const context = await buildContext(
      BoundedContext.singleTenant("RetainedStartup").add(DeliveryTaskAggregate),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    try {
      await delivery.whenIdle();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["retained-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(create(ProjectStateSchema, { id: "retained-target", name: "Task Ready" }));
      const pending = await delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER"],
        limit: 100,
      });
      expect(pending.some((row) => row.id.value === written.id.value)).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("attempts every bounded-context close and reports aggregate failure", async () => {
    const setup = createTestSetup();
    const storageFactory = new ObservingStorageFactory([], [1, 2]);
    await configureStorage(setup, storageFactory);
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectStateSchema,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    const closeFailure = await context.close().then(
      () => {
        throw new Error("Expected BoundedContext close to fail.");
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(AggregateError);
        return error as AggregateError;
      },
    );

    expect(closeFailure).toBeInstanceOf(AggregateError);
    expect(closeFailure).toMatchObject({
      message: "BoundedContext close failed.",
    });
    await expect(context.close()).resolves.toBeUndefined();
    expect(closeFailure.errors.map((error: Error) => error.message)).toEqual([
      "Cannot close record storage.",
    ]);
    expect(storageFactory.storages.every((storage) => !storage.isOpen())).toBe(true);
  });

  it("waits for an entered Stand close without imposing a context deadline", async () => {
    const setup = createTestSetup();
    vi.useFakeTimers();
    const release = Promise.withResolvers<undefined>();
    const closeStand = vi.spyOn(Stand.prototype, "close").mockImplementation(() => release.promise);
    const context = await buildContext(BoundedContext.singleTenant("Tasks"), setup);
    try {
      const close = context.close();
      await vi.advanceTimersByTimeAsync(5_001);
      let settled = false;
      void close
        .finally(() => {
          settled = true;
        })
        .catch(() => undefined);
      await Promise.resolve();
      expect(settled).toBe(false);
      release.resolve(undefined);
      await expect(close).resolves.toBeUndefined();
    } finally {
      closeStand.mockRestore();
      vi.useRealTimers();
    }
  });

  it("closes Stand before the registry without an internal tenant-record storage", async () => {
    const setup = createTestSetup();
    const order: string[] = [];
    const storageFactory = new OrderedStorageFactory(order);
    await configureStorage(setup, storageFactory);
    const registry = new OrderedFailingRegistry(order);
    const closeStand = vi.spyOn(Stand.prototype, "close").mockImplementation(async function () {
      order.push("stand");
      await Promise.resolve();
      throw new Error("Stand close failed.");
    });
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskAggregate, schema: ProjectStateSchema })),
      setup,
    );

    try {
      await expect(context.close()).rejects.toMatchObject({
        message: "BoundedContext close failed.",
      });
      expect(order.indexOf("stand")).toBeLessThan(order.indexOf("registry"));
      expect(order).not.toContain("storage:__spine/Tasks/tenants");
    } finally {
      closeStand.mockRestore();
      vi.spyOn(registry, "close").mockImplementation(() =>
        InMemorySubscriptionRegistry.prototype.close.call(registry),
      );
      const application = setup.applications.pop();
      if (application !== undefined) await application.close();
    }
  });

  it("drains accepted domain work through the System bus before terminal cleanup", async () => {
    const setup = createTestSetup();
    const order: string[] = [];
    const domainHandleFailure = new Error("domain Stand close failed");
    const systemHandleFailure = new Error("System Stand close failed");
    const registryFailure = new Error("registry close failed");
    const storageFactory = new OrderedStorageFactory(order);
    await configureStorage(setup, storageFactory);
    const registry = new OrderedFailingRegistry(order, registryFailure);
    let releaseCommand!: () => void;
    const commandReleased = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });
    const systemDispatcher = createEventDispatcher([EntityLog.EntityStateChangedSchema], () => {
      order.push("system event dispatched");
    });
    const commandDispatcher = createCommandDispatcher([AssignReviewTaskSchema], async () => {
      order.push("domain command accepted");
      await commandReleased;
      await (
        boundedContextAccess as unknown as {
          postSystemEvent(context: BoundedContext, event: Event): Promise<void>;
        }
      ).postSystemEvent(
        context,
        create(EventSchema, {
          id: { value: "terminal-system-event" },
          context: create(EventContextSchema, {
            producerId: Identifiers.pack("string", "task-1"),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            EntityLog.EntityStateChangedSchema,
            create(EntityLog.EntityStateChangedSchema, {
              entity: {
                id: AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "task-1" }),
                ),
                typeUrl: TypeUrl.from(ProjectOverviewStateSchema),
              },
              newState: AnyPacker.pack(
                ProjectOverviewStateSchema,
                create(ProjectOverviewStateSchema, { id: "task-1", name: "Closed", priority: 1 }),
              ),
              signalId: [
                {
                  id: AnyPacker.pack(
                    StringValueSchema,
                    create(StringValueSchema, { value: "terminal-command" }),
                  ),
                  typeUrl: TypeUrl.from(StringValueSchema),
                },
              ],
            }),
          ),
        }),
      );
      order.push("domain command finished");
    });
    const closeStand = vi.spyOn(Stand.prototype, "close").mockImplementation(function () {
      const role = order.includes("domain Stand close") ? "System" : "domain";
      order.push(`${role} Stand close`);
      return Promise.reject(role === "domain" ? domainHandleFailure : systemHandleFailure);
    });
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .withSubscriptionRegistry(registry)
        .addCommandDispatcher(commandDispatcher)
        .addEventDispatcher(systemDispatcher),
      setup,
    );

    try {
      await requireTenantDirectory(context.tenantIndex).keep(tenant("tenant-a"));
      const command = context
        .commandBus()
        .post(createProjectionCommand("terminal-command", "task-1", tenant("tenant-a")));
      await vi.waitFor(() => {
        expect(order).toEqual(["domain command accepted"]);
      });
      const firstClose = context.close();
      const secondClose = context.close();
      expect(secondClose).toBe(firstClose);
      releaseCommand();
      await expect(command).resolves.toBeUndefined();
      const failure = await firstClose.then(
        () => {
          throw new Error("Expected terminal close to fail.");
        },
        (error: unknown) => error,
      );

      expect(order).toEqual([
        "domain command accepted",
        "system event dispatched",
        "domain command finished",
        "domain Stand close",
        "System Stand close",
        "registry",
      ]);
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([
        domainHandleFailure,
        systemHandleFailure,
        registryFailure,
      ]);
      await expect(secondClose).rejects.toBe(failure);
      expect(registry.closeCalls).toBe(1);
      await expect(
        context.commandBus().post(createProjectionCommand("late-command")),
      ).rejects.toThrow("server runtime is closed");
      await expect(context.eventBus().post(createProjectionEvent("late-event"))).rejects.toThrow(
        "server runtime is closed",
      );
      await expect(
        context
          .eventBus()
          .post(createProjectionEvent("late-tenant-event", "task-1", tenant("tenant-a"))),
      ).rejects.toThrow("server runtime is closed");
      expect(boundedContextAccess.systemPairing(context)).toBeDefined();
      expect(boundedContextAccess.tenantIndex(context)).toBeDefined();
      expect(boundedContextAccess.storageFactory(context)).toBe(storageFactory);
      expect(boundedContextAccess.delivery(context)).toBeDefined();
      expect(boundedContextAccess.subscriptionRegistry(context)).toBe(registry);
      expect(boundedContextAccess.loggerFor(context)).toBeDefined();
    } finally {
      closeStand.mockRestore();
      vi.spyOn(registry, "close").mockImplementation(() =>
        InMemorySubscriptionRegistry.prototype.close.call(registry),
      );
      const application = setup.applications.pop();
      if (application !== undefined) await application.close();
    }
  });

  it("does not expose repository, delivery, gRPC, or transport APIs on BoundedContext", async () => {
    const setup = createTestSetup();
    const context = await buildContext(BoundedContext.singleTenant("Tasks"), setup);
    const forbiddenMembers = [
      "repositories",
      "register",
      "registerRepository",
      "storage",
      "storageFactory",
      "delivery",
      "grpc",
      "transport",
      "importBus",
      "systemContext",
      "repositoryLifecycle",
      "openStorage",
      "dispatch",
      "invoke",
    ];

    for (const member of forbiddenMembers) {
      expect(member in context).toBe(false);
      expect(Object.hasOwn(context, member)).toBe(false);
    }
  });
});

class ObservingStorageFactory extends InMemoryStorageFactory {
  readonly creations: StorageCreation[] = [];
  readonly storages: RecordStorage<unknown, Message>[] = [];
  #creationCount = 0;

  constructor(
    private readonly observed: string[],
    private readonly throwOnCloseCreations: readonly number[] = [],
  ) {
    super();
  }

  creationsFor(typeName: string): readonly StorageCreation[] {
    return this.creations.filter(
      (creation) => creation.recordSpec.sourceType.typeName === typeName,
    );
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    this.#creationCount += 1;
    this.creations.push({ context, recordSpec: eraseRecordSpec(recordSpec) });
    const storage = this.throwOnCloseCreations.includes(this.#creationCount)
      ? new ThrowingCloseRecordStorage(context, recordSpec, this.observed)
      : new ObservingRecordStorage(context, recordSpec, this.observed);
    this.storages.push(eraseRecordStorage(storage));
    return storage;
  }
}

class DelayingStorageFactory extends InMemoryStorageFactory {
  readonly writeStarted: Promise<void>;
  #startWrite: (() => void) | undefined;
  #finishWrite: (() => void) | undefined;
  #writeFinished: Promise<void>;
  #delayed = false;

  constructor() {
    super();
    this.writeStarted = new Promise((resolve) => {
      this.#startWrite = resolve;
    });
    this.#writeFinished = new Promise((resolve) => {
      this.#finishWrite = resolve;
    });
  }

  releaseWrite(): void {
    this.#finishWrite?.();
  }

  // The protected storage seam intentionally returns unknown; this test fixture
  // narrows only the fields it decorates.
  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as {
      readonly current: EntityRecordStorage<unknown>;
      readonly events: unknown;
      readonly states: unknown;
      close(): void;
    };
    const current = storage.current;
    const write = current.write.bind(current);
    vi.spyOn(current, "write").mockImplementation(async (record) => {
      if (!this.#delayed) {
        this.#delayed = true;
        this.#startWrite?.();
        await this.#writeFinished;
      }
      await write(record);
    });
    return storage;
  }
}

class ObservingSubscriptionRegistry extends InMemorySubscriptionRegistry {
  closeCalls = 0;
  snapshotCalls = 0;

  override snapshot() {
    this.snapshotCalls += 1;
    return super.snapshot();
  }

  override async close(): Promise<void> {
    this.closeCalls += 1;
    await super.close();
  }
}

class OrderedFailingRegistry extends InMemorySubscriptionRegistry {
  closeCalls = 0;

  constructor(
    private readonly order: string[],
    private readonly failure = new Error("Registry close failed."),
  ) {
    super();
  }

  override close(): Promise<void> {
    this.closeCalls += 1;
    this.order.push("registry");
    return Promise.reject(this.failure);
  }
}

class OrderedStorageFactory extends InMemoryStorageFactory {
  constructor(private readonly order: string[]) {
    super();
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    return new OrderedRecordStorage(context, recordSpec, this.order);
  }
}

class OrderedRecordStorage<I, R extends Message> extends InMemoryRecordStorage<I, R> {
  readonly #contextName: string;

  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    private readonly order: string[],
  ) {
    super(context, recordSpec);
    this.#contextName = context.name;
  }

  override close(): void {
    super.close();
    this.order.push(`storage:${this.#contextName}`);
  }
}

class FailingStorageFactory extends ObservingStorageFactory {
  constructor(
    _failedAttempt: number,
    private readonly failedTypeName: string,
    throwOnCloseCreations: readonly number[] = [],
  ) {
    super([], throwOnCloseCreations);
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    if (recordSpec.sourceType.typeName === this.failedTypeName) {
      throw new Error(`Cannot open storage for "${this.failedTypeName}".`);
    }
    return super.onCreateRecordStorage(context, recordSpec);
  }
}

class ObservingRecordStorage<I, R extends Message> extends InMemoryRecordStorage<I, R> {
  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    private readonly observed: string[],
  ) {
    super(context, recordSpec);
  }

  protected override async writeRecord(
    record: ReturnType<RecordSpec<I, R>["materialize"]>,
  ): Promise<void> {
    this.#observe(record);
    await super.writeRecord(record);
  }

  protected override async writeAllRecords(
    records: readonly ReturnType<RecordSpec<I, R>["materialize"]>[],
  ): Promise<void> {
    for (const record of records) {
      this.#observe(record);
    }
    await super.writeAllRecords(records);
  }

  protected override async compareAndSetRecord(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    const applied = await super.compareAndSetRecord(id, expected, next);
    if (applied && next !== undefined) this.#observe(next);
    return applied;
  }

  #observe(record: ReturnType<RecordSpec<I, R>["materialize"]>): void {
    const candidate = record.record as { id?: { value?: string } };
    this.observed.push(`store:${candidate.id?.value ?? "missing"}`);
  }
}

class ThrowingCloseRecordStorage<I, R extends Message> extends ObservingRecordStorage<I, R> {
  override close(): void {
    super.close();
    throw new Error("Cannot close record storage.");
  }
}

function createCommandDispatcher(
  schemas: readonly GenMessage<Message>[],
  onDispatch: (command: ReturnType<typeof createProjectionCommand>) => void | Promise<void>,
): CommandDispatcher {
  return {
    messageSchemas: () => schemas,
    dispatch: (command) => Promise.resolve(onDispatch(command)),
  };
}

function createEventDispatcher(
  schemas: readonly GenMessage<Message>[],
  onDispatch: (event: ReturnType<typeof createProjectionEvent>) => void | Promise<void>,
): EventDispatcher {
  return {
    messageSchemas: () => schemas,
    dispatch: (event) => Promise.resolve(onDispatch(event)),
  };
}

function createProjectionCommand(id: string, targetId = "task-1", tenantId?: TenantId) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined ? {} : { tenantId }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      AssignReviewTaskSchema,
      create(AssignReviewTaskSchema, { id: targetId, name: "Task" }),
    ),
  });
}

function createAggregateCommand(id: string, targetId = "task-ready", tenantId?: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined
          ? {}
          : {
              tenantId: create(TenantIdSchema, {
                kind: { case: "value", value: tenantId },
              }),
            }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      AssignReviewTaskSchema,
      create(AssignReviewTaskSchema, { id: targetId, name: "Task Ready" }),
    ),
  });
}

function createScheduleReviewTask(id: string, targetId = "task-ready") {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      ScheduleReviewTaskSchema,
      create(ScheduleReviewTaskSchema, { id: targetId, name: "Task Ready" }),
    ),
  });
}

function createProjectionEvent(id: string, targetId = "task-1", tenantId?: TenantId) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      ...(tenantId === undefined
        ? {}
        : {
            origin: {
              case: "importContext" as const,
              value: create(ActorContextSchema, { tenantId }),
            },
          }),
      producerId: Identifiers.pack("string", "review-task-1"),
      version: create(VersionSchema, { number: 1 }),
    }),
    message: AnyPacker.pack(
      ReviewTaskAssignedSchema,
      create(ReviewTaskAssignedSchema, { id: targetId, name: "Task" }),
    ),
  });
}

function createReviewTaskAssigned(id: string, targetId = "task-1") {
  return createProjectionEvent(id, targetId);
}

interface ReceiverConstructor {
  readonly name: string;
  readonly prototype: unknown;
}
const registeredReceiverClasses = new Set<ReceiverConstructor>();

function registerTestMetadata(metadata: SpineMetadata, moduleId: string): void {
  const receivers = metadata.receivers.filter((receiver) => {
    const constructor = receiver.receiverType as ReceiverConstructor;
    if (registeredReceiverClasses.has(constructor)) return false;
    registeredReceiverClasses.add(constructor);
    return true;
  });
  registerSpineMetadata({ receivers }, moduleId);
}

function createGeneratedRegistryFixture(
  receivers: readonly {
    readonly entityType: GeneratedEntityHandlerGroup["receiverType"];
    readonly stateSchema: GenMessage<Message>;
    readonly handlers: readonly {
      readonly kind:
        | "command-assignment"
        | "command-reaction"
        | "event-subscription"
        | "state-subscription"
        | "event-reaction";
      readonly methodName: string;
      readonly input: {
        readonly schema: GenMessage<Message>;
        readonly origin: "domestic" | "external";
      };
      readonly outcomes: {
        readonly returned: readonly GenMessage<Message>[];
        readonly thrown: readonly GenMessage<Message>[];
      };
      readonly parameterCount: 1 | 2;
    }[];
  }[],
): void {
  registerTestMetadata(
    {
      receivers: receivers.map(({ entityType, ...receiver }) =>
        Object.freeze({ receiverKind: "entity" as const, receiverType: entityType, ...receiver }),
      ),
    },
    "test:generated-receiver",
  );
}

function registerGeneratedMetadata(
  receivers: Parameters<typeof createGeneratedRegistryFixture>[0],
): void {
  createGeneratedRegistryFixture(receivers);
}

function registerStandaloneMetadata(receivers: readonly object[]): void {
  registerTestMetadata({ receivers } as SpineMetadata, "test:standalone-receiver");
}

function standaloneReceiver(
  receiverType: object,
  kind:
    | "command-assignment"
    | "command-substitution"
    | "command-reaction"
    | "event-reaction"
    | "event-subscription"
    | "state-subscription",
  methodName: string,
  inputSchema: GenMessage<Message>,
  returnedSchemas: readonly GenMessage<Message>[],
  parameterCount: 1 | 2 = 1,
) {
  return Object.freeze({
    receiverKind: "standalone" as const,
    receiverType,
    handlers: Object.freeze([
      Object.freeze({
        kind,
        methodName,
        input: { schema: inputSchema, origin: "domestic" as const },
        outcomes: { returned: returnedSchemas, thrown: [] },
        parameterCount,
      }),
    ]),
  });
}

function createEntityStateChangedEvent(schema: GenMessage<Message>, state: Message): Event {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: "state-change" }),
    message: AnyPacker.pack(
      EntityLog.EntityStateChangedSchema,
      create(EntityLog.EntityStateChangedSchema, {
        entity: {
          id: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "1" })),
          typeUrl: TypeUrl.from(schema),
        },
        newState: AnyPacker.pack(schema, state as never),
        signalId: [
          {
            id: AnyPacker.pack(
              StringValueSchema,
              create(StringValueSchema, { value: "state-change" }),
            ),
            typeUrl: TypeUrl.from(StringValueSchema),
          },
        ],
      }),
    ),
  });
}

function processManagerRegistry(entityType: typeof FreshRecoveryProcessManager) {
  return {
    entityType,
    stateSchema: ProcessManagerStateSchema,
    handlers: [
      {
        kind: "command-assignment" as const,
        methodName: "assignTask",
        input: { schema: AssignReviewTaskSchema, origin: "domestic" as const },
        outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
        parameterCount: 1 as const,
      },
    ],
  };
}

function aggregateDeliveryRegistry(entityType: typeof DeliveryTaskAggregate) {
  return {
    entityType,
    stateSchema: ProjectStateSchema,
    handlers: [
      {
        kind: "command-assignment" as const,
        methodName: "assignTask",
        input: { schema: AssignReviewTaskSchema, origin: "domestic" as const },
        outcomes: { returned: [ReviewStartedSchema], thrown: [] },
        parameterCount: 1 as const,
      },
    ],
  };
}

function deliveryProcessManagerRegistry(entityType: typeof DeliveryTaskProcessManager) {
  return {
    entityType,
    stateSchema: ProcessManagerStateSchema,
    handlers: [
      {
        kind: "command-assignment" as const,
        methodName: "assignTask",
        input: { schema: ScheduleReviewTaskSchema, origin: "domestic" as const },
        outcomes: { returned: [ReviewStartedSchema], thrown: [] },
        parameterCount: 1 as const,
      },
      {
        kind: "event-reaction" as const,
        methodName: "reactToProjection",
        input: { schema: ReviewTaskAssignedSchema, origin: "domestic" as const },
        outcomes: { returned: [ReviewStartedSchema], thrown: [] },
        parameterCount: 1 as const,
      },
    ],
  };
}

function targetForShard(
  strategy: DeliveryStrategy,
  targetTypeUrl: string,
  index: number,
  prefix: string,
): string {
  for (let suffix = 0; suffix < 1_000; suffix += 1) {
    const targetId = `${prefix}-${String(suffix)}`;
    if (strategy.shardFor(Identifiers.pack("string", targetId), targetTypeUrl).index === index)
      return targetId;
  }
  throw new Error(`Could not find target for shard ${String(index)}.`);
}

async function persistDescriptorRow(input: {
  readonly descriptor: InternalDeliveryDescriptor;
  readonly environment: ServerEnvironment;
  readonly storageFactory: InMemoryStorageFactory;
  readonly targetTypeUrl: string;
  readonly targetId: string;
  readonly signalId: string;
  readonly label: "HANDLE_COMMAND" | "REACT_UPON_EVENT";
  readonly signal: Any;
  readonly shard: ShardIndex;
}): Promise<InboxMessage> {
  const written = await serverEnvironmentAccess.coreDelivery(input.environment).inbox.receive({
    inboxId: {
      targetTypeUrl: input.targetTypeUrl,
      targetId: Identifiers.pack("string", input.targetId),
    },
    signalId: input.signalId,
    label: input.label,
    signal: input.signal,
    shard: input.shard,
    status: "TO_DELIVER",
    whenReceived: timestampFromDate(new Date("2026-08-04T12:00:00.000Z")),
    version: 1n,
  });
  return written;
}

function requireRecoveryContext(context: BoundedContext | undefined): BoundedContext {
  if (context === undefined) {
    throw new Error("Expected a fresh bounded context before descriptor recovery.");
  }
  return context;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

interface StorageCreation {
  readonly context: StorageContext;
  readonly recordSpec: RecordSpec<unknown, Message>;
}

function eraseRecordSpec<I, R extends Message>(
  recordSpec: RecordSpec<I, R>,
): RecordSpec<unknown, Message> {
  return recordSpec as unknown as RecordSpec<unknown, Message>;
}

function eraseRecordStorage<I, R extends Message>(
  storage: RecordStorage<I, R>,
): RecordStorage<unknown, Message> {
  return storage as unknown as RecordStorage<unknown, Message>;
}
