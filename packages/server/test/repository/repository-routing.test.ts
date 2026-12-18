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
import { clone, create, toBinary, type Message } from "@bufbuild/protobuf";
import { AiRegistry } from "@spine-event-engine/ai";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  type Any,
  AnySchema,
  BoolValueSchema,
  DoubleValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  TimestampSchema,
  type Timestamp,
  timestampFromDate,
} from "@bufbuild/protobuf/wkt";
import {
  Ordering,
  AnyPacker,
  Identifiers,
  MessageInterfaces,
  SignalEnvelopes,
  StringifierRegistry,
} from "@spine-event-engine/core";
import {
  ActorContextSchema,
  type Command as SpineCommand,
  type CommandContext,
  CommandSchema,
  CommandContextSchema,
  CommandIdSchema,
  CommandValidationError as CommandValidationCode,
  EmailAddressSchema,
  type EventContext,
  type Event as SpineEvent,
  EventContextSchema,
  EventIdSchema,
  EventValidationError,
  EventSchema,
  InternetDomainSchema,
  MessageIdSchema,
  OriginSchema,
  RejectionEventContextSchema,
  TenantIdSchema,
  type TenantId,
  UserIdSchema,
  VersionSchema,
  type Version,
} from "@spine-event-engine/proto";
import { WorkerIdSchema } from "@spine-event-engine/proto/delivery";
import { TaskListSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_list_pb.js";
import {
  CompleteTaskSchema,
  type CreateTask,
  CreateTaskSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_commands_pb.js";
import { TaskAlreadyDone } from "../../../../examples/todo/generated/spine/examples/todo/task_rejections.js";
import {
  type TaskAlreadyDone as TaskAlreadyDoneMessage,
  TaskAlreadyDoneSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_rejections_pb.js";
import {
  TaskIdSchema as TodoIdSchema,
  TaskListIdSchema as TodoTaskListIdSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import * as TodoEvents from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import { TaskSchema as TodoTaskSchema } from "../../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";
import {
  EventStore,
  InMemoryStorageFactory,
  ColumnTypes,
  RecordColumn,
  RecordStorage,
  StorageGroup,
  type NormalizedQueryPlan,
  type RecordSpec,
  type StorageContext,
} from "@spine-event-engine/storage";
import type {
  EntityStorageConformance,
  EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import type { EntityCommitInput, EntityCommitStorage } from "@spine-event-engine/storage/provider";
import { EventStoreGroups } from "@spine-event-engine/storage/provider";
import {
  CommandDispatchedToHandlerSchema,
  EntityArchivedSchema,
  EntityCreatedSchema,
  EntityDeletedSchema,
  EntityRestoredSchema,
  EntityStateChangedSchema,
  EntityUnarchivedSchema,
  EventDispatchedToSubscriberSchema,
  EventDispatchedToReactorSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import type { ILogLayer } from "loglayer";

import {
  Aggregate,
  Agent,
  Application,
  BoundedContext,
  type BoundedContextBuilder,
  CommandRouting,
  EventRouting,
  ProcessManager,
  Projection,
  Repository,
  ServerEnvironment,
  EnvironmentType,
  type RepositoryOptions,
  type EntityOptions,
  RepositoryIdentityError,
  ShardIndex,
  Stand,
  EntityHandlers,
  HandlerRegistryIngestor,
  type EntityHandlersMetadata,
  type EventDispatcher,
  type InboxMessage,
  SpecScanner,
  StateUpdateRouting,
} from "../../src/index.js";
import {
  serverEnvironmentAccess,
  type ServerEnvironmentDelivery,
  type ServerEnvironmentSettings,
} from "../../src/server/server-environment.js";
import {
  SupportReplyDraftedSchema,
  type SupportReplyDrafted,
  SupportTicketUpdatedSchema,
  type SupportTicketUpdated,
} from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import {
  SupportReplyAgentIdSchema,
  type SupportReplyAgentId,
  SupportReplyAgentStateSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { boundedContextAccess } from "../../src/context/bounded-context.js";
import { entityHistoryAccess } from "../../src/entity/entity.js";
import { TestTenantIndex, requireTenantDirectory } from "../tenant-index-fixture.js";
import { LocalEntityInbox } from "../../src/context/entity-inbox.js";
import { CommandValidationError } from "../../src/bus/command-errors.js";
import { HandlerMetadataValues } from "../../src/handler/handler-metadata.js";
import { Delivery } from "../../src/delivery/delivery.js";
import { DeliveryMonitor } from "../../src/delivery/delivery-monitor.js";
import { InboxTargets } from "../../src/delivery/inbox.js";
import { describeEntityMetadata } from "../../src/entity/entity-metadata.js";
import {
  EntityRecords,
  entityStorageDescriptor,
  standEntityStorageDescriptor,
} from "../../src/entity/entity-storage-descriptor.js";
import { standAccess } from "../../src/stand/stand.js";
import { ReadSideFilter, type ReadSideContext } from "../../src/stand/read-side-filter.js";
import { serverTestFixturesProtoModule } from "../../test-fixtures/generated/proto-module.js";
void serverTestFixturesProtoModule;
import {
  repositoryAccess,
  repositoryReadAccess,
  RepositoryStand,
  type RepositoryView,
} from "../../src/repository/repository.js";
import { EntityQueryDescription } from "@spine-event-engine/core/codegen";
import {
  ProjectOverviewStateQuery,
  ProjectQueueStateQuery,
  ProjectStateQuery,
  ProjectStateQueryColumns,
  RegisteredProjectStateQuery,
} from "../../test-fixtures/generated/repository-routing/project_states_query.js";
import {
  type AddProjectMilestone,
  AddProjectMilestoneSchema,
  type AssignProjectAttributes,
  AssignProjectAttributesSchema,
  type CreateNumberedProject,
  CreateNumberedProjectSchema,
  type CreateProject,
  CreateProjectSchema,
  type DraftProject,
  DraftProjectSchema,
  type InviteProjectMembers,
  InviteProjectMembersSchema,
  type RegisterProject,
  RegisterProjectSchema,
  type ScheduleProjectWorkflow,
  ScheduleProjectWorkflowSchema,
} from "../../test-fixtures/generated/repository-routing/project_commands_pb.js";
import {
  type NumberedProjectCreated,
  NumberedProjectCreatedSchema,
  type ProjectCreated,
  ProjectCreatedSchema,
  type ProjectMilestoneAdded,
  ProjectMilestoneAddedSchema,
  type ProjectRegistered,
  ProjectRegisteredSchema,
  type ProjectWorkflowScheduled,
  ProjectWorkflowScheduledSchema,
  type SequencedProjectOverviewCreated,
  SequencedProjectOverviewCreatedSchema,
} from "../../test-fixtures/generated/repository-routing/project_events_pb.js";
import {
  type ProjectId as RepositoryProjectId,
  ProjectIdSchema,
  type ProjectMilestoneId,
  ProjectMilestoneIdSchema,
  type ProjectSequenceId,
  ProjectSequenceIdSchema,
} from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import {
  type ProjectMemberChanged,
  ProjectMemberChangedSchema,
  type ProjectPriorityChanged,
  ProjectPriorityChangedSchema,
} from "../../test-fixtures/generated/repository-routing/project_routing_events_pb.js";
import {
  ProjectBacklogStateSchema,
  ProjectMilestoneOverviewStateSchema,
  type ProjectMilestoneSourceState,
  ProjectMilestoneSourceStateSchema,
  ProjectMilestoneStateSchema,
  ProjectMilestoneWorkflowStateSchema,
  type ProjectOverviewState,
  ProjectOverviewStateSchema,
  ProjectQueueStateSchema,
  type ProjectState,
  ProjectStateSchema,
  type SubscribedProjectState,
  SubscribedProjectStateSchema,
  ProjectWorkflowStateSchema,
  RegisteredProjectStateSchema,
  NumberedProjectStateSchema,
  SequencedProjectOverviewStateSchema,
  SequencedProjectSourceStateSchema,
} from "../../test-fixtures/generated/repository-routing/project_states_pb.js";
import {
  type CreateFollowUpProject,
  CreateFollowUpProjectSchema,
  type CreateProjectSubmission,
  CreateProjectSubmissionSchema,
} from "../../test-fixtures/generated/repository-routing/project_validation_commands_pb.js";
// prettier-ignore
import {
  type ProjectSubmissionCreated,
  ProjectSubmissionCreatedSchema,
} from "../../test-fixtures/generated/repository-routing/project_validation_events_pb.js";
import {
  type ProjectSubmissionId,
  ProjectSubmissionIdSchema,
} from "../../test-fixtures/generated/repository-routing/project_validation_identifiers_pb.js";
import {
  AcceptedProjectSubmissionStateSchema,
  ProjectSubmissionStateSchema,
} from "../../test-fixtures/generated/repository-routing/project_validation_states_pb.js";

interface TestSetup {
  settings: ServerEnvironmentSettings;
  index: TestTenantIndex;
  seedTenants: boolean;
  seeded: boolean;
  readonly applications: Application[];
  readonly environments: ServerEnvironment[];
  readonly expectedCloseFailures: Set<Application>;
}

function createTestSetup(seedTenants: boolean): TestSetup {
  const setup: TestSetup = {
    settings: {},
    index: new TestTenantIndex(),
    seedTenants,
    seeded: false,
    applications: [],
    environments: [],
    expectedCloseFailures: new Set(),
  };
  onTestFinished(async () => {
    for (const application of setup.applications.reverse()) {
      if (!setup.expectedCloseFailures.has(application)) await application.close();
    }
  });
  return setup;
}

function environmentFor(setup: TestSetup): ServerEnvironment {
  const environment = setup.environments.at(-1);
  if (environment === undefined) throw new Error("Expected a built test Application.");
  return environment;
}

async function expectFailedApplicationClose(setup: TestSetup): Promise<void> {
  const application = setup.applications.at(-1);
  if (application === undefined) throw new Error("Expected an Application to close.");
  await expect(application.close()).rejects.toThrow("Application context close failed.");
  setup.expectedCloseFailures.add(application);
}

async function buildContext(
  builder: BoundedContextBuilder,
  setup: TestSetup,
): Promise<BoundedContext> {
  if (setup.seedTenants && !setup.seeded) {
    await Promise.all(
      [
        "first",
        "second",
        "tenant-a",
        "tenant-b",
        "tenant-command",
        "tenant-transform",
        "tenant-other",
        "pm-tenant",
        " tenant-a ",
        "a",
        "b",
      ].map((value) => setup.index.keep(createTenantId(value))),
    );
    await setup.index.keep(createTenantId("example.com", "domain"));
    await setup.index.keep(createTenantId("owner@example.com", "email"));
    setup.seeded = true;
  }
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use(setup.settings);
    })
    .build();
  const applicationBuilder = Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(setup.index)
    .add(builder);
  let application: Application;
  try {
    application = await applicationBuilder.build();
  } catch (error) {
    await applicationBuilder.close();
    await environment.close();
    throw error;
  }
  setup.applications.push(application);
  setup.environments.push(environment);
  const [context] = application.contexts();
  if (context === undefined) throw new Error("Expected a repository Bounded Context.");
  return context;
}

/**
 * Registers the subscription-visible Aggregate source used by state routing tests.
 */
async function buildStateContext(
  builder: BoundedContextBuilder,
  setup: TestSetup,
): Promise<BoundedContext> {
  return buildContext(
    builder.add(
      new Repository({
        entityType: SubscribedSourceAggregate,
        schema: SubscribedProjectStateSchema,
      }),
    ),
    setup,
  );
}

async function expectMonitoredReception(
  setup: TestSetup,
  post: () => Promise<unknown>,
  message: RegExp,
): Promise<void> {
  const failures: unknown[] = [];
  const monitor = vi
    .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
    .mockImplementation((reception) => {
      failures.push(reception.error);
      return reception.markDelivered();
    });
  try {
    await expect(post()).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(Error);
    expect((failures[0] as Error).message).toMatch(message);
  } finally {
    monitor.mockRestore();
  }
}

async function configureStorage(setup: TestSetup, factory: InMemoryStorageFactory): Promise<void> {
  setup.settings = { storageFactory: factory };
  setup.index = new TestTenantIndex();
  setup.seedTenants = false;
  setup.seeded = false;
  await Promise.resolve();
}

const GeneratedTaskIdSchema = TodoIdSchema;

type TaskId =
  import("../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js").TaskId;
type TaskCreated =
  import("../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js").TaskCreated;
type TaskListId =
  import("../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js").TaskListId;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function storedSourceAndFreshChild(
  stored: readonly SpineEvent[],
  sourceId: string,
): { readonly source: SpineEvent; readonly child: SpineEvent } {
  expect(stored).toHaveLength(2);
  const source = stored.find((event) => event.id?.value === sourceId);
  const children = stored.filter((event) => UUID_PATTERN.test(event.id?.value ?? ""));

  expect(source).toBeDefined();
  expect(children).toHaveLength(1);
  const child = children[0];
  if (source === undefined || child === undefined) {
    throw new Error("Expected one stored source event and one fresh child event.");
  }
  expect(child.id?.value).not.toBe(sourceId);

  return { source, child };
}
const TaskIdSchema = TodoIdSchema;
const TaskSchema = TodoTaskSchema;
const TaskCreatedSchema = TodoEvents.TaskCreatedSchema;
const ProjectSubmissionIdStateSchema = AcceptedProjectSubmissionStateSchema;

class SubscribedSourceAggregate extends Aggregate<string, typeof SubscribedProjectStateSchema> {}

class ProjectAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): ProjectCreated {
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }

  reactToProjection(event: ProjectCreated): void {
    void event;
  }
}

interface ProjectLabelService {
  label(name: string): string;
}

class InjectedProjectAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;
  static retainedNames: readonly (readonly string[])[] = [];

  constructor(
    options: EntityOptions<string, typeof ProjectStateSchema>,
    private readonly service: ProjectLabelService,
  ) {
    super(options);
  }

  createProject(command: CreateProject): ProjectCreated {
    InjectedProjectAggregate.calls++;
    this.update((draft) => {
      draft.name = this.service.label(command.name);
    });
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }

  labelForRead(name: string): string {
    return this.service.label(name);
  }

  async createProjectWithHistory(command: CreateProject): Promise<ProjectCreated> {
    const previous = await this.stateHistoryBackward(2);
    InjectedProjectAggregate.retainedNames = [
      ...InjectedProjectAggregate.retainedNames,
      previous.map((state) => state.name),
    ];
    this.update((draft) => {
      draft.name = this.service.label(command.name);
    });
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class InjectedProjectProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  constructor(
    options: EntityOptions<string, typeof ProjectOverviewStateSchema>,
    private readonly service: ProjectLabelService,
  ) {
    super(options);
  }

  subscribeTask(event: ProjectCreated): void {
    if (event.name === "delete-lifecycle") {
      this.markDraftDeleted();
      return;
    }
    this.update((draft) => {
      draft.name = this.service.label(event.name);
    });
  }
}

class ProjectCreation extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  constructor(
    options: EntityOptions<string, typeof ProjectQueueStateSchema>,
    private readonly service: ProjectLabelService,
  ) {
    super(options);
  }

  createProject(command: CreateProject): ProjectCreated {
    this.update((draft) => {
      draft.queue = this.service.label(command.name);
    });
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class CreateProjectRoutingAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): void {
    void command;
  }
}

class HeldSupervisedPmAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static entered: (() => void) | undefined;
  static release: Promise<undefined> | undefined;
  static completed = 0;

  async createProject(command: CreateProject): Promise<void> {
    HeldSupervisedPmAggregate.entered?.();
    await HeldSupervisedPmAggregate.release;
    this.update((draft) => Object.assign(draft, { id: this.id, name: command.name }));
    HeldSupervisedPmAggregate.completed += 1;
  }
}

class IdlessCommandProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  createProject(command: CreateProject): void {
    void command;
  }
}

class IdlessCommandProjectionAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): void {
    void command;
  }
}

class DraftProjectAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;

  static reset(): void {
    this.calls = 0;
  }

  assign(command: DraftProject): void {
    void command;
    DraftProjectAggregate.calls += 1;
  }
}

class BlankStateIdAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;

  assign(command: CreateProject): ProjectCreated {
    BlankStateIdAggregate.calls += 1;
    this.update((draft) => {
      draft.id = "";
      draft.name = command.name;
    });
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class BlankStateIdProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static calls = 0;

  assign(command: CreateProject): void {
    BlankStateIdProcessManager.calls += 1;
    this.update((draft) => {
      draft.id = "";
      draft.queue = command.name;
    });
  }
}

class BlankStateIdProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static calls = 0;

  subscribe(event: ProjectCreated): void {
    BlankStateIdProjection.calls += 1;
    this.update((draft) => {
      draft.id = "";
      draft.name = event.name;
    });
  }
}

class SequencedProjectOverview extends Projection<
  ProjectSequenceId,
  typeof SequencedProjectOverviewStateSchema
> {
  static calls = 0;

  subscribeState(event: SequencedProjectOverviewCreated): void {
    void event;
    SequencedProjectOverview.calls += 1;
  }
}

class RegisteredProjectAggregate extends Aggregate<
  RepositoryProjectId,
  typeof RegisteredProjectStateSchema
> {
  assign(command: RegisterProject): void {
    this.update((draft) => Object.assign(draft, command));
  }
}

class ProjectMilestoneProjection extends Projection<
  ProjectMilestoneId,
  typeof ProjectMilestoneOverviewStateSchema
> {
  subscribe(event: ProjectMilestoneAdded | ProjectMilestoneSourceState): void {
    this.update((draft) => Object.assign(draft, event));
  }
}

class ProjectMilestoneAggregate extends Aggregate<
  ProjectMilestoneId,
  typeof ProjectMilestoneStateSchema
> {
  assign(command: AddProjectMilestone): void {
    this.update((draft) => Object.assign(draft, command));
  }
}

class ProjectMilestoneProcessManager extends ProcessManager<
  ProjectMilestoneId,
  typeof ProjectMilestoneWorkflowStateSchema
> {
  static calls = 0;
  static ids: ProjectMilestoneId[] = [];

  static reset(): void {
    this.calls = 0;
    this.ids = [];
  }

  react(event: ProjectMilestoneAdded): void {
    ProjectMilestoneProcessManager.calls += 1;
    ProjectMilestoneProcessManager.ids.push(this.id);
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectMilestoneWorkflowStateSchema, {
          id: this.id,
          queue: event.name,
        }),
      ),
    );
  }

  assignAndProduce(command: AddProjectMilestone): ProjectMilestoneAdded {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectMilestoneWorkflowStateSchema, {
          id: this.id,
          queue: command.name,
        }),
      ),
    );
    return create(ProjectMilestoneAddedSchema, {
      id: this.id,
      name: `${command.name} produced`,
    });
  }
}

class NumberedProjectAggregate extends Aggregate<number, typeof NumberedProjectStateSchema> {
  assign(command: CreateNumberedProject): NumberedProjectCreated {
    this.update((draft) => {
      draft.id = command.id;
      draft.name = command.name;
    });
    return create(NumberedProjectCreatedSchema, { id: command.id, name: command.name });
  }

  react(event: NumberedProjectCreated): void {
    void event;
  }
}

class ProjectWorkflow extends ProcessManager<bigint, typeof ProjectWorkflowStateSchema> {
  assign(command: ScheduleProjectWorkflow): ProjectWorkflowScheduled {
    this.update((draft) => {
      draft.id = command.id;
      draft.queue = command.queue;
    });
    return create(ProjectWorkflowScheduledSchema, { id: command.id, queue: command.queue });
  }

  react(event: ProjectWorkflowScheduled): void {
    void event;
  }
}

class MalformedFirstFieldAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  assignRepeated(command: InviteProjectMembers): void {
    void command;
  }

  assignMap(command: AssignProjectAttributes): void {
    void command;
  }
}

class ExecutingProjectAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static latest: ExecutingProjectAggregate | undefined;
  static handlerHistory: Promise<readonly Readonly<ProjectState>[]> | undefined;
  static assigneeCalls = 0;
  static directUpdateCalls = 0;
  static failure: Error | undefined;

  static reset(failure?: Error): void {
    this.assigneeCalls = 0;
    this.directUpdateCalls = 0;
    this.failure = failure;
    this.handlerHistory = undefined;
  }

  createProject(command: CreateProject): ProjectCreated | readonly ProjectCreated[] {
    ExecutingProjectAggregate.latest = this;
    ExecutingProjectAggregate.assigneeCalls++;
    if (command.name === "History actor") {
      ExecutingProjectAggregate.handlerHistory = this.stateHistoryBackward(1);
    }

    if (ExecutingProjectAggregate.failure !== undefined) {
      throw ExecutingProjectAggregate.failure;
    }

    if (command.name.startsWith("archive-lifecycle")) this.archiveDraft();
    if (command.name.startsWith("unarchive-lifecycle")) this.unarchiveDraft();
    if (command.name.startsWith("delete-lifecycle")) this.markDraftDeleted();
    if (command.name.startsWith("restore-lifecycle")) this.restoreDraft();

    if (command.name.includes("-lifecycle")) {
      return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
    }

    const name = command.name === "Multi" ? "Multi two" : command.name;
    ExecutingProjectAggregate.directUpdateCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${name} (applied)`,
          archived: true,
        }),
      ),
    );

    if (command.name === "Multi") {
      return [
        create(ProjectCreatedSchema, { id: command.id, name: "Multi one", priority: 1 }),
        create(ProjectCreatedSchema, { id: command.id, name: "Multi two", priority: 1 }),
      ];
    }

    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }

  readStateHistory(depth: number): Promise<readonly Readonly<ProjectState>[]> {
    return this.stateHistoryBackward(depth);
  }

  readStateAt(time: Timestamp): Promise<Readonly<ProjectState> | undefined> {
    return this.stateAt(time);
  }

  readEventHistory(depth: number): Promise<readonly Readonly<SpineEvent>[]> {
    return this.eventHistoryBackward(depth);
  }

  maintainState(kind: "trim" | "truncate"): Promise<void> {
    return kind === "trim"
      ? this.stateHistoryStorage().trim(this.id, 1)
      : this.stateHistoryStorage().truncate(create(TimestampSchema, { seconds: 4_000_000_000n }));
  }

  maintainEvents(): Promise<void> {
    return this.eventStorage().truncate(create(TimestampSchema, { seconds: 4_000_000_000n }));
  }
}

class ManagedProjectAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static assigneeCalls = 0;
  static failure: Error | undefined;

  static reset(failure?: Error): void {
    this.assigneeCalls = 0;
    this.failure = failure;
  }

  createProject(command: CreateProject): ProjectCreated {
    ManagedProjectAggregate.assigneeCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} (assigned)`,
          archived: false,
        }),
      ),
    );
    if (ManagedProjectAggregate.failure !== undefined) {
      throw ManagedProjectAggregate.failure;
    }
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} event`,
    });
  }
}

class ProjectIdRejectingAggregate extends Aggregate<TaskId, typeof TaskSchema> {
  static failure: unknown;

  createProject(): never {
    throw ProjectIdRejectingAggregate.failure;
  }
}

class GeneratedTwoArgAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static argumentCounts: number[] = [];
  static contexts: CommandContext[] = [];
  static observedStateNames: string[] = [];
  static observedLifecycles: { readonly archived: boolean; readonly deleted: boolean }[] = [];
  static rejectWhenStatePresent = false;
  static assigneeStarted = 0;
  static #releaseAssignee: (() => void) | undefined;
  static #assigneeCanFinish: Promise<void> | undefined;

  static reset(options: { readonly pauseAssignee?: boolean } = {}): void {
    this.argumentCounts = [];
    this.contexts = [];
    this.observedStateNames = [];
    this.observedLifecycles = [];
    this.rejectWhenStatePresent = false;
    this.assigneeStarted = 0;
    this.#releaseAssignee = undefined;
    this.#assigneeCanFinish =
      options.pauseAssignee === true
        ? new Promise<void>((resolve) => {
            this.#releaseAssignee = resolve;
          })
        : undefined;
  }

  static releaseAssignee(): void {
    const release = this.#releaseAssignee;
    this.#releaseAssignee = undefined;
    this.#assigneeCanFinish = undefined;
    release?.();
  }

  async createProject(command: CreateProject, context: CommandContext): Promise<ProjectCreated> {
    GeneratedTwoArgAggregate.argumentCounts.push(arguments.length);
    GeneratedTwoArgAggregate.contexts.push(context);
    GeneratedTwoArgAggregate.observedStateNames.push(this.state.name);
    GeneratedTwoArgAggregate.observedLifecycles.push(this.lifecycle);
    GeneratedTwoArgAggregate.assigneeStarted++;
    await GeneratedTwoArgAggregate.#assigneeCanFinish;
    if (GeneratedTwoArgAggregate.rejectWhenStatePresent && this.state.name.length > 0) {
      throw TaskAlreadyDone.create({ id: create(GeneratedTaskIdSchema, { value: command.id }) });
    }
    if (this.isArchived || this.isDeleted) {
      return create(ProjectCreatedSchema, {
        id: command.id,
        name: `${command.name} event`,
      });
    }
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} (generated)`,
          archived: false,
        }),
      ),
    );
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} event`,
    });
  }
}

class ProjectRegistrationReactorAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static argumentCounts: number[] = [];
  static contexts: EventContext[] = [];
  static lastEntity: ProjectRegistrationReactorAggregate | undefined;
  static actorIds: (string | undefined)[] = [];
  static failStart = false;
  static startActorId: string | undefined;
  static failure: Error | undefined;
  static handlerGate: { readonly entered: () => void; readonly release: Promise<void> } | undefined;

  static reset(failure?: Error): void {
    this.argumentCounts = [];
    this.contexts = [];
    this.lastEntity = undefined;
    this.actorIds = [];
    this.failStart = false;
    this.startActorId = undefined;
    this.failure = failure;
    this.handlerGate = undefined;
  }

  protected override startTransaction(): void {
    ProjectRegistrationReactorAggregate.lastEntity = this;
    ProjectRegistrationReactorAggregate.startActorId =
      entityHistoryAccess.currentActor(this)?.actor?.value;
    if (ProjectRegistrationReactorAggregate.failStart)
      throw new Error("reactor transaction setup failed");
    super.startTransaction();
  }

  reactProjection(
    event: ProjectCreated,
    context: EventContext,
  ): ProjectRegistered | ProjectRegistered[] | Promise<ProjectRegistered | ProjectRegistered[]> {
    const gate = ProjectRegistrationReactorAggregate.handlerGate;
    if (gate !== undefined) {
      ProjectRegistrationReactorAggregate.handlerGate = undefined;
      gate.entered();
      return gate.release.then(() => this.reactProjection(event, context));
    }
    ProjectRegistrationReactorAggregate.lastEntity = this;
    ProjectRegistrationReactorAggregate.actorIds.push(
      entityHistoryAccess.currentActor(this)?.actor?.value,
    );
    ProjectRegistrationReactorAggregate.argumentCounts.push(arguments.length);
    ProjectRegistrationReactorAggregate.contexts.push(context);
    if (ProjectRegistrationReactorAggregate.failure !== undefined) {
      throw ProjectRegistrationReactorAggregate.failure;
    }
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: event.id,
          name: `${event.name} (reacted)`,
          archived: false,
        }),
      ),
    );
    const produced = create(ProjectRegisteredSchema, {
      id: event.id,
      name: `${event.name} reacted event`,
    });
    return event.name === "two events"
      ? [produced, clone(ProjectRegisteredSchema, produced)]
      : produced;
  }
}

class CountingReactorAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  reactProjection(event: ProjectCreated): undefined {
    const count = Number(this.state.name || "0") + 1;
    this.update((draft) => Object.assign(draft, { id: event.id, name: String(count) }));
    return undefined;
  }
}

class LocalOnlyCountingAggregate extends CountingReactorAggregate {
  override takesEventsOfOtherContexts(): boolean {
    return false;
  }

  override reactProjection(event: ProjectCreated): undefined {
    super.reactProjection(event);
    return undefined;
  }
}

class LocalOnlyProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  override takesEventsOfOtherContexts(): boolean {
    return false;
  }

  reactTask(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: event.id, queue: event.name }));
  }
}

class LocalOnlyProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  override takesEventsOfOtherContexts(): boolean {
    return false;
  }

  subscribeTask(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: event.id, name: event.name }));
  }
}

class GuardedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;

  static reset(): void {
    this.calls = 0;
  }

  reactProjection(event: ProjectCreated): void {
    GuardedAggregate.calls++;
    if (event.name === "no-op") return;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: this.id,
          name: `${event.name} (guarded)`,
          archived: false,
        }),
      ),
    );
  }
}

class ProducingGuardedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;

  static reset(): void {
    this.calls = 0;
  }

  reactProjection(event: ProjectCreated): ProjectRegistered {
    ProducingGuardedAggregate.calls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: this.id,
          name: `${event.name} (producing guarded)`,
          archived: false,
        }),
      ),
    );
    return create(ProjectRegisteredSchema, {
      id: this.id,
      name: `${event.name} produced`,
      priority: 1,
    });
  }
}

class HistoryReadingGuardedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static historyLengths: number[] = [];
  static historyIds: string[][] = [];

  async reactProjection(event: ProjectCreated): Promise<ProjectRegistered> {
    if (event.name === "inspect") {
      const recent = await this.eventHistoryBackward(1);
      const deeper = await this.eventHistoryBackward(3);
      HistoryReadingGuardedAggregate.historyLengths.push(recent.length, deeper.length);
      HistoryReadingGuardedAggregate.historyIds.push(
        recent.map((item) => item.id?.value ?? ""),
        deeper.map((item) => item.id?.value ?? ""),
      );
    }
    this.update((draft) => Object.assign(draft, { id: this.id, name: event.name }));
    return create(ProjectRegisteredSchema, {
      id: this.id,
      name: event.name,
      priority: 1,
    });
  }
}

class GeneratedCommandingProcessManager extends ProcessManager<
  string,
  typeof ProjectQueueStateSchema
> {
  static argumentCounts: number[] = [];
  static contexts: EventContext[] = [];
  static commandProjectionStarted = 0;
  static #releaseCommandProjection: (() => void) | undefined;
  static #commandProjectionCanFinish: Promise<void> | undefined;

  static reset(options: { readonly pauseCommandProjection?: boolean } = {}): void {
    this.argumentCounts = [];
    this.contexts = [];
    this.commandProjectionStarted = 0;
    this.#releaseCommandProjection = undefined;
    this.#commandProjectionCanFinish =
      options.pauseCommandProjection === true
        ? new Promise<void>((resolve) => {
            this.#releaseCommandProjection = resolve;
          })
        : undefined;
  }

  static releaseCommandProjection(): void {
    const release = this.#releaseCommandProjection;
    this.#releaseCommandProjection = undefined;
    this.#commandProjectionCanFinish = undefined;
    release?.();
  }

  async commandProjection(
    event: ProjectCreated,
    context: EventContext,
  ): Promise<CreateFollowUpProject> {
    GeneratedCommandingProcessManager.argumentCounts.push(arguments.length);
    GeneratedCommandingProcessManager.contexts.push(context);
    GeneratedCommandingProcessManager.commandProjectionStarted++;
    await GeneratedCommandingProcessManager.#commandProjectionCanFinish;
    return create(CreateFollowUpProjectSchema, {
      id: event.id,
      name: event.name === "Invalid produced Command" ? "" : `${event.name} command`,
    });
  }
}

class MultiManagedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): readonly ProjectCreated[] {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} two (assigned)`,
          archived: false,
        }),
      ),
    );
    return [
      create(ProjectCreatedSchema, {
        id: command.id,
        name: `${command.name} one event`,
        priority: 1,
      }),
      create(ProjectCreatedSchema, {
        id: command.id,
        name: `${command.name} two event`,
        priority: 1,
      }),
    ];
  }
}

class EmptyManagedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): undefined {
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
    return undefined;
  }
}

class EnvelopeManagedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static payloadMode: "declared" | "undeclared" | "malformed" = "declared";

  createProject(command: CreateProject): SpineEvent {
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
    const envelope = createAggregateEvent("spoofed-event", command.id, 0, command.name);
    if (EnvelopeManagedAggregate.payloadMode === "undeclared") {
      envelope.message = AnyPacker.pack(
        ProjectRegisteredSchema,
        create(ProjectRegisteredSchema, { id: command.id, name: command.name, priority: 1 }),
      );
    }
    if (EnvelopeManagedAggregate.payloadMode === "malformed") {
      envelope.message = create(AnySchema, {
        typeUrl: `p/${ProjectCreatedSchema.typeName}`,
        value: new Uint8Array([0xff]),
      });
    }
    return envelope;
  }
}

class ValidatingProjectAggregate extends Aggregate<string, typeof ProjectSubmissionStateSchema> {
  static assigneeCalls = 0;

  static reset(): void {
    this.assigneeCalls = 0;
  }

  createProject(command: CreateProjectSubmission): ProjectSubmissionCreated {
    ValidatingProjectAggregate.assigneeCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectSubmissionStateSchema, {
          id: command.id,
          name: command.name,
        }),
      ),
    );
    return create(ProjectSubmissionCreatedSchema, {
      id: command.id,
      name: command.name === "Invalid produced Event" ? "" : command.name,
    });
  }
}

class ProjectSubmissionIdRouteAggregate extends Aggregate<
  ProjectSubmissionId,
  typeof ProjectSubmissionIdStateSchema
> {
  static calls = 0;

  static reset(): void {
    this.calls = 0;
  }

  createProject(): void {
    ProjectSubmissionIdRouteAggregate.calls += 1;
  }
}

class ValidatingProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static commandCalls = 0;

  static reset(): void {
    this.commandCalls = 0;
  }

  createProject(command: CreateProjectSubmission): ProjectCreated {
    ValidatingProcessManager.commandCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: command.id,
          queue: `${command.name} assigned`,
        }),
      ),
    );
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} event`,
      priority: 1,
    });
  }
}

class TransitionViolatingAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls = 0;
  static rejectOnce = false;

  createProject(command: CreateProject): ProjectCreated {
    TransitionViolatingAggregate.calls += 1;
    const invalid = TransitionViolatingAggregate.rejectOnce;
    TransitionViolatingAggregate.rejectOnce = false;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id:
            !invalid && (command.name === "Valid follow-up" || command.name === "Repeat")
              ? command.id
              : `${command.id}-changed`,
          name: command.name,
          archived: false,
        }),
      ),
    );
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class RecoveringTransitionAggregate extends TransitionViolatingAggregate {
  override createProject(command: CreateProject): ProjectCreated {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} recovered`,
          archived: false,
        }),
      ),
    );
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class AsyncAssigneeAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static resolveCommand: ((eventName: string) => void) | undefined;

  createProject(command: CreateProject): Promise<ProjectCreated> {
    return new Promise((resolve) => {
      AsyncAssigneeAggregate.resolveCommand = (eventName) => {
        this.update((draft) =>
          Object.assign(
            draft,
            create(ProjectStateSchema, {
              id: command.id,
              name: `${eventName} (applied)`,
              archived: false,
            }),
          ),
        );
        resolve(create(ProjectCreatedSchema, { id: command.id, name: eventName, priority: 1 }));
      };
    });
  }
}

class RejectedAsyncAssigneeAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static rejectCommand: ((error: Error) => void) | undefined;

  static reset(): void {
    this.rejectCommand = undefined;
  }

  createProject(command: CreateProject): Promise<ProjectCreated> {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} provisional`,
          archived: false,
        }),
      ),
    );
    return new Promise((_resolve, reject) => {
      RejectedAsyncAssigneeAggregate.rejectCommand = reject;
    });
  }
}

class SerialAsyncAssigneeAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static readonly started: string[] = [];
  static readonly releases: (() => void)[] = [];

  static reset(): void {
    this.started.splice(0);
    this.releases.splice(0);
  }

  static releaseNext(): void {
    const release = this.releases.shift();
    if (release === undefined) throw new Error("Expected a pending async assignment.");
    release();
  }

  createProject(command: CreateProject): Promise<ProjectCreated> {
    SerialAsyncAssigneeAggregate.started.push(command.name);
    return new Promise<void>((resolve) => {
      SerialAsyncAssigneeAggregate.releases.push(resolve);
    }).then(() => {
      this.update((draft) =>
        Object.assign(
          draft,
          create(ProjectStateSchema, {
            id: command.id,
            name: `${command.name} (applied)`,
            archived: false,
          }),
        ),
      );
      return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
    });
  }
}

class ReactionMetadataAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): ProjectCreated {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectStateSchema, {
          id: command.id,
          name: `${command.name} (reaction metadata)`,
          archived: false,
        }),
      ),
    );
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} event`,
    });
  }

  reactTask(event: ProjectCreated): undefined {
    void event;
    return undefined;
  }
}

class MalformedEventAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(): unknown {
    return create(EventSchema, {
      id: create(EventIdSchema, { value: "event-malformed" }),
      context: create(EventContextSchema),
    });
  }
}

class SpineVersionAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static observedVersions: unknown[] = [];

  static reset(): void {
    this.observedVersions = [];
  }

  createProject(command: CreateProject): ProjectCreated {
    SpineVersionAggregate.observedVersions.push(this.version);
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
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class ProjectionProducingAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  createProject(command: CreateProject): ProjectCreated {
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
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class CommandTenantProjectionProducingAggregate extends Aggregate<
  string,
  typeof ProjectStateSchema
> {
  createProject(command: CreateProject): ProjectCreated {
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
    return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
  }
}

class ExecutingTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static subscriberCalls = 0;
  static lastEntity: ExecutingTaskProjection | undefined;
  static actorIds: (string | undefined)[] = [];

  static reset(): void {
    this.subscriberCalls = 0;
    this.lastEntity = undefined;
    this.actorIds = [];
  }

  subscribeTask(event: ProjectCreated): void {
    ExecutingTaskProjection.lastEntity = this;
    ExecutingTaskProjection.actorIds.push(entityHistoryAccess.currentActor(this)?.actor?.value);
    ExecutingTaskProjection.subscriberCalls++;
    if (event.name.endsWith("-lifecycle")) {
      if (event.name === "archive-lifecycle") this.archiveDraft();
      if (event.name === "unarchive-lifecycle") this.unarchiveDraft();
      if (event.name === "delete-lifecycle") this.markDraftDeleted();
      if (event.name === "restore-lifecycle") this.restoreDraft();
      return;
    }
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: `${event.name} (projected)`,
          priority: event.priority + 1,
        }),
      ),
    );
  }

  subscribeState(state: SubscribedProjectState): void {
    void state;
  }
}

class FilteredTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static calls: string[] = [];

  static reset(): void {
    this.calls = [];
  }

  subscribeAnnouncements(event: ProjectCreated): void {
    FilteredTaskProjection.calls.push(`announcements:${event.name}`);
  }

  subscribeFallback(event: ProjectCreated): void {
    FilteredTaskProjection.calls.push(`fallback:${event.name}`);
  }
}

class FilteredEventAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static calls: string[] = [];

  static reset(): void {
    this.calls = [];
  }

  reactAnnouncements(event: ProjectCreated): ProjectRegistered {
    FilteredEventAggregate.calls.push(`announcements:${event.name}`);
    return this.result(event);
  }

  reactFallback(event: ProjectCreated): ProjectRegistered {
    FilteredEventAggregate.calls.push(`fallback:${event.name}`);
    return this.result(event);
  }

  private result(event: ProjectCreated): ProjectRegistered {
    this.update((draft) => {
      draft.id = event.id;
      draft.name = event.name;
    });
    return create(ProjectRegisteredSchema, { id: event.id, name: event.name, priority: 1 });
  }
}

class ManagedTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static subscriberCalls = 0;
  static result: unknown = undefined;

  static reset(): void {
    this.subscriberCalls = 0;
    this.result = undefined;
  }

  subscribeTask(event: ProjectCreated): unknown {
    ManagedTaskProjection.subscriberCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: `${event.name} (managed)`,
          priority: event.priority + 1,
        }),
      ),
    );
    return ManagedTaskProjection.result;
  }
}

class AlternateCatchUpProjection extends Projection<TaskListId, typeof TaskListSchema> {
  static subscriberCalls = 0;

  static reset(): void {
    this.subscriberCalls = 0;
  }

  subscribeAggregate(event: TaskCreated): void {
    AlternateCatchUpProjection.subscriberCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(TaskListSchema, {
          id: create(TodoTaskListIdSchema, { value: "task-alternate" }),
          openTaskCount: event.taskListId === undefined ? 0 : 1,
        }),
      ),
    );
  }
}

class BlockingCatchUpProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static startedCalls = 0;
  static completedCalls = 0;
  static block = false;
  static gates: ReturnType<typeof createSignal>[] = [];

  static reset(gateCount = 0): void {
    this.startedCalls = 0;
    this.completedCalls = 0;
    this.block = gateCount > 0;
    this.gates = Array.from({ length: gateCount }, () => createSignal());
  }

  static release(index: number): void {
    const gate = this.gates[index];

    if (gate === undefined) {
      throw new Error(`Missing catch-up gate ${String(index)}.`);
    }

    gate.resolve();
  }

  async subscribeTask(event: ProjectCreated): Promise<void> {
    if (BlockingCatchUpProjection.block) {
      const index = BlockingCatchUpProjection.startedCalls;
      const gate = BlockingCatchUpProjection.gates[index];

      BlockingCatchUpProjection.startedCalls++;

      if (gate !== undefined) {
        await gate.promise;
      }
    }

    BlockingCatchUpProjection.completedCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: `${event.name} (blocking)`,
          priority: event.priority + 1,
        }),
      ),
    );
  }
}

class GeneratedTwoArgProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static argumentCounts: number[] = [];
  static contexts: EventContext[] = [];

  static reset(): void {
    this.argumentCounts = [];
    this.contexts = [];
  }

  subscribeTask(event: ProjectCreated, context: EventContext): void {
    GeneratedTwoArgProjection.argumentCounts.push(arguments.length);
    GeneratedTwoArgProjection.contexts.push(context);
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: `${event.name} (generated)`,
          priority: event.priority + 1,
        }),
      ),
    );
  }
}

class RejectionObservingProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static messages: TaskAlreadyDoneMessage[] = [];
  static contexts: EventContext[] = [];
  static argumentCounts: number[] = [];

  static reset(): void {
    this.messages = [];
    this.contexts = [];
    this.argumentCounts = [];
  }

  mutate(rejection: TaskAlreadyDoneMessage, context: EventContext): void {
    RejectionObservingProjection.argumentCounts.push(arguments.length);
    if (rejection.id !== undefined) {
      rejection.id.value = "mutated-subscriber-rejection";
    }
    if (context.rejection?.command?.id !== undefined) {
      context.rejection.command.id.uuid = "mutated-subscriber-command";
      context.rejection.stacktrace = "mutated subscriber stack";
    }
  }

  observe(rejection: TaskAlreadyDoneMessage, context: EventContext): void {
    RejectionObservingProjection.argumentCounts.push(arguments.length);
    RejectionObservingProjection.messages.push(rejection);
    RejectionObservingProjection.contexts.push(context);
  }
}

class ContextMutatingGeneratedProjection extends Projection<
  string,
  typeof ProjectOverviewStateSchema
> {
  static firstContext: EventContext | undefined;
  static observerSawSameContext = false;
  static observedVersions: (number | undefined)[] = [];

  static reset(): void {
    this.firstContext = undefined;
    this.observerSawSameContext = false;
    this.observedVersions = [];
  }

  mutateContext(event: ProjectCreated, context: EventContext): void {
    void event;
    ContextMutatingGeneratedProjection.firstContext = context;
    context.version = create(VersionSchema, { number: 99 });
  }

  observeContext(event: ProjectCreated, context: EventContext): void {
    ContextMutatingGeneratedProjection.observerSawSameContext =
      context === ContextMutatingGeneratedProjection.firstContext;
    ContextMutatingGeneratedProjection.observedVersions.push(context.version?.number);
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewStateSchema, {
          id: event.id,
          name: `${event.name} (observed)`,
          priority: event.priority + 1,
        }),
      ),
    );
  }
}

class PassiveTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static subscriberCalls = 0;

  static reset(): void {
    this.subscriberCalls = 0;
  }

  subscribeTask(event: ProjectCreated): void {
    PassiveTaskProjection.subscriberCalls++;
    void event;
  }

  subscribeState(state: ProjectState): void {
    PassiveTaskProjection.subscriberCalls++;
    void state;
  }
}

class AccumulatingTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  subscribeTask(event: ProjectCreated): void {
    this.update((draft) => {
      draft.name = event.name;
      draft.priority += event.priority;
    });
  }
}

class StateObservingProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static subscriberCalls = 0;
  static lastEntity: StateObservingProjection | undefined;
  static actorIds: (string | undefined)[] = [];
  static receivedIds: string[] = [];
  static result: unknown = undefined;

  static reset(): void {
    this.subscriberCalls = 0;
    this.lastEntity = undefined;
    this.actorIds = [];
    this.receivedIds = [];
    this.result = undefined;
  }

  subscribeState(state: SubscribedProjectState): unknown {
    StateObservingProjection.lastEntity = this;
    StateObservingProjection.actorIds.push(entityHistoryAccess.currentActor(this)?.actor?.value);
    StateObservingProjection.subscriberCalls++;
    StateObservingProjection.receivedIds.push(state.id);
    this.update((draft) => {
      draft.name = `${state.name} (projected)`;
      draft.priority = state.archived ? 2 : 1;
    });
    return StateObservingProjection.result;
  }
}

class OriginStateProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static calls: string[] = [];

  static reset(): void {
    this.calls = [];
  }

  receiveState(state: SubscribedProjectState): void {
    OriginStateProjection.calls.push(state.id);
  }
}

class LocalOnlyStateProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  override takesEventsOfOtherContexts(): boolean {
    return false;
  }

  subscribeState(state: SubscribedProjectState): void {
    this.update((draft) => Object.assign(draft, { id: state.id, name: state.id }));
  }
}

class ProjectBacklogProjection extends Projection<string, typeof ProjectBacklogStateSchema> {
  subscribeState(state: ProjectOverviewState): void {
    void state;
  }
}

class ReactingTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  reactTask(event: ProjectCreated): void {
    void event;
  }
}

class UserIdProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  subscribeUser(event: ProjectCreated): void {
    void event;
  }
}

class NonFiniteRouteProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  subscribeNumber(event: ProjectPriorityChanged): void {
    void event;
  }
}

class ProjectIdProjectAggregate extends Aggregate<TaskId, typeof TaskSchema> {
  subscribeTaskCreated(event: TaskCreated): void {
    void event;
  }

  subscribeWrongId(event: ProjectMemberChanged): void {
    void event;
  }
}

class ProjectIdProducingAggregate extends Aggregate<TaskId, typeof TaskSchema> {
  assignTask(command: CreateTask): TaskCreated {
    this.update((draft) =>
      Object.assign(draft, {
        id: command.id,
        taskListId: command.taskListId,
        title: command.title,
      }),
    );
    return create(TaskCreatedSchema, {
      ...(command.id === undefined ? {} : { id: command.id }),
      taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
      title: command.title,
    });
  }
}

class TaskCreatedScalarProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  subscribeTaskCreated(event: TaskCreated): void {
    void event;
  }
}

class CreateTaskScalarAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  assignCreateTask(command: CreateTask): void {
    void command;
  }
}

class MissingSubscriberMethodProjection extends Projection<
  string,
  typeof ProjectOverviewStateSchema
> {
  missingSubscriber(event: ProjectCreated): void {
    void event;
  }
}

class ThrowingTaskProjection extends Projection<string, typeof ProjectOverviewStateSchema> {
  static failure: unknown = new Error("projection subscriber failed");

  static reset(failure: unknown = new Error("projection subscriber failed")): void {
    this.failure = failure;
  }

  subscribeTask(event: ProjectCreated): void {
    void event;
    throw ThrowingTaskProjection.failure;
  }
}

class RoutingProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static commandCalls = 0;
  static eventCalls = 0;
  static commandReactionCalls = 0;
  static failure: Error | undefined;
  static malformedProducedCommand = false;
  static emptyAssignment = false;

  static reset(failure?: Error): void {
    this.commandCalls = 0;
    this.eventCalls = 0;
    this.commandReactionCalls = 0;
    this.failure = failure;
    this.malformedProducedCommand = false;
    this.emptyAssignment = false;
  }

  createProject(command: CreateProject): ProjectCreated | undefined {
    RoutingProcessManager.commandCalls++;
    if (command.name.endsWith("-lifecycle")) {
      if (command.name === "archive-lifecycle") this.archiveDraft();
      if (command.name === "unarchive-lifecycle") this.unarchiveDraft();
      if (command.name === "delete-lifecycle") this.markDraftDeleted();
      if (command.name === "restore-lifecycle") this.restoreDraft();
      return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
    }
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: command.id,
          queue: `${command.name} assigned`,
        }),
      ),
    );
    if (RoutingProcessManager.failure !== undefined) {
      throw RoutingProcessManager.failure;
    }
    if (RoutingProcessManager.emptyAssignment) return undefined;
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} event`,
      priority: 1,
    });
  }

  reactTask(event: ProjectCreated): void {
    RoutingProcessManager.eventCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: event.id,
          queue: `${event.name} reacted`,
        }),
      ),
    );
    if (RoutingProcessManager.failure !== undefined) {
      throw RoutingProcessManager.failure;
    }
  }

  commandProject(event: ProjectCreated): CreateProject {
    RoutingProcessManager.commandReactionCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: event.id,
          queue: `${event.name} commanded`,
        }),
      ),
    );
    const command = create(CreateProjectSchema, {
      id: event.id,
      name: `${event.name} follow-up command`,
    });
    if (RoutingProcessManager.malformedProducedCommand)
      return malformedCreateProjectCommand(command.name);
    return command;
  }

  reactTaskWithEvent(event: ProjectCreated): ProjectRegistered {
    RoutingProcessManager.eventCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: event.id,
          queue: `${event.name} evented`,
        }),
      ),
    );
    return create(ProjectRegisteredSchema, {
      id: event.id,
      name: `${event.name} produced event`,
      priority: 1,
    });
  }
}

function malformedCreateProjectCommand(name: string): CreateProject {
  return {
    $typeName: CreateProjectSchema.typeName,
    get id() {
      throw new Error("malformed produced Command payload");
    },
    name,
  } as unknown as CreateProject;
}

class CommandSubstitutingProcessManager extends ProcessManager<
  string,
  typeof ProjectQueueStateSchema
> {
  static siblingOutputs = false;
  static wrongOutput = false;

  static reset(): void {
    this.siblingOutputs = false;
    this.wrongOutput = false;
  }

  substitute(
    command: CreateProjectSubmission,
    context: CommandContext,
  ): CreateFollowUpProject | CreateProject | readonly CreateFollowUpProject[] {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: this.id,
          queue: `${command.name}:${context.actorContext?.actor?.value ?? "anonymous"}`,
        }),
      ),
    );
    const first = create(CreateFollowUpProjectSchema, {
      id: command.id,
      name: `${command.name} follow-up`,
    });
    if (CommandSubstitutingProcessManager.wrongOutput) {
      return create(CreateProjectSchema, { id: command.id, name: command.name });
    }
    return CommandSubstitutingProcessManager.siblingOutputs
      ? [first, create(CreateFollowUpProjectSchema, { ...first, name: `${command.name} sibling` })]
      : first;
  }

  neighbor(command: CreateProject): CreateProject {
    return command;
  }
}

class SameShardChainProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static assignments = 0;
  static reactions = 0;
  static observed = Promise.withResolvers<undefined>();

  static reset(): void {
    this.assignments = 0;
    this.reactions = 0;
    this.observed = Promise.withResolvers<undefined>();
  }

  substitute(command: CreateProjectSubmission): CreateFollowUpProject {
    SameShardChainProcessManager.assignments++;
    this.update((draft) => Object.assign(draft, { id: command.id, queue: "A committed" }));
    return create(CreateFollowUpProjectSchema, { id: command.id, name: "B" });
  }

  react(event: ProjectCreated): void {
    SameShardChainProcessManager.reactions++;
    this.update((draft) => Object.assign(draft, { id: event.id, queue: "X observed" }));
    SameShardChainProcessManager.observed.resolve(undefined);
  }
}

class SameShardChainAggregate extends Aggregate<string, typeof ProjectStateSchema> {
  static assignments = 0;

  createFollowUp(command: CreateFollowUpProject): ProjectCreated {
    SameShardChainAggregate.assignments++;
    this.update((draft) => Object.assign(draft, { id: command.id, name: command.name }));
    return create(ProjectCreatedSchema, { id: command.id, name: "X", priority: 1 });
  }
}

class FilteredProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static calls: string[] = [];

  static reset(): void {
    this.calls = [];
  }

  reactAnnouncements(event: ProjectCreated): void {
    FilteredProcessManager.calls.push(`react-announcements:${event.name}`);
  }

  reactFallback(event: ProjectCreated): void {
    FilteredProcessManager.calls.push(`react-fallback:${event.name}`);
  }

  commandAnnouncements(event: ProjectCreated): CreateProject {
    FilteredProcessManager.calls.push(`command-announcements:${event.name}`);
    return create(CreateProjectSchema, { id: event.id, name: event.name });
  }

  commandFallback(event: ProjectCreated): CreateProject {
    FilteredProcessManager.calls.push(`command-fallback:${event.name}`);
    return create(CreateProjectSchema, { id: event.id, name: event.name });
  }
}

class UnionCommandProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  choose(event: ProjectCreated): CreateFollowUpProject | DraftProject {
    return event.name === "draft"
      ? create(DraftProjectSchema, { id: event.id, name: event.name, priority: 1 })
      : create(CreateFollowUpProjectSchema, { id: event.id, name: event.name });
  }
}

class OptionalCommandProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  choose(event: ProjectCreated): readonly [CreateFollowUpProject, (DraftProject | undefined)?] {
    const first = create(CreateFollowUpProjectSchema, { id: event.id, name: event.name });
    return event.name === "both"
      ? [first, create(DraftProjectSchema, { id: event.id, name: event.name, priority: 1 })]
      : [first, undefined];
  }
}

class SilentCommandProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static calls = 0;
  static rejectionCalls = 0;

  commandSilently(event: ProjectCreated): undefined {
    SilentCommandProcessManager.calls++;
    this.update((draft) => Object.assign(draft, { id: event.id, queue: event.name }));
    return undefined;
  }

  commandSilentlyOnRejection(rejection: TaskAlreadyDoneMessage): undefined {
    SilentCommandProcessManager.rejectionCalls++;
    const id = rejection.id?.value;
    if (id === undefined) throw new Error("Expected a rejected task ID.");
    this.update((draft) => Object.assign(draft, { id, queue: "rejected" }));
    return undefined;
  }
}

class DiagnosticOnlyProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static calls = 0;

  createProject(command: CreateProject): ProjectCreated {
    DiagnosticOnlyProcessManager.calls += 1;
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: `${command.name} diagnostic`,
      priority: 1,
    });
  }
}

class InboxCheckingProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static delivery: Delivery | undefined;
  static sawPendingRow = false;
  static eventCalls = 0;

  static reset(delivery?: Delivery): void {
    this.delivery = delivery;
    this.sawPendingRow = false;
    this.eventCalls = 0;
  }

  async reactTask(event: ProjectCreated): Promise<void> {
    const delivery = InboxCheckingProcessManager.delivery;

    if (delivery === undefined) {
      throw new Error("Expected inbox-checking process-manager delivery.");
    }

    const pending = await delivery.inbox.read(ShardIndex.single(), {
      statuses: ["TO_DELIVER"],
    });

    InboxCheckingProcessManager.sawPendingRow = pending.some(
      (message) =>
        message.signalId === "event-pm-inbox-first" &&
        message.label === "REACT_UPON_EVENT" &&
        Identifiers.unpack("string", message.inboxId.targetId) === event.id,
    );
    InboxCheckingProcessManager.eventCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: event.id,
          queue: `${event.name} checked`,
        }),
      ),
    );
  }
}

class BlockingProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static startedCalls = 0;
  static completedCalls = 0;
  static blockingId: string | undefined;
  static gate = createSignal();

  static reset(): void {
    this.startedCalls = 0;
    this.completedCalls = 0;
    this.blockingId = undefined;
    this.gate = createSignal();
  }

  static release(): void {
    this.gate.resolve();
  }

  async reactTask(event: ProjectCreated): Promise<void> {
    BlockingProcessManager.startedCalls++;
    if (
      BlockingProcessManager.blockingId === undefined ||
      BlockingProcessManager.blockingId === this.id
    ) {
      await BlockingProcessManager.gate.promise;
    }
    BlockingProcessManager.completedCalls++;
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: event.id,
          queue: `${event.name} blocked`,
        }),
      ),
    );
  }
}

class GuardedSupportAgent extends Agent<SupportReplyAgentId, typeof SupportReplyAgentStateSchema> {
  static reactions = 0;
  static latest: GuardedSupportAgent | undefined;

  static restored(): GuardedSupportAgent | undefined {
    return this.latest;
  }

  readAudit(): Promise<unknown> {
    return this.fullHistory({ pageSize: 1 });
  }

  onTicketUpdated(event: SupportTicketUpdated): SupportReplyDrafted {
    GuardedSupportAgent.reactions += 1;
    GuardedSupportAgent.latest = this;
    const reply = `Answer: ${event.question}`;
    this.update((state) => Object.assign(state, { id: this.id, proposedReply: reply }));
    return create(SupportReplyDraftedSchema, { agent: this.id, reply });
  }
}

class SplitRouteProcessManager extends ProcessManager<string, typeof ProjectQueueStateSchema> {
  static startedIds: string[] = [];
  static completedIds: string[] = [];

  static reset(): void {
    this.startedIds = [];
    this.completedIds = [];
  }

  reactTask(event: ProjectCreated): void {
    SplitRouteProcessManager.startedIds.push(this.id);

    if (this.id === "pm-fail") {
      throw new Error("pm-fail delivery failed");
    }

    SplitRouteProcessManager.completedIds.push(this.id);
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectQueueStateSchema, {
          id: this.id,
          queue: `${event.name} split`,
        }),
      ),
    );
  }
}

const idleWorkSource: NonNullable<ServerEnvironmentDelivery["source"]> = {
  async *observeAvailableShards({ signal } = {}) {
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });
    yield* [];
  },
};

describe("repository signal routing", () => {
  it("rejects class-aware routes attached to a different Entity constructor", () => {
    const wrongCommand = CommandRouting.create(InjectedProjectAggregate).route(
      CreateProjectSchema,
      () => "target",
    );
    const wrongEvent = EventRouting.create(InjectedProjectAggregate).route(
      ProjectCreatedSchema,
      () => ["target"],
    );
    expectTypeOf(wrongCommand).not.toExtend<
      RepositoryOptions<typeof ProjectAggregate>["commandRouting"]
    >();
    expectTypeOf(wrongEvent).not.toExtend<
      RepositoryOptions<typeof ProjectAggregate>["eventRouting"]
    >();
    expect(() => createRoutingRepository(wrongCommand as never)).toThrow(
      /Command routing.*Entity class/,
    );
    expect(() => createRoutingRepository(undefined, wrongEvent as never)).toThrow(
      /Event routing.*Entity class/,
    );

    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectStateSchema, "subscribeState")],
    );
    const wrongState = StateUpdateRouting.create(ExecutingTaskProjection).route(
      ProjectStateSchema,
      () => ["target"],
    );
    expectTypeOf(wrongState).not.toExtend<
      RepositoryOptions<typeof StateObservingProjection>["stateUpdateRouting"]
    >();
    expect(
      () =>
        new Repository({
          entityType: StateObservingProjection,
          schema: ProjectOverviewStateSchema,
          handlers,
          stateUpdateRouting: wrongState as never,
        }),
    ).toThrow(/State-update routing.*Entity class/);
  });

  it("rejects distinct Entity constructors with identical TypeScript shapes", () => {
    class EquivalentProjectAggregate extends ProjectAggregate {}
    class EquivalentStateProjection extends StateObservingProjection {}

    const command = CommandRouting.create(EquivalentProjectAggregate).route(
      CreateProjectSchema,
      () => "target",
    );
    const event = EventRouting.create(EquivalentProjectAggregate).route(
      ProjectCreatedSchema,
      () => ["target"],
    );
    const state = StateUpdateRouting.create(EquivalentStateProjection).route(
      ProjectStateSchema,
      () => ["target"],
    );
    expectTypeOf(command).toExtend<RepositoryOptions<typeof ProjectAggregate>["commandRouting"]>();
    expectTypeOf(event).toExtend<RepositoryOptions<typeof ProjectAggregate>["eventRouting"]>();
    expectTypeOf(state).toExtend<
      RepositoryOptions<typeof StateObservingProjection>["stateUpdateRouting"]
    >();

    expect(() => createRoutingRepository(command)).toThrow(/Command routing.*Entity class/);
    expect(() => createRoutingRepository(undefined, event)).toThrow(/Event routing.*Entity class/);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectStateSchema, "subscribeState")],
    );
    expect(
      () =>
        new Repository({
          entityType: StateObservingProjection,
          schema: ProjectOverviewStateSchema,
          handlers,
          stateUpdateRouting: state,
        }),
    ).toThrow(/State-update routing.*Entity class/);
  });

  it("binds class-aware Command query reads to one route and closes escaped access", async () => {
    const setup = createTestSetup(true);
    const query = ProjectStateQuery.create().name().is("chosen").build();
    let retainedRead: (() => Promise<readonly string[]>) | undefined;
    const routing = CommandRouting.create(ProjectAggregate).route(
      CreateProjectSchema,
      async (_message, _context, reads) => {
        retainedRead = () => reads.findIds(query);
        const entities = await reads.find(query);
        expectTypeOf(entities).toEqualTypeOf<readonly ProjectAggregate[]>();
        expectTypeOf(entities).not.toEqualTypeOf<readonly ProjectState[]>();
        const states = await reads.findStates(query);
        expectTypeOf(states).toEqualTypeOf<readonly ProjectState[]>();
        expectTypeOf(states).not.toEqualTypeOf<readonly ProjectAggregate[]>();
        expect(states[0]?.name).toBe("chosen");
        const ids = await reads.findIds(query);
        expectTypeOf(ids).toEqualTypeOf<readonly string[]>();
        expectTypeOf(ids).not.toEqualTypeOf<readonly number[]>();
        return ids[0] ?? "missing";
      },
    );
    const repository = createRoutingRepository(routing);
    const context = await buildContext(
      BoundedContext.singleTenant("RouteReads").add(repository),
      setup,
    );
    try {
      await context
        .stand()
        .update(ProjectStateSchema, create(ProjectStateSchema, { id: "selected", name: "chosen" }));
      expect(
        (await repository.routeCommand(createAggregateCommand("query-command", "ignored")))
          .entityId,
      ).toBe("selected");
      if (retainedRead === undefined) throw new Error("Expected retained read callback.");
      await expect(retainedRead()).rejects.toThrow("finished");
    } finally {
      await context.close();
    }
  });

  it("rejects every class-aware read before runtime binding", async () => {
    const query = ProjectStateQuery.create().build();
    for (const read of ["findIds", "findStates", "find"] as const) {
      const repository = createRoutingRepository(
        CommandRouting.create(ProjectAggregate).route(
          CreateProjectSchema,
          async (_message, _context, reads) => {
            if (read === "findIds") await reads.findIds(query);
            else if (read === "findStates") await reads.findStates(query);
            else await reads.find(query);
            return "unreachable";
          },
        ),
      );
      await expect(
        repository.routeCommand(createAggregateCommand(`unbound-${read}`, "ignored")),
      ).rejects.toThrow("Repository reads require an active runtime binding.");
    }
  });

  it("waits for direct Projection routing without a runtime and propagates failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    let fail = false;
    const repository = createExecutingProjectionRepository(
      EventRouting.create<string>().route(ProjectCreatedSchema, async () => {
        await gate;
        if (fail) throw new Error("direct route failed");
        return ["recipient"];
      }),
    );
    const event = createProjectCreated("unbound-direct", "ignored");
    const pending = repositoryAccess.dispatchProjectionDirect(repository, event).then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await expect(pending).resolves.toBeUndefined();
    expect(finished).toBe(true);
    fail = true;
    await expect(repositoryAccess.dispatchProjectionDirect(repository, event)).rejects.toThrow(
      "direct route failed",
    );
  });

  it("uses an accepted Event route once when dispatch has no runtime", async () => {
    let calls = 0;
    const repository = createRoutingRepository(
      undefined,
      EventRouting.create<string>().route(ProjectCreatedSchema, () => {
        calls++;
        return Promise.resolve(["recipient"]);
      }),
    );
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    if (dispatcher.accept === undefined) throw new Error("Expected Event acceptance.");
    const event = createProjectCreated("unbound-accepted", "ignored");
    await dispatcher.accept(event);
    await dispatcher.dispatch(event);
    expect(calls).toBe(1);
  });

  it("keeps concurrent Command route reads in their signal tenants", async () => {
    const setup = createTestSetup(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    let bothEntered!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const routing = CommandRouting.create(ProjectAggregate).route(
      CreateProjectSchema,
      async (_message, _context, reads) => {
        if (++entered === 2) bothEntered();
        await gate;
        return (await reads.findIds(ProjectStateQuery.create().build()))[0] ?? "missing";
      },
    );
    const repository = createRoutingRepository(routing);
    const context = await buildContext(
      BoundedContext.multiTenant("ConcurrentRoutes").add(repository),
      setup,
    );
    try {
      for (const [tenant, id] of [
        ["first", "first-target"],
        ["second", "second-target"],
      ] as const) {
        await context
          .stand()
          .update(ProjectStateSchema, create(ProjectStateSchema, { id, name: id }), {
            tenantId: createTenantId(tenant),
          });
      }
      const first = repository.routeCommand(
        createAggregateCommand("first-route", "ignored", "Task", "first"),
      );
      const second = repository.routeCommand(
        createAggregateCommand("second-route", "ignored", "Task", "second"),
      );
      await ready;
      release();
      const [a, b] = await Promise.all([first, second]);
      expect([a.entityId, b.entityId]).toEqual(["first-target", "second-target"]);
    } finally {
      release();
      await context.close();
    }
  });

  it("drains a slow accepted Command route before closing its repository", async () => {
    const setup = createTestSetup(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const routing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const declarations = CommandRouting.create(ProjectAggregate).route(
      CreateProjectSchema,
      async (_message, _context, reads) => {
        entered();
        await gate;
        return (
          (await reads.findIds(ProjectStateQuery.create().byId("selected").build()))[0] ?? "missing"
        );
      },
    );
    const repository = createRoutingRepository(declarations);
    const context = await buildContext(
      BoundedContext.singleTenant("SlowRoute").add(repository),
      setup,
    );
    await context
      .stand()
      .update(ProjectStateSchema, create(ProjectStateSchema, { id: "selected", name: "Stored" }));
    const posted = context.commandBus().post(createAggregateCommand("slow-route", "ignored"));
    try {
      await routing;
      const closing = context.close();
      await expect(Promise.race([closing.then(() => "closed"), delay(30)])).resolves.toBe(
        "pending",
      );
      release();
      await expect(Promise.all([posted, closing])).resolves.toEqual([undefined, undefined]);
    } finally {
      release();
      await context.close();
    }
  });

  it("drains a slow EventBus route before closing its repository", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const routing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const repository = createExecutingProjectionRepository(
      EventRouting.create(ExecutingTaskProjection).route(ProjectCreatedSchema, async () => {
        entered();
        await gate;
        return ["event-target"];
      }),
    );
    const context = await buildContext(
      BoundedContext.singleTenant("SlowEventRoute").add(repository),
      setup,
    );
    const posted = context
      .eventBus()
      .post(createProjectCreated("slow-event-route", "event-target"));
    try {
      await routing;
      const closing = context.close();
      await expect(Promise.race([closing.then(() => "closed"), delay(30)])).resolves.toBe(
        "pending",
      );
      release();
      await expect(Promise.all([posted, closing])).resolves.toEqual([undefined, undefined]);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
    } finally {
      release();
      await context.close();
    }
  });

  it("fails an asynchronous Command route before Inbox handoff and accepts the next route", async () => {
    const setup = createTestSetup(true);
    let fail = true;
    const routing = CommandRouting.create<string>().route(CreateProjectSchema, (message) => {
      if (fail) throw new Error("query route failed");
      return Promise.resolve(message.id);
    });
    const repository = createRoutingRepository(routing);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("RouteFailure").add(repository),
      setup,
    );
    const dispatcher = repositoryAccess.commandDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    try {
      await expect(
        dispatcher.dispatch(createAggregateCommand("failed-route", "target")),
      ).rejects.toThrow("query route failed");
      expect(
        await delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER", "DELIVERED"] }),
      ).toEqual([]);
      fail = false;
      await expect(
        dispatcher.dispatch(createAggregateCommand("recovered-route", "target")),
      ).resolves.toBeUndefined();
      expect(
        await delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER", "DELIVERED"] }),
      ).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it("reads complete repository states and application instances without routing handlers", async () => {
    const setup = createTestSetup(true);
    const callsBefore = InjectedProjectAggregate.calls;
    const service: ProjectLabelService = { label: (name) => `${name} injected` };
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      onCreate: (options) => new InjectedProjectAggregate(options, service),
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("RepositoryReads").add(repository),
      setup,
    );
    try {
      await context
        .stand()
        .update(ProjectStateSchema, create(ProjectStateSchema, { id: "active", name: "Ready" }), {
          version: create(VersionSchema, { number: 7 }),
        });
      await context
        .stand()
        .update(ProjectStateSchema, create(ProjectStateSchema, { id: "deleted", name: "Gone" }), {
          version: create(VersionSchema, { number: 8 }),
          lifecycle: { archived: true, deleted: true },
        });
      const reads = repositoryReadAccess.bind(repository);
      const all = ProjectStateQuery.create().build();
      expectTypeOf(reads.findIds(all)).toEqualTypeOf<Promise<readonly string[]>>();
      expectTypeOf(reads.find(all)).toEqualTypeOf<Promise<readonly InjectedProjectAggregate[]>>();
      expect(await reads.findIds(all)).toEqual(["active"]);
      const compound = new EntityQueryDescription(ProjectStateSchema, all.build(), {
        predicate: {
          kind: "all",
          predicates: [
            { kind: "comparison", column: "name", operator: "equal", value: "Ready" },
            { kind: "comparison", column: "name", operator: "equal", value: "Ready" },
          ],
        },
      });
      expect(await reads.findIds(compound)).toEqual(["active"]);
      expect(
        await reads.findIds(
          ProjectStateQuery.create()
            .orderBy(ProjectStateQueryColumns.name, Ordering.ascending)
            .limit(1)
            .build(),
        ),
      ).toEqual(["active"]);
      const states = await reads.findStates(all);
      expect(states).toMatchObject([{ id: "active", name: "Ready" }]);
      const firstState = states[0];
      if (firstState === undefined) throw new Error("Expected one current state.");
      firstState.name = "mutated";
      expect((await reads.findStates(all))[0]?.name).toBe("Ready");
      const included = ProjectStateQuery.create().byId("deleted").build();
      const entities = await reads.find(included);
      expect(entities).toHaveLength(1);
      expect(entities[0]).toBeInstanceOf(InjectedProjectAggregate);
      expect(entities[0]?.labelForRead("Dependency")).toBe("Dependency injected");
      expect(entities[0]?.version.number).toBe(8);
      expect(entities[0]?.lifecycle).toEqual({ archived: true, deleted: true });
      expect(InjectedProjectAggregate.calls).toBe(callsBefore);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["active"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        version: { number: 7 },
        state: { name: "Ready" },
      });
      expect(await reads.findIds(ProjectStateQuery.create().archived().is(true).build())).toEqual([
        "deleted",
      ]);
      const nested = new EntityQueryDescription(ProjectStateSchema, all.build(), {
        predicate: {
          kind: "either",
          predicates: [
            {
              kind: "all",
              predicates: [
                { kind: "comparison", column: "deleted", operator: "equal", value: true },
              ],
            },
            { kind: "comparison", column: "name", operator: "equal", value: "absent" },
          ],
        },
      });
      expect(await reads.findIds(nested)).toEqual(["deleted"]);
      await expect(
        reads.findIds(RegisteredProjectStateQuery.create().build() as never),
      ).rejects.toThrow("receiving Entity");
      expect((await reads.findStates(included))[0]?.name).toBe("Gone");
      expect(() => repositoryReadAccess.bind(repository, createTenantId("unexpected"))).toThrow(
        "does not accept tenantId",
      );
      reads.close();
      await expect(reads.findIds(all)).rejects.toThrow("finished");
    } finally {
      await context.close();
    }
  });

  it("reads every match beyond 10,000 records and finds a late sparse match", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new ObservedReadStorageFactory();
    await configureStorage(setup, factory);
    const spec = SpecScanner.scan(ProjectAggregate);
    expect(spec.columns.map((column) => column.name)).toContain("name");
    expect(
      spec
        .materialize(
          EntityRecords.pack(
            ProjectStateSchema,
            "materialized",
            create(ProjectStateSchema, { id: "materialized", name: "Indexed" }),
            1n,
            { archived: false, deleted: false },
          ),
        )
        .columns.get("name"),
    ).toBe("Indexed");
    const context = await buildContext(
      BoundedContext.singleTenant("LargeRepositoryReads").add(repository),
      setup,
    );
    const storage = factory.createEntityStorage(
      entityStorageDescriptor(
        { name: "LargeRepositoryReads", multitenant: false },
        SpecScanner.scan(ProjectAggregate),
      ),
    ) as { current: { write(record: EntityRecord): Promise<void> }; close(): void };
    try {
      await Promise.all(
        Array.from({ length: 10_004 }, (_, index) => {
          const id = `item-${String(index).padStart(5, "0")}`;
          return storage.current.write(
            EntityRecords.pack(
              ProjectStateSchema,
              id,
              create(ProjectStateSchema, {
                id,
                name: index < 2 || index === 10_001 ? "late" : "ordinary",
              }),
              1n,
              { archived: index === 0, deleted: index === 1 },
            ),
          );
        }),
      );
      const reads = repositoryReadAccess.bind(repository);
      expect(await reads.findIds(ProjectStateQuery.create().build())).toHaveLength(10_002);
      const late = ProjectStateQuery.create()
        .name()
        .is("late")
        .orderBy(ProjectStateQueryColumns.name, Ordering.ascending)
        .limit(1)
        .build();
      expect(late.buildPlan()).toMatchObject({
        predicate: { kind: "comparison", column: "name", value: "late" },
      });
      expect(await reads.findIds(late)).toEqual(["item-10001"]);
      const beforeRead = {
        commits: factory.commitCreations,
        writes: factory.writeCalls,
        closes: factory.readCloses,
      };
      const compound = new EntityQueryDescription(ProjectStateSchema, late.build(), {
        predicate: {
          kind: "all",
          predicates: [
            { kind: "comparison", column: "name", operator: "equal", value: "late" },
            { kind: "comparison", column: "name", operator: "equal", value: "late" },
          ],
        },
      });
      expect(await reads.findIds(compound)).toEqual(["item-10001"]);
      expect(factory.commitCreations).toBe(0);
      expect(factory.commitCreations).toBe(beforeRead.commits);
      expect(factory.writeCalls).toBe(beforeRead.writes);
      expect(factory.readCloses).toBe(beforeRead.closes);
      expect(factory.plans.at(-1)?.predicate).toMatchObject({
        kind: "all",
        predicates: [
          { column: "name", value: "late" },
          { column: "name", value: "late" },
        ],
      });
      expect(factory.plans.at(-2)).toMatchObject({
        order: [{ column: "name", direction: "asc" }],
        limit: 1,
        predicate: { kind: "comparison", column: "name", operator: "equal", value: "late" },
      });
      reads.close();
    } finally {
      storage.close();
      await context.close();
    }
  });

  it("accepts more than 1,000 explicit IDs in every repository read method", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("ManyRepositoryIds").add(repository),
      setup,
    );
    const storage = factory.createEntityStorage(
      entityStorageDescriptor(
        { name: "ManyRepositoryIds", multitenant: false },
        SpecScanner.scan(ProjectAggregate),
      ),
    ) as { current: { write(record: EntityRecord): Promise<void> }; close(): void };
    const ids = Array.from(
      { length: 1_001 },
      (_, index) => `item-${String(index).padStart(5, "0")}`,
    );
    try {
      await Promise.all(
        ids.map((id) =>
          storage.current.write(
            EntityRecords.pack(
              ProjectStateSchema,
              id,
              create(ProjectStateSchema, { id, name: "selected" }),
              1n,
              { archived: false, deleted: false },
            ),
          ),
        ),
      );
      const reads = repositoryReadAccess.bind(repository);
      const selected = ProjectStateQuery.create()
        .byId(...ids)
        .build();
      expect(await reads.findIds(selected)).toHaveLength(1_001);
      expect(await reads.findStates(selected)).toHaveLength(1_001);
      expect(await reads.find(selected)).toHaveLength(1_001);
      expect(await reads.findIds(ProjectStateQuery.create().name().is("absent").build())).toEqual(
        [],
      );
      reads.close();
    } finally {
      storage.close();
      await context.close();
    }
  });

  it("reads the registered Aggregate through its repository routing interface", async () => {
    const setup = createTestSetup(true);
    const repository = createRegisteredProjectAggregateRepository();
    expect(repository.metadata.internal).toBe(false);
    const factory = new ObservedReadStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("PrivateRepositoryReads").add(repository),
      setup,
    );
    const id = create(ProjectIdSchema, { value: "private" });
    const handle = factory.createEntityStorage(
      entityStorageDescriptor(
        { name: "PrivateRepositoryReads", multitenant: false },
        SpecScanner.scan(RegisteredProjectAggregate),
      ),
    ) as { current: { write(record: EntityRecord): Promise<void> }; close(): void };
    try {
      await handle.current.write(
        EntityRecords.pack(
          RegisteredProjectStateSchema,
          id,
          create(RegisteredProjectStateSchema, { id, name: "Private", priority: 4 }),
          3n,
          { archived: false, deleted: false },
        ),
      );
      const reads = repositoryReadAccess.bind(repository);
      const query = RegisteredProjectStateQuery.create().byId(id).build();
      expect(await reads.findIds(query)).toEqual([id]);
      expect((await reads.findStates(query))[0]?.priority).toBe(4);
      expect((await reads.find(query))[0]).toBeInstanceOf(RegisteredProjectAggregate);
      const compound = RegisteredProjectStateQuery.create()
        .name()
        .is("Private")
        .priority()
        .is(4)
        .build();
      expect(await reads.findIds(compound)).toEqual([id]);
      expect(factory.plans.at(-1)?.predicate).toMatchObject({
        kind: "all",
        predicates: [
          { column: "name", value: "Private" },
          { column: "priority", value: 4 },
        ],
      });
      reads.close();
    } finally {
      handle.close();
      await context.close();
    }
  });

  it("binds independent tenant reads and rejects missing runtime or tenant identity", async () => {
    const setup = createTestSetup(true);
    const unbound = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    expect(() => repositoryReadAccess.bind(unbound)).toThrow("runtime binding");
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.multiTenant("TenantRepositoryReads").add(repository),
      setup,
    );
    try {
      expect(() => repositoryReadAccess.bind(repository)).toThrow("requires tenantId");
      const firstTenant = createTenantId("first");
      const secondTenant = createTenantId("second");
      const creation = vi.spyOn(factory, "createEntityStorage");
      const unknown = repositoryReadAccess.bind(repository, firstTenant);
      await expect(unknown.findIds(ProjectStateQuery.create().build())).rejects.toMatchObject({
        type: "TENANT_UNKNOWN",
      });
      expect(creation).not.toHaveBeenCalled();
      unknown.close();
      await requireTenantDirectory(context.tenantIndex).keep(firstTenant);
      await requireTenantDirectory(context.tenantIndex).keep(secondTenant);
      for (const [tenantId, name] of [
        [firstTenant, "First"],
        [secondTenant, "Second"],
      ] as const) {
        const handle = factory.createEntityStorage(
          entityStorageDescriptor(
            { name: "TenantRepositoryReads", multitenant: true, tenantId },
            SpecScanner.scan(ProjectAggregate),
          ),
        ) as { current: { write(record: EntityRecord): Promise<void> }; close(): void };
        await handle.current.write(
          EntityRecords.pack(
            ProjectStateSchema,
            "same",
            create(ProjectStateSchema, { id: "same", name }),
            1n,
            { archived: false, deleted: false },
          ),
        );
        handle.close();
      }
      const first = repositoryReadAccess.bind(repository, firstTenant);
      const second = repositoryReadAccess.bind(repository, secondTenant);
      const query = ProjectStateQuery.create().build();
      const [firstStates, secondStates] = await Promise.all([
        first.findStates(query),
        second.findStates(query),
      ]);
      expect(firstStates[0]?.name).toBe("First");
      expect(secondStates[0]?.name).toBe("Second");
      first.close();
      second.close();
    } finally {
      await context.close();
    }
  });

  it("propagates current-record provider failures from repository reads", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new FailingReadStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("FailingRepositoryReads").add(repository),
      setup,
    );
    try {
      const reads = repositoryReadAccess.bind(repository);
      await expect(reads.findIds(ProjectStateQuery.create().build())).rejects.toThrow(
        "current-record provider failed",
      );
      expect(factory.commitCreations).toBe(0);
      expect(factory.readCloses).toBe(0);
      reads.close();
    } finally {
      await context.close();
    }
    expect(factory.readCloses).toBe(1);
  });

  it("retains a read-only Entity handle across query invocations until context close", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new ObservedReadStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("RetainedRepositoryReads").add(repository),
      setup,
    );
    const query = ProjectStateQuery.create().build();
    try {
      const first = repositoryReadAccess.bind(repository);
      expect(await first.findIds(query)).toEqual([]);
      first.close();
      const second = repositoryReadAccess.bind(repository);
      expect(await second.findStates(query)).toEqual([]);
      second.close();
      expect(factory.commitCreations).toBe(0);
      expect(factory.readCloses).toBe(0);
    } finally {
      await context.close();
    }
    expect(factory.readCloses).toBe(1);
  });

  it("uses a fresh storage lifetime after the same repository is rebound", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new ObservedReadStorageFactory();
    await configureStorage(setup, factory);
    const firstContext = await buildContext(
      BoundedContext.singleTenant("ReboundReads").add(repository),
      setup,
    );
    const oldReads = repositoryReadAccess.bind(repository);
    const query = ProjectStateQuery.create().build();
    expect(await oldReads.findIds(query)).toEqual([]);
    await firstContext.close();
    expect(factory).toMatchObject({ readOpens: 1, readCloses: 1 });

    const nextContext = await buildContext(
      BoundedContext.singleTenant("ReboundReads").add(repository),
      setup,
    );
    try {
      await expect(oldReads.findIds(query)).rejects.toThrow("finished");
      const nextReads = repositoryReadAccess.bind(repository);
      expect(await nextReads.findIds(query)).toEqual([]);
      expect(factory).toMatchObject({ readOpens: 2, readCloses: 1 });
      nextReads.close();
    } finally {
      oldReads.close();
      await nextContext.close();
    }
    expect(factory.readCloses).toBe(2);
  });

  it("drains an admitted direct query after repository close fences new reads", async () => {
    const setup = createTestSetup(true);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const factory = new GatedRepositoryReadFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("GatedRepositoryReads").add(repository),
      setup,
    );
    const reads = repositoryReadAccess.bind(repository);
    const query = ProjectStateQuery.create().build();
    const admitted = reads.findIds(query);
    await factory.entered;
    expect(() => {
      repositoryAccess.clearRuntimeIdle(repository);
    }).toThrow("idle cleanup");
    const closing = repositoryAccess.clearRuntime(repository);
    expect(factory.readCloses).toBe(0);
    await expect(reads.findIds(query)).rejects.toThrow("finished");
    factory.release();
    await expect(admitted).resolves.toEqual([]);
    await expect(closing).resolves.toBeUndefined();
    expect(factory.readCloses).toBe(1);
    await context.close();
    expect(factory.readCloses).toBe(1);
  });

  it("reports idle rollback cleanup failure once after closing retained read storage", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const context = await buildContext(
      BoundedContext.singleTenant("IdleRepositoryCleanup").add(repository),
      setup,
    );
    const reads = repositoryReadAccess.bind(repository);
    await reads.findIds(ProjectStateQuery.create().build());
    factory.failEntityClose = true;
    expect(() => {
      repositoryAccess.clearRuntimeIdle(repository);
    }).toThrow("Entity close failed");
    expect(() => {
      repositoryAccess.clearRuntimeIdle(repository);
    }).toThrow("Entity close failed");
    expect(factory.entityCloses).toBe(1);
    await expect(context.close()).rejects.toThrow("BoundedContext close failed");
    expect(factory.entityCloses).toBe(1);
    factory.failEntityClose = false;
    await expectFailedApplicationClose(setup);
  });

  it("closes idle retained read storage once across repeated rollback cleanup", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = new Repository({ entityType: ProjectAggregate, schema: ProjectStateSchema });
    const context = await buildContext(
      BoundedContext.singleTenant("IdleRepositorySuccess").add(repository),
      setup,
    );
    await repositoryReadAccess.bind(repository).findIds(ProjectStateQuery.create().build());
    repositoryAccess.clearRuntimeIdle(repository);
    repositoryAccess.clearRuntimeIdle(repository);
    await context.close();
    expect(factory.entityCloses).toBe(1);
  });

  it("filters retained Entity state and Event payloads without changing their stored history", async () => {
    const setup = createTestSetup(true);
    const operations: ReadSideContext["operation"][] = [];
    const producers: ReadSideContext["producingContext"][] = [];
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    class StatePolicy extends ReadSideFilter<typeof ProjectStateSchema> {
      constructor() {
        super(ProjectStateSchema);
      }
      filter(state: ProjectState, context: ReadSideContext): ProjectState {
        operations.push(context.operation);
        producers.push(context.producingContext);
        state.name = "History visible";
        return state;
      }
    }
    class EventPolicy extends ReadSideFilter<typeof ProjectCreatedSchema> {
      constructor() {
        super(ProjectCreatedSchema);
      }
      filter(event: ProjectCreated, context: ReadSideContext): ProjectCreated {
        operations.push(context.operation);
        producers.push(context.producingContext);
        event.name = "Event visible";
        return event;
      }
    }
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.singleTenant("FilteredEntityHistory")
        .add(repository)
        .addReadSideFilter(new StatePolicy())
        .addReadSideFilter(new EventPolicy()),
      setup,
    );
    await context
      .commandBus()
      .post(createAggregateCommand("filtered-history-command", "history-entity"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const entity = ExecutingProjectAggregate.latest;
    if (entity === undefined) throw new Error("Expected restored Aggregate.");
    const states = await entity.readStateHistory(1);
    const events = await entity.readEventHistory(1);
    expect(states[0]?.name).toBe("History visible");
    const packed = events[0]?.message;
    if (packed === undefined) throw new Error("Expected retained Event payload.");
    expect(AnyPacker.unpack(packed, ProjectCreatedSchema).name).toBe("Event visible");
    expect(operations.map((operation) => operation.kind)).toEqual(["history", "history"]);
    expect(operations[0]).toMatchObject({
      history: { source: "entity-states", entityId: "history-entity", depth: 1 },
    });
    await context
      .stand()
      .queryVersioned(ProjectStateSchema, { ids: ["history-entity"] })
      .then((rows) => rows[0]?.state);
    expect(operations[2]).toMatchObject({ kind: "direct" });
    expect(producers).toEqual([context, context, context]);
    const raw = new CurrentRecordTestStorage({
      context: { name: "FilteredEntityHistory", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      stateHistory: true,
      eventHistory: true,
    });
    expect((await raw.readStates("history-entity"))[0]?.state.name).toBe("Task (applied)");
    const storedEvent = (await raw.readEvents("history-entity"))[0]?.message;
    if (storedEvent === undefined) throw new Error("Expected stored Event payload.");
    expect(AnyPacker.unpack(storedEvent, ProjectCreatedSchema).name).toBe("Task");
    await context.close();
  });

  it("omits policy-hidden retained state and Event history without erasing the source", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    class HideHistoryState extends ReadSideFilter<typeof ProjectStateSchema> {
      constructor() {
        super(ProjectStateSchema);
      }
      filter(state: ProjectState, context: ReadSideContext): ProjectState | null {
        return context.operation.kind === "history" ? null : state;
      }
    }
    class HideHistoryEvent extends ReadSideFilter<typeof ProjectCreatedSchema> {
      constructor() {
        super(ProjectCreatedSchema);
      }
      filter(event: ProjectCreated, context: ReadSideContext): ProjectCreated | null {
        return context.operation.kind === "history" ? null : event;
      }
    }
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.singleTenant("HiddenHistory")
        .add(repository)
        .addReadSideFilter(new HideHistoryState())
        .addReadSideFilter(new HideHistoryEvent()),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("hidden-history", "hidden-entity"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const entity = ExecutingProjectAggregate.latest;
      if (entity === undefined) throw new Error("Expected restored Aggregate.");
      expect(await entity.readStateHistory(1)).toEqual([]);
      expect(await entity.readEventHistory(1)).toEqual([]);
      expect(
        await entity.readStateAt(create(TimestampSchema, { seconds: 4_000_000_000n })),
      ).toBeUndefined();
      const raw = new CurrentRecordTestStorage({
        context: { name: "HiddenHistory", multitenant: false },
        storageFactory: factory,
        stateSchema: ProjectStateSchema,
        stateHistory: true,
        eventHistory: true,
      });
      expect(await raw.readStates("hidden-entity")).toHaveLength(1);
      expect(await raw.readEvents("hidden-entity")).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it("passes the admitted tenant to each protected retained-history policy", async () => {
    const setup = createTestSetup(true);
    const observed: ReadSideContext[] = [];
    class TenantState extends ReadSideFilter<typeof ProjectStateSchema> {
      constructor() {
        super(ProjectStateSchema);
      }
      filter(state: ProjectState, context: ReadSideContext): ProjectState {
        observed.push(context);
        return state;
      }
    }
    class TenantEvent extends ReadSideFilter<typeof ProjectCreatedSchema> {
      constructor() {
        super(ProjectCreatedSchema);
      }
      filter(event: ProjectCreated, context: ReadSideContext): ProjectCreated {
        observed.push(context);
        return event;
      }
    }
    const index = new TestTenantIndex();
    setup.index = index;
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.multiTenant("TenantHistoryPolicies")
        .add(repository)
        .addReadSideFilter(new TenantState())
        .addReadSideFilter(new TenantEvent()),
      setup,
    );
    try {
      await index.keep(createTenantId("history-tenant"));
      await context
        .commandBus()
        .post(createAggregateCommand("tenant-history", "tenant-entity", "Task", "history-tenant"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const entity = ExecutingProjectAggregate.latest;
      if (entity === undefined) throw new Error("Expected restored Aggregate.");
      await entity.readStateAt(create(TimestampSchema, { seconds: 4_000_000_000n }));
      await entity.readStateHistory(1);
      await entity.readEventHistory(1);
      expect(observed.map(({ operation }) => operation.kind)).toEqual([
        "history",
        "history",
        "history",
      ]);
      expect(observed.map(({ effectiveTenant }) => effectiveTenant)).toEqual([
        createTenantId("history-tenant"),
        createTenantId("history-tenant"),
        createTenantId("history-tenant"),
      ]);
    } finally {
      await context.close();
    }
  });

  it("passes current handler actor metadata to protected history without inventing a principal", async () => {
    const setup = createTestSetup(true);
    const observed: ReadSideContext[] = [];
    class StatePolicy extends ReadSideFilter<typeof ProjectStateSchema> {
      constructor() {
        super(ProjectStateSchema);
      }
      filter(state: ProjectState, context: ReadSideContext): ProjectState {
        observed.push(context);
        return state;
      }
    }
    await configureStorage(setup, new InMemoryStorageFactory());
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.singleTenant("ActorHistory")
        .add(repository)
        .addReadSideFilter(new StatePolicy()),
      setup,
    );
    try {
      await context
        .commandBus()
        .post(createAggregateCommand("actor-history-first", "actor-entity"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await context
        .commandBus()
        .post(createAggregateCommand("actor-history-second", "actor-entity", "History actor"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(ExecutingProjectAggregate.handlerHistory).toBeDefined();
      await ExecutingProjectAggregate.handlerHistory;
      expect(observed).toHaveLength(1);
      expect(observed[0]?.operation).toMatchObject({ kind: "history" });
      expect(observed[0]?.actorContext).toMatchObject({ actor: { value: "user-1" } });
      expect(observed[0]?.principal).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("drains admitted bound Entity history reads before closing retained storage", async () => {
    const setup = createTestSetup(true);
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const factory = new GatedEntityHistoryFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("GatedEntityHistory").add(repository),
      setup,
    );
    await context.commandBus().post(createAggregateCommand("history-drain", "history-drain"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const entity = ExecutingProjectAggregate.latest;
    if (entity === undefined) throw new Error("Expected a restored Aggregate.");
    await expect(entity.readStateHistory(1)).resolves.toHaveLength(1);
    const admitted = entity.readStateHistory(2);
    await factory.entered;
    const closing = repositoryAccess.clearRuntime(repository);
    expect(factory.readCloses).toBe(0);
    await expect(entity.readStateHistory(2)).rejects.toThrow("active runtime");
    factory.release();
    await expect(admitted).resolves.toHaveLength(1);
    await expect(closing).resolves.toBeUndefined();
    expect(factory.readCloses).toBe(1);
    await context.close();
    const nextContext = await buildContext(
      BoundedContext.singleTenant("GatedEntityHistory").add(repository),
      setup,
    );
    try {
      await expect(entity.readStateHistory(1)).rejects.toThrow("active runtime");
    } finally {
      await nextContext.close();
    }
  });

  it("rejects a bound history read after its tenant leaves the live index", async () => {
    const setup = createTestSetup(true);
    const index = new TestTenantIndex();
    setup.index = index;
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.multiTenant("HistoryMembers").add(repository),
      setup,
    );
    await index.keep(createTenantId("history-tenant"));
    await context
      .commandBus()
      .post(createAggregateCommand("history-member", "history-entity", "Task", "history-tenant"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const entity = ExecutingProjectAggregate.latest;
    if (entity === undefined) throw new Error("Expected a restored Aggregate.");
    vi.spyOn(index, "contains").mockResolvedValue(false);

    await expect(entity.readStateHistory(1)).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    await context.close();
  });

  it("drains bound stateAt and Event-history reads and rejects old callbacks after rebind", async () => {
    const setup = createTestSetup(true);
    for (const kind of ["stateAt", "events"] as const) {
      const repository = createExecutingRepository();
      repository.setStateHistoryEnabled(true);
      const factory = new GatedEntityHistoryFactory(kind);
      await configureStorage(setup, factory);
      const context = await buildContext(
        BoundedContext.singleTenant(`GatedBound${kind}`).add(repository),
        setup,
      );
      await context.commandBus().post(createAggregateCommand(`bound-${kind}`, `bound-${kind}`));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const entity = ExecutingProjectAggregate.latest;
      if (entity === undefined) throw new Error("Expected a restored Aggregate.");
      const read = () =>
        kind === "stateAt"
          ? entity.readStateAt(create(TimestampSchema, { seconds: 4_000_000_000n }))
          : entity.readEventHistory(2);
      const admitted = read();
      await factory.entered;
      const closing = repositoryAccess.clearRuntime(repository);
      expect(factory.readCloses).toBe(0);
      await expect(read()).rejects.toThrow("active runtime");
      factory.release();
      await expect(admitted).resolves.toBeDefined();
      await closing;
      expect(factory.readCloses).toBe(1);
      await context.close();
      const rebound = await buildContext(
        BoundedContext.singleTenant(`GatedBound${kind}`).add(repository),
        setup,
      );
      try {
        await expect(read()).rejects.toThrow("active runtime");
      } finally {
        await rebound.close();
      }
    }
  });

  it("drains bound state and Event maintenance and rejects stale Entity instances", async () => {
    const setup = createTestSetup(true);
    for (const kind of ["trim", "stateTruncate", "eventTruncate"] as const) {
      const repository = createExecutingRepository();
      repository.setStateHistoryEnabled(true);
      const factory = new GatedEntityHistoryFactory(kind);
      await configureStorage(setup, factory);
      factory.armed = false;
      const context = await buildContext(
        BoundedContext.singleTenant(`GatedMaintenance${kind}`).add(repository),
        setup,
      );
      await context
        .commandBus()
        .post(createAggregateCommand(`maintain-${kind}`, `maintain-${kind}`));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      factory.armed = true;
      const entity = ExecutingProjectAggregate.latest;
      if (entity === undefined) throw new Error("Expected restored Aggregate.");
      const maintain = () =>
        kind === "eventTruncate"
          ? entity.maintainEvents()
          : entity.maintainState(kind === "trim" ? "trim" : "truncate");
      const admitted = maintain();
      await factory.entered;
      const closing = repositoryAccess.clearRuntime(repository);
      expect(factory.readCloses).toBe(0);
      await expect(maintain()).rejects.toThrow("active runtime");
      factory.release();
      await admitted;
      await closing;
      await context.close();
      const rebound = await buildContext(
        BoundedContext.singleTenant(`GatedMaintenance${kind}`).add(repository),
        setup,
      );
      try {
        await expect(maintain()).rejects.toThrow("active runtime");
      } finally {
        await rebound.close();
      }
    }
  });

  it("reloads state history after maintenance on the same loaded Aggregate", async () => {
    const setup = createTestSetup(true);
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    await configureStorage(setup, new InMemoryStorageFactory());
    const context = await buildContext(
      BoundedContext.singleTenant("TrimmedHistory").add(repository),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("trimmed-first", "trimmed-entity"));
      await context.commandBus().post(createAggregateCommand("trimmed-second", "trimmed-entity"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const entity = ExecutingProjectAggregate.latest;
      if (entity === undefined) throw new Error("Expected a loaded Aggregate.");
      expect((await entity.readStateHistory(10)).length).toBeGreaterThan(1);
      await entity.maintainState("trim");
      expect(await entity.readStateHistory(10)).toHaveLength(1);
      await entity.maintainState("truncate");
      expect(await entity.readStateHistory(10)).toHaveLength(0);
      expect((await entity.readEventHistory(10)).length).toBeGreaterThan(0);
      await entity.maintainEvents();
      expect(await entity.readEventHistory(10)).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it("keeps constructor services separate for the same Entity class in two contexts", async () => {
    const setup = createTestSetup(true);
    const handlers = HandlerMetadataValues.defineArity(
      InjectedProjectAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
      [
        {
          kind: "command-assignment",
          methodName: "createProject",
          parameterCount: 1,
          outcomes: handlerOutcomes([ProjectCreatedSchema]),
        },
      ],
    );
    const firstService: ProjectLabelService = { label: (name) => `${name} first` };
    const secondService: ProjectLabelService = { label: (name) => `${name} second` };
    const first = await buildContext(
      BoundedContext.singleTenant("First").add(
        new Repository({
          entityType: InjectedProjectAggregate,
          schema: ProjectStateSchema,
          handlers,
          events: [ProjectCreatedSchema],
          onCreate: (options) => new InjectedProjectAggregate(options, firstService),
        }),
      ),
      setup,
    );
    try {
      await first.commandBus().post(createAggregateCommand("first-client", "first-id"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        first
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["first-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task first",
      });
    } finally {
      await first.close();
    }
    const second = await buildContext(
      BoundedContext.singleTenant("Second").add(
        new Repository({
          entityType: InjectedProjectAggregate,
          schema: ProjectStateSchema,
          handlers,
          events: [ProjectCreatedSchema],
          onCreate: (options) => new InjectedProjectAggregate(options, secondService),
        }),
      ),
      setup,
    );

    try {
      await second.commandBus().post(createAggregateCommand("second-client", "second-id"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        second
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["second-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task second",
      });
    } finally {
      await second.close();
    }
  });
  it("passes fresh state, Version, and lifecycle to a rebuilt deleted projection", async () => {
    const setup = createTestSetup(true);
    const seen: { version: number; deleted: boolean; name: string }[] = [];
    const service: ProjectLabelService = { label: (name) => `${name} rebuilt` };
    const repository = new Repository({
      entityType: InjectedProjectProjection,
      schema: ProjectOverviewStateSchema,
      handlers: EntityHandlers.define(
        InjectedProjectProjection,
        ProjectOverviewStateSchema,
        (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
      ),
      onCreate(options) {
        seen.push({
          version: options.version?.number ?? -1,
          deleted: options.lifecycle?.deleted ?? false,
          name: options.state.name,
        });
        return new InjectedProjectProjection(options, service);
      },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context
        .eventBus()
        .post(createProjectCreated("rebuild-1", "rebuild-id", { name: "First" }));
      await context
        .eventBus()
        .post(createProjectCreated("rebuild-2", "rebuild-id", { name: "delete-lifecycle" }));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await repositoryAccess.dispatchProjectionDirect(
        repository,
        createProjectCreated("rebuild-3", "rebuild-id", { name: "After" }),
        true,
      );
      expect(seen).toEqual([
        { version: 0, deleted: false, name: "" },
        { version: 1, deleted: false, name: "First rebuilt" },
        { version: 0, deleted: false, name: "" },
      ]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["rebuild-id"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ state: { name: "After rebuilt" }, version: { number: 1 } });
    } finally {
      await context.close();
    }
  });
  it("rejects a different Entity returned by onCreate before its handler runs", async () => {
    const setup = createTestSetup(true);
    let unrelatedCalls = 0;
    class UnrelatedAggregate extends Aggregate<string, typeof ProjectStateSchema> {
      createProject(command: CreateProject): ProjectCreated {
        unrelatedCalls++;
        this.update((draft) => {
          draft.name = command.name;
        });
        return create(ProjectCreatedSchema, { id: command.id, name: command.name, priority: 1 });
      }
    }
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      handlers: EntityHandlers.define(InjectedProjectAggregate, ProjectStateSchema, (builder) => [
        builder.assign(CreateProjectSchema, "createProject"),
      ]),
      onCreate: (options) => new UnrelatedAggregate(options) as never,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("factory-unrelated", "unrelated-id")),
      ).resolves.toBeUndefined();
      await expect(
        serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup)),
      ).rejects.toThrow();
      expect(unrelatedCalls).toBe(0);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["unrelated-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("rejects a Promise returned by onCreate before its handler runs", async () => {
    const setup = createTestSetup(true);
    const service: ProjectLabelService = { label: (name) => name };
    const beforeCalls = InjectedProjectAggregate.calls;
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      handlers: EntityHandlers.define(InjectedProjectAggregate, ProjectStateSchema, (builder) => [
        builder.assign(CreateProjectSchema, "createProject"),
      ]),
      onCreate: (options) =>
        Promise.resolve(new InjectedProjectAggregate(options, service)) as never,
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("factory-promise", "promise-id")),
      ).resolves.toBeUndefined();
      await expect(
        serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup)),
      ).rejects.toThrow();
      expect(InjectedProjectAggregate.calls).toBe(beforeCalls);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["promise-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });
  it("stops dispatch before handlers and persistence when onCreate throws", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("service unavailable");
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      handlers: EntityHandlers.define(InjectedProjectAggregate, ProjectStateSchema, (builder) => [
        builder.assign(CreateProjectSchema, "createProject"),
      ]),
      onCreate() {
        throw failure;
      },
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const events = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const beforeCalls = InjectedProjectAggregate.calls;

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("factory-throw", "factory-id")),
      ).resolves.toBeUndefined();
      await expect(
        serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup)),
      ).rejects.toThrow();
      expect(InjectedProjectAggregate.calls).toBe(beforeCalls);
      await expect(storage.readCurrent("factory-id")).resolves.toBeUndefined();
      await expect(events.read()).resolves.toEqual([]);
    } finally {
      await events.close();
      await context.close();
    }
  });
  it("passes a service to new and restored projection instances", async () => {
    const setup = createTestSetup(true);
    const seen: number[] = [];
    const service: ProjectLabelService = { label: (name) => `${name} projected` };
    const repository = new Repository({
      entityType: InjectedProjectProjection,
      schema: ProjectOverviewStateSchema,
      handlers: EntityHandlers.define(
        InjectedProjectProjection,
        ProjectOverviewStateSchema,
        (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
      ),
      onCreate(options) {
        seen.push(options.version?.number ?? -1);
        return new InjectedProjectProjection(options, service);
      },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["injected-projection"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      expect(seen).toEqual([]);
      await context
        .eventBus()
        .post(createProjectCreated("projection-injected-1", "injected-projection"));
      await context
        .eventBus()
        .post(createProjectCreated("projection-injected-2", "injected-projection"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(seen).toEqual([0, 1]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["injected-projection"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "Task projected" });
    } finally {
      await context.close();
    }
  });

  it("passes a service to new and restored process-manager instances", async () => {
    const setup = createTestSetup(true);
    const seen: number[] = [];
    const service: ProjectLabelService = { label: (name) => `${name} managed` };
    const repository = new Repository({
      entityType: ProjectCreation,
      schema: ProjectQueueStateSchema,
      handlers: HandlerMetadataValues.defineArity(
        ProjectCreation,
        ProjectQueueStateSchema,
        (builder) => [builder.assign(CreateProjectSchema, "createProject")],
        [
          {
            kind: "command-assignment",
            methodName: "createProject",
            parameterCount: 1,
            outcomes: handlerOutcomes([ProjectCreatedSchema]),
          },
        ],
      ),
      events: [ProjectCreatedSchema],
      onCreate(options) {
        seen.push(options.version?.number ?? -1);
        return new ProjectCreation(options, service);
      },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context
        .commandBus()
        .post(createAggregateCommand("manager-injected-1", "injected-manager"));
      await context
        .commandBus()
        .post(createAggregateCommand("manager-injected-2", "injected-manager"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(seen).toEqual([0, 1]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["injected-manager"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ queue: "Task managed" });
    } finally {
      await context.close();
    }
  });
  it("passes one shared service to new and restored aggregate instances", async () => {
    const setup = createTestSetup(true);
    const service: ProjectLabelService = { label: (name) => `${name} through service` };
    const seen: number[] = [];
    const beforeCalls = InjectedProjectAggregate.calls;
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      handlers: HandlerMetadataValues.defineArity(
        InjectedProjectAggregate,
        ProjectStateSchema,
        (builder) => [builder.assign(CreateProjectSchema, "createProject")],
        [
          {
            kind: "command-assignment",
            methodName: "createProject",
            parameterCount: 1,
            outcomes: handlerOutcomes([ProjectCreatedSchema]),
          },
        ],
      ),
      events: [ProjectCreatedSchema],
      onCreate(options) {
        seen.push(options.version?.number ?? -1);
        return new InjectedProjectAggregate(options, service);
      },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context
        .commandBus()
        .post(createAggregateCommand("injected-1", "project-injected", "First"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(InjectedProjectAggregate.calls).toBe(beforeCalls + 1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["project-injected"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: "project-injected",
        name: "First through service",
      });
      await context
        .commandBus()
        .post(createAggregateCommand("injected-2", "project-injected", "Second"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(seen).toEqual([0, 1]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["project-injected"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: "project-injected",
        name: "Second through service",
      });
    } finally {
      await context.close();
    }
  });

  it("binds retained history on an injected restored aggregate", async () => {
    const setup = createTestSetup(true);
    const service: ProjectLabelService = { label: (name) => `${name} retained` };
    const versions: number[] = [];
    const previousTrace = InjectedProjectAggregate.retainedNames;
    InjectedProjectAggregate.retainedNames = [];
    const repository = new Repository({
      entityType: InjectedProjectAggregate,
      schema: ProjectStateSchema,
      handlers: HandlerMetadataValues.defineArity(
        InjectedProjectAggregate,
        ProjectStateSchema,
        (builder) => [builder.assign(CreateProjectSchema, "createProjectWithHistory")],
        [
          {
            kind: "command-assignment",
            methodName: "createProjectWithHistory",
            parameterCount: 1,
            outcomes: handlerOutcomes([ProjectCreatedSchema]),
          },
        ],
      ),
      events: [ProjectCreatedSchema],
      onCreate(options) {
        versions.push(options.version?.number ?? -1);
        return new InjectedProjectAggregate(options, service);
      },
    });
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.singleTenant("HistoryInjectedTasks").add(repository),
      setup,
    );

    try {
      await context
        .commandBus()
        .post(createAggregateCommand("history-injected-1", "history-injected", "First"));
      await context
        .commandBus()
        .post(createAggregateCommand("history-injected-2", "history-injected", "Second"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(versions).toEqual([0, 1]);
      expect(InjectedProjectAggregate.retainedNames).toEqual([[], ["First retained"]]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["history-injected"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Second retained",
      });
    } finally {
      InjectedProjectAggregate.retainedNames = previousTrace;
      await context.close();
    }
  });

  it("uses the current Todo descriptor type names in routing fixtures", () => {
    expect(TaskIdSchema.typeName).toBe("spine.examples.todo.TaskId");
    expect(TaskSchema.typeName).toBe("spine.examples.todo.Task");
    expect(TaskCreatedSchema.typeName).toBe("spine.examples.todo.TaskCreated");
  });

  it("derives stable current-record identity from every supported ID representation", () => {
    new Repository({ entityType: ExecutingTaskProjection, schema: ProjectOverviewStateSchema });
    const spec = SpecScanner.scan(ExecutingTaskProjection);
    const descriptor = entityStorageDescriptor({ name: "Tasks", multitenant: false }, spec);
    const structured = { value: "task-1" };
    const record = EntityRecords.pack(
      ProjectOverviewStateSchema,
      "task-1",
      create(ProjectOverviewStateSchema, { id: "state-id-must-not-route", name: "First" }),
      1n,
      { archived: false, deleted: false },
    );

    expect(spec.sourceType).toBe(ProjectOverviewStateSchema);
    expect(spec.recordType.typeName).toBe("spine.server.entity.EntityRecord");
    expect(spec.idValueIn(record)).toBe("task-1");
    expect(record.entityId).toBeDefined();
    expect(descriptor.id.unpack(record.entityId as NonNullable<typeof record.entityId>)).toBe(
      "task-1",
    );
    expect(descriptor.id.key("task-1")).toBe(
      InboxTargets.key(Identifiers.pack("string", "task-1")),
    );
    expect(descriptor.id.key("task-1")).not.toBe(descriptor.id.key("task-2"));
    expect(descriptor.id.clone(structured as never)).toEqual(structured);
    expect(descriptor.id.clone(structured as never)).not.toBe(structured);
  });

  it("executes aggregate commands through a built bounded-context command bus", async () => {
    const setup = createTestSetup(true);
    ExecutingProjectAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const observed: string[] = [];
    const repository = createExecutingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            observed.push(event.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      eventHistory: true,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    const completion = context
      .commandBus()
      .post(createAggregateCommand("command-exec", "task-exec", "TaskExec"));

    expect(ExecutingProjectAggregate.assigneeCalls).toBe(0);
    expect(observed).toEqual([]);

    await completion;
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ExecutingProjectAggregate.assigneeCalls).toBe(1);
    expect(ExecutingProjectAggregate.directUpdateCalls).toBe(1);
    const [storedEvent] = await eventStore.read();
    expect(storedEvent?.id?.value).toMatch(UUID_PATTERN);
    await expect(storage.readEvents("task-exec")).resolves.toMatchObject([
      { id: { value: storedEvent?.id?.value } },
    ]);
    await expect(storage.readCurrent("task-exec")).resolves.toMatchObject({
      entityId: "task-exec",
      version: 1n,
      state: { id: "task-exec", name: "TaskExec (applied)", archived: true },
    });
    expect(observed).toEqual([storedEvent?.id?.value]);
  });

  it("keeps state-history retention disabled by default across repository families", async () => {
    const setup = createTestSetup(true);
    const aggregateFactory = new InMemoryStorageFactory();
    await configureStorage(setup, aggregateFactory);
    const aggregateContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    const aggregateStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: aggregateFactory,
      stateSchema: ProjectStateSchema,
    });

    try {
      await aggregateContext
        .commandBus()
        .post(createAggregateCommand("command-history-default-aggregate", "history-aggregate"));
      await expect(aggregateStorage.readStates("history-aggregate")).resolves.toEqual([]);
    } finally {
      await aggregateContext.close();
    }

    const projectionFactory = new InMemoryStorageFactory();
    await configureStorage(setup, projectionFactory);
    const projectionContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const projectionStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: projectionFactory,
      stateSchema: ProjectOverviewStateSchema,
    });

    try {
      await projectionContext
        .eventBus()
        .post(createProjectCreated("event-history-default-projection", "history-projection"));
      await expect(projectionStorage.readStates("history-projection")).resolves.toEqual([]);
    } finally {
      await projectionContext.close();
    }

    const processManagerFactory = new InMemoryStorageFactory();
    await configureStorage(setup, processManagerFactory);
    const processManagerContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerReactRepository()),
      setup,
    );
    const processManagerStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: processManagerFactory,
      stateSchema: ProjectQueueStateSchema,
    });

    try {
      await processManagerContext
        .eventBus()
        .post(createProjectCreated("event-history-default-pm", "history-pm"));
      await expect(processManagerStorage.readStates("history-pm")).resolves.toEqual([]);
    } finally {
      await processManagerContext.close();
    }
  });

  it("keeps aggregate persistence committed when a Stand subscriber throws", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      stateHistory: true,
      eventHistory: true,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    let attempts = 0;
    await context.stand().subscribe(ProjectStateSchema, {
      next: () => {
        attempts += 1;
        throw new Error("subscriber failure");
      },
      error: () => undefined,
    });

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("command-subscriber", "subscriber-id")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(attempts).toBe(1);
      await expect(storage.readCurrent("subscriber-id")).resolves.toMatchObject({
        version: 1n,
        state: { id: "subscriber-id", name: "Task (applied)", archived: true },
      });
      await expect(storage.readStates("subscriber-id")).resolves.toMatchObject([{ version: 1n }]);
      const storedEvents = await storage.readEvents("subscriber-id");
      expect(storedEvents).toHaveLength(1);
      expect(storedEvents[0]?.id?.value).toMatch(UUID_PATTERN);
      const publishedEvents = await eventStore.read();
      expect(publishedEvents).toHaveLength(1);
      expect(publishedEvents[0]?.id?.value).toMatch(UUID_PATTERN);
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await eventStore.close();
      await context.close();
    }
  });

  it("keeps committed process-manager command transitions usable when a Stand subscriber throws", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    let notifications = 0;
    const subscriberErrors: Error[] = [];
    await context.stand().subscribe(ProjectQueueStateSchema, {
      next: () => {
        notifications++;
        throw new Error("process-manager command subscriber failed");
      },
      error: (error) => {
        subscriberErrors.push(error);
      },
    });

    try {
      await expect(
        context
          .commandBus()
          .post(createAggregateCommand("command-pm-subscriber-1", "pm-subscriber")),
      ).resolves.toBeUndefined();
      await expect(
        context
          .commandBus()
          .post(createAggregateCommand("command-pm-subscriber-2", "pm-subscriber", "Follow-up")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(RoutingProcessManager.commandCalls).toBe(2);
      expect(notifications).toBe(1);
      expect(subscriberErrors).toHaveLength(1);
      expect(subscriberErrors[0]?.message).toBe("process-manager command subscriber failed");
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-subscriber"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectQueueStateSchema, {
          id: "pm-subscriber",
          queue: "Follow-up assigned",
        }),
      );
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("delivers deferred aggregate updates only to subscribers present at the current write", async () => {
    const setup = createTestSetup(true);
    const factory = new GatedAggregateEventStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    let original = 0;
    let late = 0;
    await context.stand().subscribe(ProjectStateSchema, {
      next: () => {
        original += 1;
      },
      error: () => undefined,
    });
    const command = context.commandBus().post(createAggregateCommand("command-late", "late-id"));
    await factory.reached;
    await context.stand().subscribe(ProjectStateSchema, {
      next: () => {
        late += 1;
      },
      error: () => undefined,
    });
    factory.release();
    try {
      await command;
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(original).toBe(1);
      expect(late).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("retains state history while enabled and preserves existing rows after disablement", async () => {
    const setup = createTestSetup(true);
    const aggregateFactory = new InMemoryStorageFactory();
    await configureStorage(setup, aggregateFactory);
    const aggregateRepository = createExecutingRepository();
    aggregateRepository.setStateHistoryEnabled(true);
    const aggregateContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(aggregateRepository),
      setup,
    );
    const aggregateStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: aggregateFactory,
      stateSchema: ProjectStateSchema,
      stateHistory: true,
    });

    try {
      await aggregateContext
        .commandBus()
        .post(
          createAggregateCommand(
            "command-history-enabled-aggregate",
            "history-aggregate",
            "History first",
          ),
        );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      aggregateRepository.setStateHistoryEnabled(false);
      await aggregateContext
        .commandBus()
        .post(
          createAggregateCommand(
            "command-history-disabled-aggregate",
            "history-aggregate",
            "History second",
          ),
        );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(aggregateStorage.readStates("history-aggregate")).resolves.toMatchObject([
        { version: 1n, state: { name: "History first (applied)" } },
      ]);
    } finally {
      await aggregateContext.close();
    }

    const projectionFactory = new InMemoryStorageFactory();
    await configureStorage(setup, projectionFactory);
    const projectionRepository = createExecutingProjectionRepository();
    projectionRepository.setStateHistoryEnabled(true);
    const projectionContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(projectionRepository),
      setup,
    );
    const projectionStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: projectionFactory,
      stateSchema: ProjectOverviewStateSchema,
      stateHistory: true,
    });

    try {
      await projectionContext
        .eventBus()
        .post(createProjectCreated("event-history-enabled-projection", "history-projection"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      projectionRepository.setStateHistoryEnabled(false);
      await projectionContext
        .eventBus()
        .post(createProjectCreated("event-history-disabled-projection", "history-projection"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(projectionStorage.readStates("history-projection")).resolves.toMatchObject([
        { version: 1n, state: { name: "Task (projected)" } },
      ]);
    } finally {
      await projectionContext.close();
    }

    const processManagerFactory = new InMemoryStorageFactory();
    await configureStorage(setup, processManagerFactory);
    const processManagerRepository = createProcessManagerReactRepository();
    processManagerRepository.setStateHistoryEnabled(true);
    const processManagerContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(processManagerRepository),
      setup,
    );
    const processManagerStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: processManagerFactory,
      stateSchema: ProjectQueueStateSchema,
      stateHistory: true,
    });

    try {
      await processManagerContext
        .eventBus()
        .post(createProjectCreated("event-history-enabled-pm", "history-pm"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      processManagerRepository.setStateHistoryEnabled(false);
      await processManagerContext
        .eventBus()
        .post(createProjectCreated("event-history-disabled-pm", "history-pm"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(processManagerStorage.readStates("history-pm")).resolves.toMatchObject([
        { version: 1n, state: { queue: "Task reacted" } },
      ]);
    } finally {
      await processManagerContext.close();
    }
  });

  it("opens fresh history storage when aggregate retention is enabled after an initial store", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      stateHistory: true,
    });

    try {
      await context
        .commandBus()
        .post(createAggregateCommand("history-off", "history-transition", "First"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(storage.readStates("history-transition")).resolves.toEqual([]);
      repository.setStateHistoryEnabled(true);
      await context
        .commandBus()
        .post(createAggregateCommand("history-on", "history-transition", "Second"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(storage.readStates("history-transition")).resolves.toMatchObject([
        { version: 2n, state: { name: "Second (applied)" } },
      ]);
      repository.setStateHistoryEnabled(false);
      await context
        .commandBus()
        .post(createAggregateCommand("history-off-again", "history-transition", "Third"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(storage.readStates("history-transition")).resolves.toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it("uses the captured history setting during a gated commit and reuses both configurations", async () => {
    const setup = createTestSetup(true);
    const factory = new GatedStandReadStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      stateHistory: true,
    });
    factory.enableGate = true;
    try {
      const first = context
        .commandBus()
        .post(createAggregateCommand("captured-history-off", "captured-history", "First"));
      await factory.reached;
      repository.setStateHistoryEnabled(true);
      factory.release();
      await first;
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(await storage.readStates("captured-history")).toEqual([]);
      await context
        .commandBus()
        .post(createAggregateCommand("captured-history-on", "captured-history", "Second"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      repository.setStateHistoryEnabled(false);
      await context
        .commandBus()
        .post(createAggregateCommand("captured-history-off-again", "captured-history", "Third"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      repository.setStateHistoryEnabled(true);
      await context
        .commandBus()
        .post(createAggregateCommand("captured-history-on-again", "captured-history", "Fourth"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect((await storage.readStates("captured-history")).map((row) => row.version)).toEqual([
        4n,
        2n,
      ]);
      expect(factory.commitCreations).toBe(2);
    } finally {
      factory.release();
      await context.close();
    }
  });

  it("rejects a non-boolean state-history switch before a storage provider is bound", () => {
    const repository = createExecutingRepository();

    expect(() => {
      repository.setStateHistoryEnabled("enabled" as never);
    }).toThrow("Repository state-history switch requires a boolean.");
  });

  it("packs aggregate-returned domain events and owns the aggregate transaction", async () => {
    const setup = createTestSetup(true);
    ManagedProjectAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createManagedRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await context
      .commandBus()
      .post(createAggregateCommand("command-managed", "task-managed", "Managed"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ManagedProjectAggregate.assigneeCalls).toBe(1);
    await expect(eventStore.read()).resolves.toMatchObject([
      {
        context: { version: { number: 0 } },
      },
    ]);
    const [stored] = await eventStore.read();
    expect(stored?.id?.value).toMatch(UUID_PATTERN);
    expect(readReadableProducerId(stored)).toBe("task-managed");
    await expect(storage.readCurrent("task-managed")).resolves.toMatchObject({
      entityId: "task-managed",
      version: 1n,
      state: { id: "task-managed", name: "Managed (assigned)", archived: false },
    });
  });

  it("preserves a pre-existing managed aggregate when a command is rejected", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createManagedRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [TaskAlreadyDoneSchema],
          dispatch: () => Promise.reject(new Error("rejection event dispatch failed")),
        }),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    ManagedProjectAggregate.reset();
    await context
      .commandBus()
      .post(createAggregateCommand("command-existing", "task-rejected", "Persisted"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const currentBeforeRejection = await storage.readCurrent("task-rejected");
    const eventsBeforeRejection = await eventStore.read();

    expect(currentBeforeRejection).toEqual({
      entityId: "task-rejected",
      state: create(ProjectStateSchema, {
        id: "task-rejected",
        name: "Persisted (assigned)",
        archived: false,
      }),
      version: 1n,
      lifecycle: { archived: false, deleted: false },
    });
    expect(eventsBeforeRejection).toHaveLength(1);

    const taskId = create(GeneratedTaskIdSchema, { value: "task-rejected" });
    const rejection = TaskAlreadyDone.create({ id: taskId });
    const command = createAggregateCommand("command-rejected", "task-rejected", "Already done");
    const originalCommand = clone(CommandSchema, command);
    ManagedProjectAggregate.reset(rejection);

    await expect(context.commandBus().post(command)).resolves.toBeUndefined();

    if (command.id !== undefined) {
      command.id.uuid = "mutated-command";
    }
    const storedEvents = await waitForStoredEvents(eventStore, 2);
    const rejectionEvents = storedEvents.filter((event) => event.context?.rejection !== undefined);
    const [event] = rejectionEvents;

    expect(storedEvents).toHaveLength(eventsBeforeRejection.length + 1);
    expect(rejectionEvents).toHaveLength(1);
    expect(event?.id?.value).toMatch(/.+/);
    expect(AnyPacker.typeName(event?.message)).toBe(TaskAlreadyDoneSchema.typeName);
    expect(
      event?.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(event.message, TaskAlreadyDoneSchema),
    ).toEqual(create(TaskAlreadyDoneSchema, { id: taskId }));
    expect(event?.context?.rejection?.command).toEqual(originalCommand);
    expect(event?.context?.rejection?.stacktrace).toBe(rejection.stack);
    expect(event?.context?.timestamp).toBeDefined();
    expect(event?.context?.origin).toEqual({
      case: "pastMessage",
      value: create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(
            CommandIdSchema,
            create(CommandIdSchema, { uuid: "command-rejected" }),
          ),
          typeName: CreateProjectSchema.typeName,
        }),
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "user-1" }),
        }),
      }),
    });
    expect(readReadableProducerId(event)).toBe("task-rejected");
    expect(event?.context?.version).toBeUndefined();
    await expect(storage.readCurrent("task-rejected")).resolves.toEqual(currentBeforeRejection);
    expect("storedEventDispatchFailures" in context).toBe(false);
    ManagedProjectAggregate.reset();
  });

  it("posts a rejected aggregate command without directly updating or persisting output", async () => {
    const setup = createTestSetup(true);
    const rejection = TaskAlreadyDone.create({
      id: create(GeneratedTaskIdSchema, { value: "task-direct-update-rejected" }),
    });
    ExecutingProjectAggregate.reset(rejection);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context
        .commandBus()
        .post(
          createAggregateCommand("command-direct-update-rejected", "task-direct-update-rejected"),
        ),
    ).resolves.toBeUndefined();

    expect(ExecutingProjectAggregate.directUpdateCalls).toBe(0);
    const [stored] = await waitForStoredEvents(eventStore, 1);
    expect(stored?.id?.value).toMatch(UUID_PATTERN);
    await expect(storage.readCurrent("task-direct-update-rejected")).resolves.toBeUndefined();
    ExecutingProjectAggregate.reset();
  });

  it.each([
    {
      label: "ordinary errors",
      failure: () => new Error("ordinary aggregate failure"),
    },
    {
      label: "prototype-spoofed rejection errors",
      failure: () => {
        const rejection = TaskAlreadyDone.create({
          id: create(GeneratedTaskIdSchema, { value: "task-forged" }),
        });
        const forged = new Error("forged aggregate failure");
        Reflect.setPrototypeOf(forged, Reflect.getPrototypeOf(rejection));
        return forged;
      },
    },
  ])(
    "treats $label as failed aggregate reception without a rejection event",
    async ({ failure }) => {
      const setup = createTestSetup(true);
      const thrown = failure();
      ManagedProjectAggregate.reset(thrown);
      const factory = new InMemoryStorageFactory();
      await configureStorage(setup, factory);
      const context = await buildContext(
        BoundedContext.singleTenant("Tasks").add(createManagedRepository()),
        setup,
      );
      const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

      await expect(
        context.commandBus().post(createAggregateCommand("command-technical", "task-technical")),
      ).resolves.toBeUndefined();

      await expect(eventStore.read()).resolves.toEqual([]);
      ManagedProjectAggregate.reset();
    },
  );

  it("uses the typed message-valued entity ID as the rejection producer", async () => {
    const setup = createTestSetup(true);
    RejectionObservingProjection.reset();
    ProjectIdRejectingAggregate.failure = TaskAlreadyDone.create({
      id: create(GeneratedTaskIdSchema, { value: "task-message-id" }),
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProjectIdRejectingRepository())
        .add(
          createRejectionObservingRepository(
            EventRouting.create<string>().route(TaskAlreadyDoneSchema, (message) => {
              if (message.id === undefined) throw new Error("Expected a Task ID.");
              return [message.id.value];
            }),
          ),
        ),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context.commandBus().post(createCreateProject("command-message-id", "task-message-id")),
    ).resolves.toBeUndefined();

    const [event] = await waitForStoredEvents(eventStore, 1);
    await waitForCondition(() => RejectionObservingProjection.messages.length === 1);
    expect(
      AnyPacker.tryUnpack(event?.context?.producerId as never, GeneratedTaskIdSchema)?.value,
    ).toBe("task-message-id");
    expect(event?.context?.version).toBeUndefined();
    expect(RejectionObservingProjection.messages[0]?.id?.value).toBe("task-message-id");
  });

  it("passes CommandContext to generated-registry two-argument command assignees", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createGeneratedTwoArgAggregateRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(
        createGeneratedCreateProject(
          "command-generated",
          "task-generated",
          "Generated",
          "tenant-a",
        ),
      );

    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(GeneratedTwoArgAggregate.argumentCounts).toEqual([2]);
    expect(GeneratedTwoArgAggregate.contexts).toHaveLength(1);
    expect(GeneratedTwoArgAggregate.contexts[0]?.actorContext?.actor).toEqual(
      create(UserIdSchema, { value: "user-1" }),
    );
    expect(GeneratedTwoArgAggregate.contexts[0]?.actorContext?.tenantId).toEqual(
      createTenantId("tenant-a"),
    );
  });

  it("passes the admitted CommandContext to generated two-argument assignees", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createGeneratedTwoArgAggregateRepository()),
      setup,
    );

    const command = createGeneratedCreateProject("command-context", "task-context");
    await context.commandBus().post(command);

    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(GeneratedTwoArgAggregate.argumentCounts).toEqual([2]);
    expect(GeneratedTwoArgAggregate.contexts).toEqual([command.context]);
  });

  it("loads the committed state for each later generated Aggregate command", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createGeneratedTwoArgAggregateRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(createGeneratedCreateProject("command-first", "same-id", "First"));
    await context
      .commandBus()
      .post(createGeneratedCreateProject("command-second", "same-id", "Second"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GeneratedTwoArgAggregate.observedStateNames).toEqual(["", "First (generated)"]);
  });

  it("processes concurrent same-ID generated commands FIFO and rejects the rehydrated duplicate", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    GeneratedTwoArgAggregate.rejectWhenStatePresent = true;
    const published: string[] = [];
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedTwoArgAggregateRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            published.push(event.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      Promise.all([
        context
          .commandBus()
          .post(createGeneratedCreateProject("concurrent-first", "duplicate", "First")),
        context
          .commandBus()
          .post(createGeneratedCreateProject("concurrent-second", "duplicate", "Second")),
      ]),
    ).resolves.toEqual([undefined, undefined]);

    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(GeneratedTwoArgAggregate.observedStateNames).toEqual(["", "First (generated)"]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectStateSchema, { ids: ["duplicate"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({
      state: { name: "First (generated)" },
      version: { number: 1 },
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatch(/.+/);
    const storedEvents = await waitForStoredEvents(eventStore, 2);
    const normalEvents = storedEvents.filter((event) => event.context?.rejection === undefined);
    const rejectionEvents = storedEvents.filter((event) => event.context?.rejection !== undefined);
    expect(normalEvents).toHaveLength(1);
    expect(normalEvents[0]?.id?.value).toMatch(/.+/);
    expect(rejectionEvents).toHaveLength(1);
    expect(AnyPacker.typeName(rejectionEvents[0]?.message)).toBe(TaskAlreadyDoneSchema.typeName);
  });

  it("rehydrates archived and deleted lifecycle flags for generated Aggregate handlers", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createGeneratedTwoArgAggregateRepository()),
      setup,
    );
    await context
      .stand()
      .update(
        ProjectStateSchema,
        create(ProjectStateSchema, { id: "lifecycle-id", name: "Stored", archived: true }),
        {
          version: create(VersionSchema, { number: 7 }),
          lifecycle: { archived: true, deleted: true },
        },
      );

    await context
      .commandBus()
      .post(createGeneratedCreateProject("command-lifecycle", "lifecycle-id"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GeneratedTwoArgAggregate.observedStateNames).toEqual(["Stored"]);
    expect(GeneratedTwoArgAggregate.observedLifecycles).toEqual([
      { archived: true, deleted: true },
    ]);
  });

  it("rehydrates the same Aggregate ID independently in each tenant", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset();
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createGeneratedTwoArgAggregateRepository()),
      setup,
    );
    const contains = vi.spyOn(requireTenantDirectory(context.tenantIndex), "contains");
    await context
      .commandBus()
      .post(createGeneratedCreateProject("tenant-a-first", "same", "A", "tenant-a"));
    await context
      .commandBus()
      .post(createGeneratedCreateProject("tenant-b-first", "same", "B", "tenant-b"));
    await context
      .commandBus()
      .post(createGeneratedCreateProject("tenant-a-next", "same", "A2", "tenant-a"));
    await context
      .commandBus()
      .post(createGeneratedCreateProject("tenant-b-next", "same", "B2", "tenant-b"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(contains.mock.calls).toEqual(
      ["tenant-a", "tenant-b", "tenant-a", "tenant-b"].map((id) => [createTenantId(id)]),
    );
    expect(GeneratedTwoArgAggregate.observedStateNames).toEqual([
      "",
      "",
      "A (generated)",
      "B (generated)",
    ]);
  });

  it("keeps lifecycle System event context tenant-scoped", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityCreatedSchema, EntityStateChangedSchema],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context
        .commandBus()
        .post(createAggregateCommand("tenant-lifecycle-a", "same", "A", "tenant-a"));
      await context
        .commandBus()
        .post(createAggregateCommand("tenant-lifecycle-b", "same", "B", "tenant-b"));
      await waitForCondition(() => changes.length === 4);
      expect(
        changes.map((event) =>
          event.context?.origin.case === "pastMessage"
            ? event.context.origin.value.actorContext?.tenantId?.kind.value
            : undefined,
        ),
      ).toEqual(["tenant-a", "tenant-a", "tenant-b", "tenant-b"]);
    } finally {
      await context.close();
    }
  });

  it("dispatches events committed by accepted command work before close resolves", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgAggregate.reset({ pauseAssignee: true });
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedTwoArgAggregateRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            observed.push(event.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );

    const post = context
      .commandBus()
      .post(createGeneratedCreateProject("command-close-event", "task-close-event"));
    await waitForCondition(() => GeneratedTwoArgAggregate.assigneeStarted === 1);

    const close = context.close().then(() => "closed");

    await expect(Promise.race([close, delay(25)])).resolves.toBe("pending");

    GeneratedTwoArgAggregate.releaseAssignee();

    await expect(post).resolves.toBeUndefined();
    await expect(close).resolves.toBe("closed");
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatch(/.+/);
  });

  it("keeps a local-only Aggregate unchanged for external Events while another receiver observes them", async () => {
    const setup = createTestSetup(true);
    const handlers = new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity",
          receiverType: LocalOnlyCountingAggregate,
          stateSchema: ProjectStateSchema,
          handlers: [
            {
              kind: "event-reaction",
              methodName: "reactProjection",
              input: { schema: ProjectCreatedSchema },
              outcomes: { returned: [], thrown: [] },
              parameterCount: 1,
            },
          ],
        },
      ],
    })[0] as EntityHandlersMetadata<LocalOnlyCountingAggregate, typeof ProjectStateSchema>;
    const repository = new Repository({
      entityType: LocalOnlyCountingAggregate,
      schema: ProjectStateSchema,
      handlers,
      events: [ProjectRegisteredSchema],
    });
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("LocalOnlyAggregate")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (received) => {
            observed.push(received.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const external = createProjectCreated("external-aggregate", "local-only-aggregate");
      if (external.context === undefined) throw new Error("Expected Event context.");
      external.context.external = true;
      await context.eventBus().post(external);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["local-only-aggregate"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();

      await context
        .eventBus()
        .post(createProjectCreated("local-aggregate", "local-only-aggregate"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["local-only-aggregate"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "1",
      });
      expect(observed).toEqual(["external-aggregate", "local-aggregate"]);
    } finally {
      await context.close();
    }
  });

  it("keeps local-only Process Manager and Projection instances unchanged for external Events", async () => {
    const setup = createTestSetup(true);
    const processHandlers = EntityHandlers.define(
      LocalOnlyProcessManager,
      ProjectQueueStateSchema,
      (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
    );
    const projectionHandlers = EntityHandlers.define(
      LocalOnlyProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
    );
    const route = EventRouting.create<string>().route(ProjectCreatedSchema, (value) => [value.id]);
    const processRepository = new Repository({
      entityType: LocalOnlyProcessManager,
      schema: ProjectQueueStateSchema,
      handlers: processHandlers,
      eventRouting: route,
    });
    const projectionRepository = new Repository({
      entityType: LocalOnlyProjection,
      schema: ProjectOverviewStateSchema,
      handlers: projectionHandlers,
      eventRouting: route,
    });
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("LocalOnlyEntities")
        .add(processRepository)
        .add(projectionRepository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (received) => {
            observed.push(received.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const external = createProjectCreated("external-entities", "local-only-entities");
      if (external.context === undefined) throw new Error("Expected Event context.");
      external.context.external = true;
      await context.eventBus().post(external);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["local-only-entities"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["local-only-entities"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();

      await context.eventBus().post(createProjectCreated("local-entities", "local-only-entities"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["local-only-entities"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        queue: "Task",
      });
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["local-only-entities"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task",
      });
      expect(observed).toEqual(["external-entities", "local-entities"]);
    } finally {
      await context.close();
    }
  });

  it("runs generated aggregate event reactors and wraps returned domain events after commit", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: (event) => {
            observed.push(event.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
    const storage = new CurrentRecordTestStorage({
      context: {
        name: "Tasks",
        multitenant: true,
        tenantId: createTenantId("tenant-b"),
      },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore(
      { name: "Tasks", multitenant: true, tenantId: createTenantId("tenant-b") },
      factory,
    );

    await context.eventBus().post(
      createProjectCreated("event-reactor-source", "task-reactor", {
        pastMessageTenantId: "tenant-b",
        actorId: "reactor-reader",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([2]);
    expect(ProjectRegistrationReactorAggregate.actorIds).toEqual(["reactor-reader"]);
    if (ProjectRegistrationReactorAggregate.lastEntity === undefined)
      throw new Error("Expected reactor Aggregate instance.");
    expect(
      entityHistoryAccess.currentActor(ProjectRegistrationReactorAggregate.lastEntity),
    ).toBeUndefined();
    expect(ProjectRegistrationReactorAggregate.contexts[0]?.origin).toEqual(
      projectionEventOrigin({ pastMessageTenantId: "tenant-b", actorId: "reactor-reader" }),
    );
    const stored = await eventStore.read();
    const { source, child } = storedSourceAndFreshChild(stored, "event-reactor-source");

    expect(child.context?.origin).toMatchObject({ case: "pastMessage" });
    expect(source).toMatchObject({
      id: { value: "event-reactor-source" },
      context: {
        version: { number: 1 },
        origin: {
          case: "pastMessage",
        },
      },
    });
    expect(source.context?.timestamp).toBeDefined();
    expect(readReadableProducerId(source)).toBe("task-reactor");
    expect(source.context?.origin).toEqual({
      case: "pastMessage",
      value: create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "past-command" })),
          typeName: CreateProjectSchema.typeName,
        }),
        actorContext: create(ActorContextSchema, {
          tenantId: createTenantId("tenant-b"),
          actor: create(UserIdSchema, { value: "reactor-reader" }),
        }),
      }),
    });
    await expect(storage.readCurrent("task-reactor")).resolves.toMatchObject({
      entityId: "task-reactor",
      version: 1n,
      state: { id: "task-reactor", name: "Task (reacted)", archived: false },
    });
    await waitForCondition(() => observed.length === 1);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatch(/.+/);
  });

  it("accepts an Event-only Aggregate Inbox row before its reactor finishes", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    ProjectRegistrationReactorAggregate.handlerGate = {
      entered: () => {
        entered.resolve(undefined);
      },
      release: release.promise,
    };
    const repository = createGeneratedReactorRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("AggregateEventInbox").add(repository),
      setup,
    );
    const signalId = "aggregate-event-inbox";
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    try {
      await expect(
        context.eventBus().post(createProjectCreated(signalId, "reactor-target")),
      ).resolves.toBeUndefined();
      await entered.promise;
      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([]);
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
      ).resolves.toContainEqual(
        expect.objectContaining({
          signalId,
          label: "REACT_UPON_EVENT",
          inboxId: {
            targetId: Identifiers.pack("string", "reactor-target"),
            targetTypeName: ProjectStateSchema.typeName,
          },
        }),
      );
      release.resolve(undefined);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([2]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["reactor-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task (reacted)",
      });
    } finally {
      release.resolve(undefined);
      ProjectRegistrationReactorAggregate.handlerGate = undefined;
      await context.close();
    }
  });

  it("delivers an Aggregate Event to its stored Inbox target without rerouting", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const repository = createGeneratedReactorRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("StoredAggregateEvent").add(repository),
      setup,
    );
    const delivery = new Delivery({
      context: { name: "StoredAggregateEvent", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("stored-aggregate-event", "stored-aggregate-target"),
      new Date("2026-08-11T04:57:00.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );
    const route = vi.spyOn(repository, "routeEvent").mockRejectedValue(new Error("rerouted"));
    try {
      await expect(requireEntityInboxTarget(repository).deliver(row)).resolves.toBeUndefined();
      expect(route).not.toHaveBeenCalled();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["stored-aggregate-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "Task (reacted)" });
    } finally {
      route.mockRestore();
      await context.close();
      await delivery.close();
    }
  });

  it("rejects a foreign tenant before Aggregate Event Inbox execution", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const repository = createGeneratedReactorRepository();
    const context = await buildContext(
      BoundedContext.multiTenant("TenantAggregateEvent").add(repository),
      setup,
    );
    const tenantId = createTenantId("tenant-a");
    const foreignTenantId = createTenantId("tenant-b");
    await requireTenantDirectory(context.tenantIndex).keep(tenantId);
    await requireTenantDirectory(context.tenantIndex).keep(foreignTenantId);
    const delivery = new Delivery({
      context: { name: "TenantAggregateEvent", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("tenant-aggregate-event", "tenant-aggregate-target", {
        pastMessageTenantId: "tenant-a",
      }),
      new Date("2026-08-11T04:58:00.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );
    const target = requireEntityInboxTarget(repository);
    try {
      await expect(target.deliver(row, foreignTenantId)).rejects.toThrow(
        "Entity Inbox delivery stored event tenant does not match.",
      );
      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([]);
      await expect(target.deliver(row, tenantId)).resolves.toBeUndefined();
      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([2]);
    } finally {
      await context.close();
      await delivery.close();
    }
  });

  it("keeps a failed Aggregate Event Inbox reaction eligible for retry", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("reactor unavailable");
    ProjectRegistrationReactorAggregate.reset(failure);
    const repository = createGeneratedReactorRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("FailedAggregateEvent").add(repository),
      setup,
    );
    const delivery = new Delivery({
      context: { name: "FailedAggregateEvent", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("failed-aggregate-event", "failed-aggregate-target"),
      new Date("2026-08-11T04:59:00.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );
    const target = requireEntityInboxTarget(repository);
    try {
      await expect(target.deliver(row)).rejects.toBe(failure);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["failed-aggregate-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(delivery.inbox.readMessage(row.id)).resolves.toMatchObject({
        status: "TO_DELIVER",
      });
      ProjectRegistrationReactorAggregate.failure = undefined;
      await expect(target.deliver(row)).resolves.toBeUndefined();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["failed-aggregate-target"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ version: { number: 1 } });
    } finally {
      ProjectRegistrationReactorAggregate.reset();
      await context.close();
      await delivery.close();
    }
  });

  it("commits a state-only Aggregate reaction without a synthetic journal Event", async () => {
    const setup = createTestSetup(true);
    const factory = new FailingSourceDiagnosticStorageFactory();
    await configureStorage(setup, factory);
    const repository = createCountingReactorRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const source = createProjectCreated("event-count-retry", "task-count-retry");
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxEvent(
      delivery,
      source,
      new Date("2026-08-11T05:00:00.000Z"),
      1n,
      {
        targetTypeName: ProjectStateSchema.typeName,
      },
    );
    const target = requireEntityInboxTarget(repository);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
      eventHistory: true,
    });
    try {
      await expect(target.deliver(row)).resolves.toBeUndefined();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["task-count-retry"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "1" });
      await expect(storage.readCurrent("task-count-retry")).resolves.toMatchObject({
        version: 1n,
        state: { id: "task-count-retry", name: "1" },
      });
      expect(await storage.readEvents("task-count-retry")).toEqual([]);
      await expect(target.deliver(row)).resolves.toBeUndefined();
      await expect(storage.readCurrent("task-count-retry")).resolves.toMatchObject({
        version: 2n,
        state: { id: "task-count-retry", name: "2" },
      });
    } finally {
      await context.close();
      await delivery.close();
    }
  });

  it("uses one committed version for every event and state from an aggregate event reaction", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createGeneratedReactorRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    try {
      await context.eventBus().post(
        createProjectCreated("event-reactor-multi", "task-reactor-multi", {
          name: "two events",
        }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      const stored = await eventStore.read();
      expect(
        stored.filter(
          (event) =>
            event.context?.version?.number === 0 &&
            AnyPacker.tryUnpack(event.message as never, ProjectRegisteredSchema) !== undefined,
        ),
      ).toHaveLength(2);
      await expect(storage.readCurrent("task-reactor-multi")).resolves.toMatchObject({
        entityId: "task-reactor-multi",
        version: 1n,
      });
    } finally {
      await context.close();
    }
  });

  it("emits a System reactor-dispatch diagnostic after aggregate reactor admission", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const diagnostics: SpineEvent[] = [];
    const event = createProjectCreated("aggregate-reactor-diagnostic", "aggregate-reactor-id");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(event);
      await waitForCondition(() => diagnostics.length === 1);

      const diagnostic = AnyPacker.tryUnpack(
        diagnostics[0]?.message,
        EventDispatchedToReactorSchema,
      );
      expect(diagnostic).toMatchObject({
        receiver: { typeName: ProjectStateSchema.typeName },
        payload: event,
        entityType: {
          impl: { case: "javaClassName", value: "ProjectRegistrationReactorAggregate" },
        },
        whenDispatched: diagnostics[0]?.context?.timestamp,
      });
      expect(diagnostics[0]?.context?.origin).toMatchObject({
        case: "pastMessage",
        value: { message: { typeName: ProjectCreatedSchema.typeName } },
      });
      expect(context.eventBus().acceptedEventTypes()).not.toContain(
        EventDispatchedToReactorSchema.typeName,
      );
    } finally {
      await context.close();
    }
  });

  it("retains one reactor diagnostic when an admitted reactor fails", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("admitted reactor failed");
    const diagnostics: SpineEvent[] = [];
    const event = createProjectCreated("aggregate-reactor-failure", "aggregate-reactor-failure", {
      actorId: "failed-reactor-reader",
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      ProjectRegistrationReactorAggregate.reset(failure);
      await expect(context.eventBus().post(event)).resolves.toBeUndefined();
      await context.close();

      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([2]);
      expect(ProjectRegistrationReactorAggregate.actorIds).toEqual(["failed-reactor-reader"]);
      if (ProjectRegistrationReactorAggregate.lastEntity === undefined)
        throw new Error("Expected failed reactor Aggregate instance.");
      expect(
        entityHistoryAccess.currentActor(ProjectRegistrationReactorAggregate.lastEntity),
      ).toBeUndefined();
      expect(diagnostics).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(diagnostics[0]?.message as never, EventDispatchedToReactorSchema),
      ).toMatchObject({ payload: event });
    } finally {
      ProjectRegistrationReactorAggregate.reset();
      await context.close();
    }
  });

  it("releases an Event actor when Aggregate transaction setup fails", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    ProjectRegistrationReactorAggregate.failStart = true;
    const repository = createGeneratedReactorRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("FailedReactorSetup").add(repository),
      setup,
    );
    const delivery = new Delivery({
      context: { name: "FailedReactorSetup", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("failed-setup-event", "failed-setup-aggregate", {
        actorId: "setup-reader",
      }),
      new Date("2026-08-11T05:01:00.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );
    try {
      await expect(requireEntityInboxTarget(repository).deliver(row)).rejects.toThrow(
        "reactor transaction setup failed",
      );
      expect(ProjectRegistrationReactorAggregate.startActorId).toBe("setup-reader");
      const entity = ProjectRegistrationReactorAggregate.lastEntity;
      if (entity === undefined) throw new Error("Expected failed setup Aggregate.");
      expect(entityHistoryAccess.currentActor(entity)).toBeUndefined();
    } finally {
      ProjectRegistrationReactorAggregate.reset();
      await context.close();
      await delivery.close();
    }
  });

  it("does not emit reactor diagnostics for an event without a matching route", async () => {
    const setup = createTestSetup(true);
    ProjectRegistrationReactorAggregate.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await expect(
        context.eventBus().post(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "aggregate-reactor-unmatched" }),
            context: create(EventContextSchema, { timestamp: Time.currentTime() }),
            message: AnyPacker.pack(
              ProjectPriorityChangedSchema,
              create(ProjectPriorityChangedSchema, { id: 7 }),
            ),
          }),
        ),
      ).resolves.toBeUndefined();
      await context.close();

      expect(diagnostics).toEqual([]);
      expect(ProjectRegistrationReactorAggregate.argumentCounts).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("drains produced reactor events and later external posts on close", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const observed: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: (event) => {
            observed.push(event.id?.value ?? "missing");
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-follow-up-source", "task-follow-up"));
    await context
      .eventBus()
      .post(createProjectRegistered("event-later-external", "task-follow-up", 2));
    await context.close();

    expect(observed).toHaveLength(2);
    expect(observed[0]).toMatch(/.+/);
    expect(observed).toContain("event-later-external");
    expect(observed.filter((id) => id !== "event-later-external")).toHaveLength(1);
  });

  it("runs generated command reactions and wraps returned domain commands after event intake", async () => {
    const setup = createTestSetup(true);
    GeneratedCommandingProcessManager.reset();
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedCommandingRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-command-source", "task-command"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GeneratedCommandingProcessManager.argumentCounts).toEqual([2]);
    expect(commands).toHaveLength(1);
    const [command] = commands;

    expect(command).toBeDefined();
    expect(command?.id?.uuid).toMatch(/.+/);
    if (command?.message === undefined) {
      throw new Error("Expected a produced command message.");
    }
    expect(AnyPacker.tryUnpack(command.message, CreateFollowUpProjectSchema)).toEqual(
      create(CreateFollowUpProjectSchema, {
        id: "task-command",
        name: "Task command",
      }),
    );
  });

  it("hands off a Process Manager Event reaction Command before its Inbox callback settles", async () => {
    const setup = createTestSetup(true);
    GeneratedCommandingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createGeneratedCommandingRepository();
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Event reaction handoff")
        .add(repository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const delivery = new Delivery({
        context: { name: "Event reaction handoff", multitenant: false },
        storageFactory: new InMemoryStorageFactory(),
      });
      const received = await storeEntityInboxEvent(
        delivery,
        createProjectCreated("event-reaction-handoff", "event-target"),
        new Date("2026-09-25T09:00:00.000Z"),
        1n,
      );

      await requireEntityInboxTarget(repository).deliver(received);

      expect(commands).toHaveLength(1);
      expect(GeneratedCommandingProcessManager.argumentCounts).toEqual([2]);
    } finally {
      await context.close();
    }
  });

  it("monitors a generated invalid Command without publishing it", async () => {
    const setup = createTestSetup(true);
    GeneratedCommandingProcessManager.reset();
    const failures: unknown[] = [];
    const commands: SpineCommand[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.markDelivered();
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedCommandingRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await expect(
        context.eventBus().post(
          createProjectCreated("invalid-command-output", "invalid-command-output", {
            name: "Invalid produced Command",
          }),
        ),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(GeneratedCommandingProcessManager.commandProjectionStarted).toBe(1);
      expect(failures).toHaveLength(1);
      expect(commands).toEqual([]);
    } finally {
      monitor.mockRestore();
      await context.close();
    }
  });

  it("wraps commands from generated command reactions with the source event origin", async () => {
    const setup = createTestSetup(true);
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createGeneratedCommandingRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const sourceEvent = createProjectCreated("event-command-origin", "task-command-origin", {
      pastMessageTenantId: "tenant-command",
    });
    const sourceActorContext = create(ActorContextSchema, {
      tenantId: createTenantId("tenant-command"),
    });
    const sourceGrandOrigin = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "past-command" })),
        typeName: CreateProjectSchema.typeName,
      }),
      actorContext: sourceActorContext,
    });

    await context.eventBus().post(sourceEvent);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(commands[0]?.context?.actorContext).toEqual(sourceActorContext);
    expect(commands[0]?.context?.origin).toEqual(
      create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(
            EventIdSchema,
            create(EventIdSchema, { value: "event-command-origin" }),
          ),
          typeName: ProjectCreatedSchema.typeName,
        }),
        actorContext: sourceActorContext,
        grandOrigin: sourceGrandOrigin,
      }),
    );
  });

  it("keeps command bus open until event-side command reactions drain during close", async () => {
    const setup = createTestSetup(true);
    GeneratedCommandingProcessManager.reset({ pauseCommandProjection: true });
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedCommandingRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    const post = context
      .eventBus()
      .post(createProjectCreated("event-command-close", "task-command-close"));
    await waitForCondition(() => GeneratedCommandingProcessManager.commandProjectionStarted === 1);

    const close = context.close().then(() => "closed");

    await expect(Promise.race([close, delay(25)])).resolves.toBe("pending");

    GeneratedCommandingProcessManager.releaseCommandProjection();

    await expect(post).resolves.toBeUndefined();
    await expect(close).resolves.toBe("closed");
    expect(commands).toHaveLength(1);
    expect(commands[0]?.id?.uuid).toMatch(/.+/);
  });

  it("assigns one producer version to all events from an aggregate dispatch", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createMultiManagedRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await context
      .commandBus()
      .post(createAggregateCommand("command-managed-multi", "task-managed-multi", "Multi"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const storedEvents = await eventStore.read();
    expect(storedEvents).toHaveLength(2);
    expect(storedEvents.map((event) => event.context?.version?.number).sort()).toEqual([0, 0]);
    expect(storedEvents.map((event) => event.id?.value)).toEqual([
      expect.stringMatching(/.+/),
      expect.stringMatching(/.+/),
    ]);
    expect(storedEvents[0]?.id?.value).not.toBe(storedEvents[1]?.id?.value);
    await expect(storage.readCurrent("task-managed-multi")).resolves.toMatchObject({
      entityId: "task-managed-multi",
      version: 1n,
      state: { id: "task-managed-multi", name: "Multi two (assigned)", archived: false },
    });
  });

  it("copies the full pre-dispatch Aggregate Version to produced Events", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const version = create(VersionSchema, {
      number: 3,
      timestamp: create(TimestampSchema, { seconds: 41n, nanos: 7 }),
    });
    const state = create(ProjectStateSchema, { id: "producer-version", name: "Before" });
    await storage.writeCurrent({
      entityId: "producer-version",
      state,
      version,
      lifecycle: { archived: false, deleted: false },
    });
    await context.stand().update(ProjectStateSchema, state, { version });

    await context.commandBus().post(createAggregateCommand("producer-command", "producer-version"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const [event] = await new EventStore({ name: "Tasks", multitenant: false }, factory).read();
    expect(event?.context?.version).toEqual(version);
  });

  it("monitors managed aggregate handlers that return no domain event", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createEmptyManagedRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expectMonitoredReception(
      setup,
      () => context.commandBus().post(createAggregateCommand("command-empty", "task-empty")),
      /must return at least one event/,
    );
    await expect(eventStore.read()).resolves.toEqual([]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectStateSchema, { ids: ["task-empty"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("monitors empty Process Manager assignment before state and event commit", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    RoutingProcessManager.emptyAssignment = true;
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: () => Promise.resolve(),
        }),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
    });
    try {
      await expectMonitoredReception(
        setup,
        () => context.commandBus().post(createAggregateCommand("empty-pm-assignment", "empty-pm")),
        /must return a signal/,
      );
      expect(RoutingProcessManager.commandCalls).toBe(1);
      await expect(storage.readCurrent("empty-pm")).resolves.toBeUndefined();
      await expect(storage.readStates("empty-pm")).resolves.toEqual([]);
      await expect(storage.readEvents("empty-pm")).resolves.toEqual([]);
      await expect(
        new EventStore({ name: "Tasks", multitenant: false }, factory).read(),
      ).resolves.toEqual([]);
    } finally {
      RoutingProcessManager.reset();
      await context.close();
    }
  });

  it("monitors concrete Projection subscriber returns before committing state", async () => {
    const setup = createTestSetup(true);
    for (const result of [null, [], [undefined]]) {
      ManagedTaskProjection.reset();
      ManagedTaskProjection.result = result;
      const factory = new InMemoryStorageFactory();
      await configureStorage(setup, factory);
      const context = await buildContext(
        BoundedContext.singleTenant("Tasks").add(createManagedProjection()),
        setup,
      );
      const storage = new CurrentRecordTestStorage({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
        stateSchema: ProjectOverviewStateSchema,
      });
      try {
        await expectMonitoredReception(
          setup,
          () =>
            context.eventBus().post(createProjectCreated("subscriber-value", "subscriber-target")),
          /must not return signals/,
        );
        expect(ManagedTaskProjection.subscriberCalls).toBe(1);
        await expect(storage.readCurrent("subscriber-target")).resolves.toBeUndefined();
        await expect(storage.readStates("subscriber-target")).resolves.toEqual([]);
      } finally {
        await context.close();
      }
    }
    ManagedTaskProjection.reset();
  });

  it("monitors framework event envelopes returned by managed aggregate handlers", async () => {
    const setup = createTestSetup(true);
    EnvelopeManagedAggregate.payloadMode = "declared";
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createEnvelopeManagedRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expectMonitoredReception(
      setup,
      () => context.commandBus().post(createAggregateCommand("command-envelope", "task-envelope")),
      /undeclared message/,
    );
    await expect(eventStore.read()).resolves.toEqual([]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectStateSchema, { ids: ["task-envelope"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("monitors an undeclared Event payload inside an Aggregate handler envelope", async () => {
    const setup = createTestSetup(true);
    EnvelopeManagedAggregate.payloadMode = "undeclared";
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createEnvelopeManagedRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    try {
      await expectMonitoredReception(
        setup,
        () =>
          context
            .commandBus()
            .post(createAggregateCommand("command-wrong-envelope", "task-wrong-envelope")),
        /undeclared message/,
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["task-wrong-envelope"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(eventStore.read()).resolves.toEqual([]);
    } finally {
      EnvelopeManagedAggregate.payloadMode = "declared";
      await context.close();
    }
  });

  it("monitors a malformed packed Event payload before Aggregate commit", async () => {
    const setup = createTestSetup(true);
    EnvelopeManagedAggregate.payloadMode = "malformed";
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createEnvelopeManagedRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    try {
      await expectMonitoredReception(
        setup,
        () =>
          context
            .commandBus()
            .post(createAggregateCommand("command-bad-envelope", "task-bad-envelope")),
        /./,
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["task-bad-envelope"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(eventStore.read()).resolves.toEqual([]);
    } finally {
      EnvelopeManagedAggregate.payloadMode = "declared";
      await context.close();
    }
  });

  it("keeps an already registered repository executable after a failed second registration", async () => {
    const setup = createTestSetup(true);
    ExecutingProjectAggregate.reset();
    const repository = createExecutingRepository();
    const firstContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(repository),
      setup,
    );

    await expect(
      buildContext(BoundedContext.singleTenant("OtherTasks").add(repository), setup),
    ).rejects.toThrow("already registered with Bounded Context");

    await firstContext
      .commandBus()
      .post(createAggregateCommand("command-after-registration-failure", "task-after-failure"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ExecutingProjectAggregate.assigneeCalls).toBe(1);
    expect(ExecutingProjectAggregate.directUpdateCalls).toBe(1);
  });

  it("uses one committed version for every event and state from an aggregate command dispatch", async () => {
    const setup = createTestSetup(true);
    ExecutingProjectAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });

    await context.commandBus().post(createAggregateCommand("command-multi", "task-multi", "Multi"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    const events = await eventStore.read();
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.context?.version?.number)).toEqual([0, 0]);
    for (const event of events) expect(event.id?.value).toMatch(UUID_PATTERN);
    await expect(storage.readCurrent("task-multi")).resolves.toMatchObject({
      entityId: "task-multi",
      version: 1n,
      state: { id: "task-multi", name: "Multi two (applied)", archived: true },
    });
  });

  it("awaits async aggregate command assignees before storing produced events", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createAsyncAssigneeRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });

    const completion = context
      .commandBus()
      .post(createAggregateCommand("command-async", "task-async", "Async"));

    await vi.waitFor(() => {
      expect(AsyncAssigneeAggregate.resolveCommand).toBeTypeOf("function");
    });
    await expect(storage.readCurrent("task-async")).resolves.toBeUndefined();

    AsyncAssigneeAggregate.resolveCommand?.("Async");
    await completion;
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(storage.readCurrent("task-async")).resolves.toMatchObject({
      entityId: "task-async",
      version: 1n,
      state: { name: "Async (applied)" },
    });
  });

  it("rolls back a rejected async aggregate assignment without publishing output", async () => {
    const setup = createTestSetup(true);
    RejectedAsyncAssigneeAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createRejectedAsyncAssigneeRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const failure = new Error("async assignment failed");
    const completion = context
      .commandBus()
      .post(createAggregateCommand("command-async-rejected", "task-async-rejected", "Async"));

    await vi.waitFor(() => {
      expect(RejectedAsyncAssigneeAggregate.rejectCommand).toBeTypeOf("function");
    });
    await expect(storage.readCurrent("task-async-rejected")).resolves.toBeUndefined();

    RejectedAsyncAssigneeAggregate.rejectCommand?.(failure);
    await expect(completion).resolves.toBeUndefined();
    await expect(storage.readCurrent("task-async-rejected")).resolves.toBeUndefined();
    await expect(eventStore.read()).resolves.toEqual([]);
  });

  it("serializes same-aggregate commands until each async assignment settles", async () => {
    const setup = createTestSetup(true);
    SerialAsyncAssigneeAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createSerialAsyncAssigneeRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const first = context
      .commandBus()
      .post(createAggregateCommand("command-first", "task-serial", "First"));

    await vi.waitFor(() => {
      expect(SerialAsyncAssigneeAggregate.started).toEqual(["First"]);
    });
    const second = context
      .commandBus()
      .post(createAggregateCommand("command-second", "task-serial", "Second"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(SerialAsyncAssigneeAggregate.started).toEqual(["First"]);

    SerialAsyncAssigneeAggregate.releaseNext();
    await vi.waitFor(() => {
      expect(SerialAsyncAssigneeAggregate.started).toEqual(["First", "Second"]);
    });
    SerialAsyncAssigneeAggregate.releaseNext();
    await Promise.all([first, second]);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const events = await eventStore.read();
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.context?.version?.number).sort()).toEqual([0, 1]);
    for (const event of events) expect(event.id?.value).toMatch(UUID_PATTERN);
  });

  it("resolves aggregate command execution after commit when stored-event dispatch later throws", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const dispatchAttempted = createSignal();
    const dispatchFailure = new Error("dispatch failed after commit");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: () => {
            dispatchAttempted.resolve();
            return Promise.reject(dispatchFailure);
          },
        }),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-dispatch-failure", "task-dispatch")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const events = await eventStore.read();
    expect(events).toHaveLength(1);
    expect(events[0]?.id?.value).toMatch(UUID_PATTERN);
    await expect(storage.readCurrent("task-dispatch")).resolves.toMatchObject({
      entityId: "task-dispatch",
      version: 1n,
    });
    await withTimeout(
      dispatchAttempted.promise,
      "process-manager command produced-event dispatch attempt",
    );

    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("allows a causally nested command while the outer stored-event follow-up remains pending", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const nestedGate = createSignal();
    const nestedPosted = createSignal();
    const nestedFinished = createSignal();
    const contextRef: { current?: BoundedContext } = {};

    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: async (event) => {
            const name =
              event.message === undefined
                ? undefined
                : AnyPacker.tryUnpack(event.message, ProjectCreatedSchema)?.name;
            if (name === "Outer") {
              nestedPosted.resolve();
              const currentContext = contextRef.current;

              if (currentContext === undefined) {
                throw new Error("Bounded context is not ready.");
              }

              await currentContext
                .commandBus()
                .post(createAggregateCommand("command-inner", "task-inner", "Inner"));
              nestedFinished.resolve();
              return;
            }

            if (name === "Inner") {
              await nestedGate.promise;
            }
          },
        }),
      setup,
    );
    contextRef.current = context;

    let outerResolved = false;
    const outerCompletion = context
      .commandBus()
      .post(createAggregateCommand("command-outer", "task-outer", "Outer"))
      .then(() => {
        outerResolved = true;
      });

    await nestedPosted.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outerResolved).toBe(true);

    nestedGate.resolve();
    await outerCompletion;
    await nestedFinished.promise;
  });

  it("executes managed aggregate commands when only event reaction metadata is registered", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createReactionMetadataRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-reaction-metadata", "task-reaction-metadata")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await expect(eventStore.read()).resolves.toMatchObject([
      {
        context: { version: { number: 0 } },
      },
    ]);
    expect((await eventStore.read())[0]?.id?.value).toMatch(UUID_PATTERN);
  });

  it("monitors a returned framework envelope without a typed Event payload", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const failures: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.markDelivered();
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createMalformedEventRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("command-malformed", "task-malformed")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(Error);
      await expect(eventStore.read()).resolves.toEqual([]);
    } finally {
      monitor.mockRestore();
      await context.close();
    }
  });

  it("rejects invalid aggregate command payloads before durable aggregate work", async () => {
    const setup = createTestSetup(true);
    ValidatingProjectAggregate.reset();
    const factory = new ObservingStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createValidatingRepository()),
      setup,
    );
    await expect(
      context.commandBus().post(createValidatedCommand("command-invalid", "task-invalid", "")),
    ).rejects.toThrow(/validation/i);

    expect(ValidatingProjectAggregate.assigneeCalls).toBe(0);
  });

  it("monitors an invalid produced Event without persisting the Aggregate", async () => {
    const setup = createTestSetup(true);
    ValidatingProjectAggregate.reset();
    const failures: unknown[] = [];
    const counts: number[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.markDelivered();
      });
    const completed = vi
      .spyOn(DeliveryMonitor.prototype, "onDeliveryCompleted")
      .mockImplementation((statistics) => {
        counts.push(statistics.failed);
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createValidatingRepository()),
      setup,
    );

    try {
      await expect(
        context
          .commandBus()
          .post(
            createValidatedCommand(
              "invalid-produced-event",
              "invalid-output",
              "Invalid produced Event",
            ),
          ),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(ValidatingProjectAggregate.assigneeCalls).toBe(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(Error);
      expect((failures[0] as Error).message).toContain("returned undeclared message");
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(counts).toContain(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectSubmissionStateSchema, { ids: ["invalid-output"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      monitor.mockRestore();
      completed.mockRestore();
      await context.close();
    }
  });

  it("monitors state-transition validation failures before storing aggregate output", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const failures: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.markDelivered();
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createTransitionViolatingRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });

    try {
      await expect(
        context
          .commandBus()
          .post(createAggregateCommand("command-transition-invalid", "task-transition-invalid")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        name: "TransitionValidationError",
      });
      await expect(eventStore.read()).resolves.toEqual([]);
      await expect(storage.readCurrent("task-transition-invalid")).resolves.toBeUndefined();
    } finally {
      monitor.mockRestore();
      await context.close();
    }
  });

  it("monitors a post-handler invalid state once and continues the same shard", async () => {
    const setup = createTestSetup(true);
    TransitionViolatingAggregate.calls = 0;
    TransitionViolatingAggregate.rejectOnce = false;
    const failures: unknown[] = [];
    const counts: number[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.markDelivered();
      });
    const completed = vi
      .spyOn(DeliveryMonitor.prototype, "onDeliveryCompleted")
      .mockImplementation((statistics) => {
        counts.push(statistics.failed);
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createTransitionViolatingRepository()),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("invalid-state-first", "same-shard")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["same-shard"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(
        context
          .commandBus()
          .post(createAggregateCommand("valid-state-next", "same-shard", "Valid follow-up")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["same-shard"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Valid follow-up",
      });
      expect(failures).toHaveLength(1);
      expect(TransitionViolatingAggregate.calls).toBe(2);
      expect(counts).toContain(1);
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
      ).resolves.toContainEqual(expect.objectContaining({ signalId: "invalid-state-first" }));
    } finally {
      monitor.mockRestore();
      completed.mockRestore();
      await context.close();
    }
  });

  it("lets the reception monitor repeat a post-handler transition rejection", async () => {
    const setup = createTestSetup(true);
    TransitionViolatingAggregate.calls = 0;
    TransitionViolatingAggregate.rejectOnce = true;
    const failures: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        failures.push(reception.error);
        return reception.repeatDispatching();
      });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createTransitionViolatingRepository()),
      setup,
    );

    try {
      await expect(
        context
          .commandBus()
          .post(createAggregateCommand("repeat-invalid-state", "repeat-id", "Repeat")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(failures).toHaveLength(1);
      expect(TransitionViolatingAggregate.calls).toBe(2);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["repeat-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Repeat",
      });
    } finally {
      monitor.mockRestore();
      TransitionViolatingAggregate.rejectOnce = false;
      await context.close();
    }
  });

  it("clears rejected transition markers when a fresh transaction succeeds", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createRecoveringTransitionRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-transition-recovers", "task-recovers")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(storage.readCurrent("task-recovers")).resolves.toMatchObject({
      entityId: "task-recovers",
      version: 1n,
      state: { id: "task-recovers", name: "Task recovered" },
    });
  });

  it("keeps stored aggregate history tenant-scoped for multitenant command execution", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
    const tenantAStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: true, tenantId: createTenantId("tenant-a") },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    const tenantBStorage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: true, tenantId: createTenantId("tenant-b") },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });

    await context
      .commandBus()
      .post(createAggregateCommand("command-tenant-a", "shared-task", "TenantA", "tenant-a"));
    await context
      .commandBus()
      .post(createAggregateCommand("command-tenant-b", "shared-task", "TenantB", "tenant-b"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(tenantAStorage.readCurrent("shared-task")).resolves.toMatchObject({
      entityId: "shared-task",
      version: 1n,
      state: { name: "TenantA (applied)" },
    });
    await expect(tenantBStorage.readCurrent("shared-task")).resolves.toMatchObject({
      entityId: "shared-task",
      version: 1n,
      state: { name: "TenantB (applied)" },
    });
  });

  it("rejects multitenant aggregate command execution without tenant context", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingRepository()),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-missing-tenant", "task-missing-tenant")),
    ).rejects.toThrow(/tenantId/);
  });

  it("rehydrates repository-executed aggregates with Spine Versions", async () => {
    const setup = createTestSetup(true);
    SpineVersionAggregate.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createSpineVersionRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(createAggregateCommand("command-bigint-1", "task-bigint", "One"));
    await context
      .commandBus()
      .post(createAggregateCommand("command-bigint-2", "task-bigint", "Two"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(SpineVersionAggregate.observedVersions).toMatchObject([{ number: 0 }, { number: 1 }]);
  });

  it("rejects produced aggregate versions outside the protobuf int32 range", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectStateSchema,
    });
    await storage.writeCurrent({
      entityId: "task-overflow",
      state: create(ProjectStateSchema, {
        id: "task-overflow",
        name: "Overflow",
        archived: false,
      }),
      version: 2_147_483_647n,
      lifecycle: { archived: false, deleted: false },
    });
    const repository = createExecutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const row = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand("command-overflow", "task-overflow"),
      new Date("2026-08-11T05:02:00.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );
    try {
      await expect(requireEntityInboxTarget(repository).deliver(row)).rejects.toThrow();
      await expect(eventStore.read()).resolves.toEqual([]);
    } finally {
      await context.close();
      await delivery.close();
    }
  });

  it("stores produced aggregate events with a readable producer ID", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await context
      .commandBus()
      .post(createAggregateCommand("command-producer-id", "task-producer-id"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const [stored] = await eventStore.read();
    expect(readReadableProducerId(stored)).toBe("task-producer-id");
  });

  it("packs a message aggregate ID into its produced event producer ID", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProjectIdProducingRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const taskId = create(TaskIdSchema, { value: "message-produced-task" });

    await context.commandBus().post(createCreateProject("command-message-producer", taskId.value));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const [stored] = await eventStore.read();
    expect(AnyPacker.tryUnpack(stored?.context?.producerId as never, TaskIdSchema)).toEqual(taskId);
  });

  it("hands off a committed Aggregate Event before its Inbox callback settles", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingRepository();
    const events: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Aggregate Event handoff")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            events.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const delivery = new Delivery({
        context: { name: "Aggregate Event handoff", multitenant: false },
        storageFactory: new InMemoryStorageFactory(),
      });
      const received = await storeEntityInboxCommand(
        delivery,
        createAggregateCommand("aggregate-event-handoff", "aggregate-target"),
        new Date("2026-09-25T09:00:00.000Z"),
        1n,
        {
          targetId: Identifiers.pack("string", "aggregate-target"),
          targetTypeName: ProjectStateSchema.typeName,
        },
      );

      await requireEntityInboxTarget(repository).deliver(received);

      expect(events).toHaveLength(1);
      expect(AnyPacker.typeName(events[0]?.message)).toBe(ProjectCreatedSchema.typeName);
    } finally {
      await context.close();
    }
  });

  it("hands off a declared rejection Event before the Aggregate Inbox callback settles", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createManagedRepository();
    const events: SpineEvent[] = [];
    ManagedProjectAggregate.reset(
      TaskAlreadyDone.create({ id: create(GeneratedTaskIdSchema, { value: "rejected-target" }) }),
    );
    const context = await buildContext(
      BoundedContext.singleTenant("Aggregate rejection handoff")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [TaskAlreadyDoneSchema],
          dispatch: (event) => {
            events.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const delivery = new Delivery({
        context: { name: "Aggregate rejection handoff", multitenant: false },
        storageFactory: new InMemoryStorageFactory(),
      });
      const received = await storeEntityInboxCommand(
        delivery,
        createAggregateCommand("aggregate-rejected-handoff", "rejected-target"),
        new Date("2026-09-25T09:00:00.000Z"),
        1n,
        {
          targetId: Identifiers.pack("string", "rejected-target"),
          targetTypeName: ProjectStateSchema.typeName,
        },
      );

      await requireEntityInboxTarget(repository).deliver(received);

      expect(events).toHaveLength(1);
      expect(AnyPacker.typeName(events[0]?.message)).toBe(TaskAlreadyDoneSchema.typeName);
    } finally {
      ManagedProjectAggregate.reset();
      await context.close();
    }
  });

  it("routes command substitutions within their tenant and preserves command lineage", async () => {
    const setup = createTestSetup(true);
    const produced: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Command substitutions")
        .add(createCommandSubstitutingProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            produced.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const tenant = createTenantId("tenant-transform");
    const actorContext = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "transformer" }),
      tenantId: tenant,
    });
    const grandOrigin = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "grandparent" })),
        typeName: CreateProjectSubmissionSchema.typeName,
      }),
      actorContext,
    });
    const source = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "transform-source" }),
      context: create(CommandContextSchema, { actorContext, origin: grandOrigin }),
      message: AnyPacker.pack(
        CreateProjectSubmissionSchema,
        create(CreateProjectSubmissionSchema, {
          id: "declared-source-id",
          name: "Transform",
        }),
      ),
    });

    await context.commandBus().post(source);
    await waitForCondition(() => produced.length === 1);

    expect(
      await context
        .stand()
        .queryVersioned(
          ProjectQueueStateSchema,
          { ids: ["transform-target"] },
          { tenantId: tenant },
        )
        .then((rows) => rows[0]?.state),
    ).toEqual(
      create(ProjectQueueStateSchema, {
        id: "transform-target",
        queue: "Transform:transformer",
      }),
    );
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectQueueStateSchema,
          { ids: ["transform-target"] },
          {
            tenantId: createTenantId("tenant-other"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    const producedCommand = produced.at(0);
    if (producedCommand === undefined) throw new Error("Expected a produced command.");
    expect(producedCommand).toMatchObject({
      context: create(CommandContextSchema, {
        actorContext,
        origin: create(OriginSchema, {
          message: create(MessageIdSchema, {
            id: AnyPacker.pack(
              CommandIdSchema,
              create(CommandIdSchema, { uuid: "transform-source" }),
            ),
            typeName: CreateProjectSubmissionSchema.typeName,
          }),
          actorContext,
          grandOrigin,
        }),
      }),
    });
    expect(producedCommand.id?.uuid).toMatch(UUID_PATTERN);
    if (producedCommand.message === undefined) throw new Error("Expected a produced payload.");
    expect(AnyPacker.tryUnpack(producedCommand.message, CreateFollowUpProjectSchema)).toEqual(
      create(CreateFollowUpProjectSchema, {
        id: "declared-source-id",
        name: "Transform follow-up",
      }),
    );
  });

  it("hands off a committed Process Manager Command before its Inbox callback settles", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createCommandSubstitutingProcessManagerRepository();
    const published: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Committed substitution handoff")
        .add(repository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            published.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      const command = create(CommandSchema, {
        id: create(CommandIdSchema, { uuid: "committed-substitution" }),
        context: admittedCommandContext(),
        message: AnyPacker.pack(
          CreateProjectSubmissionSchema,
          create(CreateProjectSubmissionSchema, { id: "source", name: "Handoff" }),
        ),
      });
      const delivery = new Delivery({
        context: { name: "Committed substitution handoff", multitenant: false },
        storageFactory: factory,
      });
      const received = await storeEntityInboxCommand(
        delivery,
        command,
        new Date("2026-09-25T09:00:00.000Z"),
        1n,
        { targetId: Identifiers.pack("string", "transform-target") },
      );

      await requireEntityInboxTarget(repository).deliver(received);

      expect(published).toHaveLength(1);
      expect(
        await context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["transform-target"] })
          .then((rows) => rows[0]?.state),
      ).toMatchObject({ queue: "Handoff:user-1" });
    } finally {
      await context.close();
    }
  });

  it("delivers a nonzero same-shard Process Manager Command through an Aggregate Event", async () => {
    const setup = createTestSetup(true);
    SameShardChainProcessManager.reset();
    SameShardChainAggregate.assignments = 0;
    const shard = new ShardIndex(2, 3);
    setup.settings = {
      storageFactory: new InMemoryStorageFactory(),
      deliveryStrategy: { shardCount: 3, shardFor: () => shard },
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const processManager = new Repository({
      entityType: SameShardChainProcessManager,
      schema: ProjectQueueStateSchema,
      handlers: HandlerMetadataValues.defineArity(
        SameShardChainProcessManager,
        ProjectQueueStateSchema,
        (builder) => [
          builder.substitute(CreateProjectSubmissionSchema, "substitute"),
          builder.react(ProjectCreatedSchema, "react"),
        ],
        [
          {
            kind: "command-substitution",
            methodName: "substitute",
            parameterCount: 1,
            origin: "domestic",
            outcomes: handlerOutcomes([CreateFollowUpProjectSchema]),
          },
          { kind: "event-reaction", methodName: "react", parameterCount: 1, origin: "domestic" },
        ],
      ),
    });
    const aggregate = new Repository({
      entityType: SameShardChainAggregate,
      schema: ProjectStateSchema,
      handlers: HandlerMetadataValues.defineArity(
        SameShardChainAggregate,
        ProjectStateSchema,
        (builder) => [builder.assign(CreateFollowUpProjectSchema, "createFollowUp")],
        [
          {
            kind: "command-assignment",
            methodName: "createFollowUp",
            parameterCount: 1,
            origin: "domestic",
            outcomes: handlerOutcomes([ProjectCreatedSchema]),
          },
        ],
      ),
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Same shard chain").add(processManager).add(aggregate),
      setup,
    );
    try {
      await context.commandBus().post(
        create(CommandSchema, {
          id: create(CommandIdSchema, { uuid: "chain-command-a" }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "chain-user" }),
            }),
          }),
          message: AnyPacker.pack(
            CreateProjectSubmissionSchema,
            create(CreateProjectSubmissionSchema, { id: "chain-target", name: "A" }),
          ),
        }),
      );
      await withTimeout(SameShardChainProcessManager.observed.promise, "same-shard Event X");
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      await withTimeout(delivery.whenIdle(), "same-shard delivery idle");

      expect(SameShardChainProcessManager.assignments).toBe(1);
      expect(SameShardChainAggregate.assignments).toBe(1);
      expect(SameShardChainProcessManager.reactions).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["chain-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectQueueStateSchema, { id: "chain-target", queue: "X observed" }),
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["chain-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(create(ProjectStateSchema, { id: "chain-target", name: "B" }));
      const rows = await delivery.inbox.read(shard, {
        statuses: ["DELIVERED"],
        limit: 100,
      });
      expect(rows).toHaveLength(3);
    } finally {
      await context.close();
    }
  });

  it("rejects a substitution output declared only by its neighboring handler", async () => {
    const setup = createTestSetup(true);
    CommandSubstitutingProcessManager.wrongOutput = true;
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createCommandSubstitutingProcessManagerRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Undeclared substitution output").add(repository),
      setup,
    );
    try {
      const command = create(CommandSchema, {
        id: create(CommandIdSchema, { uuid: "neighbor-output" }),
        message: AnyPacker.pack(
          CreateProjectSubmissionSchema,
          create(CreateProjectSubmissionSchema, { id: "neighbor-id", name: "Neighbor" }),
        ),
      });
      const delivery = new Delivery({
        context: { name: "Undeclared substitution output", multitenant: false },
        storageFactory: factory,
      });
      const received = await storeEntityInboxCommand(
        delivery,
        command,
        new Date("2026-09-25T09:00:00.000Z"),
        1n,
        { targetId: Identifiers.pack("string", "transform-target") },
      );
      await expect(requireEntityInboxTarget(repository).deliver(received)).rejects.toThrow(
        /undeclared.*CreateProject|cannot pack.*CreateProject/i,
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["transform-target"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
      CommandSubstitutingProcessManager.reset();
    }
  });

  it("starts every sibling produced command in declaration order when one child rejects", async () => {
    const setup = createTestSetup(true);
    CommandSubstitutingProcessManager.siblingOutputs = true;
    const observed: string[] = [];
    const errors: { readonly message: string; readonly facts: Record<string, unknown> }[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Command substitution siblings")
        .add(createCommandSubstitutingProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema],
          dispatch: (command) => {
            if (command.message === undefined) throw new Error("Expected a produced payload.");
            const message = AnyPacker.tryUnpack(command.message, CreateFollowUpProjectSchema);
            if (message === undefined) throw new Error("Expected a produced command.");
            observed.push(message.name);
            if (message.name === "Siblings follow-up") throw new Error("first child failed");
            return Promise.resolve();
          },
        }),
      setup,
    );
    boundedContextAccess.installLogger(context, {
      withMetadata: (facts: Record<string, unknown>) => ({
        error: (message: string) => errors.push({ message, facts }),
      }),
    } as unknown as ILogLayer);
    try {
      await context.commandBus().post(
        create(CommandSchema, {
          id: create(CommandIdSchema, { uuid: "siblings-source" }),
          context: admittedCommandContext(),
          message: AnyPacker.pack(
            CreateProjectSubmissionSchema,
            create(CreateProjectSubmissionSchema, {
              id: "source",
              name: "Siblings",
            }),
          ),
        }),
      );
      await context.close();
      expect(observed).toEqual(["Siblings follow-up", "Siblings sibling"]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        message: "Produced signal handling failed.",
        facts: {
          contextName: "Command substitution siblings",
          commandType: CreateFollowUpProjectSchema.typeName,
          errorName: "Error",
          operation: "signal_publisher.handle",
          reasonCode: "handled_failure",
        },
      });
      expect(JSON.stringify(errors)).not.toContain("private recipient detail");
    } finally {
      CommandSubstitutingProcessManager.reset();
    }
  });

  it("routes commands to one aggregate ID by the first command field", async () => {
    const setup = createTestSetup(true);
    const repository = createRoutingRepository();
    const command = createAggregateCommand("command-1", "task-1");
    const route = await repository.routeCommand(command);

    expect(route).toMatchObject({
      entityId: "task-1",
      messageFullTypeName: CreateProjectSchema.typeName,
      invocation: "deferred",
    });
    expectTypeOf(route.entityId).toEqualTypeOf<string>();

    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    await context.close();
  });

  it("routes a generated UUID message ID", async () => {
    const id = create(ProjectIdSchema, { value: "uuid-message-id" });
    const publicProjectId: RepositoryProjectId = id;
    const repository = createRegisteredProjectAggregateRepository();

    expect(publicProjectId).toBe(id);
    expect(id).toEqual({
      $typeName: ProjectIdSchema.typeName,
      value: "uuid-message-id",
    });
    expect(
      (
        await repository.routeCommand(
          create(CommandSchema, {
            id: create(CommandIdSchema, { uuid: "command-uuid-message-id" }),
            context: create(CommandContextSchema),
            message: AnyPacker.pack(
              RegisterProjectSchema,
              create(RegisterProjectSchema, { id, name: "UUID", priority: 1 }),
            ),
          }),
        )
      ).entityId,
    ).toEqual(id);
  });

  it("routes generated nested composite IDs through command, event, and state sources", async () => {
    const idA = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 1,
    });
    const idB = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 2,
    });
    const commandRepository = createProjectMilestoneAggregateRepository();
    const projectionRepository = createProjectMilestoneProjectionRepository();
    const message = create(AddProjectMilestoneSchema, { id: idA, name: "Composite" });

    expect(
      (
        await commandRepository.routeCommand(
          create(CommandSchema, {
            id: create(CommandIdSchema, { uuid: "composite-command" }),
            context: create(CommandContextSchema),
            message: AnyPacker.pack(AddProjectMilestoneSchema, message),
          }),
        )
      ).entityId,
    ).toEqual(idA);
    expect(
      (
        await projectionRepository.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "composite-producer" }),
            context: create(EventContextSchema, {
              producerId: Identifiers.pack(ProjectMilestoneIdSchema, idA),
            }),
            message: AnyPacker.pack(
              ProjectMilestoneAddedSchema,
              create(ProjectMilestoneAddedSchema, { id: idB, name: "Producer" }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([idA]);
    expect(
      (
        await projectionRepository.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "composite-fallback" }),
            context: create(EventContextSchema, {
              producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "other" })),
            }),
            message: AnyPacker.pack(
              ProjectMilestoneAddedSchema,
              create(ProjectMilestoneAddedSchema, { id: idB, name: "Fallback" }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([idB]);
    expect(
      (
        await repositoryAccess.routeStateUpdate(
          projectionRepository,
          createStateChangedEvent(
            "composite-state",
            create(ProjectMilestoneSourceStateSchema, { id: idA, name: "State" }),
          ),
        )
      )?.entityIds,
    ).toEqual([idA]);
  });

  it("uses the complete composite ID returned by a custom Command route", async () => {
    const declarationId = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "declaration" }),
      number: 1,
    });
    const routedId = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "custom" }),
      number: 2,
    });
    let routeCalls = 0;
    const repository = createProjectMilestoneAggregateRepository(
      CommandRouting.create<ProjectMilestoneId>().route(AddProjectMilestoneSchema, () => {
        routeCalls += 1;
        return routedId;
      }),
    );

    expect(
      (
        await repository.routeCommand(
          create(CommandSchema, {
            id: create(CommandIdSchema, { uuid: "command-composite-custom" }),
            context: create(CommandContextSchema),
            message: AnyPacker.pack(
              AddProjectMilestoneSchema,
              create(AddProjectMilestoneSchema, {
                id: declarationId,
                name: "Custom",
              }),
            ),
          }),
        )
      ).entityId,
    ).toEqual(routedId);
    expect(routeCalls).toBe(1);
  });

  it("deduplicates generated composite route clones without merging their scalar discriminator", async () => {
    const idA = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 1,
    });
    const idB = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 2,
    });
    const eventRouting = EventRouting.create<ProjectMilestoneId>().route(
      ProjectMilestoneAddedSchema,
      () => [idA, clone(ProjectMilestoneIdSchema, idA), idB],
    );
    const stateUpdateRouting = StateUpdateRouting.create<ProjectMilestoneId>().route(
      ProjectMilestoneSourceStateSchema,
      () => [idA, clone(ProjectMilestoneIdSchema, idA), idB],
    );
    const repository = createProjectMilestoneProjectionRepository(eventRouting, stateUpdateRouting);

    expect(
      (
        await repository.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "composite-custom" }),
            context: create(EventContextSchema, {
              producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "other" })),
            }),
            message: AnyPacker.pack(
              ProjectMilestoneAddedSchema,
              create(ProjectMilestoneAddedSchema, { id: idA, name: "Custom" }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([idA, idB]);
    expect(
      (
        await repositoryAccess.routeStateUpdate(
          repository,
          createStateChangedEvent(
            "composite-custom-state",
            create(ProjectMilestoneSourceStateSchema, { id: idA, name: "State" }),
          ),
        )
      )?.entityIds,
    ).toEqual([idA, idB]);
  });

  it("uses packed descriptor identity for generated composite ID clones", () => {
    const idA = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 1,
    });
    const idB = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 2,
    });
    new Repository({
      entityType: ProjectMilestoneProjection,
      schema: ProjectMilestoneOverviewStateSchema,
    });
    const spec = SpecScanner.scan(ProjectMilestoneProjection);
    const descriptor = entityStorageDescriptor({ name: "Composite", multitenant: false }, spec);

    expect(descriptor.id.key(idA)).toBe(descriptor.id.key(clone(ProjectMilestoneIdSchema, idA)));
    expect(descriptor.id.key(idA)).not.toBe(descriptor.id.key(idB));
  });

  it("uses an exact Command route instead of the declaration-first field", async () => {
    const repository = createRoutingRepository(
      CommandRouting.create<string>().route(CreateProjectSchema, () => "custom-task"),
    );

    expect(
      await repository.routeCommand(createAggregateCommand("command-custom", "first-task")),
    ).toMatchObject({
      entityId: "custom-task",
    });
  });

  it("applies exact routes before replacement defaults", async () => {
    const exact = createRoutingRepository(
      CommandRouting.create<string>()
        .route(CreateProjectSchema, () => "exact")
        .replaceDefault(() => "replacement"),
    );
    const replacement = createRoutingRepository(
      CommandRouting.create<string>().replaceDefault(() => "replacement"),
    );
    const command = createAggregateCommand("command-precedence", "declaration");

    expect((await exact.routeCommand(command)).entityId).toBe("exact");
    expect((await replacement.routeCommand(command)).entityId).toBe("replacement");
  });

  it("selects a Command interface route after exact routes and before the default", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof CreateProjectSchema]>([
      CreateProjectSchema,
    ]);
    const repository = createRoutingRepository(
      CommandRouting.create<string>()
        .route(token, () => "interface")
        .replaceDefault(() => "default"),
    );

    expect(
      (await repository.routeCommand(createAggregateCommand("command-interface", "field")))
        .entityId,
    ).toBe("interface");
    expect(
      (
        await createRoutingRepository(
          CommandRouting.create<string>()
            .route(token, () => "interface")
            .route(CreateProjectSchema, () => "exact"),
        ).routeCommand(createAggregateCommand("command-interface-exact", "field"))
      ).entityId,
    ).toBe("exact");
  });

  it("awaits async Command exact, interface, and replacement default routes in precedence order", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof CreateProjectSchema]>([
      CreateProjectSchema,
    ]);
    const cases = [
      CommandRouting.create<string>()
        .route(CreateProjectSchema, () => Promise.resolve("exact"))
        .route(token, () => Promise.resolve("interface"))
        .replaceDefault(() => Promise.resolve("default")),
      CommandRouting.create<string>()
        .route(token, () => Promise.resolve("interface"))
        .replaceDefault(() => Promise.resolve("default")),
      CommandRouting.create<string>().replaceDefault(() => Promise.resolve("default")),
    ];
    const results = await Promise.all(
      cases.map(
        async (routing) =>
          (
            await createRoutingRepository(routing).routeCommand(
              createAggregateCommand("async-command-precedence", "ignored"),
            )
          ).entityId,
      ),
    );
    expect(results).toEqual(["exact", "interface", "default"]);
  });

  it("rejects a Command interface token with an unregistered member at construction", () => {
    const token = MessageInterfaces.define<
      object,
      readonly [typeof CreateProjectSchema, typeof CreateProjectSubmissionSchema]
    >([CreateProjectSchema, CreateProjectSubmissionSchema]);

    expect(() =>
      createRoutingRepository(CommandRouting.create<string>().route(token, () => "target")),
    ).toThrow(/unregistered interface member/);
  });

  it("keeps the Command routing snapshot captured by repository construction", async () => {
    const routing = CommandRouting.create<string>().replaceDefault(() => "first");
    const repository = createRoutingRepository(routing);
    routing.replaceDefault(() => "second");

    expect(
      (await repository.routeCommand(createAggregateCommand("command-snapshot", "declaration")))
        .entityId,
    ).toBe("first");
  });

  it("rejects routes that cannot apply to a registered Command", () => {
    expect(() =>
      createRoutingRepository(
        CommandRouting.create<string>().route(CreateProjectSubmissionSchema, () => "target"),
      ),
    ).toThrow(/unregistered exact route/);
  });

  it("rejects missing and incompatible custom Command route results", async () => {
    await expect(
      createRoutingRepository(
        CommandRouting.create<string>().route(CreateProjectSchema, () => "   "),
      ).routeCommand(createAggregateCommand("command-blank-custom", "first")),
    ).rejects.toThrow(/ID compatible with the Entity state/);
    await expect(
      createRoutingRepository(
        CommandRouting.create<string>().route(CreateProjectSchema, () => 42 as never),
      ).routeCommand(createAggregateCommand("command-number-custom", "first")),
    ).rejects.toThrow(/ID compatible with the Entity state/);
    await expect(
      createInt32RoutingRepository(
        CommandRouting.create<number>().route(CreateNumberedProjectSchema, () => 2 ** 31),
      ).routeCommand(
        create(CommandSchema, {
          id: create(CommandIdSchema, { uuid: "command-range-custom" }),
          context: create(CommandContextSchema),
          message: AnyPacker.pack(
            CreateNumberedProjectSchema,
            create(CreateNumberedProjectSchema, { id: 1, name: "Range" }),
          ),
        }),
      ),
    ).rejects.toThrow(/ID compatible with the Entity state/);
  });

  it("rejects a non-message custom Command ID before dispatch", async () => {
    const repository = createProjectIdProducingRepository(
      CommandRouting.create<TaskId>().route(CreateTaskSchema, () => undefined as never),
    );

    await expect(
      repository.routeCommand(createCreateProject("command-missing-message-id", "task")),
    ).rejects.toThrow(`Repository command routing requires a "${TaskIdSchema.typeName}" ID.`);
  });

  it("rejects a validation-invalid custom message Command ID before durable dispatch", async () => {
    const setup = createTestSetup(true);
    ProjectSubmissionIdRouteAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Project submission ID").add(
        createProjectSubmissionIdRouteRepository(
          CommandRouting.create<ProjectSubmissionId>().route(CreateProjectSubmissionSchema, () =>
            create(ProjectSubmissionIdSchema, { value: "" }),
          ),
        ),
      ),
      setup,
    );
    const eventStore = new EventStore(
      { name: "Project submission ID", multitenant: false },
      factory,
    );
    try {
      await expect(
        context
          .commandBus()
          .post(createValidatedCommand("command-invalid-route-id", "task", "Valid")),
      ).rejects.toThrow(/valid.*ID/i);

      expect(ProjectSubmissionIdRouteAggregate.calls).toBe(0);
      await expect(eventStore.read()).resolves.toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("supplies a default Command context to custom routing", async () => {
    let observed: CommandContext | undefined;
    const repository = createCreateProjectRoutingRepository(
      CommandRouting.create<string>().route(CreateProjectSchema, (message, context) => {
        observed = context;
        return message.id;
      }),
    );

    await repository.routeCommand(
      createContextlessGeneratedCreateProject("command-context-route", "task"),
    );

    expect(observed).toEqual(create(CommandContextSchema));
  });

  it("rejects blank first-field command IDs before handler invocation", async () => {
    const repository = createRoutingRepository();

    await expect(
      repository.routeCommand(createAggregateCommand("command-blank", "")),
    ).rejects.toThrow("Repository command routing requires a non-empty first field.");
  });

  it("rejects repeated and map declaration-first Command IDs", async () => {
    const repository = createMalformedFirstFieldRepository();
    const repeated = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-repeated-id" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        InviteProjectMembersSchema,
        create(InviteProjectMembersSchema, { id: ["one"] }),
      ),
    });
    const mapped = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-map-id" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        AssignProjectAttributesSchema,
        create(AssignProjectAttributesSchema, { id: { one: "one" } }),
      ),
    });

    await expect(repository.routeCommand(repeated)).rejects.toThrow(/singular non-map first field/);
    await expect(repository.routeCommand(mapped)).rejects.toThrow(/singular non-map first field/);
  });

  it("rejects a default-valued declaration-first numeric Command ID", async () => {
    const repository = createInt32RoutingRepository();
    const command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-default-int32" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        CreateNumberedProjectSchema,
        create(CreateNumberedProjectSchema, { id: 0, name: "Default" }),
      ),
    });

    await expect(repository.routeCommand(command)).rejects.toThrow(/non-default first field/);
  });

  it("prefers a compatible producer ID and falls back for an incompatible producer type", async () => {
    const setup = createTestSetup(true);
    const repository = createRoutingRepository();

    const producerRoute = await repository.routeEvent(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-1" }),
        context: create(EventContextSchema, {
          producerId: Identifiers.pack("string", "producer-task"),
          version: create(VersionSchema, { number: 1 }),
        }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, {
            id: "field-task",
            name: "Task",
            priority: 1,
          }),
        ),
      }),
    );
    const firstFieldRoute = await repository.routeEvent(
      createProjectCreated("event-2", "field-task", { producerId: "other-kind" }),
    );

    expect(producerRoute).toMatchObject({
      entityIds: ["producer-task"],
      messageFullTypeName: ProjectCreatedSchema.typeName,
      invocation: "deferred",
    });
    expectTypeOf(producerRoute.entityIds).toEqualTypeOf<readonly string[]>();
    expect(firstFieldRoute.entityIds).toEqual(["field-task"]);

    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    await expect(
      context.eventBus().post(createProjectCreated("event-3", "posted-task")),
    ).resolves.toBeUndefined();
  });

  it("uses one immutable stable-deduplicated custom Event target plan", async () => {
    const returned = ["target-b", "target-a", "target-b"];
    const routing = EventRouting.create<string>().route(ProjectCreatedSchema, () => returned);
    const repository = createRoutingRepository(undefined, routing);

    const route = await repository.routeEvent(
      createProjectCreated("event-custom-targets", "ignored"),
    );
    returned[0] = "mutated";

    expect(route.entityIds).toEqual(["target-b", "target-a"]);
    expect(Object.isFrozen(route.entityIds)).toBe(true);
  });

  it("awaits an asynchronous Event route before accepting its recipients", async () => {
    const routing = EventRouting.create<string>().route(ProjectCreatedSchema, () =>
      Promise.resolve(["later"]),
    );
    const repository = createRoutingRepository(undefined, routing);

    await expect(
      repository.routeEvent(createProjectCreated("event-async", "ignored")),
    ).resolves.toMatchObject({
      entityIds: ["later"],
    });
  });

  it("awaits asynchronous Projection Event and Process Manager Command/Event routes", async () => {
    const projection = createExecutingProjectionRepository(
      EventRouting.create(ExecutingTaskProjection).route(ProjectCreatedSchema, (message) =>
        Promise.resolve([message.id]),
      ),
    );
    expect(
      (await projection.routeEvent(createProjectCreated("async-projection", "view"))).entityIds,
    ).toEqual(["view"]);

    const id = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 7,
    });
    const commands = CommandRouting.create(ProjectMilestoneProcessManager).route(
      AddProjectMilestoneSchema,
      (message) => Promise.resolve(message.id ?? id),
    );
    const events = EventRouting.create(ProjectMilestoneProcessManager).route(
      ProjectMilestoneAddedSchema,
      (message) => Promise.resolve(message.id === undefined ? [] : [message.id]),
    );
    const manager = createProjectMilestoneProcessManagerRepository(
      events,
      { produces: true },
      commands,
    );
    const command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "pm-async-command" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        AddProjectMilestoneSchema,
        create(AddProjectMilestoneSchema, { id, name: "Async" }),
      ),
    });
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "pm-async-event" }),
      context: create(EventContextSchema),
      message: AnyPacker.pack(
        ProjectMilestoneAddedSchema,
        create(ProjectMilestoneAddedSchema, { id, name: "Async" }),
      ),
    });
    expect((await manager.routeCommand(command)).entityId).toEqual(id);
    expect((await manager.routeEvent(event)).entityIds).toEqual([id]);
  });

  it("awaits an asynchronous rejection Event route to a Process Manager", async () => {
    const routing = EventRouting.create(SilentCommandProcessManager).route(
      TaskAlreadyDoneSchema,
      (rejection) => Promise.resolve(rejection.id === undefined ? [] : [rejection.id.value]),
    );
    const repository = createSilentCommandProcessManagerRepository(routing);
    const event = createProjectCreated("async-rejection", "ignored");
    event.message = AnyPacker.pack(
      TaskAlreadyDoneSchema,
      create(TaskAlreadyDoneSchema, {
        id: create(GeneratedTaskIdSchema, { value: "rejected-target" }),
      }),
    );
    expect((await repository.routeEvent(event)).entityIds).toEqual(["rejected-target"]);
  });

  it("delivers recorded query recipients after receiving repository data changes", async () => {
    const setup = createTestSetup(true);
    SplitRouteProcessManager.reset();
    let routeCalls = 0;
    const routing = EventRouting.create(SplitRouteProcessManager).route(
      ProjectCreatedSchema,
      async (_event, _context, reads) => {
        routeCalls += 1;
        return reads.findIds(ProjectQueueStateQuery.create().build());
      },
    );
    const repository = createSplitPmRepo(routing);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("RecordedQueryTargets").add(repository),
      setup,
    );
    try {
      await context
        .stand()
        .update(
          ProjectQueueStateSchema,
          create(ProjectQueueStateSchema, { id: "original", queue: "Before" }),
        );
      await context.eventBus().post(createProjectCreated("recorded-query", "source"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(routeCalls).toBe(1);
      await context
        .stand()
        .update(
          ProjectQueueStateSchema,
          create(ProjectQueueStateSchema, { id: "later", queue: "After" }),
        );
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const rows = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
      const recorded = rows.find((row) => row.signalId === "recorded-query");
      if (recorded === undefined) throw new Error("Expected recorded Process Manager row.");
      expect(Identifiers.unpack("string", recorded.inboxId.targetId)).toBe("original");
      await expect(requireEntityInboxTarget(repository).deliver(recorded)).resolves.toBeUndefined();
      expect(routeCalls).toBe(1);
      expect(
        await context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["later"] })
          .then((rows) => rows[0]?.state),
      ).toMatchObject({
        queue: "After",
      });
    } finally {
      await context.close();
    }
  });

  it.each([0, 1, 1_000, 1_001, 10_001])(
    "keeps %i distinct Event recipients and warns only above 1,000",
    async (count) => {
      const setup = createTestSetup(true);
      const recipients = Array.from({ length: count }, (_, index) => `target-${String(index)}`);
      const route = EventRouting.create<string>().route(ProjectCreatedSchema, () =>
        Promise.resolve([...recipients, ...recipients.slice(0, 1)]),
      );
      const repository = createRoutingRepository(undefined, route);
      const context = await buildContext(
        BoundedContext.singleTenant(`LargeEventRoute${String(count)}`).add(repository),
        setup,
      );
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const result = await repository.routeEvent(
          createProjectCreated(`event-${String(count)}`, "ignored"),
        );
        expect(result.entityIds).toEqual(recipients);
        expect(warning).toHaveBeenCalledTimes(count > 1_000 ? 1 : 0);
        if (count > 1_000) {
          expect(String(warning.mock.calls[0]?.[0])).toContain(String(count));
          expect(String(warning.mock.calls[0]?.[0])).toContain(ProjectStateSchema.typeName);
        }
      } finally {
        warning.mockRestore();
        await context.close();
      }
    },
  );

  it("does not warn when application filtering leaves two of 1,001 query matches", async () => {
    const setup = createTestSetup(true);
    let queried = 0;
    const routing = EventRouting.create(ProjectAggregate).route(
      ProjectCreatedSchema,
      async (_event, _context, reads) => {
        const states = await reads.findStates(ProjectStateQuery.create().build());
        queried = states.length;
        return states.filter((state) => state.name === "selected").map((state) => state.id);
      },
    );
    const repository = createRoutingRepository(undefined, routing);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("FilteredRouteWarning").add(repository),
      setup,
    );
    const storage = factory.createEntityStorage(
      entityStorageDescriptor(
        { name: "FilteredRouteWarning", multitenant: false },
        SpecScanner.scan(ProjectAggregate),
      ),
    ) as { current: { write(record: EntityRecord): Promise<void> }; close(): void };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await Promise.all(
        Array.from({ length: 1_001 }, (_, index) => {
          const id = `filtered-${String(index)}`;
          return storage.current.write(
            EntityRecords.pack(
              ProjectStateSchema,
              id,
              create(ProjectStateSchema, { id, name: index < 2 ? "selected" : "other" }),
              1n,
              { archived: false, deleted: false },
            ),
          );
        }),
      );
      const result = await repository.routeEvent(createProjectCreated("filtered-route", "ignored"));
      expect(queried).toBe(1_001);
      expect(result.entityIds).toEqual(["filtered-0", "filtered-1"]);
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      storage.close();
      await context.close();
    }
  });

  it("deduplicates and delivers a message target containing an int64 value", async () => {
    const setup = createTestSetup(true);
    SequencedProjectOverview.calls = 0;
    let routeCalls = 0;
    const eventRouting = EventRouting.create<ProjectSequenceId>().route(
      SequencedProjectOverviewCreatedSchema,
      (message) => {
        routeCalls += 1;
        if (message.id === undefined) throw new Error("Expected an int64 message ID.");
        return [message.id, clone(ProjectSequenceIdSchema, message.id)];
      },
    );
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createSequencedProjectOverviewRepository(eventRouting);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const id = create(ProjectSequenceIdSchema, { value: 42n });
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-int64-message-id" }),
      context: create(EventContextSchema, { timestamp: Time.currentTime() }),
      message: AnyPacker.pack(
        SequencedProjectOverviewCreatedSchema,
        create(SequencedProjectOverviewCreatedSchema, { id, name: "Int64 ID" }),
      ),
    });

    try {
      expect((await repository.routeEvent(event)).entityIds).toEqual([id]);
      expect(routeCalls).toBe(1);

      await context.eventBus().post(event);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(routeCalls).toBe(2);

      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const rows = await delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER", "DELIVERED"],
      });
      const stored = rows.find((row) => row.signalId === "event-int64-message-id");
      if (stored === undefined) throw new Error("Expected a delivered int64-ID inbox row.");

      await requireProjectionInboxTarget(repository).deliver(stored);
      expect(routeCalls).toBe(2);
      expect(SequencedProjectOverview.calls).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("hands off, delivers, and rehydrates composite Process Manager IDs without rerouting", async () => {
    const setup = createTestSetup(true);
    ProjectMilestoneProcessManager.reset();
    let routeCalls = 0;
    const routing = EventRouting.create<ProjectMilestoneId>().route(
      ProjectMilestoneAddedSchema,
      (message) => {
        routeCalls += 1;
        if (message.id === undefined) throw new Error("Expected a composite route ID.");
        return [message.id];
      },
    );
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProjectMilestoneProcessManagerRepository(routing);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const idA = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 1,
    });
    const idB = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "reader" }),
      number: 2,
    });
    const eventA = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-composite-inbox-a" }),
      context: create(EventContextSchema, { timestamp: Time.currentTime() }),
      message: AnyPacker.pack(
        ProjectMilestoneAddedSchema,
        create(ProjectMilestoneAddedSchema, { id: idA, name: "A delivered" }),
      ),
    });
    const eventB = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-composite-inbox-b" }),
      context: create(EventContextSchema, { timestamp: Time.currentTime() }),
      message: AnyPacker.pack(
        ProjectMilestoneAddedSchema,
        create(ProjectMilestoneAddedSchema, { id: idB, name: "B delivered" }),
      ),
    });

    try {
      await context.eventBus().post(eventA);
      await context.eventBus().post(eventB);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const rows = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
      const rowA = rows.find((row) => row.signalId === "event-composite-inbox-a");
      const rowB = rows.find((row) => row.signalId === "event-composite-inbox-b");
      if (rowA === undefined || rowB === undefined) {
        throw new Error("Expected delivered composite Process Manager inbox rows.");
      }

      expect(Identifiers.unpack(ProjectMilestoneIdSchema, rowA.inboxId.targetId)).toEqual(idA);
      expect(Identifiers.unpack(ProjectMilestoneIdSchema, rowB.inboxId.targetId)).toEqual(idB);
      expect(routeCalls).toBe(2);

      const target = requireEntityInboxTarget(repository);
      await target.deliver(rowA);
      await target.deliver(rowB);

      expect(routeCalls).toBe(2);
      expect(ProjectMilestoneProcessManager.ids).toEqual([idA, idB, idA, idB]);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectMilestoneWorkflowStateSchema, { ids: [idA] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectMilestoneWorkflowStateSchema, { id: idA, queue: "A delivered" }),
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectMilestoneWorkflowStateSchema, { ids: [idB] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectMilestoneWorkflowStateSchema, { id: idB, queue: "B delivered" }),
      );
    } finally {
      await context.close();
    }

    const rehydrated = await buildContext(
      BoundedContext.singleTenant("Tasks").add(
        createProjectMilestoneProcessManagerRepository(routing),
      ),
      setup,
    );
    try {
      await expect(
        rehydrated
          .stand()
          .queryVersioned(ProjectMilestoneWorkflowStateSchema, { ids: [idA] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ id: idA, queue: "A delivered" });
      await expect(
        rehydrated
          .stand()
          .queryVersioned(ProjectMilestoneWorkflowStateSchema, { ids: [idB] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ id: idB, queue: "B delivered" });
    } finally {
      await rehydrated.close();
    }
  });

  it("packs the complete composite Process Manager ID into produced event context", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(
        createProjectMilestoneProcessManagerRepository(undefined, { produces: true }),
      ),
      setup,
    );
    const id = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "producer" }),
      number: 7,
    });
    const command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-composite-producer" }),
      context: admittedCommandContext(),
      message: AnyPacker.pack(
        AddProjectMilestoneSchema,
        create(AddProjectMilestoneSchema, { id, name: "Produce" }),
      ),
    });
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    try {
      await context.commandBus().post(command);

      const [produced] = await waitForStoredEvents(eventStore, 1);
      expect(
        AnyPacker.tryUnpack(produced?.context?.producerId as never, ProjectMilestoneIdSchema),
      ).toEqual(id);
    } finally {
      await context.close();
    }
  });

  it("rejects malformed composite Entity Inbox targets before invoking the Process Manager", async () => {
    const setup = createTestSetup(true);
    ProjectMilestoneProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProjectMilestoneProcessManagerRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-composite-inbox-invalid" }),
      context: create(EventContextSchema),
      message: AnyPacker.pack(
        ProjectMilestoneAddedSchema,
        create(ProjectMilestoneAddedSchema, {
          id: create(ProjectMilestoneIdSchema, {
            reader: create(UserIdSchema, { value: "valid" }),
            number: 3,
          }),
          name: "Invalid target",
        }),
      ),
    });

    try {
      const wrongType = await storeEntityInboxEvent(
        delivery,
        event,
        new Date("2026-09-03T10:00:00.000Z"),
        1n,
        {
          packedTargetId: Identifiers.pack(UserIdSchema, create(UserIdSchema, { value: "wrong" })),
          targetTypeName: ProjectMilestoneWorkflowStateSchema.typeName,
        },
      );
      const malformed = await storeEntityInboxEvent(
        delivery,
        event,
        new Date("2026-09-03T10:00:01.000Z"),
        2n,
        {
          signalId: "event-composite-inbox-malformed",
          packedTargetId: create(AnySchema, {
            typeUrl: `p/${ProjectMilestoneIdSchema.typeName}`,
            value: new Uint8Array([0xff]),
          }),
          targetTypeName: ProjectMilestoneWorkflowStateSchema.typeName,
        },
      );
      const target = requireEntityInboxTarget(repository);

      await expect(target.deliver(wrongType)).rejects.toThrow(/target ID is incompatible/);
      await expect(target.deliver(malformed)).rejects.toThrow(/target ID is incompatible/);
      expect(ProjectMilestoneProcessManager.calls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("applies exact Event routes before replacement defaults", async () => {
    const exact = createRoutingRepository(
      undefined,
      EventRouting.create<string>()
        .route(ProjectCreatedSchema, () => ["exact"])
        .replaceDefault(() => ["replacement"]),
    );
    const replacement = createRoutingRepository(
      undefined,
      EventRouting.create<string>().replaceDefault(() => ["replacement"]),
    );
    const event = createProjectCreated("event-precedence", "declaration");

    expect((await exact.routeEvent(event)).entityIds).toEqual(["exact"]);
    expect((await replacement.routeEvent(event)).entityIds).toEqual(["replacement"]);
  });

  it("selects an Event interface route after exact routes and before the default", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof ProjectCreatedSchema]>([
      ProjectCreatedSchema,
    ]);
    const repository = createRoutingRepository(
      undefined,
      EventRouting.create<string>()
        .route(token, () => ["interface"])
        .replaceDefault(() => ["default"]),
    );

    expect(
      (await repository.routeEvent(createProjectCreated("event-interface", "field"))).entityIds,
    ).toEqual(["interface"]);
    expect(
      (
        await createRoutingRepository(
          undefined,
          EventRouting.create<string>()
            .route(token, () => ["interface"])
            .route(ProjectCreatedSchema, () => ["exact"]),
        ).routeEvent(createProjectCreated("event-interface-exact", "field"))
      ).entityIds,
    ).toEqual(["exact"]);
  });

  it("awaits async Event exact, interface, and replacement default routes in precedence order", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof ProjectCreatedSchema]>([
      ProjectCreatedSchema,
    ]);
    const cases = [
      EventRouting.create<string>()
        .route(ProjectCreatedSchema, () => Promise.resolve(["exact"]))
        .route(token, () => Promise.resolve(["interface"]))
        .replaceDefault(() => Promise.resolve(["default"])),
      EventRouting.create<string>()
        .route(token, () => Promise.resolve(["interface"]))
        .replaceDefault(() => Promise.resolve(["default"])),
      EventRouting.create<string>().replaceDefault(() => Promise.resolve(["default"])),
    ];
    const results = await Promise.all(
      cases.map(
        async (routing) =>
          (
            await createRoutingRepository(undefined, routing).routeEvent(
              createProjectCreated("async-event-precedence", "ignored"),
            )
          ).entityIds,
      ),
    );
    expect(results).toEqual([["exact"], ["interface"], ["default"]]);
  });

  it("keeps the Event routing snapshot captured by repository construction", async () => {
    const routing = EventRouting.create<string>().replaceDefault(() => ["first"]);
    const repository = createRoutingRepository(undefined, routing);
    routing.replaceDefault(() => ["second"]);

    expect(
      (await repository.routeEvent(createProjectCreated("event-snapshot", "field"))).entityIds,
    ).toEqual(["first"]);
  });

  it("accepts an empty custom Event target plan", async () => {
    const repository = createRoutingRepository(
      undefined,
      EventRouting.create<string>().route(ProjectCreatedSchema, () => []),
    );

    expect(
      (await repository.routeEvent(createProjectCreated("event-no-targets", "ignored"))).entityIds,
    ).toEqual([]);
  });

  it("suppresses Projection delivery when custom Event routing returns no targets", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    let routeCalls = 0;
    const repository = createExecutingProjectionRepository(
      EventRouting.create<string>().route(ProjectCreatedSchema, () => {
        routeCalls += 1;
        return [];
      }),
    );
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context.eventBus().post(createProjectCreated("event-no-delivery", "ignored"));

      expect(routeCalls).toBe(1);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("replaces a prepared record ID without rereading state changed during a delayed Stand read", async () => {
    const factory = new GatedStandReadStorageFactory();
    const stand = new Stand({
      context: { name: "PreparedRoutedSnapshot", multitenant: false },
      storageFactory: factory,
    });
    stand.register(ProjectOverviewStateSchema);
    const repository = createExecutingProjectionRepository();
    const metadata = describeEntityMetadata(ProjectOverviewStateSchema);
    const state = create(ProjectOverviewStateSchema, { id: "state-id", name: "Before" });
    const version = create(VersionSchema, { number: 4 });
    const lifecycle = { archived: true, deleted: false };
    const observed: ProjectOverviewState[] = [];
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        if (update.kind === "state") observed.push(update.state);
      },
      error: () => undefined,
    });
    factory.enableGate = true;
    try {
      const pending = standAccess.deferUpdate(
        stand,
        ProjectOverviewStateSchema,
        state,
        { version, lifecycle },
        metadata,
      );
      await factory.reached;
      state.name = "After";
      version.number = 9;
      lifecycle.archived = false;
      factory.release();
      const deferred = await pending;
      const record = RepositoryStand.preparedRecord(repository, deferred, "routed-id");
      expect(record.entityId).toEqual(Identifiers.pack("string", "routed-id"));
      expect(EntityRecords.unpack(ProjectOverviewStateSchema, record)).toMatchObject({
        state: { id: "state-id", name: "Before" },
        version: 4n,
        archived: true,
      });
      deferred.notify();
      expect(observed).toMatchObject([{ id: "state-id", name: "Before" }]);
    } finally {
      factory.release();
      await stand.close();
    }
  });

  it("uses one custom Event plan for every Aggregate target", async () => {
    const setup = createTestSetup(true);
    GuardedAggregate.reset();
    let routeCalls = 0;
    const repository = createGuardedAggregateRepository(
      EventRouting.create<string>().route(ProjectCreatedSchema, () => {
        routeCalls += 1;
        return ["aggregate-one", "aggregate-two"];
      }),
    );
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context.eventBus().post(createProjectCreated("event-aggregate-many", "ignored"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(routeCalls).toBe(1);
      expect(GuardedAggregate.calls).toBe(2);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["aggregate-one"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ version: { number: 1 }, state: { name: "Task (guarded)" } });
      await context
        .eventBus()
        .post(createProjectCreated("event-aggregate-no-op", "ignored", { name: "no-op" }));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["aggregate-one"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ version: { number: 1 }, state: { name: "Task (guarded)" } });
    } finally {
      await context.close();
    }
  });

  it("rejects Event routes that cannot apply to a registered receiver", () => {
    expect(() =>
      createRoutingRepository(
        undefined,
        EventRouting.create<string>().route(TaskCreatedSchema, () => ["target"]),
      ),
    ).toThrow(/unregistered exact route/);
  });

  it("validates and preserves the complete custom Event target plan", async () => {
    const invalid = createRoutingRepository(
      undefined,
      EventRouting.create<string>().route(ProjectCreatedSchema, () => ["valid", "  "]),
    );
    const overflow = createRoutingRepository(
      undefined,
      EventRouting.create<string>().route(ProjectCreatedSchema, () =>
        Array.from({ length: 1_001 }, (_, index) => `target-${String(index)}`),
      ),
    );
    const notAnArray = createRoutingRepository(
      undefined,
      EventRouting.create<string>().route(ProjectCreatedSchema, () => "target" as never),
    );

    await expect(
      invalid.routeEvent(createProjectCreated("event-invalid-targets", "ignored")),
    ).rejects.toThrow(/compatible with the Entity state/);
    expect(
      (await overflow.routeEvent(createProjectCreated("event-overflow-targets", "ignored")))
        .entityIds,
    ).toHaveLength(1_001);
    await expect(
      notAnArray.routeEvent(createProjectCreated("event-non-array-targets", "ignored")),
    ).rejects.toThrow(/array of Entity IDs/);
  });

  it("uses a compatible producer without requiring first-field equality", async () => {
    const repository = createRoutingRepository();
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-primitive-unknown" }),
      context: create(EventContextSchema, {
        producerId: AnyPacker.pack(
          StringValueSchema,
          create(StringValueSchema, { value: "Unknown" }),
        ),
        rejection: {},
      }),
      message: AnyPacker.pack(
        ProjectCreatedSchema,
        create(ProjectCreatedSchema, {
          id: "mismatched-task",
        }),
      ),
    });

    expect((await repository.routeEvent(event)).entityIds).toEqual(["Unknown"]);
  });

  it("routes canonical zero-valued int32 and int64 producer IDs", async () => {
    const int32 = createInt32RoutingRepository();
    const int64 = createInt64RoutingRepository();

    expect(
      (
        await int32.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "event-int32-producer" }),
            context: create(EventContextSchema, { producerId: Identifiers.pack("int32", 0) }),
            message: AnyPacker.pack(
              NumberedProjectCreatedSchema,
              create(NumberedProjectCreatedSchema, { id: 42, name: "Int32" }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([0]);
    expect(
      (
        await int64.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "event-int64-producer" }),
            context: create(EventContextSchema, { producerId: Identifiers.pack("int64", 0n) }),
            message: AnyPacker.pack(
              ProjectWorkflowScheduledSchema,
              create(ProjectWorkflowScheduledSchema, { id: 42n, queue: "Int64" }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([0n]);
  });

  it("routes a primitive first field from a message signal to a primitive Entity target", async () => {
    const repository = createUserIdProjectionRepository();
    const route = await repository.routeEvent(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-user-id" }),
        context: create(EventContextSchema, {
          producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "producer" })),
          version: create(VersionSchema, { number: 1 }),
        }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, { id: "user-id-task", name: "User route", priority: 1 }),
        ),
      }),
    );

    expect(route).toMatchObject({
      entityIds: ["user-id-task"],
      messageFullTypeName: ProjectCreatedSchema.typeName,
      invocation: "deferred",
    });
  });

  it("rejects a generated TaskId for a primitive Entity target without a custom route", async () => {
    const repository = createTaskCreatedScalarProjectionRepository();
    const id = create(TaskIdSchema, { value: "implicit-scalar-task" });

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-implicit-scalar-task" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "producer" })),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id,
              taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
              title: "Implicit scalar task",
            }),
          ),
        }),
      ),
    ).rejects.toThrow(/compatible with the Entity state/);
  });

  it("routes a generated TaskId to a primitive Entity target through an explicit custom route", async () => {
    const repository = createCreateTaskScalarAggregateRepository(
      CommandRouting.create<string>().route(CreateTaskSchema, (message) => {
        if (message.id === undefined) throw new Error("Expected a Task ID.");
        return message.id.value;
      }),
    );
    const id = create(TaskIdSchema, { value: "explicit-scalar-task" });

    expect(
      (
        await repository.routeCommand(
          create(CommandSchema, {
            id: create(CommandIdSchema, { uuid: "command-explicit-scalar-task" }),
            context: create(CommandContextSchema),
            message: AnyPacker.pack(
              CreateTaskSchema,
              create(CreateTaskSchema, {
                id,
                taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
                title: "Explicit scalar task",
              }),
            ),
          }),
        )
      ).entityId,
    ).toBe(id.value);
  });

  it("routes message-valued event IDs as messages when the entity ID field is a message", async () => {
    const repository = createProjectIdTaskRepository();
    const taskId = create(TaskIdSchema, { value: "message-id-task" });
    const route = await repository.routeEvent(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-message-id-task" }),
        context: create(EventContextSchema, {
          producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "producer" })),
          version: create(VersionSchema, { number: 1 }),
        }),
        message: AnyPacker.pack(
          TaskCreatedSchema,
          create(TaskCreatedSchema, {
            id: taskId,
            taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
            title: "Message ID task",
          }),
        ),
      }),
    );

    expect(route).toMatchObject({
      entityIds: [taskId],
      messageFullTypeName: TaskCreatedSchema.typeName,
      invocation: "deferred",
    });
    expectTypeOf(route.entityIds).toEqualTypeOf<readonly TaskId[]>();
  });

  it("routes a message-valued producer ID when it matches the event target ID", async () => {
    const repository = createProjectIdTaskRepository();
    const taskId = create(TaskIdSchema, { value: "message-producer-task" });
    const route = await repository.routeEvent(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-message-producer-task" }),
        context: create(EventContextSchema, {
          producerId: AnyPacker.pack(TaskIdSchema, taskId),
          version: create(VersionSchema, { number: 1 }),
        }),
        message: AnyPacker.pack(
          TaskCreatedSchema,
          create(TaskCreatedSchema, {
            id: taskId,
            taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
            title: "Message producer task",
          }),
        ),
      }),
    );

    expect(route.entityIds).toEqual([taskId]);
  });

  it("uses a compatible message-valued producer even when the first field differs", async () => {
    const repository = createProjectIdTaskRepository();
    const targetId = create(TaskIdSchema, { value: "message-target-task" });
    const producerId = create(TaskIdSchema, { value: "different-message-producer" });

    expect(
      (
        await repository.routeEvent(
          create(EventSchema, {
            id: create(EventIdSchema, { value: "event-message-producer-mismatch" }),
            context: create(EventContextSchema, {
              producerId: AnyPacker.pack(TaskIdSchema, producerId),
              version: create(VersionSchema, { number: 1 }),
            }),
            message: AnyPacker.pack(
              TaskCreatedSchema,
              create(TaskCreatedSchema, {
                id: targetId,
                taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
                title: "Mismatched message producer task",
              }),
            ),
          }),
        )
      ).entityIds,
    ).toEqual([producerId]);
  });

  it("rejects a malformed producer that claims a compatible message ID type", async () => {
    const repository = createProjectIdTaskRepository();

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-malformed-message-producer" }),
          context: create(EventContextSchema, {
            producerId: create(AnySchema, {
              typeUrl: `p/${TaskIdSchema.typeName}`,
              value: new Uint8Array([255]),
            }),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id: create(TaskIdSchema, { value: "first-field-task" }),
              taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
              title: "Malformed producer",
            }),
          ),
        }),
      ),
    ).rejects.toThrow(/readable compatible producer ID/);
  });

  it("rejects an incompatible message producer for a scalar Entity target", async () => {
    const repository = createTaskCreatedScalarProjectionRepository();
    const targetId = create(TaskIdSchema, { value: "scalar-target" });

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-scalar-producer-mismatch" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(
              TaskIdSchema,
              create(TaskIdSchema, { value: "different-scalar-producer" }),
            ),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id: targetId,
              taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
              title: "Mismatched scalar producer task",
            }),
          ),
        }),
      ),
    ).rejects.toThrow(/compatible with the Entity state/);
  });

  it("rejects a matching message producer for a scalar Entity target", async () => {
    const repository = createTaskCreatedScalarProjectionRepository();
    const id = create(TaskIdSchema, { value: "matching-scalar-target" });

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-scalar-producer-match" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(TaskIdSchema, id),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id,
              taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
              title: "Matching scalar producer task",
            }),
          ),
        }),
      ),
    ).rejects.toThrow(/compatible with the Entity state/);
  });

  it("rejects message-valued event IDs with the wrong message type", async () => {
    const repository = createProjectIdTaskRepository();

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-wrong-message-id-type" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "producer" })),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            ProjectMemberChangedSchema,
            create(ProjectMemberChangedSchema, {
              id: create(UserIdSchema, { value: "message-id-task" }),
            }),
          ),
        }),
      ),
    ).rejects.toThrow(/TaskId/);
  });

  it("routes direct repository dispatchers without a bound runtime", async () => {
    ExecutingProjectAggregate.reset();
    ExecutingTaskProjection.reset();
    const aggregate = createExecutingRepository();
    const projection = createExecutingProjectionRepository();
    const commandDispatcher = repositoryAccess.commandDispatcher(aggregate);
    const eventDispatcher = repositoryAccess.eventDispatcher(projection);

    if (commandDispatcher === undefined || eventDispatcher === undefined) {
      throw new Error("Expected repository dispatchers.");
    }

    await commandDispatcher.dispatch(createAggregateCommand("command-direct", "task-direct"));
    await eventDispatcher.dispatch(createProjectCreated("event-direct", "task-direct"));

    expect(ExecutingProjectAggregate.assigneeCalls).toBe(0);
    expect(ExecutingTaskProjection.subscriberCalls).toBe(0);
  });

  it("executes process-manager command handlers and stores mutated state in Stand", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const observed: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            observed.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context
      .commandBus()
      .post(createAggregateCommand("command-pm", "pm-task", "ProcessManager"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.commandCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-task"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-task",
        queue: "ProcessManager assigned",
      }),
    );
    await waitForCondition(() => observed.length === 1);
    expect(observed[0]?.id?.value).toMatch(/.+/);
    const producedMessage = observed[0]?.message;
    if (producedMessage === undefined) {
      throw new Error("Expected a process-manager produced event message.");
    }
    expect(AnyPacker.tryUnpack(producedMessage, ProjectCreatedSchema)).toEqual(
      create(ProjectCreatedSchema, {
        id: "pm-task",
        name: "ProcessManager event",
        priority: 1,
      }),
    );
  });

  it("retains one command diagnostic when an admitted Process Manager assignment fails", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("admitted Process Manager assignment failed");
    const monitored: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        monitored.push(reception.error);
        return reception.markDelivered();
      });
    const diagnostics: SpineEvent[] = [];
    const command = createAggregateCommand("pm-command-diagnostic-failure", "pm-command-failure");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      RoutingProcessManager.reset(failure);
      await expect(context.commandBus().post(command)).resolves.toBeUndefined();
      await context.close();

      expect(RoutingProcessManager.commandCalls).toBe(1);
      expect(monitored).toEqual([failure]);
      expect(diagnostics).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(diagnostics[0]?.message as never, CommandDispatchedToHandlerSchema),
      ).toMatchObject({
        receiver: { typeName: ProjectQueueStateSchema.typeName },
        payload: command,
      });
    } finally {
      monitor.mockRestore();
      RoutingProcessManager.reset();
      await context.close();
    }
  });

  it("emits a System command-dispatch diagnostic after aggregate handler admission", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const command = createAggregateCommand("command-diagnostic", "diagnostic-id", "Diagnostic");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            diagnostics.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.commandBus().post(command);
      await waitForCondition(() => diagnostics.length === 1);

      const diagnostic = AnyPacker.tryUnpack(
        diagnostics[0]?.message,
        CommandDispatchedToHandlerSchema,
      );
      expect(diagnostic).toMatchObject({
        receiver: { typeName: ProjectStateSchema.typeName },
        payload: command,
        entityType: { impl: { case: "javaClassName", value: "ExecutingProjectAggregate" } },
        whenDispatched: diagnostics[0]?.context?.timestamp,
      });
      expect(diagnostics[0]?.context?.origin).toMatchObject({
        case: "pastMessage",
        value: { message: { typeName: CreateProjectSchema.typeName } },
      });
      expect(context.eventBus().acceptedEventTypes()).not.toContain(
        CommandDispatchedToHandlerSchema.typeName,
      );
    } finally {
      await context.close();
    }
  });

  it("retains one command diagnostic when an admitted handler fails", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("admitted command handler failed");
    const monitored: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        monitored.push(reception.error);
        return reception.markDelivered();
      });
    const diagnostics: SpineEvent[] = [];
    const command = createAggregateCommand("command-diagnostic-failure", "diagnostic-failure");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      ExecutingProjectAggregate.reset(failure);
      await expect(context.commandBus().post(command)).resolves.toBeUndefined();
      await waitForCondition(() => diagnostics.length === 1);

      expect(ExecutingProjectAggregate.assigneeCalls).toBe(1);
      expect(monitored).toEqual([failure]);
      expect(diagnostics).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(diagnostics[0]?.message as never, CommandDispatchedToHandlerSchema),
      ).toMatchObject({ payload: command });
    } finally {
      monitor.mockRestore();
      ExecutingProjectAggregate.reset();
      await context.close();
    }
  });

  it("does not emit command diagnostics for refused or unroutable commands", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createValidatingRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            diagnostics.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await expect(
        context.commandBus().post(createValidatedCommand("refused-diagnostic", "refused", "")),
      ).rejects.toThrow(/validation/i);
      await expect(
        context.commandBus().post(createAggregateCommand("unroutable-diagnostic", "unroutable")),
      ).rejects.toThrow(/dispatcher/i);
      await context.close();

      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("preserves tenant context for aggregate and process-manager command diagnostics", async () => {
    const setup = createTestSetup(true);
    const aggregateDiagnostics: SpineEvent[] = [];
    const aggregate = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            aggregateDiagnostics.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const processManagerDiagnostics: SpineEvent[] = [];
    const processManager = await buildContext(
      BoundedContext.multiTenant("ProcessManagers")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            processManagerDiagnostics.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await aggregate.commandBus().post(createAggregateCommand("diagnostic-a", "same", "A", "a"));
      await aggregate.commandBus().post(createAggregateCommand("diagnostic-b", "same", "B", "b"));
      await processManager
        .commandBus()
        .post(createAggregateCommand("diagnostic-pm", "pm", "PM", "pm-tenant"));
      await waitForCondition(
        () => aggregateDiagnostics.length === 2 && processManagerDiagnostics.length === 1,
      );

      expect(diagnosticTenants(aggregateDiagnostics)).toEqual(["a", "b"]);
      expect(diagnosticTenants(processManagerDiagnostics)).toEqual(["pm-tenant"]);
      expect(
        AnyPacker.tryUnpack(
          processManagerDiagnostics[0]?.message as never,
          CommandDispatchedToHandlerSchema,
        ),
      ).toMatchObject({
        receiver: { typeName: ProjectQueueStateSchema.typeName },
        entityType: { impl: { case: "javaClassName", value: "RoutingProcessManager" } },
      });
    } finally {
      await Promise.all([aggregate.close(), processManager.close()]);
    }
  });

  it("isolates command diagnostic publication failure from admitted handler work", async () => {
    const setup = createTestSetup(true);
    ExecutingProjectAggregate.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            diagnostics.push(event);
            return Promise.reject(new Error("diagnostic dispatch failed"));
          },
        }),
      setup,
    );

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("diagnostic-failure", "failure-id")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(ExecutingProjectAggregate.assigneeCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["failure-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task (applied)",
      });
      expect(diagnostics).toHaveLength(1);
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("writes process-manager commands to a durable inbox before local delivery", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const observed: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            observed.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const command = createAggregateCommand("command-pm-inbox", "pm-inbox", "ProcessManager");

    await context.commandBus().post(command);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
    ).resolves.toEqual([]);
    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
    ).resolves.toMatchObject([
      {
        signalId: "command-pm-inbox",
        label: "HANDLE_COMMAND",
        status: "DELIVERED",
        inboxId: {
          targetId: Identifiers.pack("string", "pm-inbox"),
          targetTypeName: ProjectQueueStateSchema.typeName,
        },
      },
    ]);
    expect(RoutingProcessManager.commandCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-inbox"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-inbox",
        queue: "ProcessManager assigned",
      }),
    );
    await waitForCondition(() => observed.length === 1);
    const stored = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
    const storedCommand = stored[0]?.signal;
    if (storedCommand === undefined) {
      throw new Error("Expected a stored process-manager command signal.");
    }
    const storedEnvelope = AnyPacker.tryUnpack(storedCommand, CommandSchema);
    if (storedEnvelope === undefined) {
      throw new Error("Expected a readable stored process-manager command envelope.");
    }
    expect(storedEnvelope.id).toEqual(command.id);
    expect(storedEnvelope.context).toEqual(command.context);
    expect(AnyPacker.typeName(storedEnvelope.message)).toBe(AnyPacker.typeName(command.message));
    expect(
      storedEnvelope.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(storedEnvelope.message, CreateProjectSchema),
    ).toEqual(
      command.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(command.message, CreateProjectSchema),
    );
  });

  it("rejects a process-manager command with a missing domain ID before handler code", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );

    await expect(
      context.commandBus().post(createAggregateCommand("command-pm-missing-id", "")),
    ).rejects.toBeInstanceOf(CommandValidationError);
    expect(RoutingProcessManager.commandCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: [""] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects idless process-manager commands before route, handler, or Stand write", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createIdlessCommandProcessManagerRepository()),
      setup,
    );

    await expect(
      context.commandBus().post(createIdlessAggregateCommand("pm-idless", "Idless")),
    ).rejects.toBeInstanceOf(CommandValidationError);
    expect(RoutingProcessManager.commandCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-idless"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects blank process-manager command ids before handler or Stand write", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );

    await expect(
      context.commandBus().post(createAggregateCommand("   ", "pm-blank-id", "BlankId")),
    ).rejects.toThrow(/command\.id/i);
    expect(RoutingProcessManager.commandCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-blank-id"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("stores process-manager command state in the command tenant", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(createAggregateCommand("command-pm-tenant", "pm-tenant", "Tenant PM", "tenant-a"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectQueueStateSchema,
          { ids: ["pm-tenant"] },
          { tenantId: createTenantId("tenant-a") },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-tenant",
        queue: "Tenant PM assigned",
      }),
    );
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectQueueStateSchema,
          { ids: ["pm-tenant"] },
          { tenantId: createTenantId("tenant-b") },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects multitenant process-manager handoff without a tenant before inbox write", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new ObservingStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-pm-missing-tenant", "pm-no-tenant")),
    ).rejects.toThrow(/tenant/i);

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("keeps process-manager handoff pending when another worker holds the shard", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const held = new Delivery({
      context: { name: "__System_Delivery__", multitenant: false },
      storageFactory: factory,
    });
    const shard = ShardIndex.single();
    const session = await held.shards.pickUp(
      shard,
      create(WorkerIdSchema, { nodeId: { value: "node-a" }, value: "worker-a" }),
    );
    setup.settings = {
      storageFactory: factory,
      delivery: {
        open: () => undefined,
        close: () => held.close(),
        inbox: held.inbox,
        workRegistry: held.shards,
      } satisfies ServerEnvironmentDelivery,
    };
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("command-pm-preclaimed", "pm-preclaimed")),
      ).resolves.toBeUndefined();

      expect(session).toBeDefined();
      expect(RoutingProcessManager.commandCalls).toBe(0);
      await expect(
        delivery.inbox.read(shard, { statuses: ["TO_DELIVER"], limit: 10 }),
      ).resolves.toMatchObject([{ signalId: "command-pm-preclaimed", status: "TO_DELIVER" }]);
      const s = session;
      if (s === undefined) {
        throw new Error("Expected session.");
      }
    } finally {
      if (session !== undefined) {
        await delivery.shards.release(session);
      }
    }
  });

  it("delivers the exact process-manager row despite older pending backlog", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });

    for (let index = 0; index < 100; index += 1) {
      const hh = String(Math.floor(index / 60)).padStart(2, "0");
      const mm = String(index % 60).padStart(2, "0");
      await storeEntityInboxCommand(
        delivery,
        createAggregateCommand(
          `command-backlog-${String(index).padStart(3, "0")}`,
          `pm-backlog-${String(index).padStart(3, "0")}`,
          `Backlog ${String(index).padStart(3, "0")}`,
        ),
        new Date(`2026-07-08T09:${hh}:${mm}.000Z`),
        BigInt(index + 1),
      );
    }

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-pm-page-target", "pm-page-target", "Page target")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-page-target"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-page-target",
        queue: "Page target assigned",
      }),
    );
    await expect(
      delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER"],
        limit: 200,
      }),
    ).resolves.not.toContainEqual(expect.objectContaining({ signalId: "command-pm-page-target" }));
  });

  it("rejects Entity Inbox delivery when the stored command tenant mismatches delivery tenant", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand(
        "command-pm-tenant-mismatch",
        "pm-tenant-mismatch",
        "Tenant mismatch",
        "tenant-b",
      ),
      new Date("2026-07-08T09:00:00.000Z"),
      1n,
    );

    await expect(target.deliver(received, createTenantId("tenant-a"))).rejects.toThrow(/tenant/i);

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("uses the persisted Entity Inbox target without rerouting the command", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Manual delivery", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireEntityInboxTarget(repository);
    const command = createAggregateCommand("command-pm-route-mismatch", "pm-routed", "Routed");
    const wrongId = await storeEntityInboxCommand(
      delivery,
      command,
      new Date("2026-07-08T09:01:00.000Z"),
      1n,
      {
        targetId: Identifiers.pack("string", "pm-forged"),
      },
    );
    const wrongType = await storeEntityInboxCommand(
      delivery,
      command,
      new Date("2026-07-08T09:02:00.000Z"),
      2n,
      {
        targetTypeName: "forged.ProcessManager",
      },
    );
    const incompatibleId = await storeEntityInboxCommand(
      delivery,
      command,
      new Date("2026-07-08T09:02:30.000Z"),
      3n,
      {
        targetId: Identifiers.pack("int32", 1),
      },
    );

    await expect(target.deliver(wrongId)).resolves.toBeUndefined();
    await expect(target.deliver(wrongType)).rejects.toThrow(/target/i);
    await expect(target.deliver(incompatibleId)).rejects.toThrow(/target ID is incompatible/);

    expect(RoutingProcessManager.commandCalls).toBe(1);
  });

  it("does not call Command interface routing again during delivery", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    let routeCalls = 0;
    const token = MessageInterfaces.define<object, readonly [typeof CreateProjectSchema]>([
      CreateProjectSchema,
    ]);
    const routing = CommandRouting.create<string>().route(token, (message) => {
      routeCalls += 1;
      return message.id;
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository(routing);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    try {
      const delivery = new Delivery({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
      });
      const target = requireEntityInboxTarget(repository);
      const command = createAggregateCommand("command-pm-count", "pm-count", "Counted");
      await context.commandBus().post(command);
      await waitForCondition(() => RoutingProcessManager.commandCalls === 1);
      expect(routeCalls).toBe(1);
      const deliveryCommand = createAggregateCommand(
        "command-pm-count-delivery",
        "pm-count",
        "Counted delivery",
      );
      const received = await storeEntityInboxCommand(
        delivery,
        deliveryCommand,
        new Date("2026-07-08T09:02:15.000Z"),
        1n,
        { targetId: Identifiers.pack("string", "pm-count") },
      );

      await expect(target.deliver(received)).resolves.toBeUndefined();

      expect(routeCalls).toBe(1);
      expect(RoutingProcessManager.commandCalls).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("does not call custom Aggregate routing again for a stored message ID", async () => {
    const setup = createTestSetup(true);
    let routeCalls = 0;
    const routing = CommandRouting.create<TaskId>().route(CreateTaskSchema, (message) => {
      routeCalls += 1;
      if (message.id === undefined) throw new Error("Expected a Task ID.");
      return message.id;
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProjectIdProducingRepository(routing);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    try {
      const delivery = new Delivery({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
      });
      const target = requireEntityInboxTarget(repository);
      const command = createCreateProject("command-message-count", "message-count", "Counted");
      await context.commandBus().post(command);
      await boundedContextAccess.drainDeliveryHandoffs(context);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(TaskSchema, { ids: [create(TaskIdSchema, { value: "message-count" })] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeDefined();
      expect(routeCalls).toBe(1);
      const deliveryCommand = createCreateProject(
        "command-message-count-delivery",
        "message-count",
        "Counted delivery",
      );
      const received = await storeEntityInboxCommand(
        delivery,
        deliveryCommand,
        new Date("2026-07-08T09:02:20.000Z"),
        1n,
        {
          targetId: Identifiers.pack(
            TaskIdSchema,
            create(TaskIdSchema, { value: "message-count" }),
          ),
          targetTypeName: TaskSchema.typeName,
        },
      );

      await expect(target.deliver(received)).resolves.toBeUndefined();

      expect(routeCalls).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("hands off and delivers a composite Command target without rerouting", async () => {
    const setup = createTestSetup(true);
    const id = create(ProjectMilestoneIdSchema, {
      reader: create(UserIdSchema, { value: "command-reader" }),
      number: 42,
    });
    let routeCalls = 0;
    const commandRouting = CommandRouting.create<ProjectMilestoneId>().route(
      AddProjectMilestoneSchema,
      (message) => {
        routeCalls += 1;
        if (message.id === undefined) throw new Error("Expected a composite Command ID.");
        return message.id;
      },
    );
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProjectMilestoneProcessManagerRepository(
      undefined,
      { produces: true },
      commandRouting,
    );
    const context = await buildContext(
      BoundedContext.singleTenant("Composite command").add(repository),
      setup,
    );
    const command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-composite-handoff" }),
      context: admittedCommandContext(),
      message: AnyPacker.pack(
        AddProjectMilestoneSchema,
        create(AddProjectMilestoneSchema, { id, name: "Composite command" }),
      ),
    });
    try {
      await context.commandBus().post(command);
      await boundedContextAccess.drainDeliveryHandoffs(context);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const rows = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
      const stored = rows.find((row) => row.signalId === "command-composite-handoff");
      if (stored === undefined)
        throw new Error("Expected a delivered composite Command inbox row.");

      expect(stored.inboxId.targetTypeName).toBe(ProjectMilestoneWorkflowStateSchema.typeName);
      expect(stored.inboxId.targetId).toEqual(Identifiers.pack(ProjectMilestoneIdSchema, id));
      expect(routeCalls).toBe(1);

      await expect(requireEntityInboxTarget(repository).deliver(stored)).resolves.toBeUndefined();

      expect(routeCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectMilestoneWorkflowStateSchema, { ids: [id] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectMilestoneWorkflowStateSchema, { id, queue: "Composite command" }),
      );
    } finally {
      await context.close();
    }
  });

  it("rejects an empty implicit Command ID during durable Aggregate delivery", async () => {
    const setup = createTestSetup(true);
    DraftProjectAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createDraftProjectAggregateRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Implicit delivery").add(repository),
      setup,
    );
    try {
      const delivery = new Delivery({
        context: { name: "Implicit delivery", multitenant: false },
        storageFactory: factory,
      });
      const received = await storeEntityInboxCommand(
        delivery,
        createDraftProject("implicit-delivery", ""),
        new Date("2026-08-11T10:00:00.000Z"),
        1n,
        {
          targetId: Identifiers.pack("string", "target"),
          targetTypeName: ProjectStateSchema.typeName,
        },
      );

      await expect(requireEntityInboxTarget(repository).deliver(received)).rejects.toBeInstanceOf(
        CommandValidationError,
      );
      expect(DraftProjectAggregate.calls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("rejects empty implicit state IDs before every Entity-family commit", async () => {
    const setup = createTestSetup(true);
    BlankStateIdAggregate.calls = 0;
    BlankStateIdProcessManager.calls = 0;
    BlankStateIdProjection.calls = 0;

    const aggregate = await buildContext(
      BoundedContext.singleTenant("Blank aggregate ID").add(
        createBlankStateIdAggregateRepository(),
      ),
      setup,
    );
    try {
      await expectMonitoredReception(
        setup,
        () =>
          aggregate.commandBus().post(createAggregateCommand("blank-aggregate", "aggregate-id")),
        /Command state transition validation failed/,
      );
      expect(BlankStateIdAggregate.calls).toBeGreaterThan(0);
      await expect(
        aggregate
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["aggregate-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await aggregate.close();
    }

    const processManager = await buildContext(
      BoundedContext.singleTenant("Blank PM ID").add(createBlankStateIdProcessManagerRepository()),
      setup,
    );
    try {
      await expectMonitoredReception(
        setup,
        () => processManager.commandBus().post(createAggregateCommand("blank-pm", "pm-id")),
        /must return a signal/,
      );
      expect(BlankStateIdProcessManager.calls).toBeGreaterThan(0);
      await expect(
        processManager
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await processManager.close();
    }

    const projection = await buildContext(
      BoundedContext.singleTenant("Blank projection ID").add(
        createBlankStateIdProjectionRepository(),
      ),
      setup,
    );
    try {
      await expectMonitoredReception(
        setup,
        () => projection.eventBus().post(createProjectCreated("blank-projection", "projection-id")),
        /state transition validation failed/,
      );
      expect(BlankStateIdProjection.calls).toBeGreaterThan(0);
      await expect(
        projection
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["projection-id"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await projection.close();
    }
  });

  it("reconstructs stored int32 and int64 targets without rerouting", async () => {
    const setup = createTestSetup(true);
    const int32Factory = new InMemoryStorageFactory();
    await configureStorage(setup, int32Factory);
    const int32Repository = createInt32RoutingRepository();
    const int32Context = await buildContext(
      BoundedContext.singleTenant("Numeric int32").add(int32Repository),
      setup,
    );
    const int32Command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-numeric-int32" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        CreateNumberedProjectSchema,
        create(CreateNumberedProjectSchema, { id: 42, name: "Int32" }),
      ),
    });
    const int32Message = await storeEntityInboxCommand(
      new Delivery({
        context: { name: "Numeric int32", multitenant: false },
        storageFactory: int32Factory,
      }),
      int32Command,
      new Date("2026-07-08T09:02:21.000Z"),
      1n,
      {
        targetId: Identifiers.pack("int32", 42),
        targetTypeName: NumberedProjectStateSchema.typeName,
      },
    );

    expect((await int32Repository.routeCommand(int32Command)).entityId).toBe(42);
    await expect(
      requireEntityInboxTarget(int32Repository).deliver(int32Message),
    ).resolves.toBeUndefined();
    await int32Context.close();

    const int64Factory = new InMemoryStorageFactory();
    await configureStorage(setup, int64Factory);
    const int64Repository = createInt64RoutingRepository();
    await buildContext(BoundedContext.singleTenant("Numeric int64").add(int64Repository), setup);
    const int64Command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "command-numeric-int64" }),
      context: create(CommandContextSchema),
      message: AnyPacker.pack(
        ScheduleProjectWorkflowSchema,
        create(ScheduleProjectWorkflowSchema, { id: 42n, queue: "Int64" }),
      ),
    });
    const int64Message = await storeEntityInboxCommand(
      new Delivery({
        context: { name: "Numeric int64", multitenant: false },
        storageFactory: int64Factory,
      }),
      int64Command,
      new Date("2026-07-08T09:02:22.000Z"),
      1n,
      {
        targetId: Identifiers.pack("int64", 42n),
        targetTypeName: ProjectWorkflowStateSchema.typeName,
      },
    );

    expect((await int64Repository.routeCommand(int64Command)).entityId).toBe(42n);
    await expect(
      requireEntityInboxTarget(int64Repository).deliver(int64Message),
    ).resolves.toBeUndefined();
  });

  it("publishes descriptor-typed numeric Entity IDs in system event contexts", async () => {
    const setup = createTestSetup(true);
    const int32Events: SpineEvent[] = [];
    const int32Context = await buildContext(
      BoundedContext.singleTenant("Numeric int32 producer")
        .add(createInt32RoutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityCreatedSchema, EntityStateChangedSchema],
          dispatch: (event) => {
            int32Events.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const int64Events: SpineEvent[] = [];
    const int64Context = await buildContext(
      BoundedContext.singleTenant("Numeric int64 producer")
        .add(createInt64RoutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityCreatedSchema, EntityStateChangedSchema],
          dispatch: (event) => {
            int64Events.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await int32Context.commandBus().post(
        create(CommandSchema, {
          id: create(CommandIdSchema, { uuid: "command-int32-producer" }),
          context: admittedCommandContext(),
          message: AnyPacker.pack(
            CreateNumberedProjectSchema,
            create(CreateNumberedProjectSchema, { id: 42, name: "Int32" }),
          ),
        }),
      );
      await int64Context.commandBus().post(
        create(CommandSchema, {
          id: create(CommandIdSchema, { uuid: "command-int64-producer" }),
          context: admittedCommandContext(),
          message: AnyPacker.pack(
            ScheduleProjectWorkflowSchema,
            create(ScheduleProjectWorkflowSchema, { id: 42n, queue: "Int64" }),
          ),
        }),
      );
      await waitForCondition(() => int32Events.length === 2 && int64Events.length === 2);

      expect(
        int32Events.map(
          (event) =>
            AnyPacker.tryUnpack(event.context?.producerId as never, Int32ValueSchema)?.value,
        ),
      ).toEqual([42, 42]);
      expect(
        int64Events.map(
          (event) =>
            AnyPacker.tryUnpack(event.context?.producerId as never, Int64ValueSchema)?.value,
        ),
      ).toEqual([42n, 42n]);
    } finally {
      await Promise.all([int32Context.close(), int64Context.close()]);
    }
  });

  it("rejects Entity Inbox delivery before the repository is bound to a runtime", async () => {
    const repository = createProcessManagerAssignRepository();
    const target = requireEntityInboxTarget(repository);

    await expect(
      target.deliver({
        id: {
          value: "message-pm-unbound",
          shard: ShardIndex.single(),
        },
        inboxId: {
          targetId: Identifiers.pack("string", "pm-unbound"),
          targetTypeName: ProjectQueueStateSchema.typeName,
        },
        signalId: "command-pm-unbound",
        label: "HANDLE_COMMAND",
        status: "DELIVERED",
        shard: ShardIndex.single(),
        whenReceived: timestampFromDate(new Date("2026-07-08T09:02:30.000Z")),
        version: 1n,
      }),
    ).rejects.toThrow("Entity Inbox delivery requires a bound repository runtime.");
  });

  it("rejects Entity Inbox delivery for UPDATE_SUBSCRIBER messages before handler code", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand("command-pm-update-subscriber", "pm-update-subscriber", "Update"),
      new Date("2026-07-08T09:03:00.000Z"),
      1n,
    );

    await expect(
      target.deliver({
        ...received,
        label: "UPDATE_SUBSCRIBER",
      }),
    ).rejects.toThrow(/does not handle/);

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("rejects Entity Inbox delivery without a signal as invalid payload before handler code", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand("command-pm-no-signal", "pm-no-signal", "No signal"),
      new Date("2026-07-08T09:03:30.000Z"),
      1n,
    );

    const withoutSignal: InboxMessage = {
      id: received.id,
      inboxId: received.inboxId,
      signalId: received.signalId,
      label: received.label,
      status: received.status,
      shard: received.shard,
      whenReceived: received.whenReceived,
      version: received.version,
      ...(received.keepUntil === undefined ? {} : { keepUntil: received.keepUntil }),
    };

    await expect(target.deliver(withoutSignal)).rejects.toThrow(/validation/i);

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("rejects multitenant Entity Inbox delivery without delivery tenant", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand(
        "command-pm-missing-delivery-tenant",
        "pm-missing-delivery-tenant",
        "Tenant metadata",
        "tenant-a",
      ),
      new Date("2026-07-08T09:04:00.000Z"),
      1n,
    );

    await expect(target.deliver(received)).rejects.toThrow(/requires tenantId/);

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("rejects multitenant Entity Inbox delivery when stored command tenant metadata is missing", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand(
        "command-pm-missing-stored-tenant",
        "pm-missing-stored-tenant",
        "Missing tenant metadata",
      ),
      new Date("2026-07-08T09:04:30.000Z"),
      1n,
    );

    await expect(target.deliver(received, createTenantId("tenant-a"))).rejects.toThrow(
      /stored command tenant metadata/,
    );

    expect(RoutingProcessManager.commandCalls).toBe(0);
  });

  it("rejects invalid stored process-manager command payloads before handler code", async () => {
    const setup = createTestSetup(true);
    ValidatingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createValidatingProcessManagerRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createValidatedCommand("command-pm-invalid-delivery", "pm-invalid-delivery", ""),
      new Date("2026-07-08T09:03:00.000Z"),
      1n,
      {
        targetTypeName: ProjectQueueStateSchema.typeName,
      },
    );

    await expect(target.deliver(received)).rejects.toThrow(/validation/i);

    expect(ValidatingProcessManager.commandCalls).toBe(0);
  });

  it("rejects idless Entity Inbox delivery before handler or Stand write", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createIdlessCommandProcessManagerRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createIdlessAggregateCommand("pm-idless-delivery", "Idless delivery"),
      new Date("2026-07-08T09:03:15.000Z"),
      1n,
    );

    await expect(target.deliver(received)).rejects.toThrow("requires command.id");

    expect(RoutingProcessManager.commandCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-idless-delivery"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects blank Entity Inbox delivery command ids before handler or Stand write", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerAssignRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const target = requireEntityInboxTarget(repository);
    const received = await storeEntityInboxCommand(
      delivery,
      createAggregateCommand("   ", "pm-blank-delivery", "Blank delivery"),
      new Date("2026-07-08T09:03:15.000Z"),
      1n,
      { signalId: "pm-blank-delivery-signal" },
    );

    await expect(target.deliver(received)).rejects.toThrow(/command\.id/i);

    expect(RoutingProcessManager.commandCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-blank-delivery"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("appends process-manager command-produced events and records later dispatch failures", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const dispatchAttempted = createSignal();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: () => {
            dispatchAttempted.resolve();
            return Promise.reject(new Error("process-manager command event dispatch failed"));
          },
        }),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context.commandBus().post(createAggregateCommand("command-pm-dispatch", "pm-dispatch")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.commandCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-dispatch"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-dispatch",
        queue: "Task assigned",
      }),
    );
    const stored = await eventStore.read();

    expect(stored).toHaveLength(1);
    expect(stored[0]?.id?.value).toMatch(UUID_PATTERN);
    expect(stored[0]?.context?.timestamp).toBeDefined();
    expect(readReadableProducerId(stored[0])).toBe("pm-dispatch");
    expect(stored[0]?.context?.version).toEqual(create(VersionSchema, { number: 0 }));
    expect(stored[0]?.context?.origin).toEqual({
      case: "pastMessage",
      value: create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(
            CommandIdSchema,
            create(CommandIdSchema, { uuid: "command-pm-dispatch" }),
          ),
          typeName: CreateProjectSchema.typeName,
        }),
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "user-1" }),
        }),
      }),
    });
    await withTimeout(
      dispatchAttempted.promise,
      "process-manager command produced-event dispatch attempt",
    );
    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("does not commit a Process Manager Command state when its produced Event append fails", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new FailingProcessManagerProducedEventFactory(ProjectCreatedSchema.typeName);
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context.commandBus().post(createAggregateCommand("command-pm-fault", "pm-fault")),
    ).resolves.toBeUndefined();
    await withTimeout(factory.failed, "produced Process Manager Event append failure");
    await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
      "forced produced Event append failure",
    );

    expect(RoutingProcessManager.commandCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-fault"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(await eventStore.read()).toEqual([]);
  });

  it("copies the full pre-dispatch Process Manager Version to produced Events", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
    });
    const version = create(VersionSchema, {
      number: 4,
      timestamp: create(TimestampSchema, { seconds: 43n, nanos: 8 }),
    });
    const state = create(ProjectQueueStateSchema, { id: "pm-producer-version", queue: "Before" });
    await storage.writeCurrent({
      entityId: "pm-producer-version",
      state,
      version,
      lifecycle: { archived: false, deleted: false },
    });
    await context.stand().update(ProjectQueueStateSchema, state, { version });

    await context.commandBus().post(createAggregateCommand("pm-producer", "pm-producer-version"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const [event] = await new EventStore({ name: "Tasks", multitenant: false }, factory).read();
    expect(event?.context?.version).toEqual(version);
  });

  it("preserves a pre-existing process manager when a command is rejected", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    await context
      .commandBus()
      .post(createAggregateCommand("command-pm-existing", "pm-rejected", "Persisted"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const stateBeforeRejection = await context
      .stand()
      .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-rejected"] })
      .then((rows) => rows[0]);
    const eventsBeforeRejection = await eventStore.read();

    expect(stateBeforeRejection).toMatchObject({
      state: create(ProjectQueueStateSchema, {
        id: "pm-rejected",
        queue: "Persisted assigned",
      }),
      version: { number: 1 },
    });
    expect(eventsBeforeRejection).toHaveLength(1);

    RoutingProcessManager.reset(
      TaskAlreadyDone.create({
        id: create(GeneratedTaskIdSchema, { value: "pm-rejected" }),
      }),
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-pm-rejected", "pm-rejected", "Already done")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-rejected"] })
        .then((rows) => rows[0]),
    ).resolves.toEqual(stateBeforeRejection);
    const storedEvents = await waitForStoredEvents(eventStore, 2);
    const rejectionEvents = storedEvents.filter((event) => event.context?.rejection !== undefined);
    const [event] = rejectionEvents;

    expect(storedEvents).toHaveLength(eventsBeforeRejection.length + 1);
    expect(rejectionEvents).toHaveLength(1);
    expect(event).toMatchObject({
      context: {
        rejection: {
          command: { id: { uuid: "command-pm-rejected" } },
        },
      },
    });
    expect(event?.id?.value).toMatch(UUID_PATTERN);
    expect(readReadableProducerId(event)).toBe("pm-rejected");
    expect(event?.context?.version).toBeUndefined();
    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
    ).resolves.not.toContainEqual(expect.objectContaining({ signalId: "command-pm-rejected" }));
    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
    ).resolves.toContainEqual(
      expect.objectContaining({
        signalId: "command-pm-rejected",
        label: "HANDLE_COMMAND",
        status: "DELIVERED",
      }),
    );
  });

  it("marks failed process-manager reception delivered by default", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset(new Error("technical process-manager failure"));
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerAssignRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    try {
      await expect(
        context.commandBus().post(createAggregateCommand("command-pm-technical", "pm-technical")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-technical"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(eventStore.read()).resolves.toEqual([]);
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
      ).resolves.toContainEqual(
        expect.objectContaining({
          signalId: "command-pm-technical",
          label: "HANDLE_COMMAND",
          status: "DELIVERED",
        }),
      );
    } finally {
      RoutingProcessManager.reset();
      await context.close();
    }
  });

  it("stores process-manager event inbox rows before invoking event reactors", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createInboxCheckRepo()),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    InboxCheckingProcessManager.reset(delivery);

    await delivery.inbox.receive({
      inboxId: {
        targetId: Identifiers.pack("string", "pm-older"),
        targetTypeName: ProjectQueueStateSchema.typeName,
      },
      signalId: "event-older",
      signal: AnyPacker.pack(EventSchema, createProjectCreated("event-older", "pm-older")),
      label: "REACT_UPON_EVENT",
      status: "TO_DELIVER",
      shard: ShardIndex.single(),
      whenReceived: timestampFromDate(new Date("2026-07-08T09:00:00.000Z")),
      version: 1n,
    });

    expect(
      await delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
    ).toContainEqual(expect.objectContaining({ signalId: "event-older", status: "TO_DELIVER" }));
    await context.eventBus().post(createProjectCreated("event-pm-inbox-first", "pm-inbox-first"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(InboxCheckingProcessManager.eventCalls).toBe(2);
    expect(InboxCheckingProcessManager.sawPendingRow).toBe(true);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-inbox-first"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-inbox-first",
        queue: "Task checked",
      }),
    );
    const delivered = await delivery.inbox.read(ShardIndex.single(), {
      statuses: ["DELIVERED"],
    });
    expect(delivered).toContainEqual(
      expect.objectContaining({
        signalId: "event-pm-inbox-first",
        label: "REACT_UPON_EVENT",
        status: "DELIVERED",
      }),
    );
  });

  it("deduplicates duplicate live process-manager event delivery locally", async () => {
    const setup = createTestSetup(true);
    BlockingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createBlockingPmRepo();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    const event = createProjectCreated("event-pm-duplicate", "pm-duplicate");
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    if (dispatcher === undefined) {
      throw new Error("Expected a process-manager event dispatcher.");
    }

    const first = dispatcher.dispatch(event);
    await waitForCondition(() => BlockingProcessManager.startedCalls === 1);

    const duplicate = dispatcher.dispatch(event);

    await expect(duplicate).resolves.toBeUndefined();
    expect(BlockingProcessManager.completedCalls).toBe(0);

    BlockingProcessManager.release();

    await expect(Promise.all([first, duplicate])).resolves.toEqual([undefined, undefined]);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(BlockingProcessManager.startedCalls).toBe(1);
    expect(BlockingProcessManager.completedCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-duplicate"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-duplicate",
        queue: "Task blocked",
      }),
    );
    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
    ).resolves.toMatchObject([
      {
        signalId: "event-pm-duplicate",
        label: "REACT_UPON_EVENT",
        status: "DELIVERED",
      },
    ]);
  });

  it("exact-drains later process-manager event rows after a failed receptor is marked delivered", async () => {
    const setup = createTestSetup(true);
    SplitRouteProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createSplitPmRepo();
    const routeEvent = repository.routeEvent.bind(repository);

    Object.assign(repository, {
      async routeEvent(event: SpineEvent) {
        const route = await routeEvent(event);
        return {
          ...route,
          entityIds: Object.freeze(["pm-fail", "pm-later"]),
        };
      },
    });

    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const dispatcher = repositoryAccess.eventDispatcher(repository);

    if (dispatcher === undefined) {
      throw new Error("Expected a process-manager event dispatcher.");
    }

    const posted = dispatcher.dispatch(createProjectCreated("event-pm-split", "pm-source"));

    await expect(posted).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(SplitRouteProcessManager.startedIds).toEqual(["pm-fail", "pm-later"]);
    expect(SplitRouteProcessManager.completedIds).toEqual(["pm-later"]);

    const delivered = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
    const failed = delivered.find(
      (message) =>
        message.signalId === "event-pm-split" &&
        message.label === "REACT_UPON_EVENT" &&
        message.status === "DELIVERED" &&
        Identifiers.unpack("string", message.inboxId.targetId) === "pm-fail",
    );
    expect(failed?.inboxId.targetTypeName).toBe(ProjectQueueStateSchema.typeName);
    expect(
      delivered.some(
        (message) => Identifiers.unpack("string", message.inboxId.targetId) === "pm-later",
      ),
    ).toBe(true);

    const later = delivered.find(
      (message) =>
        message.signalId === "event-pm-split" &&
        message.label === "REACT_UPON_EVENT" &&
        message.status === "DELIVERED" &&
        Identifiers.unpack("string", message.inboxId.targetId) === "pm-later",
    );
    expect(later?.inboxId.targetTypeName).toBe(ProjectQueueStateSchema.typeName);
  });

  it("records the first Process Manager recipient batch before a later handoff fails", async () => {
    const setup = createTestSetup(true);
    SplitRouteProcessManager.reset();
    const ids = Array.from({ length: 1_001 }, (_, index) => `batch-${String(index)}`);
    const routing = EventRouting.create<string>().route(ProjectCreatedSchema, () => ids);
    const repository = createSplitPmRepo(routing);
    const factory = new InMemoryStorageFactory();
    const sourceDelivery = new Delivery({
      context: { name: "BatchFailureSource", multitenant: false },
      storageFactory: factory,
    });
    const heldRegistry = new Proxy(sourceDelivery.shards, {
      get(target, property) {
        if (property === "pickUp") return () => Promise.resolve(undefined);
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function"
          ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) as unknown
          : value;
      },
    });
    const remoteFacility: ServerEnvironmentDelivery = {
      open: () => undefined,
      close: () => sourceDelivery.close(),
      inbox: sourceDelivery.inbox,
      workRegistry: heldRegistry,
      source: idleWorkSource,
    };
    setup.settings = {
      storageFactory: factory,
      delivery: remoteFacility,
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const context = await buildContext(
      BoundedContext.singleTenant("BatchFailure").add(repository),
      setup,
    );
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected Process Manager dispatcher.");
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    // The supervised source retains the first batch while another process holds its shard.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls it with the original Inbox instance.
    const receiveAll = LocalEntityInbox.prototype.receiveAll;
    const sizes: number[] = [];
    const eventIdReadsAtHandoff: number[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });
    let eventIdReads = 0;
    const event = createProjectCreated("batch-event", "source");
    const eventId = event.id;
    Object.defineProperty(event, "id", {
      enumerable: true,
      get() {
        eventIdReads++;
        return eventId;
      },
    });
    const handoff = vi
      .spyOn(LocalEntityInbox.prototype, "receiveAll")
      .mockImplementation(async function (this: LocalEntityInbox, delivery, inputs, tenantId) {
        sizes.push(inputs.length);
        eventIdReadsAtHandoff.push(eventIdReads);
        if (sizes.length === 2) throw new Error("later recipient batch failed");
        enteredFirst();
        await firstGate;
        return receiveAll.call(this, delivery, inputs, tenantId);
      });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let receiptTick = 0;
    const previousTime = Time.setProvider({
      currentTime: () =>
        create(TimestampSchema, { seconds: 1_700_000_000n, nanos: receiptTick++ * 1_000 }),
    });
    try {
      const dispatched = dispatcher.dispatch(event);
      await firstEntered;
      const readsWhileFirstPending = eventIdReads;
      await Promise.resolve();
      expect(eventIdReads).toBe(readsWhileFirstPending);
      releaseFirst();
      await expect(dispatched).rejects.toThrow("later recipient batch failed");
      expect(sizes).toEqual([1_000, 1]);
      expect(eventIdReadsAtHandoff[1]).toBeGreaterThan(eventIdReadsAtHandoff[0] ?? 0);
      expect(warning).toHaveBeenCalledTimes(1);
      const stored = await delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER"],
        limit: 1_000,
      });
      expect(stored).toHaveLength(1_000);
      expect(stored.every((row) => row.signalId === "batch-event")).toBe(true);
      expect(stored.map((row) => Identifiers.unpack("string", row.inboxId.targetId))).toEqual(
        ids.slice(0, 1_000),
      );
      expect(SplitRouteProcessManager.startedIds).toEqual([]);
    } finally {
      releaseFirst();
      handoff.mockRestore();
      warning.mockRestore();
      try {
        await context.close();
      } finally {
        Time.setProvider(previousTime);
      }
    }
  });

  it("sends the bounded remote Process Manager batch and preserves earlier rows on failure", async () => {
    const setup = createTestSetup(true);
    SplitRouteProcessManager.reset();
    const ids = Array.from({ length: 1_001 }, (_, index) => `remote-${String(index)}`);
    const routing = EventRouting.create<string>().route(ProjectCreatedSchema, () => ids);
    const repository = createSplitPmRepo(routing);
    const localFactory = new InMemoryStorageFactory();
    const remoteFactory = new InMemoryStorageFactory();
    const remote = new Delivery({
      context: { name: "TransferredBatch", multitenant: false },
      storageFactory: remoteFactory,
    });
    const heldRegistry = new Proxy(remote.shards, {
      get(target, property) {
        if (property === "pickUp") return () => Promise.resolve(undefined);
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function"
          ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) as unknown
          : value;
      },
    });
    let writes = 0;
    const remotePort = new Proxy(remote.inbox, {
      get(target, property) {
        if (property === "receive")
          return async (...args: Parameters<typeof remote.inbox.receive>) => {
            if (++writes === 1_000) throw new Error("remote batch failed");
            return remote.inbox.receive(...args);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function"
          ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) as unknown
          : value;
      },
    });
    const remoteFacility: ServerEnvironmentDelivery = {
      open: () => undefined,
      close: () => remote.close(),
      inbox: remotePort,
      workRegistry: heldRegistry,
      source: idleWorkSource,
    };
    setup.settings = {
      storageFactory: localFactory,
      delivery: remoteFacility,
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const context = await buildContext(
      BoundedContext.singleTenant("RemoteBatch").add(repository),
      setup,
    );
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected Process Manager dispatcher.");
    const previousTime = Time.setProvider({
      currentTime: () => create(TimestampSchema, { seconds: 1_900_000_000n }),
    });
    try {
      await expect(
        dispatcher.dispatch(createProjectCreated("remote-batch-event", "source")),
      ).rejects.toThrow("remote batch failed");
      expect(writes).toBe(1_000);
      expect(warning).toHaveBeenCalledTimes(1);
      const remoteRows = await remote.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER", "DELIVERED"],
        limit: 1_000,
      });
      expect(remoteRows).toHaveLength(999);
      expect(remoteRows.every((row) => row.status === "TO_DELIVER")).toBe(true);
      expect(SplitRouteProcessManager.startedIds).toEqual([]);
    } finally {
      Time.setProvider(previousTime);
      warning.mockRestore();
      await context.close();
    }
  });

  it("suppresses a duplicate Aggregate Event using its delivered Inbox receipt", async () => {
    const setup = createTestSetup(true);
    GuardedAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createGuardedAggregateRepository();
    const routeEvent = repository.routeEvent.bind(repository);
    Object.assign(repository, {
      async routeEvent(event: SpineEvent) {
        const entityIds =
          event.id?.value === "event-aggregate-guarded-other"
            ? ["aggregate-other"]
            : ["aggregate-one", "aggregate-two"];
        return { ...(await routeEvent(event)), entityIds: Object.freeze(entityIds) };
      },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");

    const event = createProjectCreated("event-aggregate-guarded-many", "aggregate-source");
    await dispatcher.dispatch(event);
    await dispatcher.dispatch(
      createProjectCreated("event-aggregate-guarded-other", "aggregate-other"),
    );
    await dispatcher.dispatch(event);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GuardedAggregate.calls).toBe(3);
    await context.close();
  });

  it("retains multi-target Aggregate Event receipts across context replacement", async () => {
    const setup = createTestSetup(true);
    ProducingGuardedAggregate.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const event = createProjectCreated("event-aggregate-restart", "aggregate-restart-source");

    const firstRepository = createProducingGuardedAggregateRepository();
    routeAggregateTargets(firstRepository, ["aggregate-restart-one", "aggregate-restart-two"]);
    const firstContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(firstRepository),
      setup,
    );
    const firstDispatcher = repositoryAccess.eventDispatcher(firstRepository);
    if (firstDispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    await firstDispatcher.dispatch(event);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const firstChildren = (
      await new EventStore({ name: "Tasks", multitenant: false }, factory).read()
    ).filter((stored) => UUID_PATTERN.test(stored.id?.value ?? ""));
    expect(firstChildren).toHaveLength(2);
    expect(firstChildren.map((child) => child.id?.value)).toEqual(
      expect.arrayContaining([expect.any(String), expect.any(String)]),
    );
    const [firstChild, secondChild] = firstChildren;
    expect(firstChild?.id?.value).not.toBe(event.id?.value);
    expect(secondChild?.id?.value).not.toBe(event.id?.value);
    expect(firstChild?.id?.value).not.toBe(secondChild?.id?.value);
    await firstContext.close();

    const secondRepository = createProducingGuardedAggregateRepository();
    routeAggregateTargets(secondRepository, ["aggregate-restart-one", "aggregate-restart-two"]);
    const secondContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(secondRepository),
      setup,
    );
    const secondDispatcher = repositoryAccess.eventDispatcher(secondRepository);
    if (secondDispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    await expect(secondDispatcher.dispatch(event)).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ProducingGuardedAggregate.calls).toBe(2);
    await secondContext.close();
  });

  it("reports a duplicate Event from emitted evidence across repository reload", async () => {
    const setup = createTestSetup(true);
    ProducingGuardedAggregate.reset();
    await configureStorage(setup, new InMemoryStorageFactory());
    const repository = createProducingGuardedAggregateRepository();
    routeAggregateTargets(repository, ["aggregate-direct"]);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const target = requireEntityInboxTarget(repository);
    const stored = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("event-direct-duplicate", "aggregate-source"),
      new Date("2026-07-08T09:05:30.000Z"),
      1n,
      { targetId: "aggregate-direct", targetTypeName: ProjectStateSchema.typeName },
    );

    await target.deliver(stored);
    await expect(target.deliver(stored)).rejects.toMatchObject({
      code: EventValidationError.DUPLICATE_EVENT,
      kind: "event",
    });
    await context.close();
    const restored = createProducingGuardedAggregateRepository();
    routeAggregateTargets(restored, ["aggregate-direct"]);
    const restoredContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(restored),
      setup,
    );
    await expect(requireEntityInboxTarget(restored).deliver(stored)).rejects.toMatchObject({
      code: EventValidationError.DUPLICATE_EVENT,
      kind: "event",
    });
    expect(ProducingGuardedAggregate.calls).toBe(1);
    await restoredContext.close();
  });

  it("reports a duplicate Command after its emitted Event records the typed cause", async () => {
    const setup = createTestSetup(true);
    await configureStorage(setup, new InMemoryStorageFactory());
    const handlers = HandlerMetadataValues.defineArity(
      ProjectAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
      [
        {
          kind: "command-assignment",
          methodName: "createProject",
          parameterCount: 1,
          outcomes: handlerOutcomes([ProjectCreatedSchema]),
        },
      ],
    );
    const repository = new Repository({
      entityType: ProjectAggregate,
      schema: ProjectStateSchema,
      handlers,
      events: [ProjectCreatedSchema],
      doubleDispatchGuard: { depth: 1 },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const target = requireEntityInboxTarget(repository);
    const stored = await storeEntityInboxCommand(
      delivery,
      createContextlessGeneratedCreateProject("command-direct-duplicate", "command-target"),
      new Date("2026-07-08T09:05:30.000Z"),
      1n,
      { targetTypeName: ProjectStateSchema.typeName },
    );

    await target.deliver(stored);
    await expect(target.deliver(stored)).rejects.toMatchObject({
      code: CommandValidationCode.DUPLICATE_COMMAND,
      kind: "command",
    });
    await context.close();
  });

  it("reuses guarded Aggregate Event evidence across one sequential shard drain", async () => {
    const setup = createTestSetup(true);
    const factory = new CountingGuardHistoryFactory();
    await configureStorage(setup, factory);
    const handlers = HandlerMetadataValues.defineArity(
      ProjectAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
      [
        {
          kind: "command-assignment",
          methodName: "createProject",
          parameterCount: 1,
          outcomes: handlerOutcomes([ProjectCreatedSchema]),
        },
      ],
    );
    const repository = new Repository({
      entityType: ProjectAggregate,
      schema: ProjectStateSchema,
      handlers,
      events: [ProjectCreatedSchema],
      doubleDispatchGuard: { depth: 2 },
    });
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "GuardBatch", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireEntityInboxTarget(repository);
    try {
      for (const [index, id] of ["guard-batch-first", "guard-batch-second"].entries()) {
        await storeEntityInboxCommand(
          delivery,
          createContextlessGeneratedCreateProject(id, "guard-batch-target"),
          new Date(1_783_500_000_000 + index),
          BigInt(index + 1),
          { targetTypeName: ProjectStateSchema.typeName },
        );
      }
      expect(
        await delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
      ).toHaveLength(2);
      await expect(
        delivery.run({
          onMessage: async (message) => {
            await target.deliver(message);
          },
        }),
      ).resolves.toEqual({
        status: "COMPLETED",
      });
      expect(factory.guardHistoryReads).toBe(0);
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
      ).resolves.toHaveLength(2);
    } finally {
      await delivery.close();
      await context.close();
    }
  });

  it("shares guarded Event history with depth-one and deeper handler reads", async () => {
    const setup = createTestSetup(true);
    const factory = new CountingGuardHistoryFactory();
    await configureStorage(setup, factory);
    HistoryReadingGuardedAggregate.historyLengths = [];
    HistoryReadingGuardedAggregate.historyIds = [];
    const repository = createHistoryReadingGuardedRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const target = requireEntityInboxTarget(repository);
    try {
      for (const [index, name] of ["seed-one", "seed-two"].entries()) {
        const stored = await storeEntityInboxEvent(
          delivery,
          createProjectCreated(`history-${name}`, "history-target", { name }),
          new Date(1_783_500_000_000 + index),
          BigInt(index + 1),
          { targetTypeName: ProjectStateSchema.typeName },
        );
        await target.deliver(stored);
      }
      factory.guardHistoryReads = 0;
      await factory.appendOrphan(
        createProjectCreated("history-orphan", "history-target", {
          name: "orphan",
          version: create(VersionSchema, { number: 3 }),
        }),
      );
      const inspection = await storeEntityInboxEvent(
        delivery,
        createProjectCreated("history-inspect", "history-target", { name: "inspect" }),
        new Date(1_783_500_000_003),
        3n,
        { targetTypeName: ProjectStateSchema.typeName },
      );
      await target.deliver(inspection);
      expect(HistoryReadingGuardedAggregate.historyLengths).toEqual([1, 3]);
      const [shallowIds, deeperIds] = HistoryReadingGuardedAggregate.historyIds;
      expect(shallowIds).toEqual(deeperIds?.slice(0, 1));
      expect(new Set(deeperIds).size).toBe(3);
      expect(factory.guardHistoryReads).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("retries an Aggregate after an Event was stored without its state", async () => {
    const setup = createTestSetup(true);
    const factory = new OrphanAggregateEventFactory();
    await configureStorage(setup, factory);
    ProducingGuardedAggregate.reset();
    const repository = createProducingGuardedAggregateRepository();
    routeAggregateTargets(repository, ["orphan-state-target"]);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "OrphanRetry", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireEntityInboxTarget(repository);
    try {
      const stored = await storeEntityInboxEvent(
        delivery,
        createProjectCreated("orphan-source", "orphan-state-target"),
        new Date("2026-07-08T09:05:30.000Z"),
        1n,
        { targetId: "orphan-state-target", targetTypeName: ProjectStateSchema.typeName },
      );
      await expect(target.deliver(stored)).rejects.toThrow("forced state commit failure");
      expect(factory.orphanedEvents).toBe(1);
      const states = new CurrentRecordTestStorage({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
        stateSchema: ProjectStateSchema,
      });
      await expect(states.readCurrent("orphan-state-target")).resolves.toBeUndefined();
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
      ).resolves.toHaveLength(1);
      await expect(
        delivery.run({
          onMessage: async (message) => {
            await target.deliver(message);
          },
        }),
      ).resolves.toEqual({
        status: "COMPLETED",
      });
      expect(ProducingGuardedAggregate.calls).toBe(2);
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
      ).resolves.toHaveLength(1);
    } finally {
      await delivery.close();
      await context.close();
    }
  });

  it("retains one Entity storage across repeated repository dispatch and closes it with the context", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");

    try {
      await dispatcher.dispatch(createProjectCreated("retained-event-1", "retained-project"));
      await dispatcher.dispatch(createProjectCreated("retained-event-2", "retained-project"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory.commitCreations).toBe(1);
    } finally {
      await context.close();
    }
    expect(factory.entityCloses).toBe(factory.entityOpens);
  });

  it("upgrades the repository read handle while Stand opens its separate current-read handle", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const reads = repositoryReadAccess.bind(repository);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    try {
      expect(await reads.findIds(ProjectStateQuery.create().build())).toEqual([]);
      expect(factory).toMatchObject({ entityOpens: 1, entityCloses: 0, commitCreations: 0 });
      await dispatcher.dispatch(createProjectCreated("read-before-write", "read-before-write"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory).toMatchObject({ entityOpens: 2, entityCloses: 0, commitCreations: 1 });
      expect(factory.openedStorageScopes).toEqual([
        `${ProjectStateSchema.typeName}:false`,
        `${ProjectStateSchema.typeName}:undefined`,
      ]);
      expect(await reads.findIds(ProjectStateQuery.create().build())).toEqual([]);
    } finally {
      reads.close();
      await context.close();
    }
    expect(factory.entityCloses).toBe(2);
  });

  it("keeps an existing read handle after commit acquisition fails and retries upgrade", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const reads = repositoryReadAccess.bind(repository);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    try {
      expect(await reads.findIds(ProjectStateQuery.create().build())).toEqual([]);
      factory.failCommitOnce = true;
      await expect(
        dispatcher.dispatch(createProjectCreated("upgrade-fail", "upgrade-id")),
      ).resolves.toBeUndefined();
      await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
        "commit acquisition failed",
      );
      expect(factory).toMatchObject({ entityOpens: 1, entityCloses: 0, commitCreations: 1 });
      expect(await reads.findIds(ProjectStateQuery.create().build())).toEqual([]);
      await dispatcher.dispatch(createProjectCreated("upgrade-retry", "upgrade-id"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory).toMatchObject({ entityOpens: 2, entityCloses: 0, commitCreations: 2 });
    } finally {
      reads.close();
      await context.close();
    }
    expect(factory.entityCloses).toBe(2);
  });

  it("retains separate Entity storage per tenant during concurrent dispatch", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");

    try {
      await Promise.all(
        ["tenant-a", "tenant-b"].flatMap((tenant) =>
          ["1", "2"].map((number) =>
            dispatcher.dispatch(
              createProjectCreated(`retained-${tenant}-${number}`, `project-${tenant}-${number}`, {
                importTenantId: tenant,
              }),
            ),
          ),
        ),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory.commitCreations).toBe(2);
    } finally {
      await context.close();
    }
    expect(factory.entityCloses).toBe(factory.entityOpens);
  });

  it("closes a partially acquired Entity storage and retries on the next dispatch", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    factory.failCommitOnce = true;

    try {
      await expect(
        dispatcher.dispatch(createProjectCreated("retained-failure-1", "retry-project")),
      ).resolves.toBeUndefined();
      await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
        "commit acquisition failed",
      );
      expect(factory.entityCloses).toBe(factory.entityOpens);
      await expect(
        dispatcher.dispatch(createProjectCreated("retained-failure-2", "retry-project")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory.commitCreations).toBe(2);
    } finally {
      await context.close();
    }
    expect(factory.entityCloses).toBe(factory.entityOpens);
  });

  it("closes Entity storage when its retained commit handle fails to close", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    await dispatcher.dispatch(createProjectCreated("retained-close-1", "close-project"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    factory.failCommitClose = true;

    await expect(context.close()).rejects.toThrow();
    expect(factory.entityCloses).toBe(factory.entityOpens);
    factory.failCommitClose = false;
    await expectFailedApplicationClose(setup);
  });

  it("reports commit acquisition and Entity cleanup failures together", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    factory.failCommitOnce = true;
    factory.failEntityClose = true;

    const failure = await dispatcher
      .dispatch(createProjectCreated("retained-dual-failure", "dual-failure"))
      .catch((error: unknown) => error);
    expect(failure).toBeUndefined();
    const processingFailure = await serverEnvironmentAccess
      .whenDeliveryIdle(environmentFor(setup))
      .catch((error: unknown) => error);
    expect(processingFailure).toBeInstanceOf(AggregateError);
    expect(
      (processingFailure as AggregateError).errors.map((error: Error) => error.message),
    ).toEqual(["commit acquisition failed", "Entity close failed"]);
    factory.failEntityClose = false;
    await context.close();
    expect(factory.entityCloses).toBe(factory.entityOpens);
  });

  it("attempts Entity close after commit and Entity close both fail", async () => {
    const setup = createTestSetup(true);
    const factory = new RetainedEntityStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
    await dispatcher.dispatch(createProjectCreated("retained-close-both", "close-both"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    factory.failCommitClose = true;
    factory.failEntityClose = true;

    const failure = await context.close().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual(
      expect.arrayContaining(["commit close failed", "Entity close failed"]),
    );
    expect(factory.entityCloses).toBe(factory.entityOpens);
    factory.failCommitClose = false;
    factory.failEntityClose = false;
    await expectFailedApplicationClose(setup);
  });

  it.each([false, true])(
    "attempts every tenant port close after sync commit failure %s",
    async (syncClose) => {
      const setup = createTestSetup(true);
      const factory = new RetainedEntityStorageFactory();
      await configureStorage(setup, factory);
      const repository = createRoutingRepository();
      const context = await buildContext(
        BoundedContext.multiTenant("Tasks").add(repository),
        setup,
      );
      await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
      await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
      const dispatcher = repositoryAccess.eventDispatcher(repository);
      if (dispatcher === undefined) throw new Error("Expected an aggregate event dispatcher.");
      await dispatcher.dispatch(
        createProjectCreated("close-tenant-a", "close-a", { importTenantId: "tenant-a" }),
      );
      await dispatcher.dispatch(
        createProjectCreated("close-tenant-b", "close-b", { importTenantId: "tenant-b" }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      factory.failCommitClose = true;
      factory.failCommitCloseSynchronously = syncClose;
      factory.failEntityClose = true;

      const closing = repositoryAccess.clearRuntime(repository);
      expect(repositoryAccess.clearRuntime(repository)).toBe(closing);
      const failure = await closing.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(
        (failure as AggregateError).errors.map((error: Error) => error.message).sort(),
      ).toEqual([
        "Entity close failed",
        "Entity close failed",
        "commit close failed",
        "commit close failed",
      ]);
      await expect(context.close()).rejects.toThrow();
      expect(factory.entityCloses).toBe(factory.entityOpens);
      factory.failCommitClose = false;
      factory.failEntityClose = false;
      await expectFailedApplicationClose(setup);
    },
  );

  it("checks current tenant membership before direct Agent audit history reads", async () => {
    const setup = createTestSetup(true);
    const index = new TestTenantIndex();
    setup.index = index;
    const agentId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-tenant-history" });
    const repository = createGuardedSupportAgentRepository(agentId, false);
    const context = await buildContext(
      BoundedContext.multiTenant("SupportAudit")
        .add(repository)
        .withAi(
          AiRegistry.create({
            defaultModels: {},
            invocationLimits: {
              operations: 1,
              modelRequests: 1,
              toolCalls: 0,
              recordedReads: 0,
              deadlineMs: 1_000,
              totalInputBytes: 4_000,
              totalOutputBytes: 4_000,
            },
          }),
        )
        .persistSystemEvents(),
      setup,
    );
    const tenantId = createTenantId("audit-tenant");
    await expect(
      repositoryAccess.agentHistory(repository, agentId, { kind: "full" }, { count: 1 }, tenantId),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    await expect(
      repositoryAccess.agentHistoryPage(repository, agentId, { pageSize: 1 }, tenantId),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    const publicHistory = repository.agentHistory(agentId, { tenantId });
    await expect(publicHistory.fullHistory({ pageSize: 1 })).rejects.toMatchObject({
      type: "TENANT_UNKNOWN",
    });
    await index.keep(tenantId);
    await expect(
      repositoryAccess.agentHistory(repository, agentId, { kind: "full" }, { count: 1 }, tenantId),
    ).resolves.toMatchObject({ entries: [] });
    await expect(
      repositoryAccess.agentHistoryPage(repository, agentId, { pageSize: 1 }, tenantId),
    ).resolves.toMatchObject({ items: [] });
    await expect(publicHistory.fullHistory({ pageSize: 1 })).resolves.toMatchObject({ items: [] });
    GuardedSupportAgent.latest = undefined;
    GuardedSupportAgent.reactions = 0;
    const event = SignalEnvelopes.event({
      schema: SupportTicketUpdatedSchema,
      message: create(SupportTicketUpdatedSchema, { agent: agentId, question: "History?" }),
      context: create(EventContextSchema, {
        producerId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        version: create(VersionSchema, { number: 1 }),
        origin: {
          case: "pastMessage",
          value: create(OriginSchema, {
            actorContext: create(ActorContextSchema, { tenantId }),
          }),
        },
      }),
    });
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected Agent Event dispatcher.");
    await dispatcher.dispatch(event);
    await waitForCondition(() => GuardedSupportAgent.reactions === 1);
    const entity = GuardedSupportAgent.restored();
    if (entity === undefined) throw new Error("Expected restored Agent.");
    const lookup = vi.spyOn(index, "contains").mockResolvedValue(false);
    await expect(entity.readAudit()).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    lookup.mockRestore();
    await expect(entity.readAudit()).resolves.toHaveProperty("items");
    await context.close();
    await expect(entity.readAudit()).rejects.toThrow("active runtime");
  });

  it("starts a fresh Inbox deduplication lifetime after environment replacement", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const repository = createGuardedProcessManagerReactRepository();
    const firstFactory = new InMemoryStorageFactory();
    await configureStorage(setup, firstFactory);
    const firstContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(repository),
      setup,
    );
    const event = createProjectCreated("event-guard-rebind", "pm-guard-rebind");

    const firstDispatcher = repositoryAccess.eventDispatcher(repository);
    if (firstDispatcher === undefined)
      throw new Error("Expected a process-manager event dispatcher.");
    await firstDispatcher.dispatch(event);
    await firstContext.close();

    const secondFactory = new InMemoryStorageFactory();
    await configureStorage(setup, secondFactory);
    const secondContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(repository),
      setup,
    );
    const secondDispatcher = repositoryAccess.eventDispatcher(repository);
    if (secondDispatcher === undefined)
      throw new Error("Expected a process-manager event dispatcher.");
    await secondDispatcher.dispatch(event);
    await secondDispatcher.dispatch(event);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.eventCalls).toBe(2);
    await secondContext.close();
  });

  it("does not write a journal marker for failed handler reception", async () => {
    const setup = createTestSetup(true);
    const preJournalFactory = new InMemoryStorageFactory();
    await configureStorage(setup, preJournalFactory);
    const preJournalRepository = createGuardedProcessManagerReactRepository();
    RoutingProcessManager.reset(new Error("handler failed before journal"));
    const preJournalContext = await buildContext(
      BoundedContext.singleTenant("Tasks").add(preJournalRepository),
      setup,
    );
    const preJournalDispatcher = repositoryAccess.eventDispatcher(preJournalRepository);
    if (preJournalDispatcher === undefined)
      throw new Error("Expected a process-manager event dispatcher.");
    const preJournalEvent = createProjectCreated(
      "event-guard-before-journal",
      "pm-guard-before-journal",
    );

    await expect(preJournalDispatcher.dispatch(preJournalEvent)).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    const preJournal = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: preJournalFactory,
      stateSchema: ProjectQueueStateSchema,
    });
    await expect(preJournal.readEvents("pm-guard-before-journal")).resolves.toEqual([]);
    RoutingProcessManager.reset();
    await preJournalDispatcher.dispatch(
      createProjectCreated("event-guard-before-journal-retry", "pm-guard-before-journal"),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(RoutingProcessManager.eventCalls).toBe(1);
    await expect(preJournal.readEvents("pm-guard-before-journal")).resolves.toEqual([]);
    await preJournalContext.close();

    const postJournalFactory = new InMemoryStorageFactory();
    await configureStorage(setup, postJournalFactory);
    const postJournalRepository = createGuardedProcessManagerCommandOnlyRepository();
    let publicationAttempts = 0;
    const postJournalContext = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(postJournalRepository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: () => {
            publicationAttempts++;
            return Promise.reject(new Error("publication failed after journal"));
          },
        }),
      setup,
    );
    const postJournalDispatcher = repositoryAccess.eventDispatcher(postJournalRepository);
    if (postJournalDispatcher === undefined)
      throw new Error("Expected a process-manager event dispatcher.");
    const postJournalEvent = createProjectCreated(
      "event-guard-after-journal",
      "pm-guard-after-journal",
    );

    RoutingProcessManager.reset();
    await expect(postJournalDispatcher.dispatch(postJournalEvent)).resolves.toBeUndefined();
    await postJournalDispatcher.dispatch(
      createProjectCreated("event-guard-after-journal-retry", "pm-guard-after-journal"),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(RoutingProcessManager.commandReactionCalls).toBe(2);
    expect(publicationAttempts).toBe(2);
    const postJournal = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: postJournalFactory,
      stateSchema: ProjectQueueStateSchema,
    });
    await expect(postJournal.readEvents("pm-guard-after-journal")).resolves.toEqual([]);
    await postJournalContext.close();
  });

  it("uses the stored process-manager target and rejects other invalid delivery rows", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerReactRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = new Delivery({
      context: { name: "Delivery fixture", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireEntityInboxTarget(repository);
    const event = createProjectCreated("event-pm-delivery", "pm-delivery");
    const wrongId = await storeEntityInboxEvent(
      delivery,
      event,
      new Date("2026-07-08T09:05:00.000Z"),
      1n,
      { targetId: "pm-other" },
    );
    const wrongType = await storeEntityInboxEvent(
      delivery,
      event,
      new Date("2026-07-08T09:05:01.000Z"),
      2n,
      { signalId: "event-pm-delivery-type", targetTypeName: "OtherPm" },
    );
    await expect(
      storeEntityInboxEvent(delivery, event, new Date("2026-07-08T09:05:02.000Z"), 3n, {
        signalId: "event-pm-delivery-malformed",
        signal: AnyPacker.pack(
          ProjectStateSchema,
          create(ProjectStateSchema, {
            id: "pm-delivery",
            name: "Wrong envelope",
            archived: false,
          }),
        ),
      }),
    ).rejects.toThrow("Inbox delivery label does not match its signal payload.");
    const wrongLabel = await storeEntityInboxEvent(
      delivery,
      event,
      new Date("2026-07-08T09:05:03.000Z"),
      4n,
      { signalId: "event-pm-delivery-label", label: "UPDATE_SUBSCRIBER" },
    );

    await expect(target.deliver(wrongId)).resolves.toBeUndefined();
    await expect(target.deliver(wrongType)).rejects.toThrow(
      "Entity Inbox delivery stored target type does not match the routed repository.",
    );
    await expect(target.deliver(wrongLabel)).rejects.toThrow(
      'Entity Inbox delivery does not handle "UPDATE_SUBSCRIBER" messages.',
    );

    expect(RoutingProcessManager.eventCalls).toBe(1);
  });

  it("routes a Process Manager Event interface once at admission and not during delivery", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    let routeCalls = 0;
    const token = MessageInterfaces.define<object, readonly [typeof ProjectCreatedSchema]>([
      ProjectCreatedSchema,
    ]);
    const eventRouting = EventRouting.create<string>().route(token, (message) => {
      routeCalls += 1;
      return [message.id];
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerReactRepository(eventRouting);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context.eventBus().post(createProjectCreated("event-pm-admission", "pm-admission"));
      await waitForCondition(() => RoutingProcessManager.eventCalls === 1);
      expect(routeCalls).toBe(1);

      const delivery = new Delivery({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
      });
      const messageRow = await storeEntityInboxEvent(
        delivery,
        createProjectCreated("event-pm-delivery-count", "pm-admission"),
        new Date("2026-08-11T04:55:00.000Z"),
        1n,
      );

      await expect(
        requireEntityInboxTarget(repository).deliver(messageRow),
      ).resolves.toBeUndefined();
      expect(routeCalls).toBe(1);
      expect(RoutingProcessManager.eventCalls).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("rejects Process Manager Event delivery with absent or foreign tenant before state changes", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createProcessManagerReactRepository();
    const context = await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    const tenantA = createTenantId("tenant-a");
    await requireTenantDirectory(context.tenantIndex).keep(tenantA);
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireEntityInboxTarget(repository);
    const receivedAt = new Date("2026-08-11T05:00:00.000Z");
    const missingDelivery = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("pm-event-no-delivery", "pm-event-delivery", {
        importTenantId: "tenant-a",
      }),
      receivedAt,
      1n,
    );
    const missingStored = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("pm-event-no-stored", "pm-event-delivery"),
      receivedAt,
      2n,
    );
    const foreignStored = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("pm-event-foreign", "pm-event-delivery", {
        importTenantId: "tenant-b",
      }),
      receivedAt,
      3n,
    );
    try {
      const beforeCalls = RoutingProcessManager.eventCalls;
      const beforeState = await context
        .stand()
        .queryVersioned(
          ProjectQueueStateSchema,
          { ids: ["pm-event-delivery"] },
          {
            tenantId: tenantA,
          },
        )
        .then((rows) => rows[0]?.state);
      expect(beforeState).toBeUndefined();
      await expect(target.deliver(missingDelivery)).rejects.toThrow(/requires tenantId/);
      await expect(target.deliver(missingStored, tenantA)).rejects.toThrow(
        "Entity Inbox delivery requires stored event tenant metadata.",
      );
      await expect(target.deliver(foreignStored, tenantA)).rejects.toThrow(
        "Entity Inbox delivery stored event tenant does not match.",
      );
      expect(RoutingProcessManager.eventCalls).toBe(beforeCalls);
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectQueueStateSchema,
            { ids: ["pm-event-delivery"] },
            {
              tenantId: tenantA,
            },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(beforeState);
      await target.deliver(missingDelivery, tenantA);
      expect(RoutingProcessManager.eventCalls).toBe(beforeCalls + 1);
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectQueueStateSchema,
            { ids: ["pm-event-delivery"] },
            {
              tenantId: tenantA,
            },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ queue: "Task reacted" });
    } finally {
      await context.close();
    }
  });

  it("runs a Process Manager reactor again without a dispatch guard", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createGuardedProcessManagerReactRepository();
    await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const target = requireEntityInboxTarget(repository);
    const stored = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("event-pm-guarded-delivery", "pm-guarded-delivery"),
      new Date("2026-07-08T09:05:30.000Z"),
      1n,
    );

    await target.deliver(stored);
    await target.deliver(stored);

    expect(RoutingProcessManager.eventCalls).toBe(3);
  });

  it("executes process-manager event reactors and stores mutated state in Stand", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerReactRepository()),
      setup,
    );

    await context.eventBus().post(
      createProjectCreated("event-pm-react", "pm-event-react", {
        producerId: "different-producer",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.eventCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-react"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-event-react",
        queue: "Task reacted",
      }),
    );
  });

  it("retains one reactor diagnostic when an admitted Process Manager reactor fails", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("admitted Process Manager reactor failed");
    const monitored: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        monitored.push(reception.error);
        return reception.markDelivered();
      });
    const diagnostics: SpineEvent[] = [];
    const event = createProjectCreated("pm-reactor-diagnostic-failure", "pm-reactor-failure");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerReactRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      RoutingProcessManager.reset(failure);
      await expect(context.eventBus().post(event)).resolves.toBeUndefined();
      await context.close();

      expect(RoutingProcessManager.eventCalls).toBe(1);
      expect(monitored).toEqual([failure]);
      expect(diagnostics).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(diagnostics[0]?.message as never, EventDispatchedToReactorSchema),
      ).toMatchObject({
        receiver: { typeName: ProjectQueueStateSchema.typeName },
        payload: event,
      });
    } finally {
      monitor.mockRestore();
      RoutingProcessManager.reset();
      await context.close();
    }
  });

  it("emits distinct command and reactor diagnostics for a routed Process Manager", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProcessManagerCommandAndReactRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema, EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const command = createAggregateCommand(
      "pm-diagnostic-command",
      "pm-diagnostic",
      "Command",
      "a",
    );
    const event = createProjectCreated("pm-diagnostic-event", "pm-diagnostic", {
      pastMessageTenantId: "a",
    });

    try {
      await context.commandBus().post(command);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await context.eventBus().post(event);
      await waitForCondition(() => diagnostics.length >= 2);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(diagnosticTenants(diagnostics).every((tenantId) => tenantId === "a")).toBe(true);
      const reactor = diagnostics.find(
        (diagnostic) =>
          AnyPacker.typeName(diagnostic.message) === EventDispatchedToReactorSchema.typeName &&
          AnyPacker.tryUnpack(diagnostic.message, EventDispatchedToReactorSchema)?.payload?.id
            ?.value === event.id?.value,
      );
      expect(
        AnyPacker.tryUnpack(reactor?.message as never, EventDispatchedToReactorSchema),
      ).toMatchObject({
        receiver: { typeName: ProjectQueueStateSchema.typeName },
        payload: event,
        entityType: { impl: { case: "javaClassName", value: "RoutingProcessManager" } },
        whenDispatched: reactor?.context?.timestamp,
      });
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectQueueStateSchema,
            { ids: ["pm-diagnostic"] },
            { tenantId: createTenantId("a") },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        queue: "Task reacted",
      });
    } finally {
      await context.close();
    }
  });

  it.each([false, true])(
    "keeps System Event publication separate from domain storage when persistence is %s",
    async (persist) => {
      const setup = createTestSetup(true);
      RoutingProcessManager.reset();
      const factory = new InMemoryStorageFactory();
      await configureStorage(setup, factory);
      const received: SpineEvent[] = [];
      let builder = BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            received.push(event);
            return Promise.resolve();
          },
        });
      if (persist) builder = builder.persistSystemEvents();
      const context = await buildContext(builder, setup);
      const systemStore = new EventStore(
        { name: "Tasks_System", multitenant: false },
        factory,
        EventStoreGroups.forContext("Tasks_System", "system"),
      );
      const domainStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

      try {
        await context
          .commandBus()
          .post(createAggregateCommand("command-system-fault", "pm-system-fault"));
        await waitForCondition(() => received.length === 1);
        expect(received).toHaveLength(1);
        const first = received[0];
        if (first === undefined) throw new Error("Expected a dispatched System Event.");
        for (const event of received)
          expect(toBinary(EventSchema, event)).toEqual(toBinary(EventSchema, first));
        expect(RoutingProcessManager.commandCalls).toBe(1);
        const saved = await systemStore.read();
        const systemId = received[0]?.id?.value;
        if (systemId === undefined) throw new Error("Expected a dispatched System Event ID.");
        const matched = saved.filter((event) => event.id?.value === systemId);
        expect(matched).toHaveLength(persist ? 1 : 0);
        expect(
          await domainStore.read({ ids: [create(EventIdSchema, { value: systemId })] }),
        ).toEqual([]);
        if (persist) expect(matched[0]).toEqual(received[0]);
        expect(RoutingProcessManager.commandCalls).toBe(1);
      } finally {
        await context.close();
      }
    },
  );

  it("does not append a domain Event passed to persisted System publication", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const received: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            received.push(event);
            return Promise.resolve();
          },
        })
        .persistSystemEvents(),
      setup,
    );
    const stored = new EventStore(
      { name: "Tasks_System", multitenant: false },
      factory,
      EventStoreGroups.forContext("Tasks_System", "system"),
    );
    const domainEvent = createProjectCreated("not-a-system-event", "task-1");
    const missingPayload = create(EventSchema, {
      id: create(EventIdSchema, { value: "missing-system-payload" }),
    });

    try {
      await boundedContextAccess.postSystemEvent(context, domainEvent);
      await boundedContextAccess.postSystemEvent(context, missingPayload);
      expect(await stored.read()).toEqual([]);
      expect(received).toEqual([]);
    } finally {
      await context.close();
      await stored.close();
    }
  });

  it("does not retry a failed System Event append", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new FailingProcessManagerProducedEventFactory(
      CommandDispatchedToHandlerSchema.typeName,
      EventStoreGroups.forContext("Tasks_System", "system").name,
      1,
    );
    await configureStorage(setup, factory);
    const received: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [CommandDispatchedToHandlerSchema],
          dispatch: (event) => {
            received.push(event);
            return Promise.resolve();
          },
        })
        .persistSystemEvents(),
      setup,
    );
    const stored = new EventStore(
      { name: "Tasks_System", multitenant: false },
      factory,
      EventStoreGroups.forContext("Tasks_System", "system"),
    );
    try {
      await context
        .commandBus()
        .post(createAggregateCommand("command-system-fault", "pm-system-fault"));
      await withTimeout(factory.failed, "System append failure");
      await context.close();
      expect(factory.failedEvents).toHaveLength(1);
      expect(received).toHaveLength(0);
      expect(
        (await stored.read()).filter(
          (event) =>
            AnyPacker.typeName(event.message) === CommandDispatchedToHandlerSchema.typeName,
        ),
      ).toHaveLength(0);
      expect(RoutingProcessManager.commandCalls).toBe(1);
    } finally {
      await stored.close();
    }
  });

  it("does not emit reactor diagnostics without a matched reactor", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(createProjectCreated("pm-no-reactor", "pm-no-reactor"));
      await context.close();

      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("isolates reactor diagnostic publication failure from Process Manager work", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerReactRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToReactorSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.reject(new Error("reactor diagnostic dispatch failed"));
          },
        }),
      setup,
    );

    try {
      await expect(
        context.eventBus().post(createProjectCreated("pm-reactor-failure", "pm-reactor-failure")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(RoutingProcessManager.eventCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-reactor-failure"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        queue: "Task reacted",
      });
      expect(diagnostics).toHaveLength(1);
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("keeps committed process-manager event transitions usable when a Stand subscriber throws", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createProcessManagerReactRepository()),
      setup,
    );
    let notifications = 0;
    const subscriberErrors: Error[] = [];
    await context.stand().subscribe(ProjectQueueStateSchema, {
      next: () => {
        notifications++;
        throw new Error("process-manager event subscriber failed");
      },
      error: (error) => {
        subscriberErrors.push(error);
      },
    });

    try {
      await expect(
        context.eventBus().post(createProjectCreated("event-pm-subscriber-1", "pm-subscriber")),
      ).resolves.toBeUndefined();
      await expect(
        context
          .eventBus()
          .post(
            createProjectCreated("event-pm-subscriber-2", "pm-subscriber", { name: "Follow-up" }),
          ),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(RoutingProcessManager.eventCalls).toBe(2);
      expect(notifications).toBe(1);
      expect(subscriberErrors).toHaveLength(1);
      expect(subscriberErrors[0]?.message).toBe("process-manager event subscriber failed");
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-subscriber"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectQueueStateSchema, {
          id: "pm-subscriber",
          queue: "Follow-up reacted",
        }),
      );
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("posts commands produced by process-manager event commanding after state commit", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProcessManagerEventRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const sourceActorContext = create(ActorContextSchema, {
      tenantId: createTenantId("tenant-command"),
    });
    const sourceGrandOrigin = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "past-command" })),
        typeName: CreateProjectSchema.typeName,
      }),
      actorContext: sourceActorContext,
    });

    await context.eventBus().post(
      createProjectCreated("event-pm-command", "pm-event-command", {
        pastMessageTenantId: "tenant-command",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.commandReactionCalls).toBe(1);
    await waitForCondition(() => commands.length === 1);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.id?.uuid).toMatch(/.+/);
    expect(commands[0]?.context?.actorContext).toEqual(sourceActorContext);
    expect(commands[0]?.context?.origin).toEqual(
      create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "event-pm-command" })),
          typeName: ProjectCreatedSchema.typeName,
        }),
        actorContext: sourceActorContext,
        grandOrigin: sourceGrandOrigin,
      }),
    );
    const producedMessage = commands[0]?.message;
    if (producedMessage === undefined) {
      throw new Error("Expected a process-manager produced command message.");
    }
    expect(AnyPacker.tryUnpack(producedMessage, CreateProjectSchema)).toEqual(
      create(CreateProjectSchema, {
        id: "pm-event-command",
        name: "Task follow-up command",
      }),
    );
  });

  it("drains a noticed Process Manager Event before its held same-shard Command", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    const borrowed = new Delivery({
      context: { name: "SupervisedPmSource", multitenant: false },
      storageFactory: factory,
    });
    const notice = Promise.withResolvers<ShardIndex>();
    const remoteFacility: ServerEnvironmentDelivery = {
      open: () => undefined,
      close: () => borrowed.close(),
      inbox: borrowed.inbox,
      workRegistry: borrowed.shards,
      source: {
        async *observeAvailableShards({ signal } = {}) {
          const announced = await Promise.race([
            notice.promise,
            new Promise<undefined>((resolve) => {
              if (signal?.aborted) {
                resolve(undefined);
                return;
              }
              signal?.addEventListener(
                "abort",
                () => {
                  resolve(undefined);
                },
                { once: true },
              );
            }),
          ]);
          if (announced === undefined) return;
          yield announced;
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
        },
      },
    };
    setup.settings = {
      storageFactory: factory,
      delivery: remoteFacility,
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    HeldSupervisedPmAggregate.completed = 0;
    HeldSupervisedPmAggregate.entered = () => {
      entered.resolve(undefined);
    };
    HeldSupervisedPmAggregate.release = release.promise;
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerEventRepository())
        .add(
          new Repository({
            entityType: HeldSupervisedPmAggregate,
            schema: ProjectStateSchema,
            handlers: EntityHandlers.define(
              HeldSupervisedPmAggregate,
              ProjectStateSchema,
              (builder) => [builder.assign(CreateProjectSchema, "createProject")],
            ),
          }),
        ),
      setup,
    );
    try {
      await context.eventBus().post(createProjectCreated("supervised-pm-event", "supervised-pm"));
      notice.resolve(ShardIndex.single());
      await entered.promise;
      const rows = await borrowed.inbox.read(ShardIndex.single(), {
        statuses: ["DELIVERED"],
        limit: 100,
      });
      expect(rows.some((row) => row.signalId === "supervised-pm-event")).toBe(true);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["supervised-pm"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(
        create(ProjectQueueStateSchema, { id: "supervised-pm", queue: "Task commanded" }),
      );
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["supervised-pm"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      const closing = context.close();
      release.resolve(undefined);
      await closing;
      expect(HeldSupervisedPmAggregate.completed).toBe(1);
    } finally {
      release.resolve(undefined);
      await context.close();
      HeldSupervisedPmAggregate.entered = undefined;
      HeldSupervisedPmAggregate.release = undefined;
    }
  });

  it("rejects missing source event ids before process-manager command reactions mutate state", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const commands: SpineCommand[] = [];
    const repository = createProcessManagerEventRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const eventDispatcher = repositoryAccess.eventDispatcher(repository);
    const sourceEvent = createProjectCreated("event-unused", "pm-event-command-missing-id");
    const idlessEvent = create(EventSchema, {
      context: sourceEvent.context,
      message: sourceEvent.message,
    });

    if (eventDispatcher === undefined) {
      throw new Error("Expected a process-manager event dispatcher.");
    }

    await expect(eventDispatcher.dispatch(idlessEvent)).rejects.toThrow(/event(?:\.id| ID)/i);

    expect(RoutingProcessManager.eventCalls).toBe(0);
    expect(RoutingProcessManager.commandReactionCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-command-missing-id"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(commands).toEqual([]);
  });

  it("routes process-manager command reactions by the first event field even when producer ID differs", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerCommandOnlyRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context.eventBus().post(
      createProjectCreated("event-pm-command-producer", "pm-first-field", {
        producerId: "different-producer",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.eventCalls).toBe(0);
    expect(RoutingProcessManager.commandReactionCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-first-field"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-first-field",
        queue: "Task commanded",
      }),
    );
    expect(commands).toHaveLength(1);
    const producedMessage = commands[0]?.message;
    if (producedMessage === undefined) {
      throw new Error("Expected a process-manager produced command message.");
    }
    expect(AnyPacker.tryUnpack(producedMessage, CreateProjectSchema)).toEqual(
      create(CreateProjectSchema, {
        id: "pm-first-field",
        name: "Task follow-up command",
      }),
    );
  });

  it("appends process-manager event-produced events and records later dispatch failures", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const dispatchAttempted = createSignal();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerEventProducingRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: () => {
            dispatchAttempted.resolve();
            return Promise.reject(new Error("process-manager event dispatch failed"));
          },
        }),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const errors: { readonly message: string; readonly facts: Record<string, unknown> }[] = [];
    boundedContextAccess.installLogger(context, {
      withMetadata: (facts: Record<string, unknown>) => ({
        error: (message: string) => errors.push({ message, facts }),
      }),
    } as unknown as ILogLayer);

    await expect(
      context.eventBus().post(createProjectCreated("event-pm-produce", "pm-event-produce")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.eventCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-produce"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-event-produce",
        queue: "Task evented",
      }),
    );
    await withTimeout(
      dispatchAttempted.promise,
      "process-manager event produced-event dispatch attempt",
    );
    const stored = await eventStore.read();
    storedSourceAndFreshChild(stored, "event-pm-produce");
    expect("storedEventDispatchFailures" in context).toBe(false);
    await waitForCondition(() => errors.length === 1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message: "Produced signal handling failed.",
      facts: {
        contextName: "Tasks",
        eventType: ProjectRegisteredSchema.typeName,
        errorName: "Error",
        operation: "signal_publisher.handle",
        reasonCode: "handled_failure",
      },
    });
    expect(typeof errors[0]?.facts.eventId).toBe("string");
    expect(JSON.stringify(errors)).not.toContain("process-manager event dispatch failed");
  });

  it("does not commit a Process Manager Event reaction state when its produced Event append fails", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new FailingProcessManagerProducedEventFactory(ProjectRegisteredSchema.typeName);
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerEventProducingRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: () => Promise.resolve(),
        }),
      setup,
    );
    const source = createProjectCreated("event-pm-source-fault", "pm-event-fault");
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await context
      .eventBus()
      .post(source)
      .catch(() => undefined);
    await withTimeout(factory.failed, "produced Process Manager Event reaction append failure");

    expect(RoutingProcessManager.eventCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-fault"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(await eventStore.read()).toEqual([source]);
  });

  it("rejects blank source event ids before process-manager event reactions mutate state", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const dispatchedEventIds: string[] = [];
    const repository = createProcessManagerEventProducingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: (event) => {
            dispatchedEventIds.push(event.id?.value ?? "");
            return Promise.resolve();
          },
        }),
      setup,
    );
    const eventDispatcher = repositoryAccess.eventDispatcher(repository);

    if (eventDispatcher === undefined) {
      throw new Error("Expected a process-manager event dispatcher.");
    }

    await expect(
      eventDispatcher.dispatch(createProjectCreated("   ", "pm-event-produce-blank-id")),
    ).rejects.toThrow(/event ID/i);

    expect(RoutingProcessManager.eventCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-produce-blank-id"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(dispatchedEventIds).toEqual([]);
  });

  it("stores process-manager state and produced events when a later produced command fails", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const eventDispatches: string[] = [];
    const commandDispatches: string[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerMixedEventRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: (event) => {
            eventDispatches.push(event.id?.value ?? "");
            return Promise.resolve();
          },
        })
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commandDispatches.push(command.id?.uuid ?? "");
            return Promise.reject(new Error("mixed process-manager command dispatch failed"));
          },
        }),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context.eventBus().post(createProjectCreated("event-pm-mixed", "pm-event-mixed")),
    ).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(RoutingProcessManager.eventCalls).toBe(1);
    expect(RoutingProcessManager.commandReactionCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-event-mixed"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectQueueStateSchema, {
        id: "pm-event-mixed",
        queue: "Task commanded",
      }),
    );
    await waitForCondition(() => commandDispatches.length === 1);
    expect(commandDispatches).toHaveLength(1);
    expect(commandDispatches[0]).toMatch(/.+/);
    await waitForCondition(() => eventDispatches.length === 1);
    const stored = await eventStore.read();
    storedSourceAndFreshChild(stored, "event-pm-mixed");
    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("rejects a malformed later Process Manager Command before any Event or state persists", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    RoutingProcessManager.malformedProducedCommand = true;
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const emitted: SpineEvent[] = [];
    const repository = createProcessManagerMixedEventRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: (event) => {
            emitted.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
    const stored = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("event-pm-malformed-command", "pm-malformed-command"),
      new Date("2026-08-11T04:55:00.000Z"),
      1n,
    );
    expect(() =>
      AnyPacker.pack(CreateProjectSchema, malformedCreateProjectCommand("invalid")),
    ).toThrow("malformed produced Command payload");

    try {
      await expect(requireEntityInboxTarget(repository).deliver(stored)).rejects.toThrow(
        "Validation runtime failed.",
      );
      expect(RoutingProcessManager.commandReactionCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-malformed-command"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(eventStore.read()).resolves.toEqual([]);
      expect(emitted).toEqual([]);
    } finally {
      RoutingProcessManager.reset();
      await context.close();
    }
  });

  it("executes projection event subscribers and records latest state in Stand", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );

    await context.eventBus().post(
      createProjectCreated("event-projected", "task-projected", {
        actorId: "projection-reader",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
    expect(ExecutingTaskProjection.actorIds).toEqual(["projection-reader"]);
    if (ExecutingTaskProjection.lastEntity === undefined)
      throw new Error("Expected subscriber Projection instance.");
    expect(entityHistoryAccess.currentActor(ExecutingTaskProjection.lastEntity)).toBeUndefined();
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-projected"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({
      state: {
        id: "task-projected",
        name: "Task (projected)",
        priority: 2,
      },
      version: { number: 1 },
    });
  });

  it("selects one filtered projection subscriber before its fallback", async () => {
    const setup = createTestSetup(true);
    FilteredTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Filtered projections").add(createFilteredProjectionRepository()),
      setup,
    );

    try {
      await context.eventBus().post(
        createProjectCreated("event-filtered-announcements", "filtered-announcements", {
          name: "announcements",
        }),
      );
      await context
        .eventBus()
        .post(
          createProjectCreated("event-filtered-general", "filtered-general", { name: "general" }),
        );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(FilteredTaskProjection.calls).toEqual([
        "announcements:announcements",
        "fallback:general",
      ]);
    } finally {
      await context.close();
    }
  });

  it("constructs Event filters with a snapshotted custom message stringifier", () => {
    const stringifiers = new StringifierRegistry();
    stringifiers.register(ProjectSequenceIdSchema, {
      fromString: (value) =>
        create(ProjectSequenceIdSchema, { value: BigInt(value.replace(/^id:/, "")) }),
      toString: (value) => `id:${String(value.value)}`,
    });
    const handlers = HandlerMetadataValues.defineArity(
      SequencedProjectOverview,
      SequencedProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SequencedProjectOverviewCreatedSchema, "subscribeState")],
      [
        {
          kind: "event-subscription",
          methodName: "subscribeState",
          parameterCount: 1,
          origin: "domestic",
          where: { eventField: "id", equals: "id:42" },
        },
      ],
    );

    expect(
      () =>
        new Repository({
          entityType: SequencedProjectOverview,
          schema: SequencedProjectOverviewStateSchema,
          handlers,
          stringifierRegistry: stringifiers,
        }),
    ).not.toThrow();
  });

  it("selects one filtered Aggregate Event reactor before its fallback", async () => {
    const setup = createTestSetup(true);
    FilteredEventAggregate.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Filtered aggregates")
        .add(createFilteredAggregateRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectRegisteredSchema],
          dispatch: () => Promise.resolve(),
        }),
      setup,
    );

    try {
      await context.eventBus().post(
        createProjectCreated("event-filtered-aggregate-one", "filtered-aggregate-one", {
          name: "announcements",
        }),
      );
      await context.eventBus().post(
        createProjectCreated("event-filtered-aggregate-two", "filtered-aggregate-two", {
          name: "general",
        }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(FilteredEventAggregate.calls).toEqual([
        "announcements:announcements",
        "fallback:general",
      ]);
    } finally {
      await context.close();
    }
  });

  it("filters Process Manager Event and command reactions independently", async () => {
    const setup = createTestSetup(true);
    FilteredProcessManager.reset();
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Filtered process managers")
        .add(createFilteredProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(
        createProjectCreated("event-filtered-pm-one", "filtered-pm-one", {
          name: "announcements",
        }),
      );
      await context
        .eventBus()
        .post(
          createProjectCreated("event-filtered-pm-two", "filtered-pm-two", { name: "general" }),
        );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(FilteredProcessManager.calls).toEqual([
        "react-announcements:announcements",
        "command-announcements:announcements",
        "react-fallback:general",
        "command-fallback:general",
      ]);
      expect(commands).toHaveLength(2);
    } finally {
      await context.close();
    }
  });

  it("emits a System subscriber-dispatch diagnostic after projection admission", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const event = createProjectCreated("subscriber-diagnostic", "subscriber-id");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(event);
      await waitForCondition(() => diagnostics.length === 1);

      const diagnostic = AnyPacker.tryUnpack(
        diagnostics[0]?.message,
        EventDispatchedToSubscriberSchema,
      );
      expect(diagnostic).toMatchObject({
        receiver: { typeName: ProjectOverviewStateSchema.typeName },
        payload: event,
        entityType: { impl: { case: "javaClassName", value: "ExecutingTaskProjection" } },
        whenDispatched: diagnostics[0]?.context?.timestamp,
      });
      expect(diagnostics[0]?.context?.origin).toMatchObject({
        case: "pastMessage",
        value: { message: { typeName: ProjectCreatedSchema.typeName } },
      });
      expect(context.eventBus().acceptedEventTypes()).not.toContain(
        EventDispatchedToSubscriberSchema.typeName,
      );
    } finally {
      await context.close();
    }
  });

  it("retains one subscriber diagnostic when an admitted subscriber fails", async () => {
    const setup = createTestSetup(true);
    const failure = new Error("admitted projection subscriber failed");
    const monitored: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        monitored.push(reception.error);
        return reception.markDelivered();
      });
    const diagnostics: SpineEvent[] = [];
    const event = createProjectCreated(
      "subscriber-diagnostic-failure",
      "subscriber-diagnostic-failure",
    );
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createThrowingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      ThrowingTaskProjection.reset(failure);
      await expect(context.eventBus().post(event)).resolves.toBeUndefined();
      await waitForCondition(() => diagnostics.length === 1);

      expect(diagnostics).toHaveLength(1);
      expect(monitored).toEqual([failure]);
      expect(
        AnyPacker.tryUnpack(diagnostics[0]?.message as never, EventDispatchedToSubscriberSchema),
      ).toMatchObject({ payload: event });
    } finally {
      monitor.mockRestore();
      ThrowingTaskProjection.reset();
      await context.close();
    }
  });

  it("keeps subscriber diagnostics tenant-scoped and emits them for catch-up delivery", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(
        createProjectCreated("subscriber-tenant", "subscriber-id", {
          pastMessageTenantId: "tenant-a",
        }),
      );
      await waitForCondition(() => diagnostics.length === 1);
      expect(diagnosticTenants(diagnostics)).toEqual(["tenant-a"]);

      diagnostics.splice(0);
      ExecutingTaskProjection.reset();
      await expect(
        context.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
      ).resolves.toMatchObject({
        processedEventCount: 1,
      });
      await waitForCondition(() => diagnostics.length === 1);
      expect(diagnosticTenants(diagnostics)).toEqual(["tenant-a"]);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("does not emit subscriber diagnostics before projection subscriber admission", async () => {
    const setup = createTestSetup(true);
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.eventBus().post(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "subscriber-unmatched" }),
          context: create(EventContextSchema, { timestamp: Time.currentTime() }),
          message: AnyPacker.pack(
            ProjectPriorityChangedSchema,
            create(ProjectPriorityChangedSchema, { id: 7 }),
          ),
        }),
      );
      await context.close();

      expect(diagnostics).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("does not emit subscriber diagnostics when a default Event has no producer", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createRoutingRepository())
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await expect(
        context
          .eventBus()
          .post(createProducerlessProjectCreated("subscriber-routing-refusal", "first-field-task")),
      ).rejects.toThrow(/producer ID/i);
      await context.close();

      expect(diagnostics).toEqual([]);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("isolates subscriber diagnostic publication failure from projection work", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const diagnostics: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EventDispatchedToSubscriberSchema],
          dispatch: (diagnostic) => {
            diagnostics.push(diagnostic);
            return Promise.reject(new Error("subscriber diagnostic dispatch failed"));
          },
        }),
      setup,
    );

    try {
      await expect(
        context.eventBus().post(createProjectCreated("subscriber-failure", "subscriber-failure")),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["subscriber-failure"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "Task (projected)",
      });
      expect(diagnostics).toHaveLength(1);
      expect("storedEventDispatchFailures" in context).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("does not expose projection state when its atomic commit fails", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new FailingEntityCommitStorageFactory();
    await configureStorage(setup, factory);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
            EntityUnarchivedSchema,
            EntityDeletedSchema,
            EntityRestoredSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const monitor = vi.spyOn(DeliveryMonitor.prototype, "onReceptionFailure");
    try {
      await expect(
        context
          .eventBus()
          .post(createProjectCreated("projection-commit-fails", "projection-fails")),
      ).resolves.toBeUndefined();
      await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
        "forced Entity commit failure",
      );
      expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
      expect(monitor).not.toHaveBeenCalled();
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["projection-fails"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      expect(changes).toEqual([]);
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      await expect(
        delivery.inbox.read(ShardIndex.single(), { statuses: ["TO_DELIVER"] }),
      ).resolves.toContainEqual(
        expect.objectContaining({ signalId: "projection-commit-fails", status: "TO_DELIVER" }),
      );
    } finally {
      monitor.mockRestore();
      await context.close();
    }
  });

  it("does not expose aggregate state or state notifications when its atomic commit throws", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const factory = new FailingEntityCommitStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
            EntityUnarchivedSchema,
            EntityDeletedSchema,
            EntityRestoredSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("aggregate-commit-fails", "aggregate-fails")),
    ).resolves.toBeUndefined();
    await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
      "forced Entity commit failure",
    );
    await expect(
      context
        .stand()
        .queryVersioned(ProjectStateSchema, { ids: ["aggregate-fails"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(changes).toEqual([]);
  });

  it("does not expose process-manager state or follow-ups when its atomic commit fails", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const factory = new FailingEntityCommitStorageFactory();
    await configureStorage(setup, factory);
    const dispatched: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: (event) => {
            dispatched.push(event);
            return Promise.resolve();
          },
        })
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            dispatched.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await expect(
      context.commandBus().post(createAggregateCommand("pm-commit-fails", "pm-fails")),
    ).resolves.toBeUndefined();
    await expect(serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup))).rejects.toThrow(
      "forced Entity commit failure",
    );
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-fails"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(dispatched).toEqual([]);
  });

  it("publishes a committed aggregate state change after durable persistence", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.commandBus().post(createAggregateCommand("command-state-change", "changed"));

      await waitForCondition(() => changes.length >= 1);
      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityStateChangedSchema.typeName,
      ]);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        message: { typeUrl: `p/${EntityStateChangedSchema.typeName}` },
        context: { origin: { case: "pastMessage" } },
      });
      const event = changes[0];
      if (event?.message === undefined) {
        throw new Error("Expected the committed state change event.");
      }
      const change = AnyPacker.tryUnpack(event.message, EntityStateChangedSchema);
      expect(change).toMatchObject({
        entity: { typeName: ProjectStateSchema.typeName },
        signalId: [{ typeName: CreateProjectSchema.typeName }],
        newState: { typeUrl: `p/${ProjectStateSchema.typeName}` },
        newVersion: { number: 1 },
      });
      if (change?.newState === undefined) {
        throw new Error("Expected the committed state in the change event.");
      }
      expect(AnyPacker.tryUnpack(change.newState, ProjectStateSchema)).toMatchObject({
        id: "changed",
        name: "Task (applied)",
      });
      expect(context.eventBus().acceptedEventTypes()).not.toContain(
        EntityStateChangedSchema.typeName,
      );
    } finally {
      await context.close();
    }
  });

  it("publishes created before state-changed after the first committed aggregate transition", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityCreatedSchema, EntityStateChangedSchema],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );

    try {
      await context.commandBus().post(createAggregateCommand("created-first", "created-id"));
      await waitForCondition(() => changes.length === 2);

      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityCreatedSchema.typeName,
        EntityStateChangedSchema.typeName,
      ]);
      expect(AnyPacker.tryUnpack(changes[0]?.message as never, EntityCreatedSchema)).toMatchObject({
        entity: { typeName: ProjectStateSchema.typeName },
        kind: 1,
      });
    } finally {
      await context.close();
    }
  });

  it("uses each lifecycle envelope timestamp for its payload under an advancing clock", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    let clockTick = 0;
    const previous = Time.setProvider({
      currentTime: () => create(TimestampSchema, { seconds: 1n, nanos: clockTick++ * 1_000 }),
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("clock-created", "clock-id"));
      await waitForCondition(() => changes.length === 2);
      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityCreatedSchema.typeName,
        EntityStateChangedSchema.typeName,
      ]);
      const stateChanged = AnyPacker.tryUnpack(changes[1]?.message, EntityStateChangedSchema);
      expect(stateChanged?.when).toEqual(changes[1]?.context?.timestamp);
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("clock-archive", "clock-id", "archive-lifecycle"));
      await waitForCondition(() => changes.length >= 1);
      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityArchivedSchema.typeName,
      ]);
      const archived = AnyPacker.tryUnpack(changes[0]?.message, EntityArchivedSchema);
      expect(archived?.when).toEqual(changes[0]?.context?.timestamp);
    } finally {
      await context.close();
      Time.setProvider(previous);
    }
  });

  it("emits lifecycle-only aggregate transitions without EntityStateChanged", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const schemas = [
      EntityCreatedSchema,
      EntityStateChangedSchema,
      EntityArchivedSchema,
      EntityUnarchivedSchema,
      EntityDeletedSchema,
      EntityRestoredSchema,
    ];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => schemas,
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("seed-lifecycle", "lifecycle-id"));
      await waitForCondition(() => changes.length === 2);
      changes.splice(0);
      for (const [name, expectedChanges] of [
        ["archive-lifecycle", 1],
        ["archive-lifecycle", 1],
        ["unarchive-lifecycle", 2],
        ["delete-lifecycle", 3],
        ["restore-lifecycle", 4],
      ] as const) {
        await context
          .commandBus()
          .post(createAggregateCommand(name, "lifecycle-id", `${name}-${String(changes.length)}`));
        await waitForCondition(() => changes.length >= expectedChanges);
      }
      expect(changes).toHaveLength(4);
      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityArchivedSchema.typeName,
        EntityUnarchivedSchema.typeName,
        EntityDeletedSchema.typeName,
        EntityRestoredSchema.typeName,
      ]);
      for (const [index, schema] of [
        EntityArchivedSchema,
        EntityUnarchivedSchema,
        EntityDeletedSchema,
        EntityRestoredSchema,
      ].entries()) {
        const lifecycle = AnyPacker.tryUnpack(changes[index]?.message, schema);
        expect(lifecycle).toMatchObject({
          entity: { typeName: ProjectStateSchema.typeName },
          signalId: [{ typeName: CreateProjectSchema.typeName }],
        });
        expect(lifecycle?.version?.number).toBeGreaterThan(0);
      }
    } finally {
      await context.close();
    }
  });

  it("emits lifecycle-only projection transitions across delete and restore", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
            EntityUnarchivedSchema,
            EntityDeletedSchema,
            EntityRestoredSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    let now = create(TimestampSchema, { seconds: 30n, nanos: 999_000_000 });
    const previous = Time.setProvider({ currentTime: () => now });
    try {
      await context
        .eventBus()
        .post(createProjectCreated("projection-seed", "projection-lifecycle"));
      await waitForCondition(() => changes.length === 2);
      changes.splice(0);
      for (const [index, name] of [
        "archive-lifecycle",
        "archive-lifecycle",
        "unarchive-lifecycle",
        "delete-lifecycle",
        "restore-lifecycle",
      ].entries()) {
        // The unarchive is received two milliseconds after the second archive.
        if (index === 2) now = create(TimestampSchema, { seconds: 31n, nanos: 1_000_000 });
        await context
          .eventBus()
          .post(
            createProjectCreated(`projection-${String(index)}`, "projection-lifecycle", { name }),
          );
      }
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(changes.map((event) => AnyPacker.typeName(event.message))).toEqual([
        EntityArchivedSchema.typeName,
        EntityUnarchivedSchema.typeName,
        EntityDeletedSchema.typeName,
        EntityRestoredSchema.typeName,
      ]);
      await expect(
        standAccess.readCurrent(
          context.stand(),
          ProjectOverviewStateSchema,
          "projection-lifecycle",
          {},
        ),
      ).resolves.toMatchObject({
        archived: false,
        deleted: false,
        state: { name: "Task (projected)" },
      });
    } finally {
      try {
        await context.close();
      } finally {
        Time.setProvider(previous);
      }
    }
  });

  it("emits EntityArchived after a seeded process-manager archive", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("pm-seed", "pm-archive"));
      await waitForCondition(() => changes.length === 2);
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("pm-archive", "pm-archive", "archive-lifecycle"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(RoutingProcessManager.commandCalls).toBe(2);
      await waitForCondition(() => changes.length === 1);
      expect(AnyPacker.typeName(changes[0]?.message)).toBe(EntityArchivedSchema.typeName);
    } finally {
      await context.close();
    }
  });

  it("rehydrates archived process managers for a lifecycle-only unarchive", async () => {
    const setup = createTestSetup(true);
    RoutingProcessManager.reset();
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
            EntityUnarchivedSchema,
            EntityDeletedSchema,
            EntityRestoredSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.commandBus().post(createAggregateCommand("pm-seed-all", "pm-all"));
      await waitForCondition(() => changes.length === 2);
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("pm-archive-all", "pm-all", "archive-lifecycle"));
      await waitForCondition(() => changes.length === 1);
      await expect(
        standAccess.readCurrent(context.stand(), ProjectQueueStateSchema, "pm-all", {}),
      ).resolves.toMatchObject({ archived: true });
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("pm-unarchive-all", "pm-all", "unarchive-lifecycle"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(RoutingProcessManager.commandCalls).toBe(3);
      await expect(
        standAccess.readCurrent(context.stand(), ProjectQueueStateSchema, "pm-all", {}),
      ).resolves.toMatchObject({ archived: false });
      await waitForCondition(() => changes.length === 1);
      expect(AnyPacker.typeName(changes[0]?.message)).toBe(EntityUnarchivedSchema.typeName);
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("pm-delete-all", "pm-all", "delete-lifecycle"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        standAccess.readCurrent(context.stand(), ProjectQueueStateSchema, "pm-all", {}),
      ).resolves.toMatchObject({ deleted: true });
      await waitForCondition(() => changes.length === 1);
      expect(AnyPacker.typeName(changes[0]?.message)).toBe(EntityDeletedSchema.typeName);
      changes.splice(0);
      await context
        .commandBus()
        .post(createAggregateCommand("pm-restore-all", "pm-all", "restore-lifecycle"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        standAccess.readCurrent(context.stand(), ProjectQueueStateSchema, "pm-all", {}),
      ).resolves.toMatchObject({ deleted: false, state: { queue: "Task assigned" } });
      await waitForCondition(() => changes.length === 1);
      expect(AnyPacker.typeName(changes[0]?.message)).toBe(EntityRestoredSchema.typeName);
    } finally {
      await context.close();
    }
  });

  it("records failed state-change follow-ups with absent and present prior state", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            changes.push(event);
            return Promise.reject(new Error("state-change follow-up failed"));
          },
        }),
      setup,
    );

    try {
      await context.commandBus().post(createAggregateCommand("state-change-first", "state-change"));
      await context
        .commandBus()
        .post(createAggregateCommand("state-change-second", "state-change", "Second"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(changes).toHaveLength(2);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: ["state-change"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ state: { name: "Second (applied)" }, version: { number: 2 } });
      expect(readStateChange(changes[0])?.oldState).toBeUndefined();
      const oldState = readStateChange(changes[1])?.oldState;
      if (oldState === undefined) {
        throw new Error("Expected a prior state on the second state-change notification.");
      }
      expect(AnyPacker.tryUnpack(oldState, ProjectStateSchema)).toMatchObject({
        id: "state-change",
        name: "Task (applied)",
      });
      expect("storedEventDispatchFailures" in context).toBe(false);
      expect(changes).toHaveLength(2);
    } finally {
      await context.close();
    }
  });

  it("publishes one causally linked change for aggregate reactors, projections, and process managers", async () => {
    const setup = createTestSetup(true);
    const aggregateChanges: SpineEvent[] = [];
    const aggregate = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createGeneratedReactorRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            aggregateChanges.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await aggregate.eventBus().post(createProjectCreated("reactor-source", "reactor-id"));
      await waitForCondition(() => aggregateChanges.length === 1);
      expect(readStateChange(aggregateChanges[0])).toMatchObject({
        entity: { typeName: ProjectStateSchema.typeName },
        signalId: [{ typeName: ProjectCreatedSchema.typeName }],
        newVersion: { number: 1 },
      });
      expect(aggregateChanges[0]?.context?.origin.case).toBe("pastMessage");
    } finally {
      await aggregate.close();
    }

    const projectionChanges: SpineEvent[] = [];
    const projection = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            projectionChanges.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await projection.eventBus().post(createProjectCreated("projection-source", "projection-id"));
      await waitForCondition(() => projectionChanges.length === 1);
      expect(readStateChange(projectionChanges[0])).toMatchObject({
        entity: { typeName: ProjectOverviewStateSchema.typeName },
        signalId: [{ typeName: ProjectCreatedSchema.typeName }],
        newVersion: { number: 1 },
      });
    } finally {
      await projection.close();
    }

    const pmChanges: SpineEvent[] = [];
    const processManager = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerAssignRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            pmChanges.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await processManager.commandBus().post(createAggregateCommand("pm-command", "pm-command-id"));
      await waitForCondition(() => pmChanges.length === 1);
      expect(readStateChange(pmChanges[0])).toMatchObject({
        entity: { typeName: ProjectQueueStateSchema.typeName },
        signalId: [{ typeName: CreateProjectSchema.typeName }],
      });
    } finally {
      await processManager.close();
    }

    const pmEventChanges: SpineEvent[] = [];
    const eventProcessManager = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProcessManagerReactRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            pmEventChanges.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await eventProcessManager.eventBus().post(createProjectCreated("pm-event", "pm-event-id"));
      await waitForCondition(() => pmEventChanges.length === 1);
      expect(readStateChange(pmEventChanges[0])).toMatchObject({
        entity: { typeName: ProjectQueueStateSchema.typeName },
        signalId: [{ typeName: ProjectCreatedSchema.typeName }],
      });
    } finally {
      await eventProcessManager.close();
    }
  });

  it("does not publish a state change when a projection leaves state unchanged", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createPassiveProjectionRepository())
        .addEventDispatcher({
          messageSchemas: () => [EntityStateChangedSchema],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.eventBus().post(createProjectCreated("unchanged", "unchanged-id"));
      await context.close();
      expect(changes).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("does not publish when aggregate transition validation rejects the handler mutation", async () => {
    const setup = createTestSetup(true);
    const changes: SpineEvent[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createTransitionViolatingRepository())
        .addEventDispatcher({
          messageSchemas: () => [
            EntityCreatedSchema,
            EntityStateChangedSchema,
            EntityArchivedSchema,
            EntityUnarchivedSchema,
            EntityDeletedSchema,
            EntityRestoredSchema,
          ],
          dispatch: (event) => {
            changes.push(event);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await expectMonitoredReception(
        setup,
        () => context.commandBus().post(createAggregateCommand("rejected-change", "rejected-id")),
        /Command state transition validation failed/,
      );
      await context.close();
      expect(changes).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("rebuilds projection state from stored events without re-appending them", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, storageFactory);

    await context.eventBus().post(createProjectCreated("event-catch-up", "task-catch-up"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-catch-up",
        name: "Wrong",
        priority: 99,
      }),
    );
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-stale",
        name: "Stale",
        priority: 7,
      }),
    );

    const storedBefore = await eventStore.read();
    ExecutingTaskProjection.reset();

    await expect(context.catchUpReadSide()).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 2,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-catch-up"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({
      state: create(ProjectOverviewStateSchema, {
        id: "task-catch-up",
        name: "Task (projected)",
        priority: 2,
      }),
      version: { number: 1 },
    });
    await expect(
      context.stand().queryVersioned(ProjectOverviewStateSchema, {}),
    ).resolves.toMatchObject([
      {
        state: create(ProjectOverviewStateSchema, {
          id: "task-catch-up",
          name: "Task (projected)",
          priority: 2,
        }),
        version: create(VersionSchema, { number: 1 }),
      },
    ]);
    await expect(eventStore.read()).resolves.toEqual(storedBefore);
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
  });

  it("keeps read-side catch-up tenant-scoped", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(
        createAggregateCommand(
          "command-catch-up-tenant-a",
          "task-catch-up-tenant",
          "A",
          "tenant-a",
        ),
      );
    await context
      .commandBus()
      .post(
        createAggregateCommand(
          "command-catch-up-tenant-b",
          "task-catch-up-tenant",
          "B",
          "tenant-b",
        ),
      );
    await waitForProjectOverviewState(context, "task-catch-up-tenant", "tenant-a");
    const tenantBBefore = await waitForProjectOverviewState(
      context,
      "task-catch-up-tenant",
      "tenant-b",
    );

    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-catch-up-tenant",
        name: "Wrong tenant-a",
        priority: 99,
      }),
      { tenantId: createTenantId("tenant-a") },
    );
    ExecutingTaskProjection.reset();

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
    ).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-catch-up-tenant"] },
          {
            tenantId: createTenantId("tenant-a"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-catch-up-tenant",
        name: "A (projected)",
        priority: 2,
      }),
    );
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-catch-up-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(tenantBBefore);
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
  });

  it("rejects read-side catch-up tenant options that do not match the context mode", async () => {
    const setup = createTestSetup(true);
    const singleTenant = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await expect(
      singleTenant.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
    ).rejects.toThrow('Single-tenant read-side catch-up for "Tasks" does not accept tenantId.');
    await singleTenant.close();
    const multitenant = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await expect(multitenant.catchUpReadSide()).rejects.toThrow(
      'Multitenant read-side catch-up for "Tasks" requires tenantId.',
    );
    await expect(multitenant.catchUpReadSide({ tenantId: createTenantId(" \t ") })).rejects.toThrow(
      /non-empty TenantId/,
    );
  });

  it("checks registration before catch-up with no Projections", async () => {
    const setup = createTestSetup(false);
    const context = await buildContext(BoundedContext.multiTenant("Tasks"), setup);
    const tenantId = createTenantId("unregistered");
    await expect(context.catchUpReadSide({ tenantId })).rejects.toMatchObject({
      type: "TENANT_UNKNOWN",
    });
    await setup.index.keep(tenantId);
    await expect(context.catchUpReadSide({ tenantId })).resolves.toEqual({
      processedEventCount: 0,
      clearedEntityCount: 0,
      clearedStateTypes: [],
    });
  });

  it("checks registration once while clearing multiple Projection states", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .add(createAlternateCatchUpProjectionRepository()),
      setup,
    );
    const contains = vi.spyOn(setup.index, "contains");
    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
    ).resolves.toEqual({
      processedEventCount: 0,
      clearedEntityCount: 0,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName, TaskListSchema.typeName],
    });
    expect(contains).toHaveBeenCalledOnce();
  });

  it("delivers stored events only to matching projection dispatchers during catch-up", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    AlternateCatchUpProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingProjectionRepository())
        .add(createAlternateCatchUpProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-primary", "task-primary"));
    await context.eventBus().post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-alternate" }),
        context: create(EventContextSchema, { timestamp: Time.currentTime() }),
        message: AnyPacker.pack(
          TaskCreatedSchema,
          create(TaskCreatedSchema, {
            id: create(TodoIdSchema, { value: "task-alternate" }),
            taskListId: create(TodoTaskListIdSchema, { value: "task-alternate" }),
            title: "Alternate task",
          }),
        ),
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-primary",
        name: "Wrong primary",
        priority: 99,
      }),
    );
    await context.stand().update(
      TaskListSchema,
      create(TaskListSchema, {
        id: create(TodoTaskListIdSchema, { value: "task-alternate" }),
        openTaskCount: 99,
      }),
    );
    ExecutingTaskProjection.reset();
    AlternateCatchUpProjection.reset();

    await expect(context.catchUpReadSide()).resolves.toEqual({
      processedEventCount: 2,
      clearedEntityCount: 2,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName, TaskListSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-primary"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-primary",
        name: "Task (projected)",
        priority: 2,
      }),
    );
    await expect(
      context
        .stand()
        .queryVersioned(TaskListSchema, {
          ids: [create(TodoTaskListIdSchema, { value: "task-alternate" })],
        })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(TaskListSchema, {
        id: create(TodoTaskListIdSchema, { value: "task-alternate" }),
        openTaskCount: 1,
      }),
    );
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
    expect(AlternateCatchUpProjection.subscriberCalls).toBe(1);
  });

  it("counts only matched delivery events during catch-up", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-shared-state", "task-shared-state"));
    await context.eventBus().post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-unmatched-state" }),
        context: create(EventContextSchema, {
          version: create(VersionSchema, { number: 1 }),
        }),
        message: AnyPacker.pack(
          ProjectPriorityChangedSchema,
          create(ProjectPriorityChangedSchema, {
            id: 7,
          }),
        ),
      }),
    );
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-shared-state",
        name: "Wrong shared state",
        priority: 99,
      }),
    );
    ExecutingTaskProjection.reset();

    await expect(context.catchUpReadSide()).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
  });

  it("preserves exact multitenant catch-up tenant IDs instead of trimming them", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const rawTenantId = " tenant-a ";
    const trimmedTenantId = "tenant-a";
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(createAggregateCommand("command-space-raw", "task-space-tenant", "Raw", rawTenantId));
    await context
      .commandBus()
      .post(
        createAggregateCommand(
          "command-space-trimmed",
          "task-space-tenant",
          "Trimmed",
          trimmedTenantId,
        ),
      );
    await waitForProjectOverviewState(context, "task-space-tenant", rawTenantId);
    const trimmedBefore = await waitForProjectOverviewState(
      context,
      "task-space-tenant",
      trimmedTenantId,
    );

    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-space-tenant",
        name: "Wrong raw tenant",
        priority: 99,
      }),
      { tenantId: createTenantId(rawTenantId) },
    );
    ExecutingTaskProjection.reset();

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId(rawTenantId) }),
    ).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-space-tenant"] },
          {
            tenantId: createTenantId(rawTenantId),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-space-tenant",
        name: "Raw (projected)",
        priority: 2,
      }),
    );
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-space-tenant"] },
          {
            tenantId: createTenantId(trimmedTenantId),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(trimmedBefore);
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
  });

  it("accepts import-context domain tenant IDs during multitenant catch-up", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("example.com", "domain"));
    const eventStore = new EventStore(
      { name: "Tasks", multitenant: true, tenantId: createTenantId("example.com", "domain") },
      storageFactory,
    );

    await eventStore.append(
      createProjectCreated("event-domain-tenant", "task-domain-tenant", {
        importTenantId: "example.com",
        importTenantKind: "domain",
      }),
    );

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("example.com", "domain") }),
    ).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 0,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-domain-tenant"] },
          {
            tenantId: createTenantId("example.com", "domain"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-domain-tenant",
        name: "Task (projected)",
        priority: 2,
      }),
    );
  });

  it("accepts past-message email tenant IDs during multitenant catch-up", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(
      createTenantId("owner@example.com", "email"),
    );
    const eventStore = new EventStore(
      {
        name: "Tasks",
        multitenant: true,
        tenantId: createTenantId("owner@example.com", "email"),
      },
      storageFactory,
    );

    await eventStore.append(
      createProjectCreated("event-email-tenant", "task-email-tenant", {
        pastMessageTenantId: "owner@example.com",
        pastMessageTenantKind: "email",
      }),
    );

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("owner@example.com", "email") }),
    ).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 0,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-email-tenant"] },
          {
            tenantId: createTenantId("owner@example.com", "email"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-email-tenant",
        name: "Task (projected)",
        priority: 2,
      }),
    );
  });

  it("stores multitenant events in the tenant selected by their envelope", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
    const tenantBState = create(ProjectOverviewStateSchema, {
      id: "task-corrupt-tenant",
      name: "Tenant B before catch-up",
      priority: 7,
    });
    const eventStore = new EventStore(
      { name: "Tasks", multitenant: true, tenantId: createTenantId("tenant-a") },
      storageFactory,
    );

    await eventStore.appendAll([
      createProjectCreated("event-corrupt-tenant", "task-corrupt-tenant", {
        pastMessageTenantId: "tenant-b",
      }),
    ]);
    await context.stand().update(ProjectOverviewStateSchema, tenantBState, {
      tenantId: createTenantId("tenant-b"),
    });

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
    ).resolves.toMatchObject({
      processedEventCount: 0,
    });
    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("tenant-b") }),
    ).resolves.toMatchObject({
      processedEventCount: 1,
      clearedEntityCount: 1,
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-corrupt-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({ name: "Task (projected)", priority: 2 });
    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
  });

  it("rejects multitenant catch-up events without an envelope tenant", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
    const eventStore = new EventStore(
      { name: "Tasks", multitenant: true, tenantId: createTenantId("tenant-a") },
      storageFactory,
    );

    await eventStore.append(createProjectCreated("event-missing-tenant", "task-missing-tenant"));

    await expect(
      context.catchUpReadSide({ tenantId: createTenantId("tenant-a") }),
    ).rejects.toMatchObject({
      name: "ReadSideCatchUpDispatchError",
      code: "READ_SIDE_CATCH_UP_DISPATCH_FAILED",
      eventId: "event-missing-tenant",
      detail: {
        name: "Error",
        message: "Read-side catch-up requires stored event envelope tenant.",
      },
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-missing-tenant"] },
          {
            tenantId: createTenantId("tenant-a"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    expect(ExecutingTaskProjection.subscriberCalls).toBe(0);
  });

  it("serializes concurrent read-side catch-up calls", async () => {
    const setup = createTestSetup(true);
    BlockingCatchUpProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createBlockingCatchUpProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-blocking", "task-blocking"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-blocking",
        name: "Wrong blocking",
        priority: 99,
      }),
    );
    BlockingCatchUpProjection.reset(2);

    const first = context.catchUpReadSide();
    const second = context.catchUpReadSide();

    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 1);
    expect(BlockingCatchUpProjection.completedCalls).toBe(0);
    BlockingCatchUpProjection.release(0);

    await expect(first).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 2);
    expect(BlockingCatchUpProjection.completedCalls).toBe(1);
    BlockingCatchUpProjection.release(1);

    await expect(second).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    expect(BlockingCatchUpProjection.completedCalls).toBe(2);
  });

  it("serializes read-side catch-up with live event intake on the EventBus queue", async () => {
    const setup = createTestSetup(true);
    BlockingCatchUpProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createBlockingCatchUpProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-queued-catch-up", "task-queued"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-queued",
        name: "Wrong queued",
        priority: 99,
      }),
    );
    BlockingCatchUpProjection.reset(2);

    const catchUp = context.catchUpReadSide();
    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 1);

    const livePost = context
      .eventBus()
      .post(createProjectCreated("event-queued-live", "task-live"));

    await expect(Promise.race([livePost.then(() => "posted"), delay(25)])).resolves.toBe("pending");
    expect(BlockingCatchUpProjection.completedCalls).toBe(0);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-live"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();

    BlockingCatchUpProjection.release(0);

    await expect(catchUp).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 2);
    expect(BlockingCatchUpProjection.completedCalls).toBe(1);

    BlockingCatchUpProjection.release(1);

    await expect(livePost).resolves.toBeUndefined();
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(BlockingCatchUpProjection.completedCalls).toBe(2);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-live"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-live",
        name: "Task (blocking)",
        priority: 2,
      }),
    );
  });

  it("waits for active read-side catch-up before closing the context", async () => {
    const setup = createTestSetup(true);
    BlockingCatchUpProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createBlockingCatchUpProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-close", "task-close"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    await context.stand().update(
      ProjectOverviewStateSchema,
      create(ProjectOverviewStateSchema, {
        id: "task-close",
        name: "Wrong close",
        priority: 99,
      }),
    );
    BlockingCatchUpProjection.reset(1);

    const catchUp = context.catchUpReadSide();
    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 1);

    const close = context.close().then(() => "closed");

    await expect(Promise.race([close, delay(25)])).resolves.toBe("pending");

    BlockingCatchUpProjection.release(0);

    await expect(catchUp).resolves.toEqual({
      processedEventCount: 1,
      clearedEntityCount: 1,
      clearedStateTypes: [ProjectOverviewStateSchema.typeName],
    });
    await expect(close).resolves.toBe("closed");
  });

  it("reports a stable error when stored projection delivery fails during catch-up", async () => {
    const setup = createTestSetup(true);
    ThrowingTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createThrowingProjectionRepository()),
      setup,
    );

    await expect(
      context
        .eventBus()
        .post(createProjectCreated("event-catch-up-failure", "task-catch-up-failure")),
    ).resolves.toBeUndefined();

    await expect(context.catchUpReadSide()).rejects.toMatchObject({
      name: "ReadSideCatchUpDispatchError",
      code: "READ_SIDE_CATCH_UP_DISPATCH_FAILED",
      eventId: "event-catch-up-failure",
      detail: {
        name: "Error",
        message: "projection subscriber failed",
      },
      message: 'Read-side catch-up failed for stored event "event-catch-up-failure".',
    });
    await context.catchUpReadSide().catch((error: unknown) => {
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("detail.stack");
    });
  });

  it("reports bounded non-error throw detail during read-side catch-up", async () => {
    const setup = createTestSetup(true);
    ThrowingTaskProjection.reset("projection subscriber failed without Error");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createThrowingProjectionRepository()),
      setup,
    );

    try {
      await expect(
        context
          .eventBus()
          .post(createProjectCreated("event-catch-up-string-failure", "task-string-failure")),
      ).resolves.toBeUndefined();

      await expect(context.catchUpReadSide()).rejects.toMatchObject({
        name: "ReadSideCatchUpDispatchError",
        code: "READ_SIDE_CATCH_UP_DISPATCH_FAILED",
        eventId: "event-catch-up-string-failure",
        detail: {
          name: "NonErrorThrow",
          message: "projection subscriber failed without Error",
        },
      });
    } finally {
      ThrowingTaskProjection.reset();
    }
  });

  it("reports a stable error when stored catch-up events have no message type", async () => {
    const setup = createTestSetup(true);
    const storageFactory = new InMemoryStorageFactory();
    await configureStorage(setup, storageFactory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, storageFactory);

    await eventStore.append(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-without-message" }),
      }),
    );

    await expect(context.catchUpReadSide()).rejects.toMatchObject({
      name: "ReadSideCatchUpDispatchError",
      code: "READ_SIDE_CATCH_UP_DISPATCH_FAILED",
      eventId: "event-without-message",
      detail: {
        name: "Error",
        message: "Read-side catch-up requires a valid stored event.message.typeUrl.",
      },
    });
  });

  it("passes EventContext to generated-registry two-argument event subscribers", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgProjection.reset();
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks").add(createGeneratedTwoArgProjectionRepository()),
      setup,
    );

    await context.eventBus().post(
      createProjectCreated("event-generated", "task-generated", {
        pastMessageTenantId: "tenant-b",
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GeneratedTwoArgProjection.argumentCounts).toEqual([2]);
    expect(GeneratedTwoArgProjection.contexts).toHaveLength(1);
    expect(GeneratedTwoArgProjection.contexts[0]?.origin).toEqual(
      projectionEventOrigin({ pastMessageTenantId: "tenant-b" }),
    );
    expect(GeneratedTwoArgProjection.contexts[0]?.version).toEqual(
      create(VersionSchema, { number: 1 }),
    );
  });

  it("delivers a typed rejection and defensive rejection context to event subscribers", async () => {
    const setup = createTestSetup(true);
    RejectionObservingProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const rejection = TaskAlreadyDone.create({
      id: create(GeneratedTaskIdSchema, { value: "task-observed-rejection" }),
    });
    const expectedPayload = create(TaskAlreadyDoneSchema, {
      id: create(GeneratedTaskIdSchema, { value: "task-observed-rejection" }),
    });
    const command = createAggregateCommand(
      "command-observed-rejection",
      "task-observed-rejection",
      "Already done",
    );
    const originalCommand = clone(CommandSchema, command);
    ManagedProjectAggregate.reset(rejection);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createManagedRepository())
        .add(createRejectionObservingRepository()),
      setup,
    );
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(context.commandBus().post(command)).resolves.toBeUndefined();
    await waitForCondition(() => RejectionObservingProjection.messages.length === 1);

    expect(RejectionObservingProjection.argumentCounts).toEqual([2, 2]);
    expect(RejectionObservingProjection.messages).toEqual([expectedPayload]);
    expect(RejectionObservingProjection.messages[0]?.$typeName).toBe(
      TaskAlreadyDoneSchema.typeName,
    );
    expect(RejectionObservingProjection.messages[0]).not.toHaveProperty("message");
    const receivedContext = RejectionObservingProjection.contexts[0];
    expect(receivedContext?.rejection?.command).toEqual(originalCommand);
    expect(receivedContext?.rejection?.stacktrace).toBe(rejection.stack);

    const [stored] = (await eventStore.read()).filter(
      (event) => event.context?.rejection !== undefined,
    );
    expect(
      stored?.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(stored.message, TaskAlreadyDoneSchema),
    ).toEqual(expectedPayload);
    expect(stored?.context?.rejection?.command).toEqual(originalCommand);
    expect(stored?.context?.rejection?.stacktrace).toBe(rejection.stack);
    ManagedProjectAggregate.reset();
  });

  it("passes the admitted EventContext to a custom-routed two-argument subscriber", async () => {
    const setup = createTestSetup(true);
    GeneratedTwoArgProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(
        createGeneratedTwoArgProjectionRepository(
          EventRouting.create<string>().route(ProjectCreatedSchema, () => ["task-empty"]),
        ),
      ),
      setup,
    );

    const event = createProducerlessProjectCreated("event-context", "task-empty");
    await context.eventBus().post(event);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(GeneratedTwoArgProjection.argumentCounts).toEqual([2]);
    expect(GeneratedTwoArgProjection.contexts).toEqual([event.context]);
  });

  it("isolates EventContext mutations between generated two-argument subscribers", async () => {
    const setup = createTestSetup(true);
    ContextMutatingGeneratedProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(
        createContextMutatingGeneratedProjectionRepository(),
      ),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-mutating", "task-mutating"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ContextMutatingGeneratedProjection.observerSawSameContext).toBe(false);
    expect(ContextMutatingGeneratedProjection.observedVersions).toEqual([1]);
  });

  it("commits the projection transaction when subscribers only update draft state", async () => {
    const setup = createTestSetup(true);
    ManagedTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createManagedProjection()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-managed", "task-managed"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ManagedTaskProjection.subscriberCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-managed"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({
      state: {
        id: "task-managed",
        name: "Task (managed)",
        priority: 2,
      },
      version: { number: 1 },
    });
  });

  it("writes live projection subscriber delivery through a durable inbox row", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    await context.eventBus().post(createProjectCreated("event-inbox", "task-inbox"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);

    const delivered = await delivery.inbox.read(ShardIndex.single(), {
      statuses: ["DELIVERED"],
    });

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      inboxId: {
        targetId: Identifiers.pack("string", "task-inbox"),
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
      signalId: "event-inbox",
      label: "UPDATE_SUBSCRIBER",
      status: "DELIVERED",
    });
    expect(delivered[0]?.keepUntil).toBeInstanceOf(Date);

    const storedEvent =
      delivered[0]?.signal === undefined
        ? undefined
        : AnyPacker.tryUnpack(delivered[0].signal, EventSchema);

    expect(storedEvent?.id?.value).toBe("event-inbox");
  });

  it("rejects malformed durable projection inbox rows before subscriber execution", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingProjectionRepository();
    const context = await buildContext(BoundedContext.multiTenant("Tasks").add(repository), setup);
    await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
    const delivery = new Delivery({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const target = requireProjectionInboxTarget(repository);
    const event = createProjectCreated("event-projection-delivery", "projection-delivery", {
      importTenantId: "tenant-a",
    });
    const valid = await storeEntityInboxEvent(
      delivery,
      event,
      new Date("2026-07-24T21:20:00.000Z"),
      1n,
      {
        label: "UPDATE_SUBSCRIBER",
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
    );
    const { signal: ignoredSignal, ...missingSignal } = valid;
    void ignoredSignal;
    const tenantAOrigin = projectionEventOrigin({ importTenantId: "tenant-a" });
    await expect(
      storeEntityInboxEvent(delivery, event, new Date("2026-07-24T21:20:01.000Z"), 2n, {
        label: "UPDATE_SUBSCRIBER",
        signalId: "event-projection-delivery-undecodable",
        signal: create(AnySchema, {
          typeUrl: `p/${EventSchema.typeName}`,
          value: new Uint8Array([0]),
        }),
        targetTypeName: ProjectOverviewStateSchema.typeName,
      }),
    ).rejects.toThrow();
    const invalidPayload = await storeEntityInboxEvent(
      delivery,
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-projection-invalid-payload" }),
        context: create(EventContextSchema, {
          ...(tenantAOrigin === undefined ? {} : { origin: tenantAOrigin }),
        }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, { id: "projection-delivery", name: "Task" }),
        ),
      }),
      new Date("2026-07-24T21:20:02.000Z"),
      3n,
      {
        label: "UPDATE_SUBSCRIBER",
        targetId: "projection-delivery",
        signalId: "event-projection-delivery-invalid-payload",
        signal: AnyPacker.pack(
          EventSchema,
          create(EventSchema, {
            id: create(EventIdSchema, { value: "event-projection-invalid-payload" }),
            context: create(EventContextSchema, {
              ...(tenantAOrigin === undefined ? {} : { origin: tenantAOrigin }),
            }),
            message: create(AnySchema, {
              typeUrl: `p/${ProjectCreatedSchema.typeName}`,
              value: new Uint8Array([255]),
            }),
          }),
        ),
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
    );
    const missingTenant = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("event-projection-missing-tenant", "projection-delivery"),
      new Date("2026-07-24T21:20:03.000Z"),
      4n,
      {
        label: "UPDATE_SUBSCRIBER",
        signalId: "event-projection-delivery-missing-tenant",
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
    );
    const mismatchedTenant = await storeEntityInboxEvent(
      delivery,
      createProjectCreated("event-projection-mismatched-tenant", "projection-delivery", {
        importTenantId: "tenant-b",
      }),
      new Date("2026-07-24T21:20:04.000Z"),
      5n,
      {
        label: "UPDATE_SUBSCRIBER",
        signalId: "event-projection-delivery-mismatched-tenant",
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
    );
    try {
      await expect(
        target.deliver({ ...valid, label: "REACT_UPON_EVENT" } as never),
      ).rejects.toThrow('Projection inbox delivery does not handle "REACT_UPON_EVENT" messages.');
      await expect(
        target.deliver(missingSignal as never, createTenantId("tenant-a")),
      ).rejects.toThrow("Projection inbox delivery requires a readable stored event.");
      await expect(
        target.deliver(invalidPayload as never, createTenantId("tenant-a")),
      ).rejects.toThrow("Projection inbox delivery requires a readable event payload.");
      await expect(
        target.deliver(missingTenant as never, createTenantId("tenant-a")),
      ).rejects.toThrow("Projection inbox delivery requires stored event tenant metadata.");
      await expect(
        target.deliver(mismatchedTenant as never, createTenantId("tenant-a")),
      ).rejects.toThrow("Projection inbox delivery stored event tenant does not match.");
      expect(ExecutingTaskProjection.subscriberCalls).toBe(0);
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectOverviewStateSchema,
            { ids: ["projection-delivery"] },
            {
              tenantId: createTenantId("tenant-a"),
            },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("routes a Projection Event once at admission and not during delivery", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    let routeCalls = 0;
    const eventRouting = EventRouting.create<string>().route(ProjectCreatedSchema, (message) => {
      routeCalls += 1;
      return [message.id];
    });
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingProjectionRepository(eventRouting);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context
        .eventBus()
        .post(createProjectCreated("event-projection-admission", "projection-admission"));
      await waitForCondition(() => ExecutingTaskProjection.subscriberCalls === 1);
      expect(routeCalls).toBe(1);

      const delivery = new Delivery({
        context: { name: "Tasks", multitenant: false },
        storageFactory: factory,
      });
      const messageRow = await storeEntityInboxEvent(
        delivery,
        createProjectCreated("event-projection-delivery-count", "projection-admission"),
        new Date("2026-08-11T04:56:00.000Z"),
        1n,
        { label: "UPDATE_SUBSCRIBER", targetTypeName: ProjectOverviewStateSchema.typeName },
      );

      await expect(
        requireProjectionInboxTarget(repository).deliver(messageRow),
      ).resolves.toBeUndefined();
      expect(routeCalls).toBe(1);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("routes a Projection Event to its configured receiver shard", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    const targetTypeName = ProjectOverviewStateSchema.typeName;
    const decisions: { id: string; type: string }[] = [];
    const strategy: import("../../src/delivery/delivery-builder.js").DeliveryStrategy = {
      shardCount: 8,
      shardFor(id, type) {
        const unpacked = Identifiers.unpack("string", id);
        if (unpacked === undefined) throw new Error("Expected a routed string ID.");
        decisions.push({ id: unpacked, type });
        return new ShardIndex(6, 8);
      },
    };
    setup.settings = {
      storageFactory: factory,
      deliveryStrategy: strategy,
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const routing = EventRouting.create<string>().route(ProjectCreatedSchema, () => [
      "routed-projection",
      "other-projection",
    ]);
    const repository = createExecutingProjectionRepository(routing);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);

    try {
      await context.eventBus().post(
        createProjectCreated("event-routed-shard", "source-project", {
          producerId: "source-project",
        }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(decisions).toContainEqual({ id: "routed-projection", type: targetTypeName });
      expect(decisions).toContainEqual({ id: "other-projection", type: targetTypeName });
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const rows = await delivery.inbox.read(new ShardIndex(6, 8));
      expect(rows).toHaveLength(2);
      expect(
        rows.map((row) => Identifiers.unpack("string", row.inboxId.targetId)).toSorted(),
      ).toEqual(["other-projection", "routed-projection"]);
      await expect(delivery.inbox.read(ShardIndex.single())).resolves.toEqual([]);
      expect(ExecutingTaskProjection.subscriberCalls).toBe(2);
    } finally {
      await context.close();
    }
  });

  it("delivers a pending Projection row on a nonzero shard during startup", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    const shard = new ShardIndex(6, 8);
    const held = new Delivery({
      context: { name: "__System_Delivery__", multitenant: false },
      storageFactory: factory,
      strategy: { shardCount: 8, shardFor: () => shard },
    });
    setup.settings = {
      storageFactory: factory,
      deliveryStrategy: { shardCount: 8, shardFor: () => shard },
      delivery: {
        open: () => undefined,
        close: () => held.close(),
        inbox: held.inbox,
        workRegistry: held.shards,
        source: {
          async *observeAvailableShards({ signal } = {}) {
            yield shard;
            await new Promise<void>((resolve) => {
              if (signal?.aborted) resolve();
              else
                signal?.addEventListener(
                  "abort",
                  () => {
                    resolve();
                  },
                  { once: true },
                );
            });
          },
        },
      } satisfies ServerEnvironmentDelivery,
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const event = createProjectCreated("pending-projection-event", "pending-projection");
    const written = await held.inbox.receive({
      inboxId: {
        targetId: Identifiers.pack("string", "pending-projection"),
        targetTypeName: ProjectOverviewStateSchema.typeName,
      },
      signalId: "pending-projection-event",
      signal: AnyPacker.pack(EventSchema, event),
      label: "UPDATE_SUBSCRIBER",
      status: "TO_DELIVER",
      shard,
      whenReceived: timestampFromDate(new Date("2026-08-11T04:56:00.000Z")),
      version: 1n,
    });
    expect(written.signalId).toBe("pending-projection-event");
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    try {
      await vi.waitFor(() => {
        expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
      });
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["pending-projection"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "Task (projected)" });
      await expect(delivery.inbox.read(shard, { statuses: ["TO_DELIVER"] })).resolves.toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("suppresses duplicate live projection messages during retained delivery", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingProjectionRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    const event = createProjectCreated("event-duplicate-inbox", "task-duplicate-inbox");
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    if (dispatcher === undefined) {
      throw new Error("Expected projection repository to expose an event dispatcher.");
    }

    await dispatcher.dispatch(event);
    await dispatcher.dispatch(event);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(ExecutingTaskProjection.subscriberCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-duplicate-inbox"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      name: "Task (projected)",
      priority: 2,
    });
    const delivered = await delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
    expect(delivered).toHaveLength(1);
    expect(
      delivered.every(
        (message) =>
          message.signalId === "event-duplicate-inbox" &&
          message.label === "UPDATE_SUBSCRIBER" &&
          message.status === "DELIVERED",
      ),
    ).toBe(true);
  });

  it("delivers an independently created matching projection event after suppressing an exact delivery", async () => {
    const setup = createTestSetup(true);
    ExecutingTaskProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingProjectionRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    if (dispatcher === undefined) {
      throw new Error("Expected projection repository to expose an event dispatcher.");
    }
    const input = {
      context: create(EventContextSchema, {
        producerId: Identifiers.pack("string", "task-distinct-inbox"),
        version: create(VersionSchema, { number: 1 }),
      }),
      schema: ProjectCreatedSchema,
      message: create(ProjectCreatedSchema, {
        id: "task-distinct-inbox",
        name: "Same payload",
        priority: 1,
      }),
    };
    const first = SignalEnvelopes.event(input);
    const second = SignalEnvelopes.event(input);
    const firstId = first.id?.value;
    const secondId = second.id?.value;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("Expected generated event IDs.");
    }

    try {
      expect(firstId).not.toBe(secondId);
      await dispatcher.dispatch(first);
      await dispatcher.dispatch(first);
      await dispatcher.dispatch(second);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(ExecutingTaskProjection.subscriberCalls).toBe(2);
      const delivered = await serverEnvironmentAccess
        .coreDelivery(environmentFor(setup))
        .inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] });
      expect(delivered).toHaveLength(2);
      expect(delivered.filter((row) => row.signalId === firstId)).toHaveLength(1);
      expect(delivered.filter((row) => row.signalId === secondId)).toHaveLength(1);
      expect(
        delivered.every(
          (row) =>
            row.label === "UPDATE_SUBSCRIBER" &&
            row.status === "DELIVERED" &&
            row.inboxId.targetTypeName === ProjectOverviewStateSchema.typeName &&
            Identifiers.unpack("string", row.inboxId.targetId) === "task-distinct-inbox",
        ),
      ).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("waits for concurrent duplicate live projection delivery on the repository handoff path", async () => {
    const setup = createTestSetup(true);
    BlockingCatchUpProjection.reset(1);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createBlockingCatchUpProjectionRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const dispatcher = repositoryAccess.eventDispatcher(repository);
    const event = createProjectCreated("event-concurrent-inbox", "task-concurrent-inbox");
    const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));

    if (dispatcher === undefined) {
      throw new Error("Expected projection repository to expose an event dispatcher.");
    }

    const first = dispatcher.dispatch(event);
    await waitForCondition(() => BlockingCatchUpProjection.startedCalls === 1);

    const duplicate = dispatcher.dispatch(event);

    await expect(duplicate).resolves.toBeUndefined();
    expect(BlockingCatchUpProjection.completedCalls).toBe(0);

    BlockingCatchUpProjection.release(0);

    await expect(Promise.all([first, duplicate])).resolves.toEqual([undefined, undefined]);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(BlockingCatchUpProjection.startedCalls).toBe(1);
    expect(BlockingCatchUpProjection.completedCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-concurrent-inbox"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      name: "Task (blocking)",
      priority: 2,
    });
    await expect(
      delivery.inbox.read(ShardIndex.single(), { statuses: ["DELIVERED"] }),
    ).resolves.toMatchObject([
      {
        signalId: "event-concurrent-inbox",
        label: "UPDATE_SUBSCRIBER",
        status: "DELIVERED",
      },
    ]);
  });

  it("delivers Stand subscriptions after real projection event handling", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );
    const updates: ProjectOverviewState[] = [];
    await context.stand().subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        if (update.kind === "state") updates.push(update.state);
      },
      error: () => undefined,
    });

    await context.eventBus().post(createProjectCreated("event-subscribed", "task-subscribed"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(updates).toEqual([
      create(ProjectOverviewStateSchema, {
        id: "task-subscribed",
        name: "Task (projected)",
        priority: 2,
      }),
    ]);
  });

  it("does not write unchanged projection state after subscriber execution", async () => {
    const setup = createTestSetup(true);
    PassiveTaskProjection.reset();
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createPassiveProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-passive", "task-passive"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    expect(PassiveTaskProjection.subscriberCalls).toBe(1);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-passive"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("atomically retains process-manager diagnostics without creating unchanged state", async () => {
    const setup = createTestSetup(true);
    DiagnosticOnlyProcessManager.calls = 0;
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createDiagnosticOnlyProcessManagerRepository()),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
      eventHistory: true,
    });

    try {
      const existing = create(ProjectQueueStateSchema, {
        id: "pm-diagnostic",
        queue: "already persisted",
      });
      await storage.writeCurrent({
        entityId: "pm-diagnostic",
        lifecycle: { archived: false, deleted: false },
        state: existing,
        version: 1n,
      });
      await context.stand().update(ProjectQueueStateSchema, existing, {
        version: create(VersionSchema, { number: 1 }),
      });
      await context.commandBus().post(createAggregateCommand("pm-diagnostic", "pm-diagnostic"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(DiagnosticOnlyProcessManager.calls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-diagnostic"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toEqual(existing);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-diagnostic"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ version: { number: 2 } });
      await expect(storage.readEvents("pm-diagnostic")).resolves.toMatchObject([
        { message: { typeUrl: `p/${ProjectCreatedSchema.typeName}` } },
      ]);
    } finally {
      await context.close();
    }
  });

  it("reuses unchanged-state Process Manager Event storage until repository shutdown", async () => {
    const setup = createTestSetup(true);
    DiagnosticOnlyProcessManager.calls = 0;
    const factory = new CountingEventRecordFactory();
    await configureStorage(setup, factory);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createDiagnosticOnlyProcessManagerRepository()),
      setup,
    );
    const state = create(ProjectQueueStateSchema, { id: "pm-repeat", queue: "existing" });
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
      eventHistory: true,
    });
    try {
      await storage.writeCurrent({
        entityId: "pm-repeat",
        state,
        version: 1n,
        lifecycle: { archived: false, deleted: false },
      });
      await context
        .stand()
        .update(ProjectQueueStateSchema, state, { version: create(VersionSchema, { number: 1 }) });
      await context.commandBus().post(createAggregateCommand("pm-repeat-1", "pm-repeat"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const afterFirst = factory.eventRecords;
      const closedAfterFirst = factory.eventCloses;
      expect(afterFirst).toBeGreaterThan(0);
      await context.commandBus().post(createAggregateCommand("pm-repeat-2", "pm-repeat"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(factory.eventRecords).toBe(afterFirst);
      expect(factory.eventCloses).toBe(closedAfterFirst);
      expect(factory.eventCloses).toBeLessThan(factory.eventRecords);
    } finally {
      await context.close();
    }
    expect(factory.eventCloses).toBe(factory.eventRecords);
    expect(DiagnosticOnlyProcessManager.calls).toBe(2);
  });

  it("closes retained Entity ports when the Process Manager EventStore close fails", async () => {
    const setup = createTestSetup(true);
    FilteredProcessManager.reset();
    const factory = new CountingEventRecordFactory();
    await configureStorage(setup, factory);
    const repository = createVoidProcessManagerRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    await context.eventBus().post(createProjectCreated("pm-close-error", "pm-close-error"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(FilteredProcessManager.calls).toEqual(["react-fallback:Task"]);
    const beforeEntityCloses = factory.entityCloses;
    const close = vi
      .spyOn(EventStore.prototype, "close")
      .mockRejectedValueOnce(new Error("PM EventStore close failed"));
    try {
      await expect(repositoryAccess.clearRuntime(repository)).rejects.toThrow(
        "PM EventStore close failed",
      );
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
    expect(factory.entityCloses).toBeGreaterThan(beforeEntityCloses);
    await expect(context.close()).rejects.toThrow("BoundedContext close failed");
    await expectFailedApplicationClose(setup);
  });

  it("retains a void Process Manager reaction without creating invalid initial state", async () => {
    const setup = createTestSetup(true);
    FilteredProcessManager.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createVoidProcessManagerRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
      stateHistory: true,
      eventHistory: true,
    });

    await context.eventBus().post(createProjectCreated("pm-void-event", "pm-void"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(FilteredProcessManager.calls).toEqual(["react-fallback:Task"]);
    await expect(storage.readCurrent("pm-void")).resolves.toBeUndefined();
    await expect(storage.readStates("pm-void")).resolves.toEqual([]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-void"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    await expect(storage.readEvents("pm-void")).resolves.toEqual([]);
  });

  it("dispatches a command-only Process Manager reaction without advancing state", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const commands: SpineCommand[] = [];
    const repository = createCommandOnlyProcessManagerRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectQueueStateSchema,
      stateHistory: true,
      eventHistory: true,
    });

    await context.eventBus().post(createProjectCreated("pm-command-only", "pm-command-only"));
    await waitForCondition(() => commands.length === 1);
    await expect(storage.readCurrent("pm-command-only")).resolves.toBeUndefined();
    await expect(storage.readStates("pm-command-only")).resolves.toEqual([]);
    await expect(
      context
        .stand()
        .queryVersioned(ProjectQueueStateSchema, { ids: ["pm-command-only"] })
        .then((rows) => rows[0]),
    ).resolves.toBeUndefined();
    await expect(storage.readEvents("pm-command-only")).resolves.toEqual([]);
  });

  it("dispatches each native @Command union branch from generated handler metadata", async () => {
    const setup = createTestSetup(true);
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Union commands")
        .add(createGeneratedUnionProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema, DraftProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context
      .eventBus()
      .post(createProjectCreated("union-draft", "union-draft", { name: "draft" }));
    await context
      .eventBus()
      .post(createProjectCreated("union-followup", "union-followup", { name: "followup" }));
    await waitForCondition(() => commands.length === 2);
    expect(commands.map((command) => AnyPacker.typeName(command.message))).toEqual([
      DraftProjectSchema.typeName,
      CreateFollowUpProjectSchema.typeName,
    ]);
  });

  it("omits an absent optional tuple command and preserves the present order", async () => {
    const setup = createTestSetup(true);
    const commands: SpineCommand[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("Optional tuple commands")
        .add(createOptionalCommandProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateFollowUpProjectSchema, DraftProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );

    await context
      .eventBus()
      .post(createProjectCreated("optional-one", "optional-one", { name: "one" }));
    await context
      .eventBus()
      .post(createProjectCreated("optional-both", "optional-both", { name: "both" }));
    await waitForCondition(() => commands.length === 3);
    expect(commands.map((command) => AnyPacker.typeName(command.message))).toEqual([
      CreateFollowUpProjectSchema.typeName,
      CreateFollowUpProjectSchema.typeName,
      DraftProjectSchema.typeName,
    ]);
  });

  it("runs generated no-output Command reactions and persists Process Manager state", async () => {
    const setup = createTestSetup(true);
    SilentCommandProcessManager.calls = 0;
    const commands: SpineCommand[] = [];
    const repository = createSilentCommandProcessManagerRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("Silent commands")
        .add(repository)
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.eventBus().post(createProjectCreated("silent-command", "silent-target"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(SilentCommandProcessManager.calls).toBe(1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["silent-target"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        state: { id: "silent-target", queue: "Task" },
        version: { number: 1 },
      });
      expect(commands).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("runs a no-output Command reaction for a rejection without a child Command", async () => {
    const setup = createTestSetup(true);
    SilentCommandProcessManager.rejectionCalls = 0;
    const commands: SpineCommand[] = [];
    const rejection = create(TaskAlreadyDoneSchema, {
      id: create(GeneratedTaskIdSchema, { value: "silent-rejection" }),
    });
    const source = createProjectCreated("silent-rejection-event", "silent-rejection");
    source.message = AnyPacker.pack(TaskAlreadyDoneSchema, rejection);
    if (source.context === undefined) throw new Error("Expected a source Event context.");
    const cause = createAggregateCommand("silent-rejection-command", "silent-rejection");
    cause.message = AnyPacker.pack(
      CompleteTaskSchema,
      create(CompleteTaskSchema, {
        id: create(GeneratedTaskIdSchema, { value: "silent-rejection" }),
      }),
    );
    source.context.rejection = create(RejectionEventContextSchema, {
      command: cause,
    });
    const context = await buildContext(
      BoundedContext.singleTenant("Silent commands")
        .add(createSilentCommandProcessManagerRepository())
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: (command) => {
            commands.push(command);
            return Promise.resolve();
          },
        }),
      setup,
    );
    try {
      await context.eventBus().post(source);
      await waitForCondition(() => SilentCommandProcessManager.rejectionCalls === 1);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectQueueStateSchema, { ids: ["silent-rejection"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        state: { id: "silent-rejection", queue: "rejected" },
        version: { number: 1 },
      });
      expect(commands).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("loads existing projection state before applying later delivered events", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createAccumulatingProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-accumulated-1", "task-accumulated"));
    await context.eventBus().post(createProjectCreated("event-accumulated-2", "task-accumulated"));
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-accumulated"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      id: "task-accumulated",
      name: "Task",
      priority: 2,
    });
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-accumulated"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({ version: { number: 2 } });
  });

  it("atomically updates a timestamped current Version after repository read-modify-write", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createExecutingProjectionRepository();
    repository.setStateHistoryEnabled(true);
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const storage = new CurrentRecordTestStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectOverviewStateSchema,
      stateHistory: true,
    });
    const initialVersion = create(VersionSchema, {
      number: 1,
      timestamp: create(TimestampSchema, { seconds: 41n, nanos: 7 }),
    });
    const nextVersion = create(VersionSchema, {
      number: 2,
      timestamp: create(TimestampSchema, { seconds: 42n, nanos: 8 }),
    });

    try {
      await context.stand().update(
        ProjectOverviewStateSchema,
        create(ProjectOverviewStateSchema, {
          id: "timestamped-cas",
          name: "Before",
          priority: 1,
        }),
        { version: initialVersion },
      );

      await expect(
        context.eventBus().post(
          createProjectCreated("timestamped-cas-event", "timestamped-cas", {
            version: nextVersion,
          }),
        ),
      ).resolves.toBeUndefined();
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["timestamped-cas"] })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        state: create(ProjectOverviewStateSchema, {
          id: "timestamped-cas",
          name: "Task (projected)",
          priority: 2,
        }),
        version: { number: 2 },
      });
      const standVersion = (
        await context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["timestamped-cas"] })
          .then((rows) => rows[0])
      )?.version;
      const storedVersions = await storage.readVersionMessages("timestamped-cas");
      expect(standVersion?.timestamp).toBeDefined();
      expect(storedVersions.current).toEqual(standVersion);
      expect(storedVersions.history).toEqual([standVersion]);
    } finally {
      await context.close();
    }
  });

  it("routes projection events without writing Stand when no subscriber is registered", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createReactingProjectionRepository()),
      setup,
    );

    await context.eventBus().post(createProjectCreated("event-reacting", "task-reacting"));

    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-reacting"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("delivers an Aggregate-produced Projection update after the shared inbox shard is released", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(createAggregateCommand("command-project-tenant", "task-tenant", "Tenant", "tenant-a"));

    const projected = await waitForProjectOverviewState(context, "task-tenant", "tenant-a");

    expect(projected).toMatchObject({
      name: "Tenant (projected)",
      priority: 2,
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-tenant"] },
          { tenantId: createTenantId("tenant-b") },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("finishes an accepted Command and its Projection after tenant removal", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );
    const index = requireTenantDirectory(context.tenantIndex);
    const id = createTenantId("tenant-a");
    const lookup = index.contains.bind(index);
    const checks = vi.spyOn(index, "contains");
    checks.mockImplementationOnce(async (requested) => {
      const accepted = await lookup(requested);
      await index.remove(requested);
      return accepted;
    });

    await context
      .commandBus()
      .post(createAggregateCommand("accepted", "project", "First", "tenant-a"));
    await boundedContextAccess.drainDeliveryHandoffs(context);
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
    expect(checks.mock.calls).toEqual([[id]]);

    await expect(
      context.commandBus().post(createAggregateCommand("new", "project", "Second", "tenant-a")),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });
    await expect(
      context.stand().queryVersioned(ProjectOverviewStateSchema, {}, { tenantId: id }),
    ).rejects.toMatchObject({ type: "TENANT_UNKNOWN" });

    await index.keep(id);
    expect(await waitForProjectOverviewState(context, "project", "tenant-a")).toMatchObject({
      name: "First (projected)",
    });
  });

  it("uses command tenant for domain Events emitted by an Aggregate", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await context
      .commandBus()
      .post(
        createAggregateCommand(
          "command-project-past-message-tenant",
          "task-past-message-tenant",
          "PastMessageTenant",
          "tenant-a",
        ),
      );

    const projected = await waitForProjectOverviewState(
      context,
      "task-past-message-tenant",
      "tenant-a",
    );

    expect(projected).toMatchObject({
      name: "PastMessageTenant (projected)",
      priority: 2,
    });
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-past-message-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects aggregate commands without ids before tenant projection updates", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createIdlessCommandProjectionRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createIdlessAggregateCommand("task-no-id-tenant", "NoIdTenant", "tenant-a")),
    ).rejects.toBeInstanceOf(CommandValidationError);
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-no-id-tenant"] },
          {
            tenantId: createTenantId("tenant-a"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-no-id-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("rejects aggregate commands with blank ids before tenant projection updates", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createExecutingProjectionRepository()),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("   ", "task-blank-id-tenant", "BlankId", "tenant-a")),
    ).rejects.toThrow(/command\.id/i);
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-blank-id-tenant"] },
          {
            tenantId: createTenantId("tenant-a"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-blank-id-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("uses command tenant metadata when stored aggregate events update projections", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.multiTenant("Tasks")
        .add(createTenantProjectionRepo())
        .add(createExecutingProjectionRepository()),
      setup,
    );
    const updates: ProjectOverviewState[] = [];
    await context.stand().subscribe(
      ProjectOverviewStateSchema,
      {
        next: (update) => {
          if (update.kind === "state") updates.push(update.state);
        },
        error: () => undefined,
      },
      { tenantId: createTenantId("tenant-a") },
    );

    await context
      .commandBus()
      .post(
        createAggregateCommand(
          "command-project-command-tenant",
          "task-command-tenant",
          "Tenant",
          "tenant-a",
        ),
      );

    const projected = await waitForProjectOverviewState(context, "task-command-tenant", "tenant-a");

    expect(projected).toMatchObject({
      name: "Tenant (projected)",
      priority: 2,
    });
    expect(updates).toEqual([
      create(ProjectOverviewStateSchema, {
        id: "task-command-tenant",
        name: "Tenant (projected)",
        priority: 2,
      }),
    ]);
    await expect(
      context
        .stand()
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-command-tenant"] },
          {
            tenantId: createTenantId("tenant-b"),
          },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("does not retain default-handled projection subscriber failures", async () => {
    const setup = createTestSetup(true);
    const subscriberFailure = new Error("projection subscriber failed after commit");
    ThrowingTaskProjection.failure = subscriberFailure;
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createThrowingProjectionRepository()),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-project-fails", "task-project-fails", "Projected")),
    ).resolves.toBeUndefined();

    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("snapshots stored-event dispatch failures as bounded diagnostics", async () => {
    const setup = createTestSetup(true);
    const thrown = new Error("x".repeat(600));
    thrown.name = "";
    delete thrown.stack;
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createExecutingRepository())
        .addEventDispatcher({
          messageSchemas: () => [ProjectCreatedSchema],
          dispatch: () => Promise.reject(thrown),
        }),
      setup,
    );

    await expect(
      context
        .commandBus()
        .post(createAggregateCommand("command-non-error-dispatch", "task-non-error-dispatch")),
    ).resolves.toBeUndefined();

    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("does not retain default-handled projection failures as dispatch diagnostics", async () => {
    const setup = createTestSetup(true);
    const subscriberFailure = new Error("bounded projection subscriber failed");
    ThrowingTaskProjection.failure = subscriberFailure;
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createProjectionProducingRepository())
        .add(createThrowingProjectionRepository()),
      setup,
    );

    for (let index = 0; index < 12; index++) {
      const suffix = String(index);
      await context
        .commandBus()
        .post(
          createAggregateCommand(
            `command-bounded-${suffix}`,
            `task-bounded-${suffix}`,
            `B${suffix}`,
          ),
        );
    }

    expect("storedEventDispatchFailures" in context).toBe(false);
  });

  it("advances a Projection version when the delivered Event has no producer version", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createExecutingProjectionRepository()),
      setup,
    );

    await context.eventBus().post(
      createProjectCreated("event-without-version", "task-without-version", {
        includeVersion: false,
      }),
    );
    await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-without-version"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({
      state: { name: "Task (projected)" },
    });
    await expect(
      context
        .stand()
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-without-version"] })
        .then((rows) => rows[0]),
    ).resolves.toMatchObject({ version: { number: 1 } });
  });

  it("rejects a default-routed Event without a producer ID", async () => {
    const repository = createRoutingRepository();

    await expect(
      repository.routeEvent(createProducerlessProjectCreated("event-no-producer", "field-task")),
    ).rejects.toThrow(/producer ID/);
  });

  it("rejects a malformed producer that claims the compatible target type", async () => {
    const repository = createRoutingRepository();
    const event = createProjectCreated("event-unreadable-producer", "first-field-task");
    if (event.context === undefined) throw new Error("Expected Event context.");
    event.context.producerId = create(AnySchema, {
      typeUrl: `p/${StringValueSchema.typeName}`,
      value: new Uint8Array([255]),
    });

    await expect(repository.routeEvent(event)).rejects.toThrow(/readable compatible producer ID/);
  });

  it("falls back from an incompatible non-finite numeric producer", async () => {
    const repository = createRoutingRepository();

    expect(
      (
        await repository.routeEvent(
          createProjectCreated("event-non-finite-producer", "first-field-task", {
            producerNumber: Number.NaN,
          }),
        )
      ).entityIds,
    ).toEqual(["first-field-task"]);
  });

  it("rejects non-finite first-field event IDs", async () => {
    const repository = createNonFiniteRouteRepository();

    await expect(
      repository.routeEvent(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-non-finite-field" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "source" })),
            version: create(VersionSchema, { number: 1 }),
          }),
          message: AnyPacker.pack(
            ProjectPriorityChangedSchema,
            create(ProjectPriorityChangedSchema, { id: Number.POSITIVE_INFINITY }),
          ),
        }),
      ),
    ).rejects.toThrow(/ID compatible with the Entity state/);
  });

  it("rejects invalid repository events before context event storage", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const repository = createRoutingRepository();
    const context = await buildContext(BoundedContext.singleTenant("Tasks").add(repository), setup);
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      context
        .eventBus()
        .post(createProducerlessProjectCreated("event-not-stored", "first-field-task")),
    ).rejects.toThrow(/producer ID/);
    await expect(eventStore.read()).resolves.toEqual([]);
  });

  it("runs repository event acceptance before custom dispatcher acceptance", async () => {
    const setup = createTestSetup(true);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const observed: string[] = [];
    const customDispatcher: EventDispatcher = {
      messageSchemas: () => [ProjectCreatedSchema],
      accept: () => {
        observed.push("custom-accept");
        return Promise.resolve();
      },
      dispatch: () => Promise.resolve(),
    };
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks")
        .add(createRoutingRepository())
        .addEventDispatcher(customDispatcher),
      setup,
    );

    await expect(
      context
        .eventBus()
        .post(createProducerlessProjectCreated("event-rejected-before-custom", "first-field-task")),
    ).rejects.toThrow(/producer ID/);
    expect(observed).toEqual([]);
  });

  it("rejects structurally fabricated handler metadata", () => {
    const handlers = EntityHandlers.define(ProjectAggregate, ProjectStateSchema, (builder) => [
      builder.assign(CreateProjectSchema, "createProject"),
    ]);
    const fabricated = { ...handlers } as unknown as EntityHandlersMetadata<
      ProjectAggregate,
      typeof ProjectStateSchema
    >;

    expect(
      () =>
        new Repository({
          entityType: ProjectAggregate,
          schema: ProjectStateSchema,
          handlers: fabricated,
        }),
    ).toThrow(RepositoryIdentityError);
  });

  it("reports missing projection subscriber methods with neutral repository execution wording", async () => {
    const setup = createTestSetup(true);
    const context = await buildContext(
      BoundedContext.singleTenant("Tasks").add(createMissingSubscriberRepo()),
      setup,
    );
    const descriptor = Object.getOwnPropertyDescriptor(
      MissingSubscriberMethodProjection.prototype,
      "missingSubscriber",
    );
    delete (MissingSubscriberMethodProjection.prototype as { missingSubscriber?: unknown })
      .missingSubscriber;

    try {
      await expect(
        context
          .eventBus()
          .post(createProjectCreated("event-missing-method", "task-missing-method")),
      ).resolves.toBeUndefined();
      await expect(
        serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup)),
      ).rejects.toThrow();
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(
          MissingSubscriberMethodProjection.prototype,
          "missingSubscriber",
          descriptor,
        );
      }
    }
  });
});

function createRoutingRepository(
  commandRouting?: CommandRouting<string> | CommandRouting<string, typeof ProjectAggregate>,
  eventRouting?: EventRouting<string> | EventRouting<string, typeof ProjectAggregate>,
): Repository<typeof ProjectAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectAggregate,
    ProjectStateSchema,
    (builder) => [
      builder.assign(CreateProjectSchema, "createProject"),
      builder.react(ProjectCreatedSchema, "reactToProjection"),
    ],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ProjectAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
    ...(commandRouting === undefined ? {} : { commandRouting }),
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createCreateProjectRoutingRepository(
  commandRouting?: CommandRouting<string>,
): Repository<typeof CreateProjectRoutingAggregate> {
  return new Repository({
    entityType: CreateProjectRoutingAggregate,
    schema: ProjectStateSchema,
    handlers: EntityHandlers.define(
      CreateProjectRoutingAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    ),
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createDraftProjectAggregateRepository(): Repository<typeof DraftProjectAggregate> {
  const handlers = EntityHandlers.define(DraftProjectAggregate, ProjectStateSchema, (builder) => [
    builder.assign(DraftProjectSchema, "assign"),
  ]);
  return new Repository({
    entityType: DraftProjectAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createBlankStateIdAggregateRepository(): Repository<typeof BlankStateIdAggregate> {
  return new Repository({
    entityType: BlankStateIdAggregate,
    schema: ProjectStateSchema,
    handlers: HandlerMetadataValues.defineArity(
      BlankStateIdAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "assign")],
      [
        {
          kind: "command-assignment",
          methodName: "assign",
          parameterCount: 1,
          outcomes: handlerOutcomes([ProjectCreatedSchema]),
        },
      ],
    ),
    events: [ProjectCreatedSchema],
  });
}

function createBlankStateIdProcessManagerRepository(): Repository<
  typeof BlankStateIdProcessManager
> {
  return new Repository({
    entityType: BlankStateIdProcessManager,
    schema: ProjectQueueStateSchema,
    handlers: EntityHandlers.define(
      BlankStateIdProcessManager,
      ProjectQueueStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "assign")],
    ),
  });
}

function createBlankStateIdProjectionRepository(): Repository<typeof BlankStateIdProjection> {
  return new Repository({
    entityType: BlankStateIdProjection,
    schema: ProjectOverviewStateSchema,
    handlers: EntityHandlers.define(
      BlankStateIdProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribe")],
    ),
  });
}

function createExecutingProjectionRepository(
  eventRouting?: EventRouting<string> | EventRouting<string, typeof ExecutingTaskProjection>,
): Repository<typeof ExecutingTaskProjection> {
  const handlers = EntityHandlers.define(
    ExecutingTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: ExecutingTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
    events: [ProjectPriorityChangedSchema],
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function handlerOutcomes(
  returned: readonly GenMessage<Message>[],
  thrown: readonly GenMessage<Message>[] = [],
) {
  return { returned, thrown };
}

function createFilteredProjectionRepository(): Repository<typeof FilteredTaskProjection> {
  const handlers = HandlerMetadataValues.defineArity(
    FilteredTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [
      builder.subscribe(ProjectCreatedSchema, "subscribeAnnouncements"),
      builder.subscribe(ProjectCreatedSchema, "subscribeFallback"),
    ],
    [
      {
        kind: "event-subscription",
        methodName: "subscribeAnnouncements",
        parameterCount: 1,
        origin: "domestic",
        where: { eventField: "name", equals: "announcements" },
      },
      {
        kind: "event-subscription",
        methodName: "subscribeFallback",
        parameterCount: 1,
        origin: "domestic",
      },
    ],
  );

  return new Repository({
    entityType: FilteredTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createFilteredAggregateRepository(): Repository<typeof FilteredEventAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    FilteredEventAggregate,
    ProjectStateSchema,
    (builder) => [
      builder.react(ProjectCreatedSchema, "reactAnnouncements"),
      builder.react(ProjectCreatedSchema, "reactFallback"),
    ],
    [
      {
        kind: "event-reaction",
        methodName: "reactAnnouncements",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
        where: { eventField: "name", equals: "announcements" },
      },
      {
        kind: "event-reaction",
        methodName: "reactFallback",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
      },
    ],
  );

  return new Repository({
    entityType: FilteredEventAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createFilteredProcessManagerRepository(): Repository<typeof FilteredProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    FilteredProcessManager,
    ProjectQueueStateSchema,
    (builder) => [
      builder.react(ProjectCreatedSchema, "reactAnnouncements"),
      builder.react(ProjectCreatedSchema, "reactFallback"),
      builder.command(ProjectCreatedSchema, "commandAnnouncements"),
      builder.command(ProjectCreatedSchema, "commandFallback"),
    ],
    [
      {
        kind: "event-reaction",
        methodName: "reactAnnouncements",
        parameterCount: 1,
        origin: "domestic",
        where: { eventField: "name", equals: "announcements" },
      },
      {
        kind: "event-reaction",
        methodName: "reactFallback",
        parameterCount: 1,
        origin: "domestic",
      },
      {
        kind: "command-reaction",
        methodName: "commandAnnouncements",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
        where: { eventField: "name", equals: "announcements" },
      },
      {
        kind: "command-reaction",
        methodName: "commandFallback",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: FilteredProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createVoidProcessManagerRepository(): Repository<typeof FilteredProcessManager> {
  return new Repository({
    entityType: FilteredProcessManager,
    schema: ProjectQueueStateSchema,
    handlers: EntityHandlers.define(FilteredProcessManager, ProjectQueueStateSchema, (builder) => [
      builder.react(ProjectCreatedSchema, "reactFallback"),
    ]),
    processManagerEventHistory: true,
  });
}

function createCommandOnlyProcessManagerRepository(): Repository<typeof FilteredProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    FilteredProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.command(ProjectCreatedSchema, "commandFallback")],
    [
      {
        kind: "command-reaction",
        methodName: "commandFallback",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );
  return new Repository({
    entityType: FilteredProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    processManagerEventHistory: true,
  });
}

function createGeneratedUnionProcessManagerRepository(): Repository<
  typeof UnionCommandProcessManager
> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: UnionCommandProcessManager,
        stateSchema: ProjectQueueStateSchema,
        handlers: [
          {
            kind: "command-reaction",
            methodName: "choose",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: handlerOutcomes([CreateFollowUpProjectSchema, DraftProjectSchema]),
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<UnionCommandProcessManager, typeof ProjectQueueStateSchema>;
  return new Repository({
    entityType: UnionCommandProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createOptionalCommandProcessManagerRepository(): Repository<
  typeof OptionalCommandProcessManager
> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: OptionalCommandProcessManager,
        stateSchema: ProjectQueueStateSchema,
        handlers: [
          {
            kind: "command-reaction",
            methodName: "choose",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: handlerOutcomes([CreateFollowUpProjectSchema, DraftProjectSchema]),
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<OptionalCommandProcessManager, typeof ProjectQueueStateSchema>;
  return new Repository({
    entityType: OptionalCommandProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createSilentCommandProcessManagerRepository(
  eventRouting?: EventRouting<string> | EventRouting<string, typeof SilentCommandProcessManager>,
): Repository<typeof SilentCommandProcessManager> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: SilentCommandProcessManager,
        stateSchema: ProjectQueueStateSchema,
        handlers: [
          {
            kind: "command-reaction",
            methodName: "commandSilently",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
          {
            kind: "command-reaction",
            methodName: "commandSilentlyOnRejection",
            input: { schema: TaskAlreadyDoneSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<SilentCommandProcessManager, typeof ProjectQueueStateSchema>;
  return new Repository({
    entityType: SilentCommandProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    eventRouting:
      eventRouting ??
      EventRouting.create<string>().route(TaskAlreadyDoneSchema, (r) => [r.id?.value ?? ""]),
  });
}

function createSequencedProjectOverviewRepository(
  eventRouting: EventRouting<ProjectSequenceId>,
): Repository<typeof SequencedProjectOverview> {
  const handlers = EntityHandlers.define(
    SequencedProjectOverview,
    SequencedProjectOverviewStateSchema,
    (builder) => [builder.subscribe(SequencedProjectOverviewCreatedSchema, "subscribeState")],
  );

  return new Repository({
    entityType: SequencedProjectOverview,
    schema: SequencedProjectOverviewStateSchema,
    handlers,
    eventRouting,
  });
}

function createProjectMilestoneProjectionRepository(
  eventRouting?: EventRouting<ProjectMilestoneId>,
  stateUpdateRouting?: StateUpdateRouting<ProjectMilestoneId>,
): Repository<typeof ProjectMilestoneProjection> {
  const handlers = EntityHandlers.define(
    ProjectMilestoneProjection,
    ProjectMilestoneOverviewStateSchema,
    (builder) => [
      builder.subscribe(ProjectMilestoneAddedSchema, "subscribe"),
      builder.subscribe(ProjectMilestoneSourceStateSchema, "subscribe"),
    ],
  );
  return new Repository({
    entityType: ProjectMilestoneProjection,
    schema: ProjectMilestoneOverviewStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
    ...(stateUpdateRouting === undefined ? {} : { stateUpdateRouting }),
  });
}

function createProjectMilestoneAggregateRepository(
  commandRouting?: CommandRouting<ProjectMilestoneId>,
): Repository<typeof ProjectMilestoneAggregate> {
  const handlers = EntityHandlers.define(
    ProjectMilestoneAggregate,
    ProjectMilestoneStateSchema,
    (builder) => [builder.assign(AddProjectMilestoneSchema, "assign")],
  );

  return new Repository({
    entityType: ProjectMilestoneAggregate,
    schema: ProjectMilestoneStateSchema,
    handlers,
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createRegisteredProjectAggregateRepository(): Repository<
  typeof RegisteredProjectAggregate
> {
  const handlers = EntityHandlers.define(
    RegisteredProjectAggregate,
    RegisteredProjectStateSchema,
    (builder) => [builder.assign(RegisterProjectSchema, "assign")],
  );

  return new Repository({
    entityType: RegisteredProjectAggregate,
    schema: RegisteredProjectStateSchema,
    handlers,
  });
}

function createProjectMilestoneProcessManagerRepository(
  eventRouting?:
    | EventRouting<ProjectMilestoneId>
    | EventRouting<ProjectMilestoneId, typeof ProjectMilestoneProcessManager>,
  options: { readonly doubleDispatchGuard?: boolean; readonly produces?: boolean } = {},
  commandRouting?:
    | CommandRouting<ProjectMilestoneId>
    | CommandRouting<ProjectMilestoneId, typeof ProjectMilestoneProcessManager>,
): Repository<typeof ProjectMilestoneProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectMilestoneProcessManager,
    ProjectMilestoneWorkflowStateSchema,
    (builder) =>
      options.produces === true
        ? [
            builder.assign(AddProjectMilestoneSchema, "assignAndProduce"),
            builder.react(ProjectMilestoneAddedSchema, "react"),
          ]
        : [builder.react(ProjectMilestoneAddedSchema, "react")],
    options.produces === true
      ? [
          {
            kind: "command-assignment",
            methodName: "assignAndProduce",
            parameterCount: 1,
            origin: "domestic",
            outcomes: handlerOutcomes([ProjectMilestoneAddedSchema]),
          },
          {
            kind: "event-reaction",
            methodName: "react",
            parameterCount: 1,
            origin: "domestic",
          },
        ]
      : [
          {
            kind: "event-reaction",
            methodName: "react",
            parameterCount: 1,
            origin: "domestic",
          },
        ],
  );

  return new Repository({
    entityType: ProjectMilestoneProcessManager,
    schema: ProjectMilestoneWorkflowStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
    ...(commandRouting === undefined ? {} : { commandRouting }),
    ...(options.doubleDispatchGuard === true ? { processManagerEventHistory: true } : {}),
  });
}

function createManagedProjection(): Repository<typeof ManagedTaskProjection> {
  const handlers = EntityHandlers.define(
    ManagedTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: ManagedTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createAlternateCatchUpProjectionRepository(): Repository<
  typeof AlternateCatchUpProjection
> {
  const handlers = EntityHandlers.define(AlternateCatchUpProjection, TaskListSchema, (builder) => [
    builder.subscribe(TaskCreatedSchema, "subscribeAggregate"),
  ]);

  return new Repository({
    entityType: AlternateCatchUpProjection,
    schema: TaskListSchema,
    handlers,
    eventRouting: EventRouting.create<TaskListId>().route(TaskCreatedSchema, (event) =>
      event.taskListId === undefined
        ? []
        : [create(TodoTaskListIdSchema, { value: event.taskListId.value })],
    ),
  });
}

function createBlockingCatchUpProjectionRepository(): Repository<typeof BlockingCatchUpProjection> {
  const handlers = EntityHandlers.define(
    BlockingCatchUpProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: BlockingCatchUpProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createGeneratedTwoArgProjectionRepository(
  eventRouting?: EventRouting<string>,
): Repository<typeof GeneratedTwoArgProjection> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: GeneratedTwoArgProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "subscribeTask",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<GeneratedTwoArgProjection, typeof ProjectOverviewStateSchema>;

  return new Repository({
    entityType: GeneratedTwoArgProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createRejectionObservingRepository(
  eventRouting?: EventRouting<string>,
): Repository<typeof RejectionObservingProjection> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: RejectionObservingProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "mutate",
            input: { schema: TaskAlreadyDoneSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
          {
            kind: "event-subscription",
            methodName: "observe",
            input: { schema: TaskAlreadyDoneSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<RejectionObservingProjection, typeof ProjectOverviewStateSchema>;

  return new Repository({
    entityType: RejectionObservingProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createContextMutatingGeneratedProjectionRepository(): Repository<
  typeof ContextMutatingGeneratedProjection
> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: ContextMutatingGeneratedProjection,
        stateSchema: ProjectOverviewStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "mutateContext",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
          {
            kind: "event-subscription",
            methodName: "observeContext",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<
    ContextMutatingGeneratedProjection,
    typeof ProjectOverviewStateSchema
  >;

  return new Repository({
    entityType: ContextMutatingGeneratedProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createUserIdProjectionRepository(): Repository<typeof UserIdProjection> {
  const handlers = EntityHandlers.define(
    UserIdProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeUser")],
  );

  return new Repository({
    entityType: UserIdProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createNonFiniteRouteRepository(): Repository<typeof NonFiniteRouteProjection> {
  const handlers = EntityHandlers.define(
    NonFiniteRouteProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectPriorityChangedSchema, "subscribeNumber")],
  );

  return new Repository({
    entityType: NonFiniteRouteProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createProjectIdTaskRepository(): Repository<typeof ProjectIdProjectAggregate> {
  const handlers = EntityHandlers.define(ProjectIdProjectAggregate, TaskSchema, (builder) => [
    builder.subscribe(TaskCreatedSchema, "subscribeTaskCreated"),
    builder.subscribe(ProjectMemberChangedSchema, "subscribeWrongId"),
  ]);

  return new Repository({
    entityType: ProjectIdProjectAggregate,
    schema: TaskSchema,
    handlers,
  });
}

function createInt32RoutingRepository(
  commandRouting?: CommandRouting<number>,
): Repository<typeof NumberedProjectAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    NumberedProjectAggregate,
    NumberedProjectStateSchema,
    (builder) => [
      builder.assign(CreateNumberedProjectSchema, "assign"),
      builder.react(NumberedProjectCreatedSchema, "react"),
    ],
    [
      {
        kind: "command-assignment",
        methodName: "assign",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([NumberedProjectCreatedSchema]),
      },
    ],
  );
  return new Repository({
    entityType: NumberedProjectAggregate,
    schema: NumberedProjectStateSchema,
    handlers,
    events: [NumberedProjectCreatedSchema],
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createInt64RoutingRepository(): Repository<typeof ProjectWorkflow> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectWorkflow,
    ProjectWorkflowStateSchema,
    (builder) => [
      builder.assign(ScheduleProjectWorkflowSchema, "assign"),
      builder.react(ProjectWorkflowScheduledSchema, "react"),
    ],
    [
      {
        kind: "command-assignment",
        methodName: "assign",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectWorkflowScheduledSchema]),
      },
    ],
  );
  return new Repository({
    entityType: ProjectWorkflow,
    schema: ProjectWorkflowStateSchema,
    handlers,
  });
}

function createMalformedFirstFieldRepository(): Repository<typeof MalformedFirstFieldAggregate> {
  const handlers = EntityHandlers.define(
    MalformedFirstFieldAggregate,
    ProjectStateSchema,
    (builder) => [
      builder.assign(InviteProjectMembersSchema, "assignRepeated"),
      builder.assign(AssignProjectAttributesSchema, "assignMap"),
    ],
  );
  return new Repository({
    entityType: MalformedFirstFieldAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createProjectIdProducingRepository(
  commandRouting?: CommandRouting<TaskId>,
): Repository<typeof ProjectIdProducingAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectIdProducingAggregate,
    TaskSchema,
    (builder) => [builder.assign(CreateTaskSchema, "assignTask")],
    [
      {
        kind: "command-assignment",
        methodName: "assignTask",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([TaskCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ProjectIdProducingAggregate,
    schema: TaskSchema,
    handlers,
    events: [TaskCreatedSchema],
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createTaskCreatedScalarProjectionRepository(): Repository<
  typeof TaskCreatedScalarProjection
> {
  const handlers = EntityHandlers.define(
    TaskCreatedScalarProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(TaskCreatedSchema, "subscribeTaskCreated")],
  );

  return new Repository({
    entityType: TaskCreatedScalarProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createCreateTaskScalarAggregateRepository(
  commandRouting?: CommandRouting<string>,
): Repository<typeof CreateTaskScalarAggregate> {
  const handlers = EntityHandlers.define(
    CreateTaskScalarAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateTaskSchema, "assignCreateTask")],
  );

  return new Repository({
    entityType: CreateTaskScalarAggregate,
    schema: ProjectStateSchema,
    handlers,
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createPassiveProjectionRepository(): Repository<typeof PassiveTaskProjection> {
  const handlers = EntityHandlers.define(
    PassiveTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: PassiveTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createAccumulatingProjectionRepository(): Repository<typeof AccumulatingTaskProjection> {
  const handlers = EntityHandlers.define(
    AccumulatingTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: AccumulatingTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createReactingProjectionRepository(): Repository<typeof ReactingTaskProjection> {
  const handlers = EntityHandlers.define(
    ReactingTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: ReactingTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createExecutingRepository(): Repository<typeof ExecutingProjectAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ExecutingProjectAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema], [TaskAlreadyDoneSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ExecutingProjectAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema, TaskAlreadyDoneSchema],
  });
}

function createManagedRepository(): Repository<typeof ManagedProjectAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ManagedProjectAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema], [TaskAlreadyDoneSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ManagedProjectAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema, TaskAlreadyDoneSchema],
  });
}

function createProjectIdRejectingRepository(): Repository<typeof ProjectIdRejectingAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectIdRejectingAggregate,
    TaskSchema,
    (builder) => [builder.assign(CreateTaskSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([], [TaskAlreadyDoneSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ProjectIdRejectingAggregate,
    schema: TaskSchema,
    handlers,
    events: [TaskCreatedSchema],
  });
}

function createGeneratedTwoArgAggregateRepository(): Repository<typeof GeneratedTwoArgAggregate> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: GeneratedTwoArgAggregate,
        stateSchema: ProjectStateSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "createProject",
            input: { schema: CreateProjectSchema, origin: "domestic" },
            outcomes: handlerOutcomes([ProjectCreatedSchema], [TaskAlreadyDoneSchema]),
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<GeneratedTwoArgAggregate, typeof ProjectStateSchema>;

  return new Repository({
    entityType: GeneratedTwoArgAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema, TaskAlreadyDoneSchema],
  });
}

function createGeneratedReactorRepository(
  guarded = false,
): Repository<typeof ProjectRegistrationReactorAggregate> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: ProjectRegistrationReactorAggregate,
        stateSchema: ProjectStateSchema,
        handlers: [
          {
            kind: "event-reaction",
            methodName: "reactProjection",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [ProjectRegisteredSchema], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<ProjectRegistrationReactorAggregate, typeof ProjectStateSchema>;

  return new Repository({
    entityType: ProjectRegistrationReactorAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectRegisteredSchema],
    ...(guarded ? { doubleDispatchGuard: { depth: 1 } } : {}),
  });
}

function createCountingReactorRepository(): Repository<typeof CountingReactorAggregate> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: CountingReactorAggregate,
        stateSchema: ProjectStateSchema,
        handlers: [
          {
            kind: "event-reaction",
            methodName: "reactProjection",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<CountingReactorAggregate, typeof ProjectStateSchema>;
  return new Repository({
    entityType: CountingReactorAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectRegisteredSchema],
  });
}

function createGuardedAggregateRepository(
  eventRouting?: EventRouting<string>,
): Repository<typeof GuardedAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    GuardedAggregate,
    ProjectStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactProjection")],
    [
      {
        kind: "event-reaction",
        methodName: "reactProjection",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: GuardedAggregate,
    schema: ProjectStateSchema,
    handlers,
    doubleDispatchGuard: { depth: 1 },
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createProducingGuardedAggregateRepository(): Repository<typeof ProducingGuardedAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ProducingGuardedAggregate,
    ProjectStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactProjection")],
    [
      {
        kind: "event-reaction",
        methodName: "reactProjection",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ProducingGuardedAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectRegisteredSchema],
    doubleDispatchGuard: { depth: 100 },
  });
}

function createHistoryReadingGuardedRepository(): Repository<
  typeof HistoryReadingGuardedAggregate
> {
  const handlers = HandlerMetadataValues.defineArity(
    HistoryReadingGuardedAggregate,
    ProjectStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactProjection")],
    [
      {
        kind: "event-reaction",
        methodName: "reactProjection",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
      },
    ],
  );
  return new Repository({
    entityType: HistoryReadingGuardedAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectRegisteredSchema],
    doubleDispatchGuard: { depth: 1 },
  });
}

function routeAggregateTargets(
  repository: Repository<typeof ProducingGuardedAggregate>,
  entityIds: readonly string[],
): void {
  const routeEvent = repository.routeEvent.bind(repository);
  Object.assign(repository, {
    async routeEvent(event: SpineEvent) {
      return { ...(await routeEvent(event)), entityIds: Object.freeze([...entityIds]) };
    },
  });
}

function createGeneratedCommandingRepository(): Repository<
  typeof GeneratedCommandingProcessManager
> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: GeneratedCommandingProcessManager,
        stateSchema: ProjectQueueStateSchema,
        handlers: [
          {
            kind: "command-reaction",
            methodName: "commandProjection",
            input: { schema: ProjectCreatedSchema, origin: "domestic" },
            outcomes: { returned: [CreateFollowUpProjectSchema], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<
    GeneratedCommandingProcessManager,
    typeof ProjectQueueStateSchema
  >;

  return new Repository({
    entityType: GeneratedCommandingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createMultiManagedRepository(): Repository<typeof MultiManagedAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    MultiManagedAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: MultiManagedAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
  });
}

function createEmptyManagedRepository(): Repository<typeof EmptyManagedAggregate> {
  const handlers = EntityHandlers.define(EmptyManagedAggregate, ProjectStateSchema, (builder) => [
    builder.assign(CreateProjectSchema, "createProject"),
  ]);

  return new Repository({
    entityType: EmptyManagedAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
  });
}

function createEnvelopeManagedRepository(): Repository<typeof EnvelopeManagedAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    EnvelopeManagedAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: EnvelopeManagedAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
  });
}

function createValidatingRepository(): Repository<typeof ValidatingProjectAggregate> {
  const handlers = EntityHandlers.define(
    ValidatingProjectAggregate,
    ProjectSubmissionStateSchema,
    (builder) => [builder.assign(CreateProjectSubmissionSchema, "createProject")],
  );

  return new Repository({
    entityType: ValidatingProjectAggregate,
    schema: ProjectSubmissionStateSchema,
    handlers,
  });
}

function createProjectSubmissionIdRouteRepository(
  commandRouting?: CommandRouting<ProjectSubmissionId>,
): Repository<typeof ProjectSubmissionIdRouteAggregate> {
  const handlers = EntityHandlers.define(
    ProjectSubmissionIdRouteAggregate,
    ProjectSubmissionIdStateSchema,
    (builder) => [builder.assign(CreateProjectSubmissionSchema, "createProject")],
  );

  return new Repository({
    entityType: ProjectSubmissionIdRouteAggregate,
    schema: ProjectSubmissionIdStateSchema,
    handlers,
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createValidatingProcessManagerRepository(): Repository<typeof ValidatingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    ValidatingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.assign(CreateProjectSubmissionSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ValidatingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createTransitionViolatingRepository(): Repository<typeof TransitionViolatingAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    TransitionViolatingAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: TransitionViolatingAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createRecoveringTransitionRepository(): Repository<typeof RecoveringTransitionAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    RecoveringTransitionAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RecoveringTransitionAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createAsyncAssigneeRepository(): Repository<typeof AsyncAssigneeAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    AsyncAssigneeAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: AsyncAssigneeAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createRejectedAsyncAssigneeRepository(): Repository<
  typeof RejectedAsyncAssigneeAggregate
> {
  const handlers = EntityHandlers.define(
    RejectedAsyncAssigneeAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
  );

  return new Repository({
    entityType: RejectedAsyncAssigneeAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createSerialAsyncAssigneeRepository(): Repository<typeof SerialAsyncAssigneeAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    SerialAsyncAssigneeAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: SerialAsyncAssigneeAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createSpineVersionRepository(): Repository<typeof SpineVersionAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    SpineVersionAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: SpineVersionAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createProjectionProducingRepository(): Repository<typeof ProjectionProducingAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ProjectionProducingAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ProjectionProducingAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createTenantProjectionRepo(): Repository<
  typeof CommandTenantProjectionProducingAggregate
> {
  const handlers = HandlerMetadataValues.defineArity(
    CommandTenantProjectionProducingAggregate,
    ProjectStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: CommandTenantProjectionProducingAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createProcessManagerAssignRepository(
  commandRouting?: CommandRouting<string>,
): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema], [TaskAlreadyDoneSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    events: [ProjectCreatedSchema, TaskAlreadyDoneSchema],
    ...(commandRouting === undefined ? {} : { commandRouting }),
  });
}

function createIdlessCommandProcessManagerRepository(): Repository<
  typeof IdlessCommandProcessManager
> {
  return new Repository({
    entityType: IdlessCommandProcessManager,
    schema: ProjectQueueStateSchema,
    handlers: EntityHandlers.define(
      IdlessCommandProcessManager,
      ProjectQueueStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    ),
  });
}

function createIdlessCommandProjectionRepository(): Repository<
  typeof IdlessCommandProjectionAggregate
> {
  return new Repository({
    entityType: IdlessCommandProjectionAggregate,
    schema: ProjectStateSchema,
    handlers: EntityHandlers.define(
      IdlessCommandProjectionAggregate,
      ProjectStateSchema,
      (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    ),
  });
}

function createProcessManagerReactRepository(
  eventRouting?: EventRouting<string>,
): Repository<typeof RoutingProcessManager> {
  const handlers = EntityHandlers.define(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createProcessManagerCommandAndReactRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [
      builder.assign(CreateProjectSchema, "createProject"),
      builder.react(ProjectCreatedSchema, "reactTask"),
    ],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
      {
        kind: "event-reaction",
        methodName: "reactTask",
        parameterCount: 1,
        origin: "domestic",
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createDiagnosticOnlyProcessManagerRepository(): Repository<
  typeof DiagnosticOnlyProcessManager
> {
  const handlers = HandlerMetadataValues.defineArity(
    DiagnosticOnlyProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.assign(CreateProjectSchema, "createProject")],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: DiagnosticOnlyProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
    processManagerEventHistory: true,
  });
}

function createGuardedSupportAgentRepository(
  agent: SupportReplyAgentId,
  retainHistory: boolean,
): Repository<typeof GuardedSupportAgent> {
  const handlers = HandlerMetadataValues.defineArity(
    GuardedSupportAgent,
    SupportReplyAgentStateSchema,
    (builder) => [builder.react(SupportTicketUpdatedSchema, "onTicketUpdated")],
    [
      {
        kind: "event-reaction",
        methodName: "onTicketUpdated",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([SupportReplyDraftedSchema]),
      },
    ],
  );
  return new Repository({
    entityType: GuardedSupportAgent,
    schema: SupportReplyAgentStateSchema,
    handlers,
    ai: { models: [] },
    events: [SupportReplyDraftedSchema],
    eventRouting: EventRouting.create<SupportReplyAgentId>().route(
      SupportTicketUpdatedSchema,
      () => [agent],
    ),
    ...(retainHistory ? { processManagerEventHistory: true } : {}),
  });
}

function createGuardedProcessManagerReactRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = EntityHandlers.define(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    processManagerEventHistory: true,
  });
}

function createInboxCheckRepo(): Repository<typeof InboxCheckingProcessManager> {
  const handlers = EntityHandlers.define(
    InboxCheckingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: InboxCheckingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createBlockingPmRepo(): Repository<typeof BlockingProcessManager> {
  const handlers = EntityHandlers.define(
    BlockingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: BlockingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createSplitPmRepo(
  eventRouting?: EventRouting<string> | EventRouting<string, typeof SplitRouteProcessManager>,
): Repository<typeof SplitRouteProcessManager> {
  const handlers = EntityHandlers.define(
    SplitRouteProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTask")],
  );

  return new Repository({
    entityType: SplitRouteProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    ...(eventRouting === undefined ? {} : { eventRouting }),
  });
}

function createProcessManagerEventRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [
      builder.react(ProjectCreatedSchema, "reactTask"),
      builder.command(ProjectCreatedSchema, "commandProject"),
    ],
    [
      {
        kind: "event-reaction",
        methodName: "reactTask",
        parameterCount: 1,
        origin: "domestic",
      },
      {
        kind: "command-reaction",
        methodName: "commandProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createProcessManagerEventProducingRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.react(ProjectCreatedSchema, "reactTaskWithEvent")],
    [
      {
        kind: "event-reaction",
        methodName: "reactTaskWithEvent",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createProcessManagerCommandOnlyRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.command(ProjectCreatedSchema, "commandProject")],
    [
      {
        kind: "command-reaction",
        methodName: "commandProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createCommandSubstitutingProcessManagerRepository(): Repository<
  typeof CommandSubstitutingProcessManager
> {
  const handlers = HandlerMetadataValues.defineArity(
    CommandSubstitutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [
      builder.substitute(CreateProjectSubmissionSchema, "substitute"),
      builder.substitute(CreateProjectSchema, "neighbor"),
    ],
    [
      {
        kind: "command-substitution",
        methodName: "substitute",
        parameterCount: 2,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateFollowUpProjectSchema]),
      },
      {
        kind: "command-substitution",
        methodName: "neighbor",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: CommandSubstitutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    commandRouting: CommandRouting.create<string>().route(
      CreateProjectSubmissionSchema,
      () => "transform-target",
    ),
  });
}

function createGuardedProcessManagerCommandOnlyRepository(): Repository<
  typeof RoutingProcessManager
> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.command(ProjectCreatedSchema, "commandProject")],
    [
      {
        kind: "command-reaction",
        methodName: "commandProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
    processManagerEventHistory: true,
  });
}

function createProcessManagerMixedEventRepository(): Repository<typeof RoutingProcessManager> {
  const handlers = HandlerMetadataValues.defineArity(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [
      builder.react(ProjectCreatedSchema, "reactTaskWithEvent"),
      builder.command(ProjectCreatedSchema, "commandProject"),
    ],
    [
      {
        kind: "event-reaction",
        methodName: "reactTaskWithEvent",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectRegisteredSchema]),
      },
      {
        kind: "command-reaction",
        methodName: "commandProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([CreateProjectSchema]),
      },
    ],
  );

  return new Repository({
    entityType: RoutingProcessManager,
    schema: ProjectQueueStateSchema,
    handlers,
  });
}

function createMissingSubscriberRepo(): Repository<typeof MissingSubscriberMethodProjection> {
  const handlers = EntityHandlers.define(
    MissingSubscriberMethodProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "missingSubscriber")],
  );

  return new Repository({
    entityType: MissingSubscriberMethodProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createThrowingProjectionRepository(): Repository<typeof ThrowingTaskProjection> {
  const handlers = EntityHandlers.define(
    ThrowingTaskProjection,
    ProjectOverviewStateSchema,
    (builder) => [builder.subscribe(ProjectCreatedSchema, "subscribeTask")],
  );

  return new Repository({
    entityType: ThrowingTaskProjection,
    schema: ProjectOverviewStateSchema,
    handlers,
  });
}

function createReactionMetadataRepository(): Repository<typeof ReactionMetadataAggregate> {
  const handlers = HandlerMetadataValues.defineArity(
    ReactionMetadataAggregate,
    ProjectStateSchema,
    (builder) => [
      builder.assign(CreateProjectSchema, "createProject"),
      builder.react(ProjectCreatedSchema, "reactTask"),
    ],
    [
      {
        kind: "command-assignment",
        methodName: "createProject",
        parameterCount: 1,
        origin: "domestic",
        outcomes: handlerOutcomes([ProjectCreatedSchema]),
      },
    ],
  );

  return new Repository({
    entityType: ReactionMetadataAggregate,
    schema: ProjectStateSchema,
    handlers,
    events: [ProjectCreatedSchema],
  });
}

function createMalformedEventRepository(): Repository<typeof MalformedEventAggregate> {
  const handlers = EntityHandlers.define(MalformedEventAggregate, ProjectStateSchema, (builder) => [
    builder.assign(CreateProjectSchema, "createProject"),
  ]);

  return new Repository({
    entityType: MalformedEventAggregate,
    schema: ProjectStateSchema,
    handlers,
  });
}

function createAggregateEvent(
  id: string,
  aggregateId: string,
  version: number,
  name = "Task",
): SpineEvent {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(
        StringValueSchema,
        create(StringValueSchema, { value: aggregateId }),
      ),
      timestamp: create(TimestampSchema, { seconds: BigInt(version) }),
      version: create(VersionSchema, { number: version }),
    }),
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, {
        id: aggregateId,
        name,
        priority: 1,
      }),
    ),
  });
}

function createProjectRegistered(
  id: string,
  aggregateId: string,
  version: number,
  name = "Task",
): SpineEvent {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(
        StringValueSchema,
        create(StringValueSchema, { value: aggregateId }),
      ),
      timestamp: create(TimestampSchema, { seconds: BigInt(version) }),
      version: create(VersionSchema, { number: version }),
    }),
    message: AnyPacker.pack(
      ProjectRegisteredSchema,
      create(ProjectRegisteredSchema, { id: aggregateId, name, priority: 1 }),
    ),
  });
}

function createAggregateCommand(id: string, aggregateId: string, name = "Task", tenantId?: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined
          ? {}
          : {
              tenantId: create(TenantIdSchema, {
                kind: {
                  case: "value",
                  value: tenantId,
                },
              }),
            }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      CreateProjectSchema,
      create(CreateProjectSchema, {
        id: aggregateId,
        name,
      }),
    ),
  });
}

function createGeneratedCreateProject(
  id: string,
  aggregateId: string,
  name = "Task",
  tenantId?: string,
) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined
          ? {}
          : { tenantId: create(TenantIdSchema, { kind: { case: "value", value: tenantId } }) }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      CreateProjectSchema,
      create(CreateProjectSchema, { id: aggregateId, name }),
    ),
  });
}

function createDraftProject(commandId: string, entityId: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: commandId }),
    context: create(CommandContextSchema),
    message: AnyPacker.pack(
      DraftProjectSchema,
      create(DraftProjectSchema, { id: entityId, name: "Implicit" }),
    ),
  });
}

function admittedCommandContext() {
  return create(CommandContextSchema, {
    actorContext: create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "user-1" }),
    }),
  });
}

function readStateChange(event: SpineEvent | undefined) {
  if (event?.message === undefined) {
    throw new Error("Expected an Entity state change event.");
  }
  return AnyPacker.tryUnpack(event.message, EntityStateChangedSchema);
}

function diagnosticTenants(events: readonly SpineEvent[]): readonly string[] {
  return events.map((event) => {
    const origin = event.context?.origin;
    if (origin?.case !== "pastMessage") {
      throw new Error("Expected diagnostic event origin.");
    }
    const tenant = origin.value.actorContext?.tenantId?.kind;
    return tenant?.case === "value" ? tenant.value : "";
  });
}

function createContextlessGeneratedCreateProject(id: string, aggregateId: string, name = "Task") {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    message: AnyPacker.pack(
      CreateProjectSchema,
      create(CreateProjectSchema, { id: aggregateId, name }),
    ),
  });
}

function createCreateProject(id: string, taskId: string, title = "Task") {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      CreateTaskSchema,
      create(CreateTaskSchema, {
        id: create(TaskIdSchema, { value: taskId }),
        taskListId: create(TodoTaskListIdSchema, { value: "task-list" }),
        title,
      }),
    ),
  });
}

function createValidatedCommand(id: string, aggregateId: string, name: string, tenantId?: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined
          ? {}
          : {
              tenantId: create(TenantIdSchema, {
                kind: {
                  case: "value",
                  value: tenantId,
                },
              }),
            }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      CreateProjectSubmissionSchema,
      create(CreateProjectSubmissionSchema, {
        id: aggregateId,
        name,
      }),
    ),
  });
}

function createIdlessAggregateCommand(aggregateId: string, name = "Task", tenantId?: string) {
  return create(CommandSchema, {
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        ...(tenantId === undefined
          ? {}
          : {
              tenantId: create(TenantIdSchema, {
                kind: {
                  case: "value",
                  value: tenantId,
                },
              }),
            }),
        actor: create(UserIdSchema, { value: "user-1" }),
      }),
    }),
    message: AnyPacker.pack(
      CreateProjectSchema,
      create(CreateProjectSchema, { id: aggregateId, name }),
    ),
  });
}

function requireEntityInboxTarget(repository: RepositoryView): {
  deliver(message: InboxMessage, tenantId?: TenantId): Promise<unknown>;
} {
  const target = repositoryAccess.entityInboxTarget(repository);
  if (target === undefined) {
    throw new Error("Expected a Entity Inbox target.");
  }

  return target;
}

function requireProjectionInboxTarget(repository: RepositoryView): {
  deliver(message: InboxMessage, tenantId?: TenantId): Promise<void>;
} {
  const target = repositoryAccess.projectionInboxTarget(repository);
  if (target === undefined) {
    throw new Error("Expected a projection inbox target.");
  }

  return target;
}

async function storeEntityInboxCommand(
  delivery: Delivery,
  command: SpineCommand,
  whenReceived: Date,
  version: bigint,
  overrides: {
    readonly signalId?: string;
    readonly targetId?: Any;
    readonly targetTypeName?: string;
  } = {},
) {
  const message = await delivery.inbox.receive({
    inboxId: {
      targetId: overrides.targetId ?? Identifiers.pack("string", readAggregateId(command)),
      targetTypeName: overrides.targetTypeName ?? ProjectQueueStateSchema.typeName,
    },
    signalId: overrides.signalId ?? command.id?.uuid ?? "missing-command-id",
    signal: AnyPacker.pack(CommandSchema, command),
    label: "HANDLE_COMMAND",
    status: "TO_DELIVER",
    shard: ShardIndex.single(),
    whenReceived: timestampFromDate(whenReceived),
    version,
  });

  return message;
}

async function storeEntityInboxEvent(
  delivery: Delivery,
  event: SpineEvent,
  whenReceived: Date,
  version: bigint,
  overrides: {
    readonly signalId?: string;
    readonly targetId?: string;
    readonly packedTargetId?: Any;
    readonly targetTypeName?: string;
    readonly label?: InboxMessage["label"];
    readonly signal?: NonNullable<InboxMessage["signal"]>;
  } = {},
) {
  const message = await delivery.inbox.receive({
    inboxId: {
      targetId:
        overrides.packedTargetId ??
        Identifiers.pack("string", overrides.targetId ?? readProjectOverviewId(event)),
      targetTypeName: overrides.targetTypeName ?? ProjectQueueStateSchema.typeName,
    },
    signalId: overrides.signalId ?? event.id?.value ?? "missing-event-id",
    signal: overrides.signal ?? AnyPacker.pack(EventSchema, event),
    label: overrides.label ?? "REACT_UPON_EVENT",
    status: "TO_DELIVER",
    shard: ShardIndex.single(),
    whenReceived: timestampFromDate(whenReceived),
    version,
  });

  return message;
}

function readAggregateId(command: SpineCommand): string {
  const message =
    command.message === undefined
      ? undefined
      : AnyPacker.tryUnpack(command.message, CreateProjectSchema);

  if (message === undefined) {
    const validated =
      command.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(command.message, CreateProjectSubmissionSchema);
    if (validated === undefined) {
      throw new Error("Expected a readable process-manager command payload.");
    }
    return validated.id;
  }

  return message.id;
}

function readProjectOverviewId(event: SpineEvent): string {
  const message =
    event.message === undefined
      ? undefined
      : AnyPacker.tryUnpack(event.message, ProjectCreatedSchema);

  if (message === undefined) {
    throw new Error("Expected a readable Entity event payload.");
  }

  return message.id;
}

function createProjectCreated(
  id: string,
  entityId: string,
  options: {
    readonly producerId?: string;
    readonly name?: string;
    readonly producerNumber?: number;
    readonly importTenantId?: string;
    readonly importTenantKind?: TenantKind;
    readonly pastMessageTenantId?: string;
    readonly pastMessageTenantKind?: TenantKind;
    readonly actorId?: string;
    readonly includeVersion?: boolean;
    readonly version?: import("@spine-event-engine/proto").Version;
  } = {},
) {
  const origin = projectionEventOrigin(options);

  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      ...(origin === undefined ? {} : { origin }),
      producerId:
        projectionProducerId(options) ??
        AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: entityId })),
      timestamp: create(TimestampSchema, { seconds: 1n }),
      ...(options.includeVersion === false
        ? {}
        : { version: options.version ?? create(VersionSchema, { number: 1 }) }),
    }),
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, {
        id: entityId,
        name: options.name ?? "Task",
        priority: 1,
      }),
    ),
  });
}

function createProducerlessProjectCreated(id: string, entityId: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, { timestamp: Time.currentTime() }),
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, {
        id: entityId,
        name: "Task",
        priority: 1,
      }),
    ),
  });
}

function projectionEventOrigin(options: {
  readonly importTenantId?: string;
  readonly importTenantKind?: TenantKind;
  readonly pastMessageTenantId?: string;
  readonly pastMessageTenantKind?: TenantKind;
  readonly actorId?: string;
}) {
  if (
    options.importTenantId !== undefined ||
    (options.actorId !== undefined && options.pastMessageTenantId === undefined)
  ) {
    return {
      case: "importContext" as const,
      value: create(ActorContextSchema, {
        ...(options.importTenantId === undefined
          ? {}
          : { tenantId: createTenantId(options.importTenantId, options.importTenantKind) }),
        ...(options.actorId === undefined
          ? {}
          : { actor: create(UserIdSchema, { value: options.actorId }) }),
      }),
    };
  }
  if (options.pastMessageTenantId !== undefined) {
    return {
      case: "pastMessage" as const,
      value: create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "past-command" })),
          typeName: CreateProjectSchema.typeName,
        }),
        actorContext: create(ActorContextSchema, {
          tenantId: createTenantId(options.pastMessageTenantId, options.pastMessageTenantKind),
          ...(options.actorId === undefined
            ? {}
            : { actor: create(UserIdSchema, { value: options.actorId }) }),
        }),
      }),
    };
  }
  return undefined;
}

type TenantKind = "value" | "domain" | "email";

function createTenantId(value: string, kind: TenantKind = "value") {
  if (kind === "domain") {
    return create(TenantIdSchema, {
      kind: {
        case: "domain",
        value: create(InternetDomainSchema, { value }),
      },
    });
  }
  if (kind === "email") {
    return create(TenantIdSchema, {
      kind: {
        case: "email",
        value: create(EmailAddressSchema, { value }),
      },
    });
  }

  return create(TenantIdSchema, {
    kind: {
      case: "value",
      value,
    },
  });
}

function projectionProducerId(options: {
  readonly producerId?: string;
  readonly producerNumber?: number;
}) {
  if (options.producerNumber !== undefined) {
    return AnyPacker.pack(
      DoubleValueSchema,
      create(DoubleValueSchema, { value: options.producerNumber }),
    );
  }
  if (options.producerId !== undefined) {
    return AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: options.producerId }));
  }
  return undefined;
}

function readReadableProducerId(event: { readonly context?: unknown } | undefined) {
  const producerId = (
    event?.context as
      { readonly producerId?: ReturnType<typeof AnyPacker.pack> | undefined } | undefined
  )?.producerId;

  if (producerId === undefined) {
    return undefined;
  }

  return (
    AnyPacker.tryUnpack(producerId, DoubleValueSchema)?.value ??
    AnyPacker.tryUnpack(producerId, UserIdSchema)?.value ??
    AnyPacker.tryUnpack(producerId, StringValueSchema)?.value ??
    AnyPacker.tryUnpack(producerId, BoolValueSchema)?.value
  );
}

function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((fulfill) => {
    resolve = () => {
      fulfill();
    };
  });

  return { promise, resolve };
}

function delay(ms: number): Promise<"pending"> {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve("pending");
    }, ms);
  });
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 500;

  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error("Timed out waiting for condition.");
}

async function waitForProjectOverviewState(
  context: BoundedContext,
  id: string,
  tenantId?: string,
): Promise<ProjectOverviewState | undefined> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    const state = await context
      .stand()
      .queryVersioned(
        ProjectOverviewStateSchema,
        { ids: [id] },
        tenantId === undefined ? {} : { tenantId: createTenantId(tenantId) },
      )
      .then((rows) => rows[0]?.state);
    if (state !== undefined) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return undefined;
}

async function waitForStoredEvents(
  eventStore: EventStore,
  count: number,
): Promise<readonly SpineEvent[]> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    const events = await eventStore.read();
    if (events.length >= count) {
      return events;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return await eventStore.read();
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timer = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}.`));
    }, 1_000);
  });

  try {
    return await Promise.race([promise, timer]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

/**
 * Test-only view of the shared current-record and diagnostic-event storage seam.
 */
class CurrentRecordTestStorage<S extends Message = Message> {
  readonly #factory: InMemoryStorageFactory;
  readonly #input: EntityStorageInput<unknown, S>;
  readonly #stateSchema: GenMessage<S>;

  constructor(options: {
    readonly context: StorageContext;
    readonly storageFactory: InMemoryStorageFactory;
    readonly stateSchema: GenMessage<S>;
    readonly stateHistory?: boolean;
    readonly eventHistory?: boolean;
  }) {
    this.#factory = options.storageFactory;
    this.#stateSchema = options.stateSchema;
    const metadata = describeEntityMetadata(options.stateSchema);
    this.#input = {
      ...standEntityStorageDescriptor(
        options.context,
        options.stateSchema,
        metadata.columns.map(
          (field) =>
            new RecordColumn(
              field.name,
              ColumnTypes.fromField(field.descriptor),
              (state) => (state as Record<string, unknown>)[field.localName],
            ),
        ),
      ),
      stateHistory: options.stateHistory ?? false,
      eventHistory: options.eventHistory ?? false,
    } as EntityStorageInput<unknown, S>;
  }

  async readCurrent(id: unknown): Promise<
    | {
        readonly entityId: unknown;
        readonly lifecycle: { readonly archived: boolean; readonly deleted: boolean };
        readonly state: S;
        readonly version: bigint;
      }
    | undefined
  > {
    const storage = this.#open();
    try {
      const current = await storage.current.read(id);
      if (current === undefined) return undefined;
      if (current.entityId === undefined)
        throw new Error("EntityRecord current record has no packed entity ID.");
      const entityId = this.#input.id.unpack(current.entityId);
      if (entityId === undefined)
        throw new Error("EntityRecord current record ID does not match its Entity schema.");
      const unpacked = EntityRecords.unpack(this.#stateSchema, current);
      return {
        entityId,
        lifecycle: { archived: unpacked.archived, deleted: unpacked.deleted },
        state: unpacked.state as S,
        version: unpacked.version,
      };
    } finally {
      storage.close();
    }
  }

  async readVersionMessages(id: unknown): Promise<{
    readonly current: Version | undefined;
    readonly history: readonly Version[];
  }> {
    const storage = this.#open();
    try {
      const current = await storage.current.read(id);
      const states = await storage.states.backward(id, 10);
      return {
        current: current?.version,
        history: states.map((record) => {
          if (record.version === undefined) {
            throw new Error("Every stored Entity history record must include its Version.");
          }
          return record.version;
        }),
      };
    } finally {
      storage.close();
    }
  }

  async readEvents(id: unknown): Promise<readonly SpineEvent[]> {
    const storage = this.#open();
    try {
      return await storage.events.backward(id, 10_000);
    } finally {
      storage.close();
    }
  }

  async readStates(id: unknown): Promise<
    readonly {
      readonly entityId: unknown;
      readonly state: S;
      readonly version: bigint;
    }[]
  > {
    const storage = this.#open();
    try {
      return (await storage.states.backward(id, 10_000)).map((record) => {
        if (record.entityId === undefined) {
          throw new Error("EntityRecord state-history row has no packed entity ID.");
        }
        const entityId = this.#input.id.unpack(record.entityId);
        if (entityId === undefined) {
          throw new Error("EntityRecord state-history ID does not match its Entity schema.");
        }
        const unpacked = EntityRecords.unpack(this.#stateSchema, record);
        return { entityId, state: unpacked.state as S, version: unpacked.version };
      });
    } finally {
      storage.close();
    }
  }

  async writeCurrent(current: {
    readonly entityId: unknown;
    readonly lifecycle: { readonly archived: boolean; readonly deleted: boolean };
    readonly state: S;
    readonly version: bigint | Version;
  }): Promise<void> {
    const storage = this.#open();
    try {
      await storage.current.write(
        EntityRecords.pack(
          this.#stateSchema,
          current.entityId,
          current.state,
          current.version,
          current.lifecycle,
        ),
      );
    } finally {
      storage.close();
    }
  }

  #open() {
    return this.#factory.createEntityStorage(this.#input) as {
      readonly current: {
        read(id: unknown): Promise<EntityRecord | undefined>;
        write(record: EntityRecord): Promise<void>;
      };
      readonly events: {
        backward(id: unknown, depth: number): Promise<readonly SpineEvent[]>;
      };
      readonly states: {
        backward(id: unknown, depth: number): Promise<readonly EntityRecord[]>;
      };
      close(): void;
    };
  }
}

type ReadEntityStorage = EntityStorageConformance<unknown, Message> & { close(): void };

class CountingGuardHistoryFactory extends InMemoryStorageFactory {
  guardHistoryReads = 0;

  #input: EntityStorageInput<unknown, Message> | undefined;

  async appendOrphan(event: SpineEvent): Promise<void> {
    if (this.#input === undefined) throw new Error("Expected Aggregate Entity storage input.");
    const storage = super.createEntityStorage(this.#input) as ReadEntityStorage;
    try {
      await storage.events.append(event);
    } finally {
      storage.close();
    }
  }

  override createEntityStorage(input: unknown): unknown {
    const descriptor = input as EntityStorageInput<unknown, Message>;
    if (descriptor.eventHistory) this.#input = descriptor;
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    const events = {
      ...storage.events,
      backward: (id: unknown, depth: number, startingFromVersion?: bigint) => {
        this.guardHistoryReads += 1;
        return storage.events.backward(id, depth, startingFromVersion);
      },
    };
    return new Proxy(storage, {
      get(target, property) {
        if (property === "events") return events;
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        const bound: unknown = value.bind(target);
        return bound;
      },
    });
  }
}

/**
 * Persists one output Event before failing the corresponding Aggregate state commit.
 */
class OrphanAggregateEventFactory extends InMemoryStorageFactory {
  #failOnce = true;
  orphanedEvents = 0;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: async <T, U extends Message>(unit: EntityCommitInput<T, U>): Promise<void> => {
        if (this.#failOnce && (unit.events?.length ?? 0) > 0) {
          this.#failOnce = false;
          const history = super.createEntityStorage(input) as ReadEntityStorage;
          try {
            for (const event of unit.events ?? []) await history.events.append(event);
          } finally {
            history.close();
          }
          this.orphanedEvents += 1;
          throw new Error("forced state commit failure after Event append");
        }
        await storage.commit(unit);
      },
      close: () => storage.close(),
      closeIdle: () => {
        storage.closeIdle();
      },
    } satisfies EntityCommitStorage;
  }
}

class RetainedEntityStorageFactory extends InMemoryStorageFactory {
  entityOpens = 0;
  openedStorageScopes: string[] = [];
  entityCloses = 0;
  commitCreations = 0;
  failCommitOnce = false;
  failCommitClose = false;
  failCommitCloseSynchronously = false;
  failEntityClose = false;
  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    this.commitCreations++;
    if (this.failCommitOnce) {
      this.failCommitOnce = false;
      throw new Error("commit acquisition failed");
    }
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: (work) => storage.commit(work),
      close: () => {
        if (this.failCommitCloseSynchronously) {
          this.failCommitCloseSynchronously = false;
          throw new Error("commit close failed");
        }
        return storage.close().then(() => {
          if (this.failCommitClose) throw new Error("commit close failed");
        });
      },
      closeIdle: () => {
        storage.closeIdle();
        if (this.failCommitClose) throw new Error("commit close failed");
      },
    };
  }

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    this.entityOpens++;
    const scope = input as EntityStorageInput<unknown, Message>;
    this.openedStorageScopes.push(`${scope.sourceType.typeName}:${String(scope.stateHistory)}`);
    return {
      ...storage,
      close: () => {
        this.entityCloses++;
        storage.close();
        if (this.failEntityClose) throw new Error("Entity close failed");
      },
    };
  }
}

class ObservedReadStorageFactory extends InMemoryStorageFactory {
  readonly plans: NormalizedQueryPlan<unknown>[] = [];
  commitCreations = 0;
  writeCalls = 0;
  readOpens = 0;
  readCloses = 0;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    this.commitCreations += 1;
    return super.createEntityCommitStorage(input);
  }

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    this.readOpens += 1;
    return {
      current: {
        read: (id: unknown) => storage.current.read(id),
        write: (record: EntityRecord) => {
          this.writeCalls += 1;
          return storage.current.write(record);
        },
        query: (plan: NormalizedQueryPlan<unknown>) => {
          this.plans.push(plan);
          return storage.current.query(plan);
        },
      },
      events: storage.events,
      states: storage.states,
      close: () => {
        this.readCloses += 1;
        storage.close();
      },
    };
  }
}

class GatedRepositoryReadFactory extends ObservedReadStorageFactory {
  #reached!: () => void;
  #release!: () => void;
  readonly entered = new Promise<void>((resolve) => {
    this.#reached = resolve;
  });
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    const query = storage.current.query.bind(storage.current);
    vi.spyOn(storage.current, "query").mockImplementation(async (plan) => {
      this.#reached();
      await this.#gate;
      return query(plan);
    });
    return storage;
  }

  release(): void {
    this.#release();
  }
}

class GatedEntityHistoryFactory extends ObservedReadStorageFactory {
  constructor(
    private readonly kind:
      "states" | "stateAt" | "events" | "trim" | "stateTruncate" | "eventTruncate" = "states",
  ) {
    super();
  }

  #reached!: () => void;
  #release!: () => void;
  armed = true;
  readonly entered = new Promise<void>((resolve) => {
    this.#reached = resolve;
  });
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    return {
      ...storage,
      states: {
        ...storage.states,
        backward: async (id: unknown, depth: number, startingFromVersion?: bigint) => {
          if (this.kind === "states") {
            this.#reached();
            await this.#gate;
          }
          return storage.states.backward(id, depth, startingFromVersion);
        },
        stateAt: async (id: unknown, time: Timestamp) => {
          if (this.kind === "stateAt") {
            this.#reached();
            await this.#gate;
          }
          return storage.states.stateAt(id, time);
        },
        trim: async (id: unknown, keep: number) => {
          if (this.armed && this.kind === "trim") {
            this.#reached();
            await this.#gate;
          }
          return storage.states.trim(id, keep);
        },
        truncate: async (time: Timestamp) => {
          if (this.armed && this.kind === "stateTruncate") {
            this.#reached();
            await this.#gate;
          }
          return storage.states.truncate(time);
        },
      },
      events: {
        ...storage.events,
        backward: async (id: unknown, depth: number, startingFromVersion?: bigint) => {
          if (this.kind === "events") {
            this.#reached();
            await this.#gate;
          }
          return storage.events.backward(id, depth, startingFromVersion);
        },
        truncate: async (time: Timestamp) => {
          if (this.armed && this.kind === "eventTruncate") {
            this.#reached();
            await this.#gate;
          }
          return storage.events.truncate(time);
        },
      },
    };
  }

  release(): void {
    this.#release();
  }
}

class FailingReadStorageFactory extends InMemoryStorageFactory {
  commitCreations = 0;
  readCloses = 0;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    this.commitCreations += 1;
    return super.createEntityCommitStorage(input);
  }

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    return {
      current: {
        read: (id: unknown) => storage.current.read(id),
        write: (record: EntityRecord) => storage.current.write(record),
        query: () => Promise.reject(new Error("current-record provider failed")),
      },
      events: storage.events,
      states: storage.states,
      close: () => {
        this.readCloses += 1;
        storage.close();
      },
    };
  }
}

class CountingEventRecordFactory extends InMemoryStorageFactory {
  eventRecords = 0;
  eventCloses = 0;
  entityCloses = 0;

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as ReadEntityStorage;
    return {
      ...storage,
      close: () => {
        this.entityCloses += 1;
        storage.close();
      },
    };
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    spec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, spec, group);
    if (spec.recordType.typeName === EventSchema.typeName) {
      this.eventRecords += 1;
      const close = storage.close.bind(storage);
      storage.close = () => {
        this.eventCloses += 1;
        close();
      };
    }
    return storage;
  }
}

class GatedStandReadStorageFactory extends InMemoryStorageFactory {
  enableGate = false;
  commitCreations = 0;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    this.commitCreations += 1;
    return super.createEntityCommitStorage(input);
  }

  #entered = false;

  #release!: () => void;
  #reached!: () => void;
  readonly reached = new Promise<void>((resolve) => {
    this.#reached = resolve;
  });
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  release(): void {
    this.#release();
  }

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as {
      readonly current: {
        read(id: unknown): Promise<unknown>;
        write(record: unknown): Promise<void>;
      };
      readonly states: unknown;
      readonly events: unknown;
      close(): void;
    };
    return {
      current: {
        read: async (id: unknown) => {
          if (this.enableGate && !this.#entered) {
            this.#entered = true;
            this.#reached();
            await this.#gate;
          }
          return storage.current.read(id);
        },
        write: (record: unknown) => storage.current.write(record),
      },
      states: storage.states,
      events: storage.events,
      close: () => {
        storage.close();
      },
    };
  }
}

class GatedAggregateEventStorageFactory extends InMemoryStorageFactory {
  #release!: () => void;
  #reached!: () => void;
  readonly reached = new Promise<void>((resolve) => {
    this.#reached = resolve;
  });
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  release(): void {
    this.#release();
  }

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as {
      readonly current: unknown;
      readonly states: unknown;
      readonly events: { append(record: unknown): Promise<void>; backward: unknown };
      close(): void;
    };
    return {
      ...storage,
      close: () => {
        storage.close();
      },
      events: {
        ...storage.events,
        append: async (record: unknown) => {
          this.#reached();
          await this.#gate;
          await storage.events.append(record);
        },
      },
    };
  }

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: async <I, S extends Message>(unit: EntityCommitInput<I, S>): Promise<void> => {
        this.#reached();
        await this.#gate;
        await storage.commit(unit);
      },
      close: () => storage.close(),
      closeIdle: () => {
        storage.closeIdle();
      },
    } satisfies EntityCommitStorage;
  }
}

class FailingEntityCommitStorageFactory extends InMemoryStorageFactory {
  #remainingFailures = 1;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: async <I, S extends Message>(unit: EntityCommitInput<I, S>): Promise<void> => {
        if (this.#remainingFailures > 0) {
          this.#remainingFailures -= 1;
          throw new Error("forced Entity commit failure");
        }
        await storage.commit(unit);
      },
      close: () => storage.close(),
      closeIdle: () => {
        storage.closeIdle();
      },
    } satisfies EntityCommitStorage;
  }
}

class FailingSourceDiagnosticStorageFactory extends InMemoryStorageFactory {
  #failCommit = true;
  #failAppend = true;

  override createEntityStorage(input: unknown): unknown {
    const storage = super.createEntityStorage(input) as {
      readonly current: unknown;
      readonly states: unknown;
      readonly events: {
        append(record: unknown): Promise<void>;
        backward(id: unknown, depth: number, starting?: bigint): Promise<readonly SpineEvent[]>;
        close(): void;
      };
      close(): void;
    };
    return {
      current: storage.current,
      states: storage.states,
      events: {
        append: async (record: unknown) => {
          if (this.#failAppend) {
            this.#failAppend = false;
            throw new Error("forced diagnostic append failure");
          }
          await storage.events.append(record);
        },
        backward: (id: unknown, depth: number, starting?: bigint) =>
          storage.events.backward(id, depth, starting),
        close: () => {
          storage.events.close();
        },
      },
      close: () => {
        storage.close();
      },
    };
  }

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: async <I, S extends Message>(unit: EntityCommitInput<I, S>): Promise<void> => {
        if (this.#failCommit && (unit.diagnostics?.length ?? 0) > 0) {
          this.#failCommit = false;
          throw new Error("forced source diagnostic commit failure");
        }
        await storage.commit(unit);
      },
      close: () => storage.close(),
      closeIdle: () => {
        storage.closeIdle();
      },
    } satisfies EntityCommitStorage;
  }
}

class FailingProcessManagerProducedEventFactory extends InMemoryStorageFactory {
  readonly #targetType: string;
  readonly #targetGroup: string | undefined;
  readonly #failure = Promise.withResolvers<undefined>();
  readonly failedEvents: Uint8Array[] = [];
  #remaining: number;

  constructor(targetType: string, targetGroup?: string, failures = 1) {
    super();
    this.#targetType = targetType;
    this.#targetGroup = targetGroup;
    this.#remaining = failures;
  }

  get failed(): Promise<void> {
    return this.#failure.promise;
  }

  fail(event: SpineEvent): void {
    if (this.#remaining === 0 || AnyPacker.typeName(event.message) !== this.#targetType) return;
    this.#remaining -= 1;
    this.failedEvents.push(toBinary(EventSchema, event));
    this.#failure.resolve(undefined);
    throw new Error("forced produced Event append failure");
  }

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    return {
      readAgentCurrent: (id) => storage.readAgentCurrent(id),
      commitAgent: (work) => storage.commitAgent(work),
      commit: async <T, R extends Message>(unit: EntityCommitInput<T, R>): Promise<void> => {
        if (this.#targetGroup === undefined)
          for (const event of unit.events ?? []) this.fail(event);
        await storage.commit(unit);
      },
      close: () => storage.close(),
      closeIdle: () => {
        storage.closeIdle();
      },
    } satisfies EntityCommitStorage;
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    if (
      recordSpec.recordType.typeName !== EventSchema.typeName ||
      group?.name !== this.#targetGroup
    )
      return storage;
    return new FailingProcessManagerEventRecordStorage(context, recordSpec, storage, this);
  }
}

class FailingProcessManagerEventRecordStorage<I, R extends Message> extends RecordStorage<I, R> {
  override readonly atomicCompareAndSet = true;

  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    private readonly delegate: RecordStorage<I, R>,
    private readonly failure: FailingProcessManagerProducedEventFactory,
  ) {
    super(context, recordSpec);
  }

  protected deleteRecord(id: I): Promise<boolean> {
    return this.delegate.delete(id);
  }

  protected queryRecordEntries(query: Parameters<RecordStorage<I, R>["queryEntries"]>[0]) {
    return this.delegate.queryEntries(query);
  }

  protected readRecord(id: I): Promise<R | undefined> {
    return this.delegate.read(id);
  }

  protected compareAndSetRecord(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    if (next !== undefined) this.failure.fail(next.record as unknown as SpineEvent);
    return this.delegate.compareAndSet(id, expected?.record, next?.record);
  }

  protected writeAllRecords(
    records: readonly ReturnType<RecordSpec<I, R>["materialize"]>[],
  ): Promise<void> {
    for (const record of records) this.failure.fail(record.record as unknown as SpineEvent);
    return this.delegate.writeAll(records.map((record) => record.record));
  }

  protected writeRecord(record: ReturnType<RecordSpec<I, R>["materialize"]>): Promise<void> {
    this.failure.fail(record.record as unknown as SpineEvent);
    return this.delegate.write(record.record);
  }
}

class ObservingStorageFactory extends InMemoryStorageFactory {
  readonly operations: string[] = [];

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    return new ObservingRecordStorage(
      context,
      recordSpec,
      super.onCreateRecordStorage(context, recordSpec),
      this.operations,
    );
  }
}

class ObservingRecordStorage<I, R extends Message> extends RecordStorage<I, R> {
  override readonly atomicCompareAndSet = true;

  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    private readonly delegate: RecordStorage<I, R>,
    private readonly operations: string[],
  ) {
    super(context, recordSpec);
  }

  protected deleteRecord(id: I): Promise<boolean> {
    this.operations.push("delete");
    return this.delegate.delete(id);
  }

  protected queryRecordEntries(query: Parameters<RecordStorage<I, R>["queryEntries"]>[0]) {
    this.operations.push("query");
    return this.delegate.queryEntries(query);
  }

  protected readRecord(id: I): Promise<R | undefined> {
    this.operations.push("read");
    return this.delegate.read(id);
  }

  protected compareAndSetRecord(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    this.operations.push("compareAndSet");
    return this.delegate.compareAndSet(id, expected?.record, next?.record);
  }

  protected writeAllRecords(
    records: readonly ReturnType<RecordSpec<I, R>["materialize"]>[],
  ): Promise<void> {
    this.operations.push("writeAll");
    return this.delegate.writeAll(records.map((record) => record.record));
  }

  protected writeRecord(record: ReturnType<RecordSpec<I, R>["materialize"]>): Promise<void> {
    this.operations.push("write");
    return this.delegate.write(record.record);
  }
}

it("rejects state-update routing for Aggregate repositories", () => {
  expectTypeOf<
    RepositoryOptions<typeof ProjectAggregate>["stateUpdateRouting"]
  >().toEqualTypeOf<undefined>();
  expect(
    () =>
      new Repository({
        entityType: ProjectAggregate,
        schema: ProjectStateSchema,
        stateUpdateRouting: StateUpdateRouting.create<string>(),
      } as never),
  ).toThrow(/State-update routing is supported only by Projection repositories/);
});

it("rejects state-update routing for Process Manager repositories", () => {
  expectTypeOf<
    RepositoryOptions<typeof RoutingProcessManager>["stateUpdateRouting"]
  >().toEqualTypeOf<undefined>();
  expect(
    () =>
      new Repository({
        entityType: RoutingProcessManager,
        schema: ProjectQueueStateSchema,
        stateUpdateRouting: StateUpdateRouting.create<string>(),
      } as never),
  ).toThrow(/State-update routing is supported only by Projection repositories/);
});

it("rejects Entity state subscribers outside Projection repositories", () => {
  const aggregateHandlers = EntityHandlers.define(
    ProjectAggregate,
    ProjectStateSchema,
    (builder) => [builder.subscribe(ProjectOverviewStateSchema, "reactToProjection")],
  );
  const processManagerHandlers = EntityHandlers.define(
    RoutingProcessManager,
    ProjectQueueStateSchema,
    (builder) => [builder.subscribe(ProjectOverviewStateSchema, "reactTask")],
  );

  expect(
    () =>
      new Repository({
        entityType: ProjectAggregate,
        schema: ProjectStateSchema,
        handlers: aggregateHandlers,
      }),
  ).toThrow(/Entity state subscriptions are supported only by Projection repositories/);
  expect(
    () =>
      new Repository({
        entityType: RoutingProcessManager,
        schema: ProjectQueueStateSchema,
        handlers: processManagerHandlers,
      }),
  ).toThrow(/Entity state subscriptions are supported only by Projection repositories/);
});

describe("Projection state-update routing", () => {
  it("rejects a recursive subscription to the repository state", () => {
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectOverviewStateSchema, "subscribeState")],
    );

    expect(
      () =>
        new Repository({
          entityType: StateObservingProjection,
          schema: ProjectOverviewStateSchema,
          handlers,
        }),
    ).toThrow(/cannot subscribe to updates of its repository state/);
  });

  it("rejects a feedback cycle between Projection state subscriptions", async () => {
    const setup = createTestSetup(false);
    const projectionHandlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectBacklogStateSchema, "subscribeState")],
    );
    const neutralProjectionHandlers = EntityHandlers.define(
      ProjectBacklogProjection,
      ProjectBacklogStateSchema,
      (builder) => [builder.subscribe(ProjectOverviewStateSchema, "subscribeState")],
    );
    const projection = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers: projectionHandlers,
    });
    const neutralProjection = new Repository({
      entityType: ProjectBacklogProjection,
      schema: ProjectBacklogStateSchema,
      handlers: neutralProjectionHandlers,
    });

    await expect(
      buildContext(
        BoundedContext.singleTenant("State subscription cycle")
          .add(projection)
          .add(neutralProjection),
        setup,
      ),
    ).rejects.toThrow(/Projection state subscriptions form a feedback cycle/);
  });

  it("allows a one-way dependency between Projection state subscriptions", async () => {
    const setup = createTestSetup(false);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(ProjectBacklogStateSchema, "subscribeState")],
    );
    const context = await buildStateContext(
      BoundedContext.singleTenant("One-way state subscription")
        .add(
          new Repository({
            entityType: StateObservingProjection,
            schema: ProjectOverviewStateSchema,
            handlers,
          }),
        )
        .add(
          new Repository({
            entityType: ProjectBacklogProjection,
            schema: ProjectBacklogStateSchema,
          }),
        ),
      setup,
    );

    await context.close();
  });

  it("uses the first compatible state field and ignores unrelated state types", async () => {
    const handlers = EntityHandlers.define(
      ExecutingTaskProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: ExecutingTaskProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });

    expect(
      await repositoryAccess.routeStateUpdate(
        repository,
        createSubscribedStateChangedEvent("state-1"),
      ),
    ).toMatchObject({
      entityIds: ["state-1"],
      messageFullTypeName: SubscribedProjectStateSchema.typeName,
    });
    expect(
      await repositoryAccess.routeStateUpdate(
        repository,
        createSubscribedStateChangedEvent(
          "other",
          create(ProjectOverviewStateSchema, { id: "other" }),
        ),
      ),
    ).toBeUndefined();
  });

  it("awaits a state-update query route for a receiving Projection", async () => {
    const setup = createTestSetup(false);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const routing = StateUpdateRouting.create(StateObservingProjection).route(
      SubscribedProjectStateSchema,
      async (_state, _context, reads) => reads.findIds(ProjectOverviewStateQuery.create().build()),
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: routing,
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("AsyncStateRoute").add(repository),
      setup,
    );
    try {
      await context
        .stand()
        .update(
          ProjectOverviewStateSchema,
          create(ProjectOverviewStateSchema, { id: "existing", name: "View" }),
        );
      const result = await repositoryAccess.routeStateUpdate(
        repository,
        createSubscribedStateChangedEvent("source"),
      );
      expect(result?.entityIds).toEqual(["existing"]);
    } finally {
      await context.close();
    }
  });

  it("reuses admission for a query while routing an accepted external state update", async () => {
    const setup = createTestSetup(false);
    const tenantId = createTenantId("external");
    await setup.index.keep(tenantId);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const routed = vi.fn();
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create(StateObservingProjection).route(
        SubscribedProjectStateSchema,
        async (_state, _context, reads) => {
          const ids = await reads.findIds(ProjectOverviewStateQuery.create().build());
          routed(ids);
          return ids;
        },
      ),
    });
    const context = await buildStateContext(
      BoundedContext.multiTenant("ImportedStateRoute").add(repository),
      setup,
    );
    try {
      const update = createSubscribedStateChangedEvent("source", undefined, "external");
      if (update.context === undefined) throw new Error("Missing state update context.");
      update.context.external = true;
      // The receiving broker has admitted this Event. Dispatch must finish even after removal.
      await setup.index.remove(tenantId);
      const lookup = vi.spyOn(setup.index, "contains");
      await boundedContextAccess.postSystemEvent(context, update);
      expect(routed).toHaveBeenCalledWith([]);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("drains slow state-update acceptance before closing its repository", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const routing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create(StateObservingProjection).route(
        SubscribedProjectStateSchema,
        async () => {
          entered();
          await gate;
          return ["state-target"];
        },
      ),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("SlowStateRoute").add(repository),
      setup,
    );
    const stateEvent = createSubscribedStateChangedEvent("state-target");
    if (stateEvent.context === undefined) throw new Error("Expected state Event context.");
    stateEvent.context.origin = {
      case: "importContext",
      value: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "state-reader" }),
      }),
    };
    const posted = boundedContextAccess.postSystemEvent(context, stateEvent);
    try {
      await routing;
      const closing = context.close();
      await expect(Promise.race([closing.then(() => "closed"), delay(30)])).resolves.toBe(
        "pending",
      );
      release();
      await expect(Promise.all([posted, closing])).resolves.toEqual([undefined, undefined]);
      expect(StateObservingProjection.subscriberCalls).toBe(1);
      expect(StateObservingProjection.actorIds).toEqual(["state-reader"]);
      if (StateObservingProjection.lastEntity === undefined)
        throw new Error("Expected state subscriber Projection instance.");
      expect(entityHistoryAccess.currentActor(StateObservingProjection.lastEntity)).toBeUndefined();
    } finally {
      release();
      await context.close();
    }
  });

  it("rejects an empty first compatible field instead of routing by a later field", async () => {
    const handlers = EntityHandlers.define(
      ExecutingTaskProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: ExecutingTaskProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });

    await expect(
      repositoryAccess.routeStateUpdate(
        repository,
        createSubscribedStateChangedEvent(
          "empty-id",
          create(SubscribedProjectStateSchema, { id: "", name: "not-an-id" }),
        ),
      ),
    ).rejects.toThrow(/state update routing requires an ID compatible with the Entity state/);
  });

  it("rejects construction when the built-in route has no compatible state field", () => {
    const handlers = EntityHandlers.define(
      SequencedProjectOverview,
      SequencedProjectOverviewStateSchema,
      (builder) => [builder.subscribe(NumberedProjectStateSchema, "subscribeState")],
    );

    expect(
      () =>
        new Repository({
          entityType: SequencedProjectOverview,
          schema: SequencedProjectOverviewStateSchema,
          handlers,
        }),
    ).toThrow(/no compatible field.*NumberedProjectState/i);
  });

  it("uses a declaration-first message ID compatible with the Projection ID", async () => {
    const handlers = EntityHandlers.define(
      SequencedProjectOverview,
      SequencedProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SequencedProjectSourceStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: SequencedProjectOverview,
      schema: SequencedProjectOverviewStateSchema,
      handlers,
    });
    const id = create(ProjectSequenceIdSchema, { value: 42n });

    expect(
      (
        await repositoryAccess.routeStateUpdate(
          repository,
          createSubscribedStateChangedEvent(
            "int64-message",
            create(SequencedProjectSourceStateSchema, { id, name: "Message ID" }),
          ),
        )
      )?.entityIds,
    ).toEqual([id]);
  });

  it("evaluates an exact multicast route once and stably deduplicates targets", async () => {
    const route = vi.fn(() => ["second", "first", "second"]);
    const handlers = EntityHandlers.define(
      ExecutingTaskProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: ExecutingTaskProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(
        SubscribedProjectStateSchema,
        route,
      ),
    });

    const result = await repositoryAccess.routeStateUpdate(
      repository,
      createSubscribedStateChangedEvent("source"),
    );

    expect(route).toHaveBeenCalledOnce();
    expect(result?.entityIds).toEqual(["second", "first"]);
    expect(Object.isFrozen(result?.entityIds)).toBe(true);
  });

  it("selects exact state routes before replacement defaults", async () => {
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const event = createSubscribedStateChangedEvent("built-in");
    const cases = [
      StateUpdateRouting.create<string>()
        .route(SubscribedProjectStateSchema, () => ["exact"])
        .replaceDefault(() => ["replacement"]),
      StateUpdateRouting.create<string>().replaceDefault(() => ["replacement"]),
    ];

    expect(
      await Promise.all(
        cases.map(
          async (stateUpdateRouting) =>
            (
              await repositoryAccess.routeStateUpdate(
                new Repository({
                  entityType: StateObservingProjection,
                  schema: ProjectOverviewStateSchema,
                  handlers,
                  stateUpdateRouting,
                }),
                event,
              )
            )?.entityIds,
        ),
      ),
    ).toEqual([["exact"], ["replacement"]]);
  });

  it("selects a state interface route after exact routes and before the default", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof SubscribedProjectStateSchema]>([
      SubscribedProjectStateSchema,
    ]);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>()
        .route(token, () => ["interface"])
        .replaceDefault(() => ["default"]),
    });

    expect(
      (
        await repositoryAccess.routeStateUpdate(
          repository,
          createSubscribedStateChangedEvent("interface"),
        )
      )?.entityIds,
    ).toEqual(["interface"]);
  });

  it("awaits async state exact, interface, and replacement default routes in precedence order", async () => {
    const token = MessageInterfaces.define<object, readonly [typeof SubscribedProjectStateSchema]>([
      SubscribedProjectStateSchema,
    ]);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const cases = [
      StateUpdateRouting.create<string>()
        .route(SubscribedProjectStateSchema, () => Promise.resolve(["exact"]))
        .route(token, () => Promise.resolve(["interface"]))
        .replaceDefault(() => Promise.resolve(["default"])),
      StateUpdateRouting.create<string>()
        .route(token, () => Promise.resolve(["interface"]))
        .replaceDefault(() => Promise.resolve(["default"])),
      StateUpdateRouting.create<string>().replaceDefault(() => Promise.resolve(["default"])),
    ];
    const results = await Promise.all(
      cases.map(
        async (stateUpdateRouting) =>
          (
            await repositoryAccess.routeStateUpdate(
              new Repository({
                entityType: StateObservingProjection,
                schema: ProjectOverviewStateSchema,
                handlers,
                stateUpdateRouting,
              }),
              createSubscribedStateChangedEvent("async-state-precedence"),
            )
          )?.entityIds,
      ),
    );
    expect(results).toEqual([["exact"], ["interface"], ["default"]]);
  });

  it("fails closed for malformed System events", async () => {
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });
    await expect(
      repositoryAccess.routeStateUpdate(repository, createProjectCreated("domain", "target")),
    ).rejects.toThrow(/requires an EntityStateChanged System event/);
    const missingState = create(EventSchema, {
      id: create(EventIdSchema, { value: "missing-state" }),
      message: AnyPacker.pack(EntityStateChangedSchema, create(EntityStateChangedSchema)),
    });
    await expect(repositoryAccess.routeStateUpdate(repository, missingState)).rejects.toThrow(
      /requires.*newState/,
    );
    const unreadableState = create(EventSchema, {
      id: create(EventIdSchema, { value: "unreadable-state" }),
      message: AnyPacker.pack(
        EntityStateChangedSchema,
        create(EntityStateChangedSchema, {
          newState: create(AnySchema, {
            typeUrl: `p/${SubscribedProjectStateSchema.typeName}`,
            value: new Uint8Array([255]),
          }),
        }),
      ),
    });
    await expect(repositoryAccess.routeStateUpdate(repository, unreadableState)).rejects.toThrow();
  });

  it("normalizes a missing EventContext before invoking a custom route", async () => {
    const route = vi.fn(() => ["target"]);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(
        SubscribedProjectStateSchema,
        route,
      ),
    });
    const event = createSubscribedStateChangedEvent("source");
    event.context = undefined;

    await repositoryAccess.routeStateUpdate(repository, event);

    expect(route.mock.calls[0]).toHaveLength(3);
    expect(route.mock.calls[0]?.slice(0, 2)).toEqual([
      expect.objectContaining({ id: "source" }),
      create(EventContextSchema),
    ]);
  });

  it("admits one durable state-interface row per selected target", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    const route = vi.fn(() => ["second", "first", "second"]);
    const token = MessageInterfaces.define<object, readonly [typeof SubscribedProjectStateSchema]>([
      SubscribedProjectStateSchema,
    ]);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(token, route),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("State updates").add(repository),
      setup,
    );

    try {
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent(
          "source",
          create(SubscribedProjectStateSchema, { id: "source", name: "Source" }),
        ),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(route).toHaveBeenCalledOnce();
      expect(StateObservingProjection.subscriberCalls).toBe(2);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["first"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: "first",
        name: "Source (projected)",
        priority: 1,
      });
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["second"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: "second",
        name: "Source (projected)",
        priority: 1,
      });
    } finally {
      await context.close();
    }
  });

  it("does not commit a state subscriber that returns a concrete value", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    StateObservingProjection.result = null;
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(
        SubscribedProjectStateSchema,
        () => ["target"],
      ),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("State updates").add(repository),
      setup,
    );
    const storage = new CurrentRecordTestStorage({
      context: { name: "State updates", multitenant: false },
      storageFactory: factory,
      stateSchema: ProjectOverviewStateSchema,
    });
    try {
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent("source"),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      const entries = StateObservingProjection.subscriberCalls;
      expect(entries).toBe(1);
      expect(StateObservingProjection.receivedIds).toEqual(Array(entries).fill("source"));
      await expect(storage.readCurrent("target")).resolves.toBeUndefined();
      await expect(storage.readStates("target")).resolves.toEqual([]);
    } finally {
      StateObservingProjection.reset();
      await context.close();
    }
  });

  it("routes a Projection state subscription through the configured strategy", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    const factory = new InMemoryStorageFactory();
    const targetTypeName = ProjectOverviewStateSchema.typeName;
    const decisions: { id: string; type: string }[] = [];
    setup.settings = {
      storageFactory: factory,
      deliveryStrategy: {
        shardCount: 3,
        shardFor(id, type) {
          const unpacked = Identifiers.unpack("string", id);
          if (unpacked === undefined) throw new Error("Expected a routed string ID.");
          decisions.push({ id: unpacked, type });
          return new ShardIndex(2, 3);
        },
      },
    };
    setup.index = new TestTenantIndex();
    setup.seedTenants = false;
    setup.seeded = false;
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(
        SubscribedProjectStateSchema,
        () => ["routed-state"],
      ),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("State updates").add(repository),
      setup,
    );

    try {
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent("source-state"),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      expect(decisions).toContainEqual({ id: "routed-state", type: targetTypeName });
      expect(StateObservingProjection.subscriberCalls).toBe(1);
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      await expect(delivery.inbox.read(new ShardIndex(2, 3))).resolves.toMatchObject([
        { signalId: "state-change-source-state", label: "UPDATE_SUBSCRIBER" },
      ]);
      await expect(delivery.inbox.read(ShardIndex.single())).resolves.toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("delivers local and external state changes to one subscriber during intake and stored delivery", async () => {
    const setup = createTestSetup(false);
    OriginStateProjection.reset();
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const handlers = EntityHandlers.define(
      OriginStateProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "receiveState")],
    );
    const repository = new Repository({
      entityType: OriginStateProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("State origins").add(repository),
      setup,
    );
    const domestic = createSubscribedStateChangedEvent("domestic-state");
    const external = createSubscribedStateChangedEvent("external-state");
    external.context = create(EventContextSchema, { external: true });

    try {
      await boundedContextAccess.postSystemEvent(context, domestic);
      await boundedContextAccess.postSystemEvent(context, external);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(OriginStateProjection.calls).toEqual(["domestic-state", "external-state"]);

      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const stored = await delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER", "DELIVERED"],
      });
      const target = requireProjectionInboxTarget(repository);
      OriginStateProjection.reset();
      for (const message of stored) await target.deliver(message);

      expect(OriginStateProjection.calls.toSorted()).toEqual(["domestic-state", "external-state"]);
    } finally {
      await context.close();
    }
  });

  it("keeps a local-only Projection unchanged for an external typed state update", async () => {
    const setup = createTestSetup(false);
    const handlers = EntityHandlers.define(
      LocalOnlyStateProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: LocalOnlyStateProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("LocalOnlyTypedState").add(repository),
      setup,
    );
    try {
      const external = createSubscribedStateChangedEvent("local-only-state");
      if (external.context === undefined) throw new Error("Expected Event context.");
      external.context.external = true;
      await boundedContextAccess.postSystemEvent(context, external);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["local-only-state"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();

      const local = createSubscribedStateChangedEvent("local-only-state");
      if (local.id === undefined) throw new Error("Expected state update ID.");
      local.id.value = "state-change-local-only-state-local";
      await boundedContextAccess.postSystemEvent(context, local);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["local-only-state"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        name: "local-only-state",
      });
    } finally {
      await context.close();
    }
  });

  it("rejects corrupted durable state-update routes without rerouting", async () => {
    const setup = createTestSetup(false);
    PassiveTaskProjection.reset();
    const route = vi.fn(() => ["target"]);
    const token = MessageInterfaces.define<object, readonly [typeof SubscribedProjectStateSchema]>([
      SubscribedProjectStateSchema,
    ]);
    const factory = new InMemoryStorageFactory();
    await configureStorage(setup, factory);
    const handlers = EntityHandlers.define(
      PassiveTaskProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: PassiveTaskProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(token, route),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("Stored state updates").add(repository),
      setup,
    );

    try {
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent("source"),
      );
      const delivery = serverEnvironmentAccess.coreDelivery(environmentFor(setup));
      const [stored] = await delivery.inbox.read(ShardIndex.single(), {
        statuses: ["TO_DELIVER", "DELIVERED"],
      });
      if (stored?.signal === undefined) {
        throw new Error("Expected a durable state-update inbox row.");
      }
      const target = requireProjectionInboxTarget(repository);
      const routeCallsBeforeDelivery = route.mock.calls.length;
      await expect(target.deliver(stored)).resolves.toBeUndefined();
      expect(route).toHaveBeenCalledTimes(routeCallsBeforeDelivery);
      await expect(
        target.deliver({
          ...stored,
          inboxId: {
            ...stored.inboxId,
            targetTypeName: SubscribedProjectStateSchema.typeName,
          },
        }),
      ).rejects.toThrow(/stored target type/);
      const event = AnyPacker.tryUnpack(stored.signal, EventSchema);
      if (event === undefined) throw new Error("Expected a readable stored state-update Event.");
      await expect(
        target.deliver({
          ...stored,
          signal: AnyPacker.pack(
            EventSchema,
            create(EventSchema, {
              id: event.id,
              context: event.context,
              message: AnyPacker.pack(EntityStateChangedSchema, create(EntityStateChangedSchema)),
            }),
          ),
        }),
      ).rejects.toThrow(/Projection inbox delivery requires EntityStateChanged\.newState/);
      expect(route).toHaveBeenCalledTimes(routeCallsBeforeDelivery);
    } finally {
      await context.close();
    }
  });

  it("does not persist or invoke state subscribers when the route has no targets", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    const route = vi.fn(() => []);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: StateObservingProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
      stateUpdateRouting: StateUpdateRouting.create<string>().route(
        SubscribedProjectStateSchema,
        route,
      ),
    });
    const context = await buildStateContext(
      BoundedContext.singleTenant("Empty state updates").add(repository),
      setup,
    );

    try {
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent("source"),
      );

      expect(route).toHaveBeenCalledOnce();
      expect(StateObservingProjection.subscriberCalls).toBe(0);
      await expect(
        context
          .stand()
          .queryVersioned(ProjectOverviewStateSchema, { ids: ["source"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("handles direct System dispatch before binding and suppresses unrelated state after binding", async () => {
    const setup = createTestSetup(false);
    PassiveTaskProjection.reset();
    const handlers = EntityHandlers.define(
      PassiveTaskProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const repository = new Repository({
      entityType: PassiveTaskProjection,
      schema: ProjectOverviewStateSchema,
      handlers,
    });
    const dispatcher = repositoryAccess.systemEventDispatcher(repository);
    if (dispatcher === undefined) throw new Error("Expected a repository System dispatcher.");
    const accept = dispatcher.accept?.bind(dispatcher);
    if (accept === undefined) throw new Error("Expected System dispatcher admission.");
    const related = createSubscribedStateChangedEvent("direct-system");

    await dispatcher.dispatch(related);
    await accept(related);
    await dispatcher.dispatch(related);

    const context = await buildStateContext(
      BoundedContext.singleTenant("Direct state updates").add(repository),
      setup,
    );
    try {
      await dispatcher.dispatch(related);
      const unrelated = createSubscribedStateChangedEvent(
        "unrelated-system",
        create(ProjectOverviewStateSchema, { id: "unrelated-system" }),
      );
      await dispatcher.dispatch(unrelated);
      await accept(unrelated);
      await dispatcher.dispatch(unrelated);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));

      expect(PassiveTaskProjection.subscriberCalls).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("rejects invalid route collections before invoking a subscriber", async () => {
    const setup = createTestSetup(false);
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const event = createSubscribedStateChangedEvent("source");

    for (const route of [(() => new Set(["target"])) as never, () => ["valid", "   "]]) {
      StateObservingProjection.reset();
      const repository = new Repository({
        entityType: StateObservingProjection,
        schema: ProjectOverviewStateSchema,
        handlers,
        stateUpdateRouting: StateUpdateRouting.create<string>().route(
          SubscribedProjectStateSchema,
          route,
        ),
      });
      const context = await buildStateContext(
        BoundedContext.singleTenant("Invalid state route").add(repository),
        setup,
      );
      try {
        await expect(boundedContextAccess.postSystemEvent(context, event)).resolves.toBeUndefined();
        expect(StateObservingProjection.subscriberCalls).toBe(0);
        await expect(
          context
            .stand()
            .queryVersioned(ProjectOverviewStateSchema, { ids: ["valid"] })
            .then((rows) => rows[0]?.state),
        ).resolves.toBeUndefined();
      } finally {
        await context.close();
      }
    }
  });

  it("rejects exact routes for state schemas without a subscriber", () => {
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );

    expect(
      () =>
        new Repository({
          entityType: StateObservingProjection,
          schema: ProjectOverviewStateSchema,
          handlers,
          stateUpdateRouting: StateUpdateRouting.create<string>().route(
            NumberedProjectStateSchema,
            () => ["target"],
          ),
        }),
    ).toThrow(/unregistered exact route/);
  });

  it("keeps durable state updates within the originating tenant", async () => {
    const setup = createTestSetup(false);
    StateObservingProjection.reset();
    const handlers = EntityHandlers.define(
      StateObservingProjection,
      ProjectOverviewStateSchema,
      (builder) => [builder.subscribe(SubscribedProjectStateSchema, "subscribeState")],
    );
    const context = await buildStateContext(
      BoundedContext.multiTenant("Tenant state updates").add(
        new Repository({
          entityType: StateObservingProjection,
          schema: ProjectOverviewStateSchema,
          handlers,
        }),
      ),
      setup,
    );

    try {
      await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-a"));
      await requireTenantDirectory(context.tenantIndex).keep(createTenantId("tenant-b"));
      await boundedContextAccess.postSystemEvent(
        context,
        createSubscribedStateChangedEvent(
          "shared",
          create(SubscribedProjectStateSchema, { id: "shared", name: "Tenant A" }),
          "tenant-a",
        ),
      );
      await boundedContextAccess.drainDeliveryHandoffs(context);
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(setup));
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectOverviewStateSchema,
            { ids: ["shared"] },
            { tenantId: createTenantId("tenant-a") },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "Tenant A (projected)" });
      await expect(
        context
          .stand()
          .queryVersioned(
            ProjectOverviewStateSchema,
            { ids: ["shared"] },
            { tenantId: createTenantId("tenant-b") },
          )
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(
        boundedContextAccess.postSystemEvent(
          context,
          createSubscribedStateChangedEvent("missing-tenant"),
        ),
      ).resolves.toBeUndefined();
    } finally {
      await context.close();
    }
  });
});

/**
 * Creates a state change from the subscription-visible Aggregate source.
 */
function createSubscribedStateChangedEvent(
  id: string,
  state: Message = create(SubscribedProjectStateSchema, { id }),
  tenantId?: string,
) {
  return createStateChangedEvent(id, state, tenantId);
}

function createStateChangedEvent(
  id: string,
  state: Message = create(ProjectStateSchema, { id }),
  tenantId?: string,
) {
  const stateSchema =
    state.$typeName === ProjectStateSchema.typeName
      ? ProjectStateSchema
      : state.$typeName === SubscribedProjectStateSchema.typeName
        ? SubscribedProjectStateSchema
        : state.$typeName === SequencedProjectSourceStateSchema.typeName
          ? SequencedProjectSourceStateSchema
          : state.$typeName === ProjectMilestoneSourceStateSchema.typeName
            ? ProjectMilestoneSourceStateSchema
            : ProjectOverviewStateSchema;
  const origin =
    tenantId === undefined ? undefined : projectionEventOrigin({ pastMessageTenantId: tenantId });
  if (tenantId !== undefined && origin === undefined) {
    throw new Error("Expected a state-update tenant origin.");
  }
  return create(EventSchema, {
    id: create(EventIdSchema, { value: `state-change-${id}` }),
    message: AnyPacker.pack(
      EntityStateChangedSchema,
      create(EntityStateChangedSchema, {
        entity: create(MessageIdSchema, {
          id: AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: id })),
          typeName: stateSchema.typeName,
        }),
        newState: AnyPacker.pack(stateSchema, state as never),
        signalId: [
          create(MessageIdSchema, {
            id: AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: `signal-${id}` })),
            typeName: EventSchema.typeName,
          }),
        ],
      }),
    ),
    context: create(EventContextSchema, {
      timestamp: Time.currentTime(),
      ...(origin === undefined ? {} : { origin }),
    }),
  });
}
