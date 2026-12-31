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

import { InternalProjectQueueSchema } from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { Code, ConnectError, createClient, type HandlerContext } from "@connectrpc/connect";
import { compressionGzip, createGrpcTransport } from "@connectrpc/connect-node";
import { clone, create, fromBinary, toBinary, type Message } from "@bufbuild/protobuf";
import { seedRepositoryCurrent } from "../../test-fixtures/seed-repository-current.js";
import type { DescriptorMessageSchema } from "../../src/entity/entity-metadata.js";
import {
  BoolValueSchema,
  BytesValueSchema,
  AnySchema,
  DoubleValueSchema,
  FloatValueSchema,
  Int64ValueSchema,
  EmptySchema,
  EnumValueSchema,
  FieldMaskSchema,
  Int32ValueSchema,
  StringValueSchema,
  TimestampSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import { type MessageSchema, AnyPacker } from "@spine-event-engine/base";
import { ValidationException } from "@spine-event-engine/validation";
import { ReaderForwarding } from "@spine-event-engine/core/spi/reader-forwarding";
import {
  ActorContextSchema,
  AckSchema,
  CommandSchema,
  CommandValidationError as CommandValidationErrorCode,
  CommandContextSchema,
  CommandIdSchema,
  Command_SystemPropertiesSchema,
  ConstraintViolationSchema,
  EmailAddressSchema,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  EventStreamQuerySchema,
  ErrorSchema,
  FieldPathSchema,
  InternetDomainSchema,
  MessageIdSchema,
  OriginSchema,
  RejectionEventContextSchema,
  TenantIdSchema,
  type TenantId,
  UserIdSchema,
  ValidationErrorSchema,
  VersionSchema,
  type Event,
  type Origin,
} from "@spine-event-engine/proto";
import { CommandService } from "@spine-event-engine/proto/client";
import {
  type CompositeFilter,
  CompositeFilter_CompositeOperator,
  CompositeFilterSchema,
  Filter_Operator,
  FilterSchema,
  TargetFiltersSchema,
  TargetSchema,
} from "@spine-event-engine/proto/client";
import {
  OrderBySchema,
  OrderBy_Direction,
  QueryIdSchema,
  QuerySchema,
  ResponseFormatSchema,
  type Query,
  type QueryResponse,
} from "@spine-event-engine/proto/client";
import { QueryService } from "@spine-event-engine/proto/client";
import { SubscriptionService } from "@spine-event-engine/proto/client";
import {
  type Subscription,
  type SubscriptionUpdate,
  type Topic,
  SubscriptionIdSchema,
  SubscriptionValidationError,
  SubscriptionSchema,
  TopicIdSchema,
  TopicSchema,
  TopicValidationError,
} from "@spine-event-engine/proto/client";
import type { Ack } from "@spine-event-engine/proto";
import type { Response } from "@spine-event-engine/proto";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import {
  EventStore,
  InMemoryStorageFactory,
  type NormalizedQueryPlan,
} from "@spine-event-engine/storage";
import { StoragePreparations, TenantBoundary } from "@spine-event-engine/storage/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ILogLayer } from "loglayer";

import {
  Aggregate,
  Application,
  BoundedContext,
  EnvironmentType,
  ProcessManager,
  Projection,
  Repository,
  Server,
  ServerEnvironment,
  SpineServices,
  Stand,
  EntityHandlers,
  HandlerRegistryIngestor,
  InMemorySubscriptionRegistry,
  type CommandDispatcher,
  type EntityHandlersMetadata,
  type EventDispatcher,
  type RunningServer,
  type BoundedContextBuilder,
  type ApplicationBuildOptions,
} from "../../src/index.js";
import { TestTenantIndex, requireTenantDirectory } from "../tenant-index-fixture.js";
import { boundedContextAccess } from "../../src/context/bounded-context.js";
import { HandlerMetadataValues } from "../../src/handler/handler-metadata.js";
import { TransitionValidationError } from "../../src/repository/command-errors.js";
import { spineServicesAccess } from "../../src/services/spine-services.js";
import { ReadRequestStatus } from "../../src/services/read-request-status.js";
import { SubscriptionRuntime } from "../../src/stand/subscription-runtime.js";
import { ReadSideFilter, type ReadSideContext } from "../../src/stand/read-side-filter.js";
import { TaskAlreadyDone } from "../../../../examples/todo/generated/spine/examples/todo/task_rejections.js";
import { TaskAlreadyDoneSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_rejections_pb.js";
import { CreateTaskSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_commands_pb.js";
import {
  TaskIdSchema,
  TaskListIdSchema as TodoTaskListIdSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import {
  TaskCreatedSchema,
  type TaskCreated,
} from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import { TaskSchema } from "../../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";
import {
  ProjectLeadSchema,
  ProjectOverviewSchema as CoreProjectOverviewStateSchema,
  ProjectOverviewWithMetricsSchema,
  ProjectStatus,
} from "../../../../packages/core/test-fixtures/generated/project_states_pb.js";
import {
  type ProjectOverview,
  ProjectOverviewSchema,
  ProjectEnvelopeSchema,
  ProjectOverviewIdSchema,
  type ProjectOverviewId,
  ProjectPortfolioSchema,
  ProjectSchema,
} from "../../test-fixtures/dist/generated/entity-metadata/project_states_pb.js";
import { ProjectOverviewQuery } from "../../test-fixtures/generated/entity-metadata/project_states_query.js";
import {
  DecimalProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
  UInt32WrappedProjectSchema,
  UInt64WrappedProjectSchema,
} from "../../../core/test-fixtures/generated/identity_states_pb.js";
import {
  DecimalProjectQuery,
  PhaseProjectQuery,
  UInt32WrappedProjectQuery,
  UInt64WrappedProjectQuery,
} from "../../../core/test-fixtures/generated/identity_states_query.js";
import { QueueAssignmentSchema } from "../../test-fixtures/generated/entity-metadata/visibility_states_pb.js";
import { ProjectWorkflowSchema } from "../../test-fixtures/generated/repository-routing/project_states_pb.js";
// prettier-ignore
import {
  type ProjectSubmissionCreated,
  ProjectSubmissionCreatedSchema,
} from "../../test-fixtures/dist/generated/repository-routing/project_validation_events_pb.js";
import {
  type CreateReviewProject,
  CreateReviewProjectSchema,
} from "../../test-fixtures/generated/validation-refusal/project_commands_pb.js";
import { CreateNumberedProjectSchema } from "../../test-fixtures/generated/repository-routing/project_commands_pb.js";
import { ReviewProjectSchema } from "../../test-fixtures/generated/validation-refusal/project_states_pb.js";

const testApplications = new Set<Application>();
const testEndpoints = new Set<RunningServer>();
const contextApplications = new WeakMap<BoundedContext, Application>();
let fakeContextSequence = 0;
const fakeContexts = new WeakMap<BoundedContext, BoundedContext>();
let restoreFakePorts: (() => void) | undefined;

afterEach(async () => {
  restoreFakePorts?.();
  restoreFakePorts = undefined;
  for (const endpoint of testEndpoints) await endpoint.close();
  testEndpoints.clear();
  for (const application of testApplications) await application.close();
  testApplications.clear();
});

interface TestContextSetup {
  readonly storageFactory?: InMemoryStorageFactory;
  readonly subscriptionQueueCapacity?: number;
}

const contextStorage = new WeakMap<BoundedContext, InMemoryStorageFactory>();

async function seedContextState(
  context: BoundedContext,
  schema: DescriptorMessageSchema,
  state: Message,
  options: {
    readonly tenantId?: TenantId;
    readonly version?: import("@spine-event-engine/proto").Version;
  } = {},
): Promise<void> {
  const storage = contextStorage.get(context);
  if (storage === undefined) throw new Error("Expected configured repository storage.");
  await seedRepositoryCurrent(
    storage,
    schema,
    context.name.value,
    state,
    options.version ?? 1n,
    options,
  );
}

async function buildTestContext(
  builder: BoundedContextBuilder,
  options?: ApplicationBuildOptions,
  index = new TestTenantIndex(),
  setup: TestContextSetup = {},
): Promise<BoundedContext> {
  return required((await buildTestContexts([builder], options, index, setup))[0]);
}

function required<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("Expected a test fixture value.");
  return value;
}

async function buildTestContexts(
  builders: readonly BoundedContextBuilder[],
  options?: ApplicationBuildOptions,
  index = new TestTenantIndex(),
  setup: TestContextSetup = {},
): Promise<readonly BoundedContext[]> {
  const storageFactory = setup.storageFactory ?? new InMemoryStorageFactory();
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (setting) => {
      setting.use({
        storageFactory,
        ...(setup.subscriptionQueueCapacity === undefined
          ? {}
          : { subscriptionQueueCapacity: setup.subscriptionQueueCapacity }),
      });
    })
    .build();
  const applicationBuilder = Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(index);
  for (const builder of builders) applicationBuilder.add(builder);
  const application = await applicationBuilder.build(options);
  testApplications.add(application);
  const contexts = application.contexts();
  for (const context of contexts) {
    contextApplications.set(context, application);
    contextStorage.set(context, storageFactory);
  }
  return contexts;
}

function applicationFor(context: BoundedContext): Application {
  const application = contextApplications.get(context);
  if (application === undefined) throw new Error("Test Bounded Context has no Application.");
  return application;
}

function installFakePorts(): void {
  if (restoreFakePorts !== undefined) return;
  const originalCommandBus = Object.getOwnPropertyDescriptor(BoundedContext.prototype, "commandBus")
    ?.value as (this: BoundedContext) => ReturnType<BoundedContext["commandBus"]>;
  const originalEventBus = Object.getOwnPropertyDescriptor(BoundedContext.prototype, "eventBus")
    ?.value as (this: BoundedContext) => ReturnType<BoundedContext["eventBus"]>;
  const originalStand = Object.getOwnPropertyDescriptor(BoundedContext.prototype, "stand")
    ?.value as (this: BoundedContext) => Stand;
  const command = vi.spyOn(BoundedContext.prototype, "commandBus").mockImplementation(function (
    this: BoundedContext,
  ) {
    return fakeContexts.get(this)?.commandBus() ?? originalCommandBus.call(this);
  });
  const event = vi.spyOn(BoundedContext.prototype, "eventBus").mockImplementation(function (
    this: BoundedContext,
  ) {
    return fakeContexts.get(this)?.eventBus() ?? originalEventBus.call(this);
  });
  const stand = vi.spyOn(BoundedContext.prototype, "stand").mockImplementation(function (
    this: BoundedContext,
  ) {
    return fakeContexts.get(this)?.stand() ?? originalStand.call(this);
  });
  restoreFakePorts = () => {
    command.mockRestore();
    event.mockRestore();
    stand.mockRestore();
  };
}

/**
 * Registers a test delegate that observes provider Entity preparation.
 */
function observeEntityPreparation(factory: InMemoryStorageFactory) {
  const preparation = StoragePreparations.for(factory);
  const prepareEntity = vi.fn(() => Promise.resolve());
  StoragePreparations.register(factory, {
    ...preparation,
    async prepareEntity(input, mode) {
      await prepareEntity();
      await preparation.prepareEntity(input, mode);
    },
  });
  return prepareEntity;
}

const GeneratedTaskIdSchema = TaskIdSchema;
let stateChangeSequence = 0;

type TaskId = Message<"spine.examples.todo.TaskId"> & {
  value: string;
};

type TenantInput = string | TenantId;

class Wrapped32Projection extends Projection<number, typeof UInt32WrappedProjectSchema> {}

class Wrapped64Projection extends Projection<bigint, typeof UInt64WrappedProjectSchema> {}

class DecimalProjection extends Projection<string, typeof DecimalProjectSchema> {}
class PhaseProjection extends Projection<ProjectPhase, typeof PhaseProjectSchema> {}

class TaskProjection extends Projection<string, typeof ProjectOverviewSchema> {
  subscribeTask(event: TaskCreated): void {
    const id = event.id?.value ?? "";
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectOverviewSchema, {
          id,
          name: `${event.title} (projected)`,
          priority: 2,
        }),
      ),
    );
  }
}

class RoutedProjectAggregate extends Aggregate<string, typeof ProjectSchema> {}

class RoutedProjectProcessManager extends ProcessManager<string, typeof QueueAssignmentSchema> {}

class HiddenWorkflowProcessManager extends ProcessManager<bigint, typeof ProjectWorkflowSchema> {}

class EnvelopeProjection extends Projection<Any, typeof ProjectEnvelopeSchema> {}

class MetricsProjection extends Projection<string, typeof ProjectOverviewWithMetricsSchema> {}

class ColumnTypeProjection extends Projection<string, typeof CoreProjectOverviewStateSchema> {}

class RejectingTaskAggregate extends Aggregate<string, typeof ProjectSchema> {
  assignTask(): never {
    throw TaskAlreadyDone.create({
      id: create(GeneratedTaskIdSchema, { value: this.id }),
    });
  }
}

class ValidatingTaskAggregate extends Aggregate<string, typeof ReviewProjectSchema> {
  assignTask(command: CreateReviewProject) {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ReviewProjectSchema, {
          id: command.id,
          name: command.name,
        }),
      ),
    );
    return createValidatedEvent(`event-${command.id}`, command.id, command.name);
  }
}

class TransitionViolatingTaskAggregate extends Aggregate<string, typeof ProjectSchema> {
  assignTask(command: CreateReviewProject) {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectSchema, {
          id: `${command.id}-changed`,
          name: command.name,
        }),
      ),
    );
    return create(ProjectSubmissionCreatedSchema, { id: command.id, name: command.name });
  }
}

class RollingBackTransitionTaskAggregate extends TransitionViolatingTaskAggregate {
  override assignTask(command: CreateReviewProject) {
    this.update((draft) =>
      Object.assign(
        draft,
        create(ProjectSchema, {
          id: `${command.id}-changed`,
          name: command.name,
        }),
      ),
    );
    return create(ProjectSubmissionCreatedSchema, { id: command.id, name: command.name });
  }
}

class MessageIdTaskAggregate extends Aggregate<TaskId, typeof TaskSchema> {}

class MessageIdProjection extends Projection<ProjectOverviewId, typeof ProjectPortfolioSchema> {}

describe("SpineServices", () => {
  it("keeps one subscription active across matching application Bounded Contexts", async () => {
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("FirstTargetContext").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
      BoundedContext.singleTenant("SecondTargetContext").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    ]);
    const first = required(contexts[0]);
    const second = required(contexts[1]);
    const handlers = registeredSubscriptionHandlers(first);
    const topic = createEventTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const subscription = await handlers.subscribe(topic);
    const id = required(subscription.id);
    expect(await boundedContextAccess.subscriptionRegistry(first).get(id)).toBeDefined();
    expect(await boundedContextAccess.subscriptionRegistry(second).get(id)).toBeDefined();

    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const ack = (await iterator.next()).value as SubscriptionUpdate | undefined;
    expect(ack?.response?.status?.status.case).toBe("ok");
    const updates = [iterator.next(), iterator.next()];
    await first.eventBus().post(createAggregateEvent("cross-target", "task-1", "Task"));
    expect(
      (await Promise.all(updates)).map(
        ({ value }) => (value as SubscriptionUpdate | undefined)?.targetIndex,
      ),
    ).toEqual([0, 1]);
    expect((await boundedContextAccess.subscriptionRegistry(second).get(id))?.phase).toBe("active");
    const later = [iterator.next(), iterator.next()];
    await second.eventBus().post(createAggregateEvent("cross-target-2", "task-2", "Task"));
    expect(
      (await Promise.all(later)).map(
        ({ value }) => (value as SubscriptionUpdate | undefined)?.targetIndex,
      ),
    ).toEqual([0, 1]);

    await handlers.cancel(subscription);
    await iterator.return?.();
  });

  it("delivers wide EITHER Event and Entity subscription filters", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("MixedSubscriptionTargets")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema))
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    for (const [target, field, matched] of [
      [required(topic.target[0]), "name", "Open"],
      [required(topic.target[1]), "title", "Created"],
    ] as const) {
      target.criterion = {
        case: "filters",
        value: create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.EITHER,
              filter: Array.from({ length: 16 }, () =>
                create(FilterSchema, {
                  fieldPath: { fieldName: [field] },
                  operator: Filter_Operator.EQUAL,
                  value: packStringId("Missing"),
                }),
              ),
              compositeFilter: [
                create(CompositeFilterSchema, {
                  operator: CompositeFilter_CompositeOperator.ALL,
                  filter: [
                    create(FilterSchema, {
                      fieldPath: { fieldName: [field] },
                      operator: Filter_Operator.EQUAL,
                      value: packStringId(matched),
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      };
    }

    const subscription = await handlers.subscribe(topic);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    const updates = [iterator.next(), iterator.next()];
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-mixed", "Open"));
    await context.eventBus().post(createAggregateEvent("mixed-event", "task-mixed", "Created"));

    const delivered = (await Promise.all(updates)).map(
      ({ value }) => value as SubscriptionUpdate | undefined,
    );
    expect(delivered.map((update) => update?.targetIndex)).toEqual([0, 1]);
    expect(delivered.map((update) => update?.update.case)).toEqual([
      "entityUpdates",
      "eventUpdates",
    ]);
    await iterator.return?.();
  });

  it("continues cancellation across target registries after one delete fails", async () => {
    const failing = new RejectingDeleteRegistry();
    const succeeding = new InMemorySubscriptionRegistry();
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("CancelFirstTarget")
        .withSubscriptionRegistry(failing)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
      BoundedContext.singleTenant("CancelSecondTarget")
        .withSubscriptionRegistry(succeeding)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    ]);
    const handlers = registeredSubscriptionHandlers(required(contexts[0]));
    const subscription = await handlers.subscribe(createEventTopic());
    const id = required(subscription.id);

    await expect(handlers.cancel(subscription)).rejects.toThrow(
      "subscription registry cleanup failed",
    );
    expect(failing.deletions).toBe(1);
    expect(await succeeding.get(id)).toBeUndefined();
  });

  it("preserves a foreign reader when a mixed target is denied after its peer activates", async () => {
    const firstRegistry = new InMemorySubscriptionRegistry();
    const secondRegistry = new InMemorySubscriptionRegistry();
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("DeniedStateTarget")
        .withSubscriptionRegistry(firstRegistry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      BoundedContext.singleTenant("DeniedEventTarget")
        .withSubscriptionRegistry(secondRegistry)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    ]);
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const handlers = registeredSubscriptionHandlers(required(contexts[0]));
    const subscription = await handlers.subscribe(topic);
    const id = required(subscription.id);
    const activate = secondRegistry.activate.bind(secondRegistry);
    vi.spyOn(secondRegistry, "activate").mockImplementationOnce(async (requested, reader) => {
      await secondRegistry.delete(requested, reader);
      await secondRegistry.create(subscription, { kind: "principal", id: "independent" });
      return activate(requested, reader);
    });

    const failure = await handlers
      .activate(subscription)
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeDefined();
    expect(await firstRegistry.get(id)).toBeUndefined();
    expect((await secondRegistry.get(id))?.reader).toEqual({
      kind: "principal",
      id: "independent",
    });
  });

  it("preserves a changed mixed target definition after the first registry activates", async () => {
    const firstRegistry = new InMemorySubscriptionRegistry();
    const secondRegistry = new InMemorySubscriptionRegistry();
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("ChangedStateTarget")
        .withSubscriptionRegistry(firstRegistry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      BoundedContext.singleTenant("ChangedEventTarget")
        .withSubscriptionRegistry(secondRegistry)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    ]);
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const handlers = registeredSubscriptionHandlers(required(contexts[0]));
    const subscription = await handlers.subscribe(topic);
    const id = required(subscription.id);
    const successor = clone(SubscriptionSchema, subscription);
    if (successor.topic === undefined) throw new Error("Expected a Topic.");
    successor.topic.id = create(TopicIdSchema, { value: "successor-definition" });
    const activate = secondRegistry.activate.bind(secondRegistry);
    vi.spyOn(secondRegistry, "activate").mockImplementationOnce(async (requested, reader) => {
      await secondRegistry.delete(requested, reader);
      await secondRegistry.create(successor, reader);
      return activate(requested, reader);
    });

    const failure = await handlers
      .activate(subscription)
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(ConnectError);
    expect(await firstRegistry.get(id)).toBeUndefined();
    expect((await secondRegistry.get(id))?.subscription.topic?.id?.value).toBe(
      "successor-definition",
    );
  });

  it("continues mixed-target rollback after one registry cleanup fails", async () => {
    const failing = new FailingDeleteRegistry();
    const missing = new InertActivationRegistry("missing");
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("RollbackStateTarget")
        .withSubscriptionRegistry(failing)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      BoundedContext.singleTenant("RollbackEventTarget")
        .withSubscriptionRegistry(missing)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    ]);
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const handlers = registeredSubscriptionHandlers(required(contexts[0]));
    const subscription = await handlers.subscribe(topic);
    const id = required(subscription.id);

    const failure = await handlers
      .activate(subscription)
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toBe("Subscription activation and cleanup failed.");
    expect(failing.deletions).toBe(1);
    expect(await missing.get(id)).toBeUndefined();
  });

  it("reports both creation and cleanup failures for a mixed target without creating its peer", async () => {
    const failingCleanup = new FailingDeleteRegistry();
    const failingCreate = new InMemorySubscriptionRegistry();
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("CreateFirstTarget")
        .withSubscriptionRegistry(failingCleanup)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      BoundedContext.singleTenant("CreateSecondTarget")
        .withSubscriptionRegistry(failingCreate)
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
    ]);
    vi.spyOn(failingCreate, "create").mockRejectedValueOnce(new Error("peer creation failed"));
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const handlers = registeredSubscriptionHandlers(required(contexts[0]));

    const failure = await Promise.resolve()
      .then(() => handlers.subscribe(topic))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failingCleanup.deletions).toBe(1);
    expect(await failingCreate.snapshot()).toEqual([]);
  });

  it("routes an Event target only through tenancy-fitting Bounded Contexts", async () => {
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("SingleEventTarget").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
      BoundedContext.multiTenant("TenantEventTarget").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    ]);
    const single = required(contexts[0]);
    const multi = required(contexts[1]);
    await admitTenants(multi, "tenant-a");
    const handlers = registeredSubscriptionHandlers(single);
    const subscription = await handlers.subscribe(createEventTopic("tenant-a"));
    const id = required(subscription.id);
    expect(await boundedContextAccess.subscriptionRegistry(single).get(id)).toBeUndefined();
    expect(await boundedContextAccess.subscriptionRegistry(multi).get(id)).toBeDefined();
    await handlers.cancel(subscription);
  });

  it("rejects a mixed Topic when an Entity target is private to subscriptions", async () => {
    class InternalQueue extends ProcessManager<string, typeof InternalProjectQueueSchema> {}
    const context = await buildTestContext(
      BoundedContext.singleTenant("MixedVisibility")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .add(new Repository({ entityType: InternalQueue, schema: InternalProjectQueueSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createTopic();
    topic.target.push(
      create(TargetSchema, {
        type: InternalProjectQueueSchema.typeName,
        criterion: { case: "includeAll", value: true },
      }),
    );

    expect(() => handlers.subscribe(topic)).toThrow("Unsupported subscription target.");
    expect(await boundedContextAccess.subscriptionRegistry(context).snapshot()).toEqual([]);
    const query = registeredQueryHandlers(context).read(
      createIncludeAllQuery(undefined, InternalProjectQueueSchema),
    );
    await expect(query).rejects.toMatchObject({ code: Code.InvalidArgument });
    const server = await startServices(context);
    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );
      await expect(client.subscribe(topic)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(await boundedContextAccess.subscriptionRegistry(context).snapshot()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("allows subscriptions to unmarked Aggregates and Process Managers", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("DefaultPublicStates")
        .add(new Repository({ entityType: ValidatingTaskAggregate, schema: ReviewProjectSchema }))
        .add(
          new Repository({
            entityType: HiddenWorkflowProcessManager,
            schema: ProjectWorkflowSchema,
          }),
        )
        .add(
          new Repository({
            entityType: RoutedProjectProcessManager,
            schema: QueueAssignmentSchema,
          }),
        ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    for (const schema of [ReviewProjectSchema, ProjectWorkflowSchema]) {
      const subscription = await handlers.subscribe(createIncludeAllTopic(schema));
      await handlers.cancel(subscription);
    }
    const allowed = await handlers.subscribe(createIncludeAllTopic(QueueAssignmentSchema));
    await handlers.cancel(allowed);
  });

  it("rejects activation after a mixed Topic is cancelled", async () => {
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("RequiredStateHolder").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
      BoundedContext.singleTenant("EventOnlyHolder").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    ]);
    const stateContext = required(contexts[0]);
    const eventContext = required(contexts[1]);
    const handlers = registeredSubscriptionHandlers(stateContext);
    const topic = createTopic();
    topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
    const subscription = await handlers.subscribe(topic);
    const id = required(subscription.id);
    expect(await boundedContextAccess.subscriptionRegistry(eventContext).get(id)).toBeDefined();
    await handlers.cancel(subscription);

    const recovered = registeredSubscriptionHandlers(stateContext);
    const failure = await recovered
      .activate(subscription)
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.NotFound);
    expect((failure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
      type: "spine.client.SubscriptionValidationError",
      code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
    });
    expect(await boundedContextAccess.subscriptionRegistry(eventContext).get(id)).toBeUndefined();
    expect(await boundedContextAccess.subscriptionRegistry(stateContext).get(id)).toBeUndefined();
  });

  it("recovers an Event target after an optional peer holder disappears", async () => {
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("RetainedEventHolder").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
      BoundedContext.singleTenant("OptionalEventHolder"),
    ]);
    const first = required(contexts[0]);
    const optional = required(contexts[1]);
    const subscription = await registeredSubscriptionHandlers(first).subscribe(createEventTopic());
    await boundedContextAccess.subscriptionRegistry(optional).delete(required(subscription.id));

    const recovered = registeredSubscriptionHandlers(first);
    const iterator = recovered.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await first.eventBus().post(createAggregateEvent("retained-event", "task-1", "Retained"));
    const update = (await withTimeout(next, "retained Event holder")).value as
      SubscriptionUpdate | undefined;
    expect(
      update?.update.case === "eventUpdates" ? update.update.value.event[0]?.id?.value : undefined,
    ).toBe("retained-event");
    await iterator.return?.();
  });

  it("rejects activation of a saved internal target before acknowledgment and permits cancellation", async () => {
    class InternalQueue extends ProcessManager<string, typeof InternalProjectQueueSchema> {}
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("RetainedQueue")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: InternalQueue, schema: InternalProjectQueueSchema })),
    );
    const id = create(SubscriptionIdSchema, { value: "saved-queue" });
    const subscription = create(SubscriptionSchema, {
      id,
      topic: createIncludeAllTopic(InternalProjectQueueSchema),
    });
    await registry.create(subscription, { kind: "anonymous" });
    const handlers = registeredSubscriptionHandlers(context);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const failure: unknown = await iterator.next().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.InvalidArgument);
    expect((failure as ConnectError).findDetails(ErrorSchema)[0]?.code).toBe(
      TopicValidationError.UNSUPPORTED_TOPIC_TARGET,
    );
    expect(await registry.get(id)).toBeDefined();
    await handlers.cancel(subscription);
    expect(await registry.get(id)).toBeUndefined();
  });

  it("rejects recovery of a persisted Entity target with incompatible tenancy", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("RecoveredTenantMismatch")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "persisted-wrong-tenant" }),
      topic: createTopic("tenant-a"),
    });
    await registry.create(subscription, { kind: "anonymous" });
    const handlers = registeredSubscriptionHandlers(context);

    const failure = await handlers
      .activate(subscription)
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.NotFound);
    expect(await registry.get(required(subscription.id))).toBeDefined();
  });

  it.each(["same", "foreign"] as const)(
    "cancels a partial mixed Topic only for the %s reader",
    async (reader) => {
      const contexts = await buildTestContexts([
        BoundedContext.singleTenant("CancelPartialState").add(
          new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
        ),
        BoundedContext.singleTenant("CancelPartialEvent").addEventDispatcher(
          createDomainEventDispatcher(TaskCreatedSchema),
        ),
      ]);
      const state = required(contexts[0]);
      const event = required(contexts[1]);
      const topic = createTopic();
      topic.target.push(createEventSubscriptionTarget(TaskCreatedSchema));
      const subscription = await registeredSubscriptionHandlers(state).subscribe(topic);
      const id = required(subscription.id);
      const eventRegistry = boundedContextAccess.subscriptionRegistry(event);
      if (reader === "foreign") {
        await eventRegistry.delete(id);
        await eventRegistry.create(subscription, { kind: "principal", id: "another-reader" });
      }
      await boundedContextAccess.subscriptionRegistry(state).delete(id);

      await registeredSubscriptionHandlers(state).cancel(subscription);

      const peer = await eventRegistry.get(id);
      if (reader === "same") expect(peer).toBeUndefined();
      else expect(peer?.reader).toEqual({ kind: "principal", id: "another-reader" });
    },
  );

  it("attaches a known Event across application contexts without Event handlers", async () => {
    const contexts = await buildTestContexts([
      BoundedContext.singleTenant("KnownEventType").addEventDispatcher(
        createDomainEventDispatcher(ProjectSubmissionCreatedSchema),
      ),
      BoundedContext.singleTenant("ProducedEventNoHandler").add(
        createTransitionViolatingRepository(),
      ),
      BoundedContext.singleTenant("UnregisteredEventContext"),
    ]);
    const first = required(contexts[0]);
    const producer = required(contexts[1]);
    const unregistered = required(contexts[2]);
    const handlers = registeredSubscriptionHandlers(first);
    const subscription = await handlers.subscribe(
      createEventTopic(undefined, ProjectSubmissionCreatedSchema),
    );
    const id = required(subscription.id);
    expect(await boundedContextAccess.subscriptionRegistry(unregistered).get(id)).toBeDefined();
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await producer.eventBus().post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "produced-no-handler" }),
        context: createEventContext("project-1"),
        message: AnyPacker.pack(
          ProjectSubmissionCreatedSchema,
          create(ProjectSubmissionCreatedSchema, { id: "project-1", name: "Project" }),
        ),
      }),
    );
    const update = (await withTimeout(next, "Event without handler")).value as
      SubscriptionUpdate | undefined;
    expect(
      update?.update.case === "eventUpdates" ? update.update.value.event[0]?.id?.value : undefined,
    ).toBe("produced-no-handler");
    const fromUnregistered = iterator.next();
    await unregistered.eventBus().post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "unregistered-local-event" }),
        context: createEventContext("project-2"),
        message: AnyPacker.pack(
          ProjectSubmissionCreatedSchema,
          create(ProjectSubmissionCreatedSchema, { id: "project-2", name: "Project" }),
        ),
      }),
    );
    const second = (await withTimeout(fromUnregistered, "unregistered local Event")).value as
      SubscriptionUpdate | undefined;
    expect(
      second?.update.case === "eventUpdates" ? second.update.value.event[0]?.id?.value : undefined,
    ).toBe("unregistered-local-event");
    await iterator.return?.();
  });

  it("checks a shared tenant index once for all Event Topic contexts", async () => {
    const directory = new TestTenantIndex();
    const contexts = await buildTestContexts(
      [
        BoundedContext.multiTenant("TenantPresentEvent").addEventDispatcher(
          createDomainEventDispatcher(TaskCreatedSchema),
        ),
        BoundedContext.multiTenant("TenantAbsentEvent").addEventDispatcher(
          createDomainEventDispatcher(TaskCreatedSchema),
        ),
      ],
      undefined,
      directory,
    );
    const present = required(contexts[0]);
    const absent = required(contexts[1]);
    await directory.keep(tenantValue("tenant-a"));
    const contains = vi.spyOn(directory, "contains");
    const handlers = registeredSubscriptionHandlers(present);
    const subscription = await handlers.subscribe(createEventTopic("tenant-a"));
    const id = required(subscription.id);
    expect(await boundedContextAccess.subscriptionRegistry(present).get(id)).toBeDefined();
    expect(await boundedContextAccess.subscriptionRegistry(absent).get(id)).toBeDefined();
    expect(contains).toHaveBeenCalledTimes(1);

    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    expect(contains).toHaveBeenCalledTimes(2);
    const next = iterator.next();
    await present
      .eventBus()
      .post(createAggregateEvent("tenant-present", "task-1", "Task", "tenant-a"));
    const update = (await withTimeout(next, "present Event tenant")).value as
      SubscriptionUpdate | undefined;
    expect(
      update?.update.case === "eventUpdates" ? update.update.value.event[0]?.id?.value : undefined,
    ).toBe("tenant-present");
    await iterator.return?.();
  });

  it("rejects forged reader headers before a query reaches Stand", async () => {
    let reads = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      queryVersioned: () => {
        reads += 1;
        return Promise.resolve([]);
      },
    });
    let read: ((query: Query, context: HandlerContext) => Promise<QueryResponse>) | undefined;
    new SpineServices({ application: applicationFor(context) }).register({
      service(schema: unknown, implementation: unknown) {
        if (schema === QueryService) read = (implementation as { read: typeof read }).read;
        return this;
      },
    } as never);
    const query = createQuery("task-1");
    const headers = new Headers(
      await ReaderForwarding.seal(
        "spine.client.QueryService",
        "Read",
        toBinary(QuerySchema, query),
        { principal: { id: "reader/alice" } },
        { issue: () => "forged" },
        4_194_304,
      ),
    );
    await expect(read?.(query, { requestHeader: headers } as HandlerContext)).rejects.toMatchObject(
      { code: Code.Unauthenticated },
    );
    expect(reads).toBe(0);
  });

  it("denies a different verified reader before activation or cancellation", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("ReaderBoundSubscription")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const seen: string[] = [];
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: ({ headers }) => {
            seen.push(
              headers instanceof Headers ? (headers.get("x-reader") ?? "missing") : "not Headers",
            );
            return { reader: { principal: { id: seen.at(-1) ?? "" } } };
          },
        },
      },
    });
    const alice = { requestHeader: new Headers({ "x-reader": "reader/alice" }) } as HandlerContext;
    const bob = { requestHeader: new Headers({ "x-reader": "reader/bob" }) } as HandlerContext;
    expect(ReaderForwarding.hasAssertion(alice.requestHeader)).toBe(false);
    const subscriptionResult = handlers.subscribe(createTopic(), alice);
    await Promise.resolve(subscriptionResult).catch(() => undefined);
    expect(seen).toEqual(["reader/alice"]);
    const subscription = await subscriptionResult;
    await expect(
      handlers.activate(subscription, bob)[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(handlers.cancel(subscription, bob)).rejects.toMatchObject({
      code: Code.PermissionDenied,
    });
    expect(await registry.get(subscription.id ?? create(SubscriptionIdSchema))).toBeDefined();
    await expect(handlers.cancel(subscription, alice)).resolves.toMatchObject({
      status: { status: { case: "ok" } },
    });
    expect(await registry.get(subscription.id ?? create(SubscriptionIdSchema))).toBeUndefined();
    await context.close();
  });

  it("keeps a trusted-network reader across Subscribe, Activate, and Cancel", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("NetworkReaderSubscription").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: "trusted-network",
    });
    const peer = (method: string, value: Uint8Array, id: string) =>
      ({
        requestHeader: new Headers(
          ReaderForwarding.encode(
            "spine.client.SubscriptionService",
            method,
            { principal: { id }, authorityFacts: { team: "ops" } },
            4_194_304,
          ),
        ),
      }) as HandlerContext;
    try {
      const topic = createTopic();
      const subscription = await handlers.subscribe(
        topic,
        peer("Subscribe", toBinary(TopicSchema, topic), "reader/alice"),
      );
      const bytes = toBinary(SubscriptionSchema, subscription);
      await expect(
        handlers.cancel(subscription, peer("Cancel", bytes, "reader/bob")),
      ).rejects.toMatchObject({
        code: Code.PermissionDenied,
      });
      const iterator = handlers
        .activate(subscription, peer("Activate", bytes, "reader/alice"))
        [Symbol.asyncIterator]();
      await expectActivationAcknowledgement(iterator, subscription);
      await handlers.cancel(subscription, peer("Cancel", bytes, "reader/alice"));
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });
  it("rejects invalid native admission before building service routes", async () => {
    const context = await buildTestContext(BoundedContext.singleTenant("InvalidAdmission"));
    expect(
      () =>
        new SpineServices({ application: applicationFor(context), readerAdmission: 1 } as never),
    ).toThrow("Invalid native reader admission mode.");
  });

  it("rejects an internal network marker mixed with signed native admission", async () => {
    const context = await buildTestContext(BoundedContext.singleTenant("MixedAdmission"));
    const mixed = { forwarded: { verify: () => true }, trustedNetwork: true };
    expect(
      () =>
        new SpineServices({
          application: applicationFor(context),
          readerAdmission: mixed,
        }),
    ).toThrow("Invalid native reader admission mode.");
  });
  it("retains signed forwarding admission with an object policy", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("SignedReaderAdmission").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: { forwarded: { verify: (_bytes, proof) => proof === "signed" } },
    });
    try {
      const topic = createTopic();
      const headers = await ReaderForwarding.seal(
        "spine.client.SubscriptionService",
        "Subscribe",
        toBinary(TopicSchema, topic),
        { principal: { id: "reader/alice" } },
        { issue: () => "signed" },
        4_194_304,
      );
      const subscription = await handlers.subscribe(topic, {
        requestHeader: new Headers(headers),
      } as HandlerContext);
      expect(subscription.id?.value).toBeTruthy();
    } finally {
      await context.close();
    }
  });
  it("rejects foreign package-private logger access", () => {
    const foreign = {} as SpineServices;

    expect(() => {
      spineServicesAccess.installLogger(foreign, {} as never);
    }).toThrow("SpineServices logger requires a SpineServices instance.");
    expect(() => {
      spineServicesAccess.clearLogger(foreign);
    }).toThrow("SpineServices logger requires a SpineServices instance.");
  });

  it("rejects foreign package-private native admission shutdown", () => {
    expect(() => {
      spineServicesAccess.stopAdmissions({} as SpineServices);
    }).toThrow("Expected SpineServices instance.");
  });

  it("uses the current Todo descriptor type names in routing fixtures", () => {
    expect(TaskIdSchema.typeName).toBe("spine.examples.todo.TaskId");
    expect(TaskSchema.typeName).toBe("spine.examples.todo.Task");
  });

  it("posts commands through CommandService over a real gRPC transport", async () => {
    const observed: string[] = [];
    const dispatcher = createCommandDispatcher((command) => {
      observed.push(command.id?.uuid ?? "missing");
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const server = await startServices(context);

    try {
      const client = createClient(CommandService, createGrpcTransport({ baseUrl: server.baseUrl }));

      const ack = await client.post(createProjectionCommand("command-1"));

      expect(ack.status?.status.case).toBe("ok");
      expect(ack.status?.status.value).toEqual(create(EmptySchema));
      expect(ack.messageId?.typeUrl).toBe(`p/${CommandIdSchema.typeName}`);
      expect(observed).toEqual(["command-1"]);
    } finally {
      await server.close();
    }
  });

  it("rejects an uncompressed request message above the configured network bound", async () => {
    const observed: string[] = [];
    const dispatcher = createCommandDispatcher((command) => {
      observed.push(command.id?.uuid ?? "missing");
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const server = await new Server({ readMaxBytes: 512 })
      .setApplication(applicationFor(context))
      .start();

    try {
      const client = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: server.baseUrl, writeMaxBytes: 10_000 }),
      );

      await expect(
        client.post(createProjectionCommand("oversized-command", undefined, "x".repeat(2_000))),
      ).rejects.toMatchObject({ code: Code.ResourceExhausted } satisfies Partial<ConnectError>);
      expect(observed).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("accepts an RPC message larger than 4 MiB without an application limit", async () => {
    const observed: string[] = [];
    const dispatcher = createCommandDispatcher((command) => {
      observed.push(command.id?.uuid ?? "missing");
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const server = await new Server().setApplication(applicationFor(context)).start();

    try {
      const client = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: server.baseUrl, writeMaxBytes: 5_000_000 }),
      );

      const ack = await client.post(
        createProjectionCommand("large-command", undefined, "x".repeat(4_194_304)),
      );
      expect(ack.status?.status.case).toBe("ok");
      expect(observed).toEqual(["large-command"]);
    } finally {
      await server.close();
    }
  });

  it("rejects a compressed request whose uncompressed message exceeds the network bound", async () => {
    const observed: string[] = [];
    const dispatcher = createCommandDispatcher((command) => {
      observed.push(command.id?.uuid ?? "missing");
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const server = await new Server({ readMaxBytes: 512 })
      .setApplication(applicationFor(context))
      .start();

    try {
      const client = createClient(
        CommandService,
        createGrpcTransport({
          baseUrl: server.baseUrl,
          writeMaxBytes: 10_000,
          sendCompression: compressionGzip,
          compressMinBytes: 0,
        }),
      );

      await expect(
        client.post(createProjectionCommand("compressed-command", undefined, "x".repeat(2_000))),
      ).rejects.toMatchObject({ code: Code.ResourceExhausted } satisfies Partial<ConnectError>);
      expect(observed).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("rejects a response message above the configured network bound", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    await seedContextState(
      context,
      ProjectOverviewSchema,
      createState("task-1", "x".repeat(2_000)),
    );
    const server = await new Server({ writeMaxBytes: 512 })
      .setApplication(applicationFor(context))
      .start();

    try {
      const client = createClient(
        QueryService,
        createGrpcTransport({ baseUrl: server.baseUrl, readMaxBytes: 10_000 }),
      );

      await expect(client.read(createQuery("task-1"))).rejects.toMatchObject({
        code: Code.ResourceExhausted,
      } satisfies Partial<ConnectError>);
    } finally {
      await server.close();
    }
  });

  it("rejects malformed Query and lifecycle requests with structured argument details", async () => {
    const context = await createRejectingReadContext();
    const queries = registeredQueryHandlers(context);
    const subscriptions = registeredSubscriptionHandlers(context);

    const malformedQuery = await queries.read(create(QuerySchema)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(malformedQuery).toBeInstanceOf(ConnectError);
    expect((malformedQuery as ConnectError).code).toBe(Code.InvalidArgument);
    expect((malformedQuery as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
      type: "spine.client.QueryValidationError",
      code: 2,
    });
    const queryDetail = (malformedQuery as ConnectError).findDetails(ErrorSchema)[0]?.details;
    const queryViolations = queryDetail && AnyPacker.tryUnpack(queryDetail, ValidationErrorSchema);
    expect(queryViolations?.constraintViolation.map((entry) => entry.fieldPath?.fieldName)).toEqual(
      [["id"], ["target"], ["context"]],
    );

    expect(() => subscriptions.subscribe(create(TopicSchema))).toThrow(ConnectError);
    const malformedTopic = await Promise.resolve()
      .then(() => subscriptions.subscribe(create(TopicSchema)))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(malformedTopic).toMatchObject({
      code: Code.InvalidArgument,
    });
    expect(() => subscriptions.cancel(create(SubscriptionSchema))).toThrow(ConnectError);
    const malformedCancel = await Promise.resolve()
      .then(() => subscriptions.cancel(create(SubscriptionSchema)))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(malformedCancel).toMatchObject({
      code: Code.InvalidArgument,
    });
    const activation = subscriptions.activate(create(SubscriptionSchema))[Symbol.asyncIterator]();
    await expect(activation.next()).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it("sanitizes unexpected read-side validator failures", () => {
    let failure: unknown;
    try {
      ReadRequestStatus.check("query", () => {
        throw new Error("private validator details");
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.Internal);
    expect((failure as ConnectError).message).not.toContain("private validator details");
    expect((failure as ConnectError).findDetails(ErrorSchema)).toEqual([]);
  });

  it("rejects a Subscription with invalid nested TargetFilters before lookup", async () => {
    const handlers = registeredSubscriptionHandlers(await createRejectingReadContext());
    const topic = createTopic();
    if (topic.target.length === 0) throw new Error("Expected topic target.");
    required(topic.target[0]).criterion = {
      case: "filters",
      value: create(TargetFiltersSchema, {
        idFilter: { id: [create(AnySchema)] },
      }),
    };
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-missing" }),
      topic,
    });
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const failure = await iterator.next().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.InvalidArgument);
    const detail = (failure as ConnectError).findDetails(ErrorSchema)[0];
    expect(detail?.type).toBe("spine.client.SubscriptionValidationError");
    const violations =
      detail?.details && AnyPacker.tryUnpack(detail.details, ValidationErrorSchema);
    expect(violations?.constraintViolation[0]?.fieldPath?.fieldName).toEqual([
      "topic",
      "target",
      "filters",
      "id_filter",
      "id",
    ]);
  });

  it("rejects empty lifecycle filters semantically before record lookup", async () => {
    const handlers = registeredSubscriptionHandlers(await createRejectingReadContext());
    const topic = createTopic();
    if (topic.target.length === 0) throw new Error("Expected topic target.");
    required(topic.target[0]).criterion = { case: "filters", value: create(TargetFiltersSchema) };
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-missing" }),
      topic,
    });

    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const activation = await iterator.next().then(
      () => undefined,
      (error: unknown) => error,
    );
    const cancellation = await Promise.resolve()
      .then(() => handlers.cancel(subscription))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    for (const failure of [activation, cancellation]) {
      expect(failure).toBeInstanceOf(ConnectError);
      expect((failure as ConnectError).code).toBe(Code.InvalidArgument);
      expect((failure as ConnectError).findDetails(ErrorSchema)[0]?.type).toBe(
        "spine.client.SubscriptionValidationError",
      );
      expect((failure as ConnectError).findDetails(ErrorSchema)[0]?.details).toBeUndefined();
    }
  });

  it("rejects false include-all lifecycle requests without changing a known definition", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("LifecycleCriteria").add(repository),
    );
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic());
      const id = subscription.id;
      if (id === undefined || subscription.topic?.target.length === 0) {
        throw new Error("Expected registered subscription topic and ID.");
      }
      const registry = boundedContextAccess.subscriptionRegistry(context);
      const before = await registry.get(id);
      const malformed = clone(SubscriptionSchema, subscription);
      if (malformed.topic?.target.length === 0) throw new Error("Expected topic target.");
      required(required(malformed.topic).target[0]).criterion = {
        case: "includeAll",
        value: false,
      };

      const iterator = handlers.activate(malformed)[Symbol.asyncIterator]();
      const activation = await iterator.next().then(
        () => undefined,
        (error: unknown) => error,
      );
      const cancellation = await Promise.resolve()
        .then(() => handlers.cancel(malformed))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      for (const failure of [activation, cancellation]) {
        expect(failure).toBeInstanceOf(ConnectError);
        expect((failure as ConnectError).code).toBe(Code.InvalidArgument);
        expect((failure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
          type: "spine.client.SubscriptionValidationError",
          code: 2,
        });
      }
      expect(await registry.get(id)).toEqual(before);
      const unknown = create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: "s-unknown" }),
        topic: createTopic(),
      });
      expect(((await handlers.cancel(unknown)) as Response).status?.status.case).toBe("ok");
    } finally {
      await context.close();
    }
  });

  it("reads a state larger than 4 MiB through QueryService over real gRPC", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const state = createState("task-1", "x".repeat(4_194_304));
    await seedContextState(context, ProjectOverviewSchema, state, {
      version: create(VersionSchema, { number: 7 }),
    });
    const server = await startServices(context);

    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));

      const response = await client.read(createQuery("task-1"));

      await expect(client.execute(create(QueryService.method.execute.input))).rejects.toMatchObject(
        {
          code: Code.InvalidArgument,
        },
      );

      expect(response.response?.status?.status.case).toBe("ok");
      expect(response.message).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), ProjectOverviewSchema),
      ).toEqual(state);
      expect(response.message[0]?.version).toEqual(create(VersionSchema, { number: 7 }));
    } finally {
      await server.close();
    }
  });

  it("executes the complete Entity query contract over real gRPC", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("NetworkQuery").add(repository),
    );
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Beta", 2), {
      version: create(VersionSchema, { number: 1 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Alpha", 2), {
      version: create(VersionSchema, { number: 2 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-3", "Gamma", 1), {
      version: create(VersionSchema, { number: 3 }),
    });
    const server = await startServices(context);

    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));
      const query = create(QuerySchema, {
        id: create(QueryIdSchema, { value: "q-network-complete" }),
        target: create(TargetSchema, {
          type: ProjectOverviewSchema.typeName,
          criterion: {
            case: "filters",
            value: create(TargetFiltersSchema, {
              filter: [
                create(CompositeFilterSchema, {
                  operator: CompositeFilter_CompositeOperator.ALL,
                  filter: [
                    create(FilterSchema, {
                      fieldPath: { fieldName: ["priority"] },
                      value: packInt32(2),
                      operator: Filter_Operator.GREATER_OR_EQUAL,
                    }),
                  ],
                  compositeFilter: [
                    create(CompositeFilterSchema, {
                      operator: CompositeFilter_CompositeOperator.EITHER,
                      filter: [
                        create(FilterSchema, {
                          fieldPath: { fieldName: ["name"] },
                          value: packStringId("Alpha"),
                          operator: Filter_Operator.EQUAL,
                        }),
                        create(FilterSchema, {
                          fieldPath: { fieldName: ["name"] },
                          value: packStringId("Beta"),
                          operator: Filter_Operator.EQUAL,
                        }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          },
        }),
        context: createActorContext(),
        format: create(ResponseFormatSchema, {
          fieldMask: create(FieldMaskSchema, { paths: ["name"] }),
          orderBy: [
            create(OrderBySchema, { column: "priority", direction: OrderBy_Direction.DESCENDING }),
            create(OrderBySchema, { column: "name", direction: OrderBy_Direction.ASCENDING }),
          ],
          limit: 1,
        }),
      });

      const response = await client.read(query);
      expect(response.response?.status?.status.case).toBe("ok");
      expect(response.message.map((item) => unpackProjectOverviewState(item.state))).toEqual([
        createState("task-2", "Alpha", 2),
      ]);
      expect(response.message[0]?.version).toEqual(create(VersionSchema, { number: 2 }));

      const invalid = createColumnFilterQuery("priority", packStringId("wrong"));
      const invalidResponse = await queryFailure(client.read(invalid));
      expect(responseErrorMessage(invalidResponse)).toBe(
        'QueryService.Read column filter "priority" has the wrong value type.',
      );
    } finally {
      await server.close();
    }
  });

  it("selects typed numeric columns with both strict and inclusive upper bounds", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("UpperBoundQueries").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
    );
    for (const [id, priority] of [
      ["low", 1],
      ["middle", 2],
      ["high", 3],
    ] as const)
      await seedContextState(context, ProjectOverviewSchema, createState(id, id, priority));
    const server = await startServices(context);
    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));
      const strict = await client.read(
        createColumnFilterQuery("priority", packInt32(2), {
          operator: Filter_Operator.LESS_THAN,
        }),
      );
      const inclusive = await client.read(
        createColumnFilterQuery("priority", packInt32(2), {
          operator: Filter_Operator.LESS_OR_EQUAL,
        }),
      );
      expect(strict.response?.status?.status.case).toBe("ok");
      expect(
        strict.message.map((item) => unpackProjectOverviewState(item.state ?? packMissing())?.id),
      ).toEqual(["low"]);
      expect(
        inclusive.message.map(
          (item) => unpackProjectOverviewState(item.state ?? packMissing())?.id,
        ),
      ).toEqual(["low", "middle"]);
    } finally {
      await server.close();
    }
  });

  it("selects a real metrics projection through each declared numeric column type", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("NumericMetricQueries").add(
        new Repository({
          entityType: MetricsProjection,
          schema: ProjectOverviewWithMetricsSchema,
        }),
      ),
    );
    const selected = create(ProjectOverviewWithMetricsSchema, {
      id: "metrics-1",
      doubleValue: 1.5,
      floatValue: 1.25,
      uint64Value: 7n,
      fixed64Value: 11n,
      uint32Value: 13,
      fixed32Value: 17,
      sfixed64Value: -19n,
      sint64Value: -23n,
    });
    await seedContextState(context, ProjectOverviewWithMetricsSchema, selected);
    await seedContextState(
      context,
      ProjectOverviewWithMetricsSchema,
      create(ProjectOverviewWithMetricsSchema, { id: "metrics-other" }),
    );
    const server = await startServices(context);
    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));
      const checks = [
        [
          "double_value",
          AnyPacker.pack(DoubleValueSchema, create(DoubleValueSchema, { value: 1.5 })),
        ],
        [
          "float_value",
          AnyPacker.pack(FloatValueSchema, create(FloatValueSchema, { value: 1.25 })),
        ],
        [
          "uint64_value",
          AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: 7n })),
        ],
        [
          "fixed64_value",
          AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: 11n })),
        ],
        [
          "uint32_value",
          AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: 13 })),
        ],
        [
          "fixed32_value",
          AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: 17 })),
        ],
        [
          "sfixed64_value",
          AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: -19n })),
        ],
        [
          "sint64_value",
          AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: -23n })),
        ],
      ] as const;
      for (const [column, packed] of checks) {
        const query = createColumnFilterQuery(column, packed);
        if (query.target === undefined) throw new Error("Expected metrics target.");
        query.target.type = ProjectOverviewWithMetricsSchema.typeName;
        const response = await client.read(query);
        expect(response.response?.status?.status.case).toBe("ok");
        expect(
          response.message.map(
            (item) =>
              AnyPacker.unpack(item.state ?? packMissing(), ProjectOverviewWithMetricsSchema).id,
          ),
        ).toEqual(["metrics-1"]);
      }
    } finally {
      await server.close();
    }
  });

  it("selects a real projection through enum, message, bytes, bool, time, and int64 columns", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("TypedColumnQueries").add(
        new Repository({
          entityType: ColumnTypeProjection,
          schema: CoreProjectOverviewStateSchema,
        }),
      ),
    );
    await seedContextState(
      context,
      CoreProjectOverviewStateSchema,
      create(CoreProjectOverviewStateSchema, {
        id: "typed-1",
        title: "Open review",
        status: ProjectStatus.OPEN,
        whenDue: create(TimestampSchema, { seconds: 100n }),
        owner: create(ProjectLeadSchema, { value: "reviewer-a" }),
        fingerprint: new Uint8Array([1, 2]),
        active: true,
        sequence: 7n,
      }),
    );
    await seedContextState(
      context,
      CoreProjectOverviewStateSchema,
      create(CoreProjectOverviewStateSchema, {
        id: "typed-2",
        title: "Closed review",
        status: ProjectStatus.CLOSED,
        whenDue: create(TimestampSchema, { seconds: 98n }),
        owner: create(ProjectLeadSchema, { value: "reviewer-b" }),
        fingerprint: new Uint8Array([1, 3]),
        active: false,
        sequence: 8n,
      }),
    );
    await seedContextState(
      context,
      CoreProjectOverviewStateSchema,
      create(CoreProjectOverviewStateSchema, {
        id: "typed-other",
        title: "Other review",
        fingerprint: new Uint8Array([1, 0]),
      }),
    );
    const server = await startServices(context);
    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));
      const checks = [
        [
          "status",
          AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: ProjectStatus.OPEN })),
        ],
        ["when_due", AnyPacker.pack(TimestampSchema, create(TimestampSchema, { seconds: 100n }))],
        [
          "owner",
          AnyPacker.pack(ProjectLeadSchema, create(ProjectLeadSchema, { value: "reviewer-a" })),
        ],
        [
          "fingerprint",
          AnyPacker.pack(
            BytesValueSchema,
            create(BytesValueSchema, { value: new Uint8Array([1, 2]) }),
          ),
        ],
        ["active", AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: true }))],
        ["sequence", AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: 7n }))],
      ] as const;
      for (const [column, packed] of checks) {
        const query = createColumnFilterQuery(column, packed);
        if (query.target === undefined) throw new Error("Expected typed column target.");
        query.target.type = CoreProjectOverviewStateSchema.typeName;
        const response = await client.read(query);
        expect(response.response?.status?.status.case).toBe("ok");
        expect(
          response.message.map(
            (item) =>
              AnyPacker.unpack(item.state ?? packMissing(), CoreProjectOverviewStateSchema).id,
          ),
        ).toEqual(["typed-1"]);
      }
      const dateRange = createColumnFilterQuery(
        "when_due",
        AnyPacker.pack(TimestampSchema, create(TimestampSchema, { seconds: 99n })),
        { operator: Filter_Operator.GREATER_THAN },
      );
      if (dateRange.target === undefined) throw new Error("Expected date target.");
      dateRange.target.type = CoreProjectOverviewStateSchema.typeName;
      const dated = await client.read(dateRange);
      expect(dated.message).toHaveLength(1);
      expect(
        AnyPacker.unpack(dated.message[0]?.state ?? packMissing(), CoreProjectOverviewStateSchema)
          .id,
      ).toBe("typed-1");
      for (const [operator, bound, expected] of [
        [Filter_Operator.GREATER_THAN, 2, ["typed-2"]],
        [Filter_Operator.LESS_THAN, 3, ["typed-1", "typed-other"]],
        [Filter_Operator.GREATER_OR_EQUAL, 3, ["typed-2"]],
        [Filter_Operator.LESS_OR_EQUAL, 2, ["typed-1", "typed-other"]],
      ] as const) {
        const query = createColumnFilterQuery(
          "fingerprint",
          AnyPacker.pack(
            BytesValueSchema,
            create(BytesValueSchema, { value: new Uint8Array([1, bound]) }),
          ),
          { operator },
        );
        if (query.target === undefined) throw new Error("Expected byte range target.");
        query.target.type = CoreProjectOverviewStateSchema.typeName;
        const ranged = await client.read(query);
        expect(
          ranged.message.map(
            (item) =>
              AnyPacker.unpack(item.state ?? packMissing(), CoreProjectOverviewStateSchema).id,
          ),
        ).toEqual(expected);
      }
      for (const [direction, expected] of [
        [OrderBy_Direction.ASCENDING, ["typed-1", "typed-2"]],
        [OrderBy_Direction.DESCENDING, ["typed-2", "typed-1"]],
      ] as const) {
        const query = createColumnFilterQuery(
          "fingerprint",
          AnyPacker.pack(
            BytesValueSchema,
            create(BytesValueSchema, { value: new Uint8Array([1, 0]) }),
          ),
          { operator: Filter_Operator.GREATER_THAN },
        );
        if (query.target === undefined) throw new Error("Expected byte order target.");
        query.target.type = CoreProjectOverviewStateSchema.typeName;
        query.format = create(ResponseFormatSchema, {
          orderBy: [create(OrderBySchema, { column: "fingerprint", direction })],
          limit: 2,
        });
        const ordered = await client.read(query);
        expect(
          ordered.message.map(
            (item) =>
              AnyPacker.unpack(item.state ?? packMissing(), CoreProjectOverviewStateSchema).id,
          ),
        ).toEqual(expected);
      }
      for (const [column, packed] of checks.filter(([name]) => name === "active")) {
        const unsupported = createColumnFilterQuery(column, packed, {
          operator: Filter_Operator.GREATER_THAN,
        });
        if (unsupported.target === undefined) throw new Error("Expected typed column target.");
        unsupported.target.type = CoreProjectOverviewStateSchema.typeName;
        const failure = await queryFailure(client.read(unsupported));
        expect(failure.code).toBe(Code.InvalidArgument);
        expect(responseErrorMessage(failure)).toContain("does not support range comparison");
      }
    } finally {
      await server.close();
    }
  });

  it("keeps ID-filter QueryService reads working through direct handlers", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 7 }),
    });
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createQuery("task-1"));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message).toHaveLength(1);
    expect(
      AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), ProjectOverviewSchema),
    ).toEqual(createState("task-1", "First"));
    expect(response.message[0]?.version).toEqual(create(VersionSchema, { number: 7 }));
  });

  it("keeps incompatible scalar IDs out of storage and still checks the tenant", async () => {
    const plans: NormalizedQueryPlan<unknown>[] = [];
    const tenantId = tenantValue("north");
    const { context } = await createRoutedFakeContext({
      isMultitenant: true,
      admittedTenants: [tenantId],
      states: [{ state: createState("task-1", "First"), tenantId }],
      onQuery: (plan) => plans.push(plan),
    });
    const handlers = registeredQueryHandlers(context);
    const wrong = AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: "task-1" }));
    const unknown = await queryFailure(handlers.read(createQueryWithIds([wrong], "south")));
    expect(unknown.code).toBe(Code.NotFound);
    expect((await handlers.read(createQueryWithIds([wrong], "north"))).message).toEqual([]);
    expect(plans).toHaveLength(0);

    const query = createQueryWithIds([wrong, packStringId("task-1")], "north");
    expect((await handlers.read(query)).message).toHaveLength(1);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.predicate).toEqual({ kind: "ids", ids: ["task-1"] });
  });

  it("reads generated decimal, wrapper and enum IDs through QueryService", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("TypedIdentityQueries")
        .add(
          new Repository({ entityType: Wrapped32Projection, schema: UInt32WrappedProjectSchema }),
        )
        .add(
          new Repository({ entityType: Wrapped64Projection, schema: UInt64WrappedProjectSchema }),
        )
        .add(new Repository({ entityType: DecimalProjection, schema: DecimalProjectSchema }))
        .add(new Repository({ entityType: PhaseProjection, schema: PhaseProjectSchema })),
    );
    const high32 = 0xffff_ffff;
    const high64 = (1n << 64n) - 1n;
    const cases = [
      {
        schema: UInt32WrappedProjectSchema,
        id: high32,
        query: UInt32WrappedProjectQuery.create().byId(high32).build().build(),
      },
      {
        schema: UInt64WrappedProjectSchema,
        id: high64,
        query: UInt64WrappedProjectQuery.create().byId(high64).build().build(),
      },
      {
        schema: DecimalProjectSchema,
        id: String(high64),
        query: DecimalProjectQuery.create().byId(String(high64)).build().build(),
      },
      {
        schema: PhaseProjectSchema,
        id: ProjectPhase.REVIEWING,
        query: PhaseProjectQuery.create().byId(ProjectPhase.REVIEWING).build().build(),
      },
    ] as const;
    const handlers = registeredQueryHandlers(context);
    for (const { schema, id, query } of cases) {
      const property = schema.fields[0]?.localName;
      if (!property) throw new Error("Missing Entity ID field.");
      const state = create(schema, { [property]: id, title: "Selected" });
      await seedContextState(context, schema, state);
      query.context = createActorContext();
      const response = await handlers.read(query);
      expect(response.response?.status?.status.case).toBe("ok");
      expect(response.message).toHaveLength(1);
      expect(AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), schema)).toEqual(
        state,
      );
    }
  });

  it("rejects mismatched enum IDs in both a query and a subscription", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("InvalidPhaseFilters").add(
        new Repository({ entityType: PhaseProjection, schema: PhaseProjectSchema }),
      ),
    );
    const handlers = registeredQueryHandlers(context);
    const subscriptions = registeredSubscriptionHandlers(context);
    const query = PhaseProjectQuery.create().byId(ProjectPhase.REVIEWING).build().build();
    query.context = createActorContext();
    const target = query.target;
    if (target?.criterion.case !== "filters" || !target.criterion.value.idFilter)
      throw new Error("Missing phase ID.");
    for (const invalid of [
      AnyPacker.pack(
        EnumValueSchema,
        create(EnumValueSchema, { number: ProjectPhase.REVIEWING, name: "PREPARING" }),
      ),
      AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: ProjectPhase.REVIEWING })),
    ]) {
      target.criterion.value.idFilter.id = [invalid];
      const topic = create(TopicSchema, {
        id: { value: "invalid-phase" },
        target: [target],
        context: createActorContext(),
      });
      const result = await queryFailure(handlers.read(query));
      expect(result.code).toBe(Code.InvalidArgument);
      expect(responseErrorMessage(result)).toContain("ProjectPhase");
      expect(() => subscriptions.subscribe(topic)).toThrow(/ProjectPhase/);
    }
  });

  it("reads message-typed IDs and rejects incompatible ID payloads through QueryService", async () => {
    const repository = new Repository({
      entityType: MessageIdTaskAggregate,
      schema: TaskSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("MessageIdTasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const taskId = create(TaskIdSchema, { value: "task-message-id" });
    const task = create(TaskSchema, {
      id: taskId,
      title: "Message ID",
      taskListId: create(TodoTaskListIdSchema, { value: "message-id-list" }),
    });
    await seedContextState(context, TaskSchema, task);
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createMessageIdQuery(taskId));
    const incompatible = await queryFailure(
      handlers.read(
        createMessageIdQuery(create(TaskIdSchema, { value: "unused" }), packStringId("wrong")),
      ),
    );

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message).toHaveLength(1);
    expect(AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), TaskSchema)).toEqual(
      task,
    );
    expect(responseErrorMessage(incompatible)).toBe(
      "QueryService.Read id_filter values must pack spine.examples.todo.TaskId.",
    );
  });

  it("keeps QueryService reads isolated by tenant", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.multiTenant("Tasks").add(repository));
    await admitTenants(context, "tenant-a", "tenant-b");
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Tenant A"), {
      tenantId: tenantValue("tenant-a"),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Tenant B"), {
      tenantId: tenantValue("tenant-b"),
    });
    const server = await startServices(context);

    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));

      const response = await client.read(createQuery("task-1", "tenant-b"));

      expect(response.response?.status?.status.case).toBe("ok");
      expect(response.message).toHaveLength(1);
      expect(
        AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), ProjectOverviewSchema),
      ).toEqual(createState("task-1", "Tenant B"));
    } finally {
      await server.close();
    }
  });

  it("reads all projection states through QueryService include-all queries", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Second"), {
      version: create(VersionSchema, { number: 2 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 1 }),
    });
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createIncludeAllQuery());

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message).toHaveLength(2);
    const states = response.message.map(({ state, version }) => ({
      state: AnyPacker.tryUnpack(state ?? packMissing(), ProjectOverviewSchema),
      version,
    }));
    expect(states).toContainEqual({
      state: createState("task-1", "First"),
      version: create(VersionSchema, { number: 1 }),
    });
    expect(states).toContainEqual({
      state: createState("task-2", "Second"),
      version: create(VersionSchema, { number: 2 }),
    });
  });

  it("keeps QueryService include-all reads isolated by tenant", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.multiTenant("Tasks").add(repository));
    await admitTenants(context, "tenant-a", "tenant-b");
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Tenant A"), {
      tenantId: tenantValue("tenant-a"),
      version: create(VersionSchema, { number: 1 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Tenant B"), {
      tenantId: tenantValue("tenant-b"),
      version: create(VersionSchema, { number: 2 }),
    });
    await seedContextState(
      context,
      ProjectOverviewSchema,
      createState("task-3", "Tenant B Again"),
      {
        tenantId: tenantValue("tenant-b"),
        version: create(VersionSchema, { number: 3 }),
      },
    );
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createIncludeAllQuery("tenant-b"));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message).toHaveLength(2);
    expect(
      AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), ProjectOverviewSchema),
    ).toEqual(createState("task-2", "Tenant B"));
    expect(response.message[0]?.version).toEqual(create(VersionSchema, { number: 2 }));
    expect(
      AnyPacker.tryUnpack(response.message[1]?.state ?? packMissing(), ProjectOverviewSchema),
    ).toEqual(createState("task-3", "Tenant B Again"));
    expect(response.message[1]?.version).toEqual(create(VersionSchema, { number: 3 }));
  });

  it("reads all aggregate states through QueryService include-all queries", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("AggregateQuery").add(
        new Repository({ entityType: RoutedProjectAggregate, schema: ProjectSchema }),
      ),
    );
    const state = create(ProjectSchema, { id: "task-aggregate", name: "Aggregate" });
    await seedContextState(context, ProjectSchema, state);
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createIncludeAllQuery(undefined, ProjectSchema));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), ProjectSchema)).toEqual(
      state,
    );
  });

  it("reads all process-manager states through QueryService include-all queries", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("ProcessManagerQuery").add(
        new Repository({
          entityType: RoutedProjectProcessManager,
          schema: QueueAssignmentSchema,
        }),
      ),
    );
    const state = create(QueueAssignmentSchema, { id: "task-pm", queue: "Process manager" });
    await seedContextState(context, QueueAssignmentSchema, state);
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createIncludeAllQuery(undefined, QueueAssignmentSchema));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(
      AnyPacker.tryUnpack(response.message[0]?.state ?? packMissing(), QueueAssignmentSchema),
    ).toEqual(state);
  });

  it("accepts declared and system-column filters for aggregate and process-manager routes", async () => {
    const plans: unknown[] = [];
    const storageFactory = new InMemoryStorageFactory();
    observeStorageQueries(storageFactory, (plan) => plans.push(plan));
    const setup = { storageFactory };
    const contexts = await Promise.all([
      buildTestContext(
        BoundedContext.singleTenant("AggregateColumnQuery").add(
          new Repository({ entityType: RoutedProjectAggregate, schema: ProjectSchema }),
        ),
        undefined,
        undefined,
        setup,
      ),
      buildTestContext(
        BoundedContext.singleTenant("ProcessManagerColumnQuery").add(
          new Repository({
            entityType: RoutedProjectProcessManager,
            schema: QueueAssignmentSchema,
          }),
        ),
        undefined,
        undefined,
        setup,
      ),
    ]);
    const schemas = [ProjectSchema, QueueAssignmentSchema] as const;
    const responses = await Promise.all(
      contexts.flatMap((context, index) => {
        const schema = required(schemas[index]);
        const declared = index === 0 ? "name" : "queue";
        const bool = AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: false }));
        return [
          createColumnFilterQuery(declared, packStringId("Entity"), {}, schema),
          createColumnFilterQuery("archived", bool, {}, schema),
          createColumnFilterQuery("deleted", bool, {}, schema),
        ].map((query) => registeredQueryHandlers(context).read(query));
      }),
    );

    expect(responses.every((response) => response.response?.status?.status.case === "ok")).toBe(
      true,
    );
    expect(plans).toHaveLength(6);
  });

  it("returns Spine error statuses for unsupported command and query targets", async () => {
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks"));
    const server = await startServices(context);

    try {
      const transport = createGrpcTransport({ baseUrl: server.baseUrl });
      const commandClient = createClient(CommandService, transport);
      const queryClient = createClient(QueryService, transport);

      const ack = await commandClient.post(createProjectionCommand("command-unsupported"));
      const response = await queryFailure(queryClient.read(createQuery("task-1")));

      expect(ack.status?.status.case).toBe("error");
      expect(response.code).toBe(Code.InvalidArgument);
    } finally {
      await server.close();
    }
  });

  it("returns error statuses for dispatcher failures", async () => {
    const dispatcher = createFailingCommandDispatcher();
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(repository).addCommandDispatcher(dispatcher),
    );
    const server = await startServices(context);

    try {
      const transport = createGrpcTransport({ baseUrl: server.baseUrl });
      const commandClient = createClient(CommandService, transport);

      const ack = await commandClient.post(createProjectionCommand("command-fails"));

      expect(ack.status?.status.case).toBe("error");
      expect(errorMessage(ack.status?.status)).toBe("Command post failed.");
    } finally {
      await server.close();
    }
  });

  it("logs one correlated command failure while keeping the serialized acknowledgement safe", async () => {
    const driver = Object.assign(new Error("secret SQL, password and payload"), {
      code: "ER_LOCK_DEADLOCK",
    });
    const failure = new Error("Command storage failed.", { cause: driver });
    const dispatcher: CommandDispatcher = {
      messageSchemas: () => [CreateReviewProjectSchema],
      dispatch: () => Promise.reject(failure),
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const error = vi.fn();
    const withMetadata = vi.fn(() => ({ error }));
    const services = new SpineServices({ application: applicationFor(context) });
    spineServicesAccess.installLogger(services, { withMetadata } as unknown as ILogLayer);
    let post: ((command: ReturnType<typeof createProjectionCommand>) => Promise<Ack>) | undefined;
    services.register({
      service(schema: unknown, implementation: unknown) {
        if (schema === CommandService) post = (implementation as { post: typeof post }).post;
        return this;
      },
    } as never);
    if (post === undefined) throw new Error("CommandService was not registered.");

    const rawError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ack = await post(createProjectionCommand("command-diagnostic"));
      const wire = Buffer.from(toBinary(AckSchema, ack)).toString("utf8");

      expect(ack.status?.status.case).toBe("error");
      expect(errorMessage(ack.status?.status)).toBe("Command post failed.");
      expect(wire).not.toContain("secret SQL");
      expect(wire).not.toContain("password");
      expect(rawError).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledOnce();
      expect(withMetadata).toHaveBeenCalledWith({
        contextName: "Tasks",
        commandId: "command-diagnostic",
        commandType: CreateReviewProjectSchema.typeName,
        operation: "command.post",
        errorName: "Error",
        errorCode: "ER_LOCK_DEADLOCK",
      });
    } finally {
      rawError.mockRestore();
    }
  });

  it("keeps a safe command status when an error has an unreadable diagnostic code", async () => {
    const failure = new Error("secret driver text");
    Object.defineProperty(failure, "code", {
      get() {
        throw new Error("diagnostic getter failed");
      },
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher({
        messageSchemas: () => [CreateReviewProjectSchema],
        dispatch: () => Promise.reject(failure),
      }),
    );
    const error = vi.fn();
    const services = new SpineServices({ application: applicationFor(context) });
    spineServicesAccess.installLogger(services, {
      withMetadata: () => ({ error }),
    } as unknown as ILogLayer);
    let post: ((command: ReturnType<typeof createProjectionCommand>) => Promise<Ack>) | undefined;
    services.register({
      service(schema: unknown, implementation: unknown) {
        if (schema === CommandService) post = (implementation as { post: typeof post }).post;
        return this;
      },
    } as never);
    if (post === undefined) throw new Error("CommandService was not registered.");

    const ack = await post(createProjectionCommand("command-unreadable-code"));

    expect(errorMessage(ack.status?.status)).toBe("Command post failed.");
    expect(error).toHaveBeenCalledOnce();
  });

  it("omits untrusted custom error names and codes from command diagnostics", async () => {
    const failure = Object.assign(new Error("secret SQL"), {
      name: "CustomerPayload",
      code: "CUSTOMER_PAYLOAD",
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher({
        messageSchemas: () => [CreateReviewProjectSchema],
        dispatch: () => Promise.reject(failure),
      }),
    );
    const withMetadata = vi.fn(() => ({ error: vi.fn() }));
    const services = new SpineServices({ application: applicationFor(context) });
    spineServicesAccess.installLogger(services, { withMetadata } as unknown as ILogLayer);
    let post: ((command: ReturnType<typeof createProjectionCommand>) => Promise<Ack>) | undefined;
    services.register({
      service(schema: unknown, implementation: unknown) {
        if (schema === CommandService) post = (implementation as { post: typeof post }).post;
        return this;
      },
    } as never);
    if (post === undefined) throw new Error("CommandService was not registered.");

    await post(createProjectionCommand("command-custom-error"));

    expect(withMetadata).toHaveBeenCalledOnce();
    const facts = withMetadata.mock.calls as unknown as readonly [Record<string, unknown>][];
    expect(facts[0]?.[0]).not.toHaveProperty("errorName");
    expect(facts[0]?.[0]).not.toHaveProperty("errorCode");
  });

  it("returns Spine statuses for unsupported Commands and malformed read criteria", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    const server = await startServices(context);
    try {
      const transport = createGrpcTransport({ baseUrl: server.baseUrl });
      const commandClient = createClient(CommandService, transport);
      const queryClient = createClient(QueryService, transport);

      const ack = await commandClient.post(createCommandWithoutId());
      const unsupported = await commandClient.post(createProjectionCommand("unsupported-id"));
      const noTarget = await queryFailure(
        queryClient.read(
          create(QuerySchema, {
            id: create(QueryIdSchema, { value: "q-no-target" }),
            context: createActorContext(),
          }),
        ),
      );
      const objectId = await queryClient.read(
        createQueryWithIds([
          AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "task-1" })),
        ]),
      );
      const emptyFilter = await queryFailure(
        queryClient.read(
          create(QuerySchema, {
            id: create(QueryIdSchema, { value: "q-empty-filter" }),
            target: create(TargetSchema, {
              type: ProjectOverviewSchema.typeName,
              criterion: {
                case: "filters",
                value: create(TargetFiltersSchema),
              },
            }),
            context: createActorContext(),
          }),
        ),
      );

      expect(ack.messageId).toBeUndefined();
      expect(ack.status?.status.case).toBe("error");
      expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
      expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
      expect(errorMessage(unsupported.status?.status)).toBe(
        "No bounded context accepted the command.",
      );
      expect(errorType(unsupported.status?.status)).toBe("spine.core.CommandValidationError");
      expect(errorCode(unsupported.status?.status)).toBe(
        CommandValidationErrorCode.UNSUPPORTED_COMMAND,
      );
      expect(noTarget.code).toBe(Code.InvalidArgument);
      const noTargetDetail = noTarget.findDetails(ErrorSchema)[0];
      expect(noTargetDetail?.type).toBe("spine.client.QueryValidationError");
      expect(noTargetDetail?.code).toBe(2);
      const encodedSpineError = noTarget.metadata.get("spine-error-bin");
      expect(encodedSpineError).toBeDefined();
      expect(
        toBinary(
          ErrorSchema,
          fromBinary(ErrorSchema, Buffer.from(encodedSpineError ?? "", "base64")),
        ),
      ).toEqual(toBinary(ErrorSchema, noTargetDetail ?? create(ErrorSchema)));
      expect(objectId.response?.status?.status.case).toBe("ok");
      expect(objectId.message).toHaveLength(0);
      expect(emptyFilter.code).toBe(Code.InvalidArgument);
      expect(emptyFilter.findDetails(ErrorSchema)[0]?.type).toBe(
        "spine.client.QueryValidationError",
      );
      expect(emptyFilter.findDetails(ErrorSchema)[0]?.details).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("returns complete states for masked ID-filter and include-all wire reads", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 7 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Second"), {
      version: create(VersionSchema, { number: 8 }),
    });
    const handlers = registeredQueryHandlers(context);
    const nameOnly = create(ResponseFormatSchema, {
      fieldMask: create(FieldMaskSchema, { paths: ["name"] }),
    });
    const idOnly = create(ResponseFormatSchema, {
      fieldMask: create(FieldMaskSchema, { paths: ["id"] }),
    });
    const unknownField = create(ResponseFormatSchema, {
      fieldMask: create(FieldMaskSchema, { paths: ["does_not_exist"] }),
    });
    const emptyMask = create(ResponseFormatSchema, {
      fieldMask: create(FieldMaskSchema, { paths: [] }),
    });

    const idResponse = await handlers.read(createFormattedQuery(nameOnly));
    const allResponse = await handlers.read(createFormattedIncludeAllQuery(idOnly));
    const unknownResponse = await handlers.read(createFormattedQuery(unknownField));
    const emptyResponse = await handlers.read(createFormattedQuery(emptyMask));

    const idState = AnyPacker.tryUnpack(
      idResponse.message[0]?.state ?? packMissing(),
      ProjectOverviewSchema,
    );
    const allStates = allResponse.message.map((message) =>
      AnyPacker.tryUnpack(message.state ?? packMissing(), ProjectOverviewSchema),
    );
    if (idState === undefined) {
      throw new Error("Expected ID-filter state.");
    }
    expect(idResponse.response?.status?.status.case).toBe("ok");
    expect(idState).toMatchObject({ name: "First" });
    expect(idState.id).toBe("task-1");
    expect(idState.priority).toBe(1);
    expect(idResponse.message[0]?.version).toEqual(create(VersionSchema, { number: 7 }));
    expect(unknownResponse).toEqual(idResponse);
    expect(emptyResponse).toEqual(idResponse);
    expect(allResponse.response?.status?.status.case).toBe("ok");
    expect(allStates).toEqual([createState("task-1", "First"), createState("task-2", "Second")]);
    expect(allResponse.message[0]?.version).toEqual(create(VersionSchema, { number: 7 }));
  });

  it("applies ordering and limit to include-all projection reads", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Beta", 2));
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Alpha", 2));
    await seedContextState(context, ProjectOverviewSchema, createState("task-3", "Gamma", 1));
    const handlers = registeredQueryHandlers(context);
    const response = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          orderBy: [
            create(OrderBySchema, {
              column: "priority",
              direction: OrderBy_Direction.DESCENDING,
            }),
            create(OrderBySchema, {
              column: "name",
              direction: OrderBy_Direction.ASCENDING,
            }),
          ],
          limit: 2,
        }),
      ),
    );

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message.map((message) => unpackProjectOverviewState(message.state))).toEqual([
      createState("task-2", "Alpha", 2),
      createState("task-1", "Beta", 2),
    ]);
  });

  it("returns more than 10,000 matching states and honors an explicit smaller limit", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("LargeQueries").add(repository),
    );
    await Promise.all(
      Array.from({ length: 10_001 }, (_, index) =>
        seedContextState(
          context,
          ProjectOverviewSchema,
          createState(`task-${String(index).padStart(5, "0")}`, "Open", index),
        ),
      ),
    );
    const handlers = registeredQueryHandlers(context);
    const all = await handlers.read(createColumnFilterQuery("name", packStringId("Open")));
    const ordered = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          orderBy: [
            create(OrderBySchema, { column: "priority", direction: OrderBy_Direction.ASCENDING }),
          ],
          limit: 10_001,
        }),
      ),
    );
    const smaller = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          orderBy: [
            create(OrderBySchema, { column: "priority", direction: OrderBy_Direction.ASCENDING }),
          ],
          limit: 3,
        }),
      ),
    );
    expect(all.message).toHaveLength(10_001);
    expect(ordered.message).toHaveLength(10_001);
    expect(smaller.message.map((message) => unpackProjectOverviewState(message.state)?.id)).toEqual(
      ["task-00000", "task-00001", "task-00002"],
    );
    const server = await startServices(context);
    try {
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: server.baseUrl }));
      const network = await client.read(createColumnFilterQuery("name", packStringId("Open")));
      expect(network.message).toHaveLength(10_001);
    } finally {
      await server.close();
    }
  });

  it("filters and orders by the Projection version system column", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("VersionQuery").add(repository),
    );
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 1 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Second"), {
      version: create(VersionSchema, { number: 3 }),
    });
    const query = createColumnFilterQuery(
      "version",
      AnyPacker.pack(VersionSchema, create(VersionSchema, { number: 2 })),
      { operator: Filter_Operator.GREATER_OR_EQUAL },
    );
    query.format = create(ResponseFormatSchema, {
      orderBy: [
        create(OrderBySchema, { column: "version", direction: OrderBy_Direction.DESCENDING }),
      ],
      limit: 1,
    });

    const response = await registeredQueryHandlers(context).read(query);

    expect(
      response.message.map((message) => unpackProjectOverviewState(message.state)?.id),
    ).toEqual(["task-2"]);
    expect(response.message[0]?.version).toEqual(create(VersionSchema, { number: 3 }));
  });

  it("applies top-level exact column filters over projection state", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Open", 1));
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Closed", 2));
    await seedContextState(context, ProjectOverviewSchema, createState("task-3", "Open", 3));
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createColumnFilterQuery("name", packStringId("Open")));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message.map((message) => unpackProjectOverviewState(message.state))).toEqual([
      createState("task-1", "Open", 1),
      createState("task-3", "Open", 3),
    ]);
  });

  it("filters an Any-valued Projection column by its complete opaque value", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("AnyColumnQuery").add(repository),
    );
    const selected = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "selected" }));
    const other = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "other" }));
    await seedContextState(
      context,
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, {
        id: "task-1",
        name: "Selected",
        attachment: selected,
      }),
    );
    await seedContextState(
      context,
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, { id: "task-2", name: "Other", attachment: other }),
    );

    const response = await registeredQueryHandlers(context).read(
      createColumnFilterQuery("attachment", selected),
    );
    expect(response.response?.status?.status.case).toBe("ok");
    expect(
      response.message.map((message) => unpackProjectOverviewState(message.state)?.id),
    ).toEqual(["task-1"]);
    await context.close();
  });

  it("applies tenant-scoped filters and ordering while ignoring wire masks", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.multiTenant("Tasks").add(repository));
    await admitTenants(context, "tenant-a", "tenant-b");
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Tenant A", 1), {
      tenantId: tenantValue("tenant-a"),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Bravo", 2), {
      tenantId: tenantValue("tenant-b"),
      version: create(VersionSchema, { number: 2 }),
    });
    await seedContextState(context, ProjectOverviewSchema, createState("task-3", "Alpha", 2), {
      tenantId: tenantValue("tenant-b"),
      version: create(VersionSchema, { number: 3 }),
    });
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(
      createFormattedColumnFilterQuery(
        "priority",
        packInt32(2),
        create(ResponseFormatSchema, {
          fieldMask: create(FieldMaskSchema, { paths: ["name"] }),
          orderBy: [
            create(OrderBySchema, {
              column: "name",
              direction: OrderBy_Direction.ASCENDING,
            }),
          ],
        }),
        "tenant-b",
      ),
    );

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message.map((message) => unpackProjectOverviewState(message.state))).toEqual([
      createState("task-3", "Alpha", 2),
      createState("task-2", "Bravo", 2),
    ]);
    expect(response.message.map((message) => message.version)).toEqual([
      create(VersionSchema, { number: 3 }),
      create(VersionSchema, { number: 2 }),
    ]);
  });

  it("rejects limit without ordering before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const response = await queryFailure(
      handlers.read(createFormattedQuery(create(ResponseFormatSchema, { limit: 1 }))),
    );

    expect(response.code).toBe(Code.InvalidArgument);
    expect(responseErrorMessage(response)).toBe("QueryService.Read limit requires ordering.");
  });

  it("uses native queries without a candidate budget or ordering requirement", async () => {
    const observedQueries: NormalizedQueryPlan<unknown>[] = [];
    const { context, stand } = await createRoutedFakeContext({
      onQuery: (query) => {
        observedQueries.push(query);
      },
    });
    const handlers = registeredQueryHandlers(context);

    const responses = [];
    responses.push(await handlers.read(createIncludeAllQuery()));
    responses.push(
      await handlers.read(createFormattedQuery(create(ResponseFormatSchema, { limit: 0 }))),
    );
    responses.push(
      await handlers.read(
        createFormattedColumnFilterQuery(
          "name",
          packStringId("Open"),
          create(ResponseFormatSchema),
        ),
      ),
    );
    responses.push(
      await handlers.read(
        createFormattedQuery(
          create(ResponseFormatSchema, {
            limit: 7,
            orderBy: [
              create(OrderBySchema, {
                column: "name",
                direction: OrderBy_Direction.ASCENDING,
              }),
            ],
          }),
        ),
      ),
    );

    expect(responses.map((response) => responseErrorMessage(response))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);

    expect(observedQueries.map((query) => query.limit)).toEqual([
      undefined,
      undefined,
      undefined,
      7,
    ]);
    await stand.close();
  });

  it("passes flat conjunctions from generated client queries to storage", async () => {
    const observedQueries: NormalizedQueryPlan<unknown>[] = [];
    const { context, stand } = await createRoutedFakeContext({
      states: [{ state: createState("A", "Open", 3) }, { state: createState("B", "Closed", 1) }],
      onQuery: (query) => observedQueries.push(query),
    });
    const handlers = registeredQueryHandlers(context);
    const byId = ProjectOverviewQuery.create()
      .byId("A", "B", "C")
      .deleted()
      .is(true)
      .build()
      .build();
    byId.context = createActorContext();
    const comparisons = ProjectOverviewQuery.create()
      .name()
      .is("Open")
      .priority()
      .isAtLeast(2)
      .build()
      .build();
    comparisons.context = createActorContext();

    await handlers.read(byId);
    const compared = await handlers.read(comparisons);

    expect(observedQueries[0]?.predicate).toEqual({
      kind: "all",
      predicates: [
        { kind: "ids", ids: ["A", "B", "C"] },
        { kind: "comparison", column: "deleted", operator: "equal", value: true },
      ],
    });
    expect(observedQueries[1]?.predicate).toEqual({
      kind: "all",
      predicates: [
        { kind: "comparison", column: "name", operator: "equal", value: "Open" },
        { kind: "comparison", column: "priority", operator: "greaterOrEqual", value: 2 },
      ],
    });
    expect(compared.message.map((entry) => unpackProjectOverviewState(entry.state)?.id)).toEqual([
      "A",
    ]);
    await stand.close();
  });

  it("reports caller cancellation during a storage read as canceled", async () => {
    const cancellation = new AbortController();
    const { context, stand } = await createRoutedFakeContext({
      onQuery: () => {
        cancellation.abort();
      },
    });
    let read: ((query: Query, context: HandlerContext) => Promise<QueryResponse>) | undefined;
    new SpineServices({ application: applicationFor(context) }).register({
      service(schema: unknown, implementation: unknown) {
        if (schema === QueryService) read = (implementation as { read: typeof read }).read;
        return this;
      },
    } as never);

    await expect(
      read?.(createIncludeAllQuery(), {
        requestHeader: new Headers(),
        signal: cancellation.signal,
      } as HandlerContext),
    ).rejects.toMatchObject({ code: Code.Canceled });
    await stand.close();
  });

  it("applies tenant filtering to exhaustive queries", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.multiTenant("ImplicitQueryCap").add(repository),
    );
    await admitTenants(context, "tenant-a", "tenant-b");
    const tenantAUpdates = Array.from({ length: 1_001 }, (_, index) =>
      seedContextState(
        context,
        ProjectOverviewSchema,
        createState(`tenant-a-${String(index)}`, `Tenant A ${String(index)}`),
        { tenantId: tenantValue("tenant-a") },
      ),
    );
    await Promise.all(tenantAUpdates);
    await seedContextState(
      context,
      ProjectOverviewSchema,
      createState("tenant-b-1", "Tenant B 1"),
      {
        tenantId: tenantValue("tenant-b"),
      },
    );
    await seedContextState(
      context,
      ProjectOverviewSchema,
      createState("tenant-b-2", "Tenant B 2"),
      {
        tenantId: tenantValue("tenant-b"),
      },
    );
    const handlers = registeredQueryHandlers(context);

    const tenantA = await handlers.read(createIncludeAllQuery("tenant-a"));
    const tenantB = await handlers.read(createIncludeAllQuery("tenant-b"));
    const tenantASystem = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          orderBy: [
            create(OrderBySchema, {
              column: "version",
              direction: OrderBy_Direction.ASCENDING,
            }),
          ],
        }),
        "tenant-a",
      ),
    );
    const tenantAExplicit = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          limit: 1,
          orderBy: [
            create(OrderBySchema, {
              column: "name",
              direction: OrderBy_Direction.ASCENDING,
            }),
          ],
        }),
        "tenant-a",
      ),
    );
    const tenantAExplicitSystem = await handlers.read(
      createFormattedIncludeAllQuery(
        create(ResponseFormatSchema, {
          limit: 1,
          orderBy: [
            create(OrderBySchema, {
              column: "version",
              direction: OrderBy_Direction.ASCENDING,
            }),
          ],
        }),
        "tenant-a",
      ),
    );

    expect(tenantA.message).toHaveLength(1_001);
    expect(tenantASystem.message).toHaveLength(1_001);
    expect(tenantAExplicit.message).toHaveLength(1);
    expect(tenantAExplicitSystem.message).toHaveLength(1);
    expect(tenantB.message.map((message) => unpackProjectOverviewState(message.state)?.id)).toEqual(
      ["tenant-b-1", "tenant-b-2"],
    );
  });

  it("rejects malformed ordering before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const missingColumn = await queryFailure(
      handlers.read(
        createFormattedQuery(
          create(ResponseFormatSchema, {
            orderBy: [create(OrderBySchema, { column: " " })],
          }),
        ),
      ),
    );
    const unknownDirection = await queryFailure(
      handlers.read(
        createFormattedQuery(
          create(ResponseFormatSchema, {
            orderBy: [
              create(OrderBySchema, {
                column: "name",
                direction: OrderBy_Direction.OD_UNKNOWN,
              }),
            ],
          }),
        ),
      ),
    );

    expect(responseErrorMessage(missingColumn)).toBe("query validation failed.");
    expect(responseErrorMessage(unknownDirection)).toBe("query validation failed.");
  });

  it("rejects malformed ID-filter entries before storage query execution", async () => {
    let observedQuery: { readonly ids?: readonly unknown[] } | undefined;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      queryVersioned: (_schema, query) => {
        observedQuery = query as { readonly ids?: readonly unknown[] };
        return Promise.resolve([]);
      },
    });
    const handlers = registeredQueryHandlers(context);
    const query = createQueryWithIds([packStringId("task-1")]);
    if (query.target?.criterion.case !== "filters") {
      throw new Error("Expected test query filters.");
    }
    const filters = query.target.criterion.value;
    filters.idFilter?.id.push(undefined as unknown as Any);

    const response = await queryFailure(handlers.read(query));

    expect(response.code).toBe(Code.InvalidArgument);
    expect(responseErrorMessage(response)).toBe("query validation failed.");
    expect(observedQuery).toBeUndefined();
  });

  it("passes more than 1000 distinct query IDs through to storage", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("ManyQueryIds").add(repository),
    );
    await seedContextState(context, ProjectOverviewSchema, createState("task-1000", "Last", 1));
    const ids = Array.from({ length: 1_001 }, (_, index) => packStringId(`task-${String(index)}`));

    const response = await registeredQueryHandlers(context).read(createQueryWithIds(ids));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(
      response.message.map((message) => unpackProjectOverviewState(message.state)?.id),
    ).toEqual(["task-1000"]);
  });

  it("executes EITHER, nested, and range column filters", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("NestedQuery").add(repository),
    );
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Open", 1));
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Closed", 2));
    const handlers = registeredQueryHandlers(context);

    const either = await handlers.read(
      createColumnFilterQuery("name", packStringId("Open"), {
        compositeOperator: CompositeFilter_CompositeOperator.EITHER,
      }),
    );
    const nested = await handlers.read(
      createColumnFilterQuery("name", packStringId("Open"), { nested: true }),
    );
    const greaterThan = await handlers.read(
      createColumnFilterQuery("priority", packInt32(1), {
        operator: Filter_Operator.GREATER_THAN,
      }),
    );

    expect(either.response?.status?.status.case).toBe("ok");
    expect(nested.response?.status?.status.case).toBe("ok");
    expect(
      greaterThan.message.map((message) => unpackProjectOverviewState(message.state)?.id),
    ).toEqual(["task-2"]);
  });

  it("returns the last matching branch of a wide EITHER query with an explicit limit", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("WideEitherQuery").add(repository),
    );
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Open", 1));
    await seedContextState(context, ProjectOverviewSchema, createState("task-2", "Closed", 2));
    const query = createColumnFilterQueryWithFilters(17);
    if (query.target?.criterion.case !== "filters") throw new Error("Expected filters.");
    const composite = required(query.target.criterion.value.filter[0]);
    composite.operator = CompositeFilter_CompositeOperator.EITHER;
    for (let index = 0; index < 16; index += 1)
      required(composite.filter[index]).value = packStringId("Missing");
    query.format = create(ResponseFormatSchema, {
      orderBy: [
        create(OrderBySchema, {
          column: "priority",
          direction: OrderBy_Direction.ASCENDING,
        }),
      ],
      limit: 1,
    });
    const response = await registeredQueryHandlers(context).read(query);
    expect(response.response?.status?.status.case).toBe("ok");
    expect(
      response.message.map((message) => unpackProjectOverviewState(message.state)?.id),
    ).toEqual(["task-1"]);
  });

  it("rejects undefined, empty, and blank column filter names before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const missing = createColumnFilterQuery("name", packStringId("Open"));
    if (missing.target?.criterion.case !== "filters") {
      throw new Error("Expected test query filters.");
    }
    const missingField = missing.target.criterion.value.filter[0]?.filter[0];
    if (missingField === undefined) {
      throw new Error("Expected test query filter.");
    }
    missingField.fieldPath = undefined;

    const empty = await queryFailure(
      handlers.read(createColumnFilterQuery("", packStringId("Open"))),
    );
    const blank = await queryFailure(
      handlers.read(createColumnFilterQuery(" ", packStringId("Open"))),
    );
    const undefinedColumn = await queryFailure(handlers.read(missing));

    expect(responseErrorMessage(undefinedColumn)).toBe("query validation failed.");
    expect(responseErrorMessage(empty)).toBe("QueryService.Read column filter field is required.");
    expect(responseErrorMessage(blank)).toBe("QueryService.Read column filter field is required.");
  });

  it("accepts wide query filters before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const tooManyFilters = await queryFailure(
      handlers.read(createColumnFilterQueryWithFilters(17)),
    );
    const tooManyInvalidFilters = await queryFailure(
      handlers.read(createColumnFilterQueryWithFilters(17, "unknown")),
    );
    const tooManyComposites = await queryFailure(
      handlers.read(createColumnFilterQueryWithComposites(9)),
    );
    const tooManyOrderings = await queryFailure(
      handlers.read(
        createFormattedIncludeAllQuery(
          create(ResponseFormatSchema, {
            orderBy: new Array(9).fill(undefined).map(() =>
              create(OrderBySchema, {
                column: "name",
                direction: OrderBy_Direction.ASCENDING,
              }),
            ),
          }),
        ),
      ),
    );

    expect(responseErrorMessage(tooManyFilters)).toBe("Query read failed.");
    expect(responseErrorMessage(tooManyInvalidFilters)).toBe(
      'QueryService.Read column filter "unknown" is not a declared column.',
    );
    expect(responseErrorMessage(tooManyComposites)).toBe("Query read failed.");
    expect(responseErrorMessage(tooManyOrderings)).toBe("Query read failed.");
  });

  it("rejects non-column filter and order_by names before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const filter = await queryFailure(
      handlers.read(createColumnFilterQuery("id", packStringId("task-1"))),
    );
    const ordering = await queryFailure(
      handlers.read(
        createFormattedIncludeAllQuery(
          create(ResponseFormatSchema, {
            orderBy: [
              create(OrderBySchema, {
                column: "id",
                direction: OrderBy_Direction.ASCENDING,
              }),
            ],
          }),
        ),
      ),
    );

    expect(responseErrorMessage(filter)).toBe(
      'QueryService.Read column filter "id" is not a declared column.',
    );
    expect(responseErrorMessage(ordering)).toBe(
      'QueryService.Read order_by column "id" is not a declared column.',
    );
  });

  it("rejects undefined composite filter operators before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const response = await queryFailure(
      handlers.read(
        createColumnFilterQuery("name", packStringId("Open"), {
          compositeOperator: CompositeFilter_CompositeOperator.CCF_CO_UNDEFINED,
        }),
      ),
    );

    expect(responseErrorMessage(response)).toBe("query validation failed.");
  });

  it("rejects empty and malformed simple filter shapes before reading storage", async () => {
    const handlers = registeredQueryHandlers(await createRejectingReadContext());
    const empty = createColumnFilterQuery();
    const missingField = createColumnFilterQuery();
    const nestedField = createColumnFilterQuery();
    const missingValue = createColumnFilterQuery();
    const unknownOperator = createColumnFilterQuery();
    if (
      empty.target?.criterion.case !== "filters" ||
      missingField.target?.criterion.case !== "filters" ||
      nestedField.target?.criterion.case !== "filters" ||
      missingValue.target?.criterion.case !== "filters" ||
      unknownOperator.target?.criterion.case !== "filters"
    ) {
      throw new Error("Expected filter queries.");
    }
    const emptyComposite = empty.target.criterion.value.filter[0];
    const missingFieldFilter = missingField.target.criterion.value.filter[0]?.filter[0];
    const nestedFieldFilter = nestedField.target.criterion.value.filter[0]?.filter[0];
    const missingValueFilter = missingValue.target.criterion.value.filter[0]?.filter[0];
    const unknownOperatorFilter = unknownOperator.target.criterion.value.filter[0]?.filter[0];
    if (
      emptyComposite === undefined ||
      missingFieldFilter === undefined ||
      nestedFieldFilter === undefined ||
      missingValueFilter === undefined ||
      unknownOperatorFilter === undefined
    ) {
      throw new Error("Expected simple filters.");
    }
    emptyComposite.filter = [];
    missingFieldFilter.fieldPath = undefined;
    nestedFieldFilter.fieldPath = create(FieldPathSchema, { fieldName: ["name", "value"] });
    missingValueFilter.value = undefined;
    unknownOperatorFilter.operator = Filter_Operator.CFO_UNDEFINED;

    const responses = await Promise.all([
      queryFailure(handlers.read(empty)),
      queryFailure(handlers.read(missingField)),
      queryFailure(handlers.read(nestedField)),
      queryFailure(handlers.read(missingValue)),
      queryFailure(handlers.read(unknownOperator)),
    ]);

    expect(responses.map(responseErrorMessage)).toEqual([
      "QueryService.Read composite filter must not be empty.",
      "query validation failed.",
      "QueryService.Read supports only top-level column filters.",
      "query validation failed.",
      "query validation failed.",
    ]);
  });

  it("rejects descriptor-incompatible numeric wrappers before provider access", async () => {
    const handlers = registeredQueryHandlers(await createRejectingReadContext());
    const doubleWrapped = await queryFailure(
      handlers.read(
        createColumnFilterQuery(
          "priority",
          AnyPacker.pack(DoubleValueSchema, create(DoubleValueSchema, { value: 2 })),
        ),
      ),
    );
    const unsignedWrapped = await queryFailure(
      handlers.read(
        createColumnFilterQuery(
          "priority",
          AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: 2 })),
        ),
      ),
    );

    expect(responseErrorMessage(doubleWrapped)).toBe(
      'QueryService.Read column filter "priority" has the wrong value type.',
    );
    expect(responseErrorMessage(unsignedWrapped)).toBe(
      'QueryService.Read column filter "priority" has the wrong value type.',
    );
  });

  it("accepts a wide nested composite before reading storage", async () => {
    const handlers = registeredQueryHandlers(await createRejectingReadContext());
    const query = createColumnFilterQuery();
    if (query.target?.criterion.case !== "filters") throw new Error("Expected filters.");
    const root = query.target.criterion.value.filter[0];
    if (root === undefined) throw new Error("Expected root composite.");
    root.filter = [];
    root.compositeFilter = Array.from({ length: 9 }, () =>
      create(CompositeFilterSchema, {
        filter: [
          create(FilterSchema, {
            fieldPath: { fieldName: ["name"] },
            value: packStringId("Open"),
            operator: Filter_Operator.EQUAL,
          }),
        ],
        operator: CompositeFilter_CompositeOperator.ALL,
      }),
    );

    const response = await queryFailure(handlers.read(query));

    expect(responseErrorMessage(response)).toBe("Query read failed.");
  });

  it("normalizes typed system-column predicates before provider access", async () => {
    const plans: unknown[] = [];
    const { context, stand } = await createRoutedFakeContext({
      onQuery: (plan) => {
        plans.push(plan);
      },
    });
    const handlers = registeredQueryHandlers(context);

    const responses = await Promise.all([
      handlers.read(
        createColumnFilterQuery(
          "version",
          AnyPacker.pack(
            VersionSchema,
            create(VersionSchema, {
              number: 2,
              timestamp: create(TimestampSchema, { seconds: 2n }),
            }),
          ),
          { operator: Filter_Operator.GREATER_OR_EQUAL },
        ),
      ),
      handlers.read(
        createColumnFilterQuery(
          "archived",
          AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: false })),
        ),
      ),
      handlers.read(
        createColumnFilterQuery(
          "deleted",
          AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: true })),
        ),
      ),
    ]);

    expect(responses.every((response) => response.response?.status?.status.case === "ok")).toBe(
      true,
    );
    expect(plans).toHaveLength(3);
    await stand.close();
  });

  it("accepts an empty response format as a no-op", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    await seedContextState(context, ProjectOverviewSchema, createState("task-1", "First"));
    const handlers = registeredQueryHandlers(context);

    const response = await handlers.read(createFormattedQuery(create(ResponseFormatSchema)));

    expect(response.response?.status?.status.case).toBe("ok");
    expect(response.message).toHaveLength(1);
  });

  it("rejects inactive query criteria before reading storage", async () => {
    const context = await createRejectingReadContext();
    const handlers = registeredQueryHandlers(context);

    const missingCriterion = await queryFailure(
      handlers.read(
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "q-missing-criterion" }),
          target: create(TargetSchema, {
            type: ProjectOverviewSchema.typeName,
          }),
          context: createActorContext(),
        }),
      ),
    );
    const falseIncludeAll = await queryFailure(
      handlers.read(
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "q-false-include-all" }),
          target: create(TargetSchema, {
            type: ProjectOverviewSchema.typeName,
            criterion: {
              case: "includeAll",
              value: false,
            },
          }),
          context: createActorContext(),
        }),
      ),
    );

    expect(responseErrorMessage(missingCriterion)).toBe("query validation failed.");
    expect(responseErrorMessage(falseIncludeAll)).toBe(
      "QueryService.Read requires filters or include_all = true.",
    );
  });

  it("returns stable errors for invalid command envelopes and read failures", async () => {
    const readFailureContext = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      readVersioned: () => Promise.reject(new Error("storage details")),
    });
    const commandHandlers = registeredCommandHandlers(readFailureContext);
    const queryHandlers = registeredQueryHandlers(readFailureContext);

    const ack = await commandHandlers.post(create(CommandSchema));
    const response = await queryFailure(queryHandlers.read(createQuery("task-1")));

    expect(ack.status?.status.case).toBe("error");
    expect(errorMessage(ack.status?.status)).toBe("Command payload validation failed.");
    expect(response.code).toBe(Code.Internal);
    expect(responseErrorMessage(response)).toBe("Query read failed.");
  });

  it("returns stable errors for include-all read failures", async () => {
    const readFailureContext = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      readAllVersioned: () => Promise.reject(new Error("storage details")),
    });
    const handlers = registeredQueryHandlers(readFailureContext);

    const response = await queryFailure(handlers.read(createIncludeAllQuery()));

    expect(response.code).toBe(Code.Internal);
    expect(responseErrorMessage(response)).toBe("Query read failed.");
  });

  it("sanitizes private Connect errors from Stand reads", async () => {
    const privateDetail = create(ErrorSchema, { type: "PRIVATE_STORAGE", message: "secret" });
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      readVersioned: () =>
        Promise.reject(
          new ConnectError(
            "private storage detail",
            Code.PermissionDenied,
            new Headers({ "x-private": "secret" }),
            [{ desc: ErrorSchema, value: privateDetail }],
          ),
        ),
    });

    const failure = await queryFailure(
      registeredQueryHandlers(context).read(createQuery("task-1")),
    );

    expect(failure.code).toBe(Code.Internal);
    expect(responseErrorMessage(failure)).toBe("Query read failed.");
    expect(failure.message).not.toContain("private storage detail");
    expect(failure.findDetails(ErrorSchema)).toEqual([]);
    expect(failure.metadata.get("x-private")).toBeNull();
  });

  it("wraps non-Error dispatcher failures in sanitized Spine command errors", async () => {
    const dispatcher: CommandDispatcher = {
      messageSchemas: () => [CreateReviewProjectSchema],
      // Deliberately covers defensive wrapping of third-party non-Error rejections.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      dispatch: () => Promise.reject("dispatcher-string"),
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const server = await startServices(context);

    try {
      const client = createClient(CommandService, createGrpcTransport({ baseUrl: server.baseUrl }));

      const ack = await client.post(createProjectionCommand("command-string-failure"));

      expect(ack.status?.status.case).toBe("error");
      expect(errorMessage(ack.status?.status)).toBe("Command post failed.");
    } finally {
      await server.close();
    }
  });

  it("accepts a domain rejection and stores its typed event asynchronously", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const setup = { storageFactory: storageFactory };
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createRejectingRepository()),
      undefined,
      undefined,
      setup,
    );
    const handlers = registeredCommandHandlers(context);
    const eventStore = new EventStore({ name: "Tasks", multitenant: false }, storageFactory);
    const command = createAggregateCommand("command-rejected", "task-rejected");

    const ack = await handlers.post(command);
    const [event] = await waitForStoredEvents(eventStore, 1);

    expect(ack.status?.status.case).toBe("ok");
    expect(event?.message?.typeUrl).toBe(`p/${TaskAlreadyDoneSchema.typeName}`);
    expect(
      event?.message === undefined
        ? undefined
        : AnyPacker.tryUnpack(event.message, TaskAlreadyDoneSchema),
    ).toEqual(
      create(TaskAlreadyDoneSchema, {
        id: create(GeneratedTaskIdSchema, { value: "task-rejected" }),
      }),
    );
    expect(event?.context?.rejection?.command).toEqual(command);
  });

  it("subscribes to a declared rejection without a server-side rejection consumer", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("DeclaredRejections").add(createRejectingRepository()),
    );
    expect(context.eventBus().acceptedEventTypes()).toContain(TaskAlreadyDoneSchema.typeName);
    const subscriptions = registeredSubscriptionHandlers(context);
    const commands = registeredCommandHandlers(context);
    const subscription = await subscriptions.subscribe(
      createEventTopic(undefined, TaskAlreadyDoneSchema),
    );
    const iterator = subscriptions.activate(subscription)[Symbol.asyncIterator]();
    const next = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "declared rejection subscription update",
    );

    await delay(25);
    const acknowledgement = await commands.post(
      createAggregateCommand("command-declared-rejection", "task-declared-rejection"),
    );
    const delivered = await next;
    const update = delivered.value as SubscriptionUpdate | undefined;

    expect(acknowledgement.status?.status.case).toBe("ok");
    expect(update?.update.case).toBe("eventUpdates");
    if (update?.update.case !== "eventUpdates") {
      throw new Error("Expected a declared rejection event update.");
    }
    const event = update.update.value.event[0];
    if (event?.message === undefined) throw new Error("Expected a rejection Event payload.");
    expect(AnyPacker.tryUnpack(event.message, TaskAlreadyDoneSchema)).toEqual(
      create(TaskAlreadyDoneSchema, {
        id: create(GeneratedTaskIdSchema, { value: "task-declared-rejection" }),
      }),
    );
    expect(event.context?.rejection?.command).toBeUndefined();
    expect(event.context?.rejection?.stacktrace).toBe("");
    await iterator.return?.();
    await context.close();
  });

  it("returns stable Ack errors with details for invalid command payloads", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createValidatingRepository()),
    );
    const handlers = registeredCommandHandlers(context);

    const ack = await handlers.post(createValidatedCommand("command-invalid", "task-invalid", ""));

    expect(ack.status?.status.case).toBe("error");
    expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
    expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
    expect(errorMessage(ack.status?.status)).toBe("Command payload validation failed.");
    expect(validationDetails(ack.status?.status)?.constraintViolation.length).toBeGreaterThan(0);
  });

  it("returns an INVALID_COMMAND Ack for a decoded default Command payload", async () => {
    const dispatched: string[] = [];
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher({
        messageSchemas: () => [CreateNumberedProjectSchema],
        dispatch: () => {
          dispatched.push("dispatch");
          return Promise.resolve();
        },
      }),
    );
    const handlers = registeredCommandHandlers(context);
    const command = create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: "default-numbered-service-command" }),
      context: create(CommandContextSchema, { actorContext: createActorContext() }),
      message: AnyPacker.pack(CreateNumberedProjectSchema, create(CreateNumberedProjectSchema)),
    });

    const ack = await handlers.post(command);

    expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
    expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
    expect(
      validationDetails(ack.status?.status)?.constraintViolation[0]?.fieldPath?.fieldName,
    ).toEqual(["message"]);
    expect(dispatched).toEqual([]);
  });

  it("rejects an incomplete Command envelope through an error Ack", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(
        createValidatedCommandDispatcher(() => undefined),
      ),
    );
    const handlers = registeredCommandHandlers(context);
    const command = createValidatedCommand("ignored", "task-1", "Task");
    command.id = create(CommandIdSchema);

    const ack = await handlers.post(command);

    expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
    expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
    expect(
      validationDetails(ack.status?.status)?.constraintViolation[0]?.fieldPath?.fieldName,
    ).toEqual(["id", "uuid"]);
  });

  it("returns stable Ack errors with details for invalid custom-dispatcher command payloads", async () => {
    const dispatched: string[] = [];
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(
        createValidatedCommandDispatcher((command) => {
          dispatched.push(command.id?.uuid ?? "");
        }),
      ),
    );
    const handlers = registeredCommandHandlers(context);

    const ack = await handlers.post(createValidatedCommand("command-invalid", "task-invalid", ""));

    expect(ack.status?.status.case).toBe("error");
    expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
    expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
    expect(errorMessage(ack.status?.status)).toBe("Command payload validation failed.");
    expect(validationDetails(ack.status?.status)?.constraintViolation.length).toBeGreaterThan(0);
    expect(dispatched).toEqual([]);
  });

  it("returns stable Ack error details for incompatible command payload bytes", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createValidatingRepository()),
    );
    const handlers = registeredCommandHandlers(context);
    const command = createValidatedCommand("command-incompatible", "task-incompatible", "name");

    if (command.message !== undefined) {
      command.message.value = new Uint8Array([255]);
    }

    const ack = await handlers.post(command);
    const details = validationDetails(ack.status?.status);

    expect(ack.status?.status.case).toBe("error");
    expect(errorType(ack.status?.status)).toBe("spine.core.CommandValidationError");
    expect(errorCode(ack.status?.status)).toBe(CommandValidationErrorCode.INVALID_COMMAND);
    expect(errorMessage(ack.status?.status)).toBe("Command payload validation failed.");
    expect(details?.constraintViolation).toHaveLength(1);
  });

  it("keeps dispatcher-thrown validation exceptions sanitized", async () => {
    const dispatcher: CommandDispatcher = {
      messageSchemas: () => [CreateReviewProjectSchema],
      dispatch: () => Promise.reject(new ValidationException(create(ValidationErrorSchema, {}))),
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const handlers = registeredCommandHandlers(context);

    const ack = await handlers.post(createProjectionCommand("command-dispatcher-validation"));

    expect(ack.status?.status.case).toBe("error");
    expect(errorType(ack.status?.status)).toBe("COMMAND_POST_ERROR");
    expect(errorMessage(ack.status?.status)).toBe("Command post failed.");
    expect(validationDetails(ack.status?.status)).toBeUndefined();
  });

  it("acknowledges a monitored transition failure without persisting invalid state", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createTransitionViolatingRepository()),
    );
    const handlers = registeredCommandHandlers(context);
    const ack = await handlers.post(
      createAggregateCommand("command-transition-invalid", "task-transition-invalid"),
    );
    expect(ack.status?.status.case).toBe("ok");
    await expect(
      context
        .stand()
        .queryVersioned(ProjectSchema, { ids: ["task-transition-invalid"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("acknowledges a monitored rollback transition without persisting invalid state", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createRollingBackTransitionRepository()),
    );
    const handlers = registeredCommandHandlers(context);
    const ack = await handlers.post(
      createAggregateCommand("command-transition-rollback", "task-transition-rollback"),
    );
    expect(ack.status?.status.case).toBe("ok");
    await expect(
      context
        .stand()
        .queryVersioned(ProjectSchema, { ids: ["task-transition-rollback"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("returns structured transition details when the failure escapes service processing", async () => {
    const validation = create(ValidationErrorSchema, {
      constraintViolation: [
        create(ConstraintViolationSchema, { typeName: ProjectSchema.typeName }),
      ],
    });
    const dispatcher: CommandDispatcher = {
      messageSchemas: () => [CreateReviewProjectSchema],
      dispatch: () => Promise.reject(new TransitionValidationError(validation)),
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").addCommandDispatcher(dispatcher),
    );
    const ack = await registeredCommandHandlers(context).post(
      createProjectionCommand("command-escaped-transition"),
    );
    expect(ack.status?.status.case).toBe("error");
    expect(errorType(ack.status?.status)).toBe("COMMAND_STATE_TRANSITION_VALIDATION_FAILED");
    expect(validationDetails(ack.status?.status)).toEqual(validation);
  });

  it("rejects command tenant mismatches without dispatching", async () => {
    const singleTenantDispatches: string[] = [];
    const multitenantDispatches: string[] = [];
    const singleTenant = await buildTestContext(
      BoundedContext.singleTenant("Single").addCommandDispatcher(
        createCommandDispatcher((command) => singleTenantDispatches.push(command.id?.uuid ?? "")),
      ),
    );
    const multitenant = await buildTestContext(
      BoundedContext.multiTenant("Multi").addCommandDispatcher(
        createCommandDispatcher((command) => multitenantDispatches.push(command.id?.uuid ?? "")),
      ),
    );
    await requireTenantDirectory(multitenant.tenantIndex).keep(tenantEmail("tenant@example.test"));
    const singleServer = await startServices(singleTenant);

    try {
      const singleClient = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: singleServer.baseUrl }),
      );
      const singleTenantAck = await singleClient.post(
        createProjectionCommand("single-with-tenant", "tenant-a"),
      );

      expect(singleTenantAck.status?.status.case).toBe("error");
      expect(errorMessage(singleTenantAck.status?.status)).toBe(
        "Tenant is not applicable for this command.",
      );
    } finally {
      await singleServer.close();
    }

    const multiServer = await startServices(multitenant);
    try {
      const multiClient = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: multiServer.baseUrl }),
      );
      const multitenantAck = await multiClient.post(
        createProjectionCommand("multi-without-tenant"),
      );

      expect(multitenantAck.status?.status.case).toBe("error");
      expect(errorMessage(multitenantAck.status?.status)).toBe(
        "Tenant is required for this command.",
      );
      expect(singleTenantDispatches).toEqual([]);
      expect(multitenantDispatches).toEqual([]);
    } finally {
      await multiServer.close();
    }
  });

  it("returns structured NotFound for an unknown tenant before command or query work", async () => {
    const index = new TestTenantIndex();
    const dispatched: string[] = [];
    const context = await buildTestContext(
      BoundedContext.multiTenant("Tasks")

        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addCommandDispatcher(
          createCommandDispatcher((command) => dispatched.push(command.id?.uuid ?? "missing")),
        ),
      undefined,
      index,
    );
    const server = await startServices(context);
    try {
      const transport = createGrpcTransport({ baseUrl: server.baseUrl });
      const commands = createClient(CommandService, transport);
      const queries = createClient(QueryService, transport);
      for (const operation of [
        () => commands.post(createProjectionCommand("unknown-command", "tenant-a")),
        () => queries.read(createQuery("task-1", "tenant-a")),
      ]) {
        const failure = await operation().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ConnectError);
        expect((failure as ConnectError).code).toBe(Code.NotFound);
        expect((failure as ConnectError).findDetails(ErrorSchema)[0]?.type).toBe("TENANT_UNKNOWN");
      }
      expect(dispatched).toEqual([]);
      await index.keep(tenantValue("tenant-a"));
      await commands.post(createProjectionCommand("known-command", "tenant-a"));
      expect(dispatched).toEqual(["known-command"]);
    } finally {
      await server.close();
    }
  });

  it("checks live membership for subscription creation, activation, and cancellation", async () => {
    const index = new TestTenantIndex();
    const contains = index.contains.bind(index);
    let removed = false;
    const lookup = vi
      .spyOn(index, "contains")
      .mockImplementation(async (tenantId) => !removed && contains(tenantId));
    const context = await buildTestContext(
      BoundedContext.multiTenant("SubscriptionTenants")

        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      undefined,
      index,
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createTopic("tenant-a");

    await expect(handlers.subscribe(topic)).rejects.toMatchObject({ code: Code.NotFound });
    const lookupFailure = new Error("directory unavailable");
    lookup.mockRejectedValueOnce(lookupFailure);
    await expect(handlers.subscribe(topic)).rejects.toBe(lookupFailure);
    await index.keep(tenantValue("tenant-a"));
    const subscription = await handlers.subscribe(topic);
    removed = true;
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({ code: Code.NotFound });
    const checksBeforeCancel = lookup.mock.calls.length;
    await expect(Promise.resolve(handlers.cancel(subscription))).resolves.toBeDefined();
    expect(lookup).toHaveBeenCalledTimes(checksBeforeCancel);
    removed = false;
    await handlers.cancel(subscription);
    await context.close();
  });

  it("sends structured unknown-tenant details on native subscription transport", async () => {
    const index = new TestTenantIndex();
    const registry = new InMemorySubscriptionRegistry();
    const createSubscription = vi.spyOn(registry, "create");
    const context = await buildTestContext(
      BoundedContext.multiTenant("NativeSubscriptionTenants")

        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      undefined,
      index,
    );
    const server = await startServices(context);
    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );
      const error = await client.subscribe(createTopic("missing-native")).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(ConnectError);
      expect((error as ConnectError).code).toBe(Code.NotFound);
      expect((error as ConnectError).findDetails(ErrorSchema)[0]?.type).toBe("TENANT_UNKNOWN");
      expect(createSubscription).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("prepares a lazy context before creating a native subscription", async () => {
    const factory = new InMemoryStorageFactory();
    const setup = { storageFactory: factory };
    const prepareEntity = observeEntityPreparation(factory);
    const context = await buildTestContext(
      BoundedContext.singleTenant("LazySubscription").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
      { createStorageStructures: false, startSubscriptionMonitoring: false },
      undefined,
      setup,
    );
    try {
      expect(prepareEntity).not.toHaveBeenCalled();
      await registeredSubscriptionHandlers(context).subscribe(createTopic());
      expect(prepareEntity).toHaveBeenCalledOnce();
    } finally {
      await context.close();
    }
  });

  it("rejects new native subscription preparation after the context close fence", async () => {
    const factory = new InMemoryStorageFactory();
    const setup = { storageFactory: factory };
    const prepareEntity = observeEntityPreparation(factory);
    const context = await buildTestContext(
      BoundedContext.singleTenant("ClosingLazySubscription").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
      { createStorageStructures: false, startSubscriptionMonitoring: false },
      undefined,
      setup,
    );
    const handlers = registeredSubscriptionHandlers(context);
    boundedContextAccess.beginClose(context);
    try {
      await expect(handlers.subscribe(createTopic())).rejects.toThrow("closing");
      expect(prepareEntity).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("drains an admitted subscription membership check and rejects fresh checks", async () => {
    const factory = new InMemoryStorageFactory();
    const setup = { storageFactory: factory };
    const index = new TestTenantIndex();
    await index.keep(tenantValue("tenant-a"));
    const contains = index.contains.bind(index);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const lookup = vi.spyOn(index, "contains").mockImplementation(async (tenantId) => {
      if (lookup.mock.calls.length === 1) {
        entered.resolve(undefined);
        await release.promise;
      }
      return contains(tenantId);
    });
    const context = await buildTestContext(
      BoundedContext.multiTenant("AdmittedSubscriptionTenant")

        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      { createStorageStructures: false, startSubscriptionMonitoring: false },
      index,
      setup,
    );
    const handlers = registeredSubscriptionHandlers(context);
    const admitted = handlers.subscribe(createTopic("tenant-a"));
    const admittedResult = expect(admitted).resolves.toBeDefined();
    await entered.promise;
    const closing = context.close();
    try {
      await expect(handlers.subscribe(createTopic("tenant-a"))).rejects.toThrow("closing");
      expect(lookup).toHaveBeenCalledOnce();
      release.resolve(undefined);
      await admittedResult;
      await closing;
    } finally {
      release.resolve(undefined);
      await closing.catch(() => undefined);
    }
  });

  it("keeps an admitted subscription create open through Application cleanup", async () => {
    const factory = new InMemoryStorageFactory();
    const setup = { storageFactory: factory };
    const registry = new InMemorySubscriptionRegistry();
    const createRecord = registry.create.bind(registry);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(registry, "create").mockImplementation(async (subscription) => {
      entered.resolve(undefined);
      await release.promise;
      return createRecord(subscription);
    });
    let registryClosed = false;
    const closeRegistry = registry.close.bind(registry);
    vi.spyOn(registry, "close").mockImplementation(async () => {
      registryClosed = true;
      await closeRegistry();
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("HeldSubscriptionCreate")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      undefined,
      undefined,
      setup,
    );
    const accepted = registeredSubscriptionHandlers(context).subscribe(createTopic());
    const acceptedResult = expect(accepted).resolves.toBeDefined();
    await entered.promise;
    const closing = applicationFor(context).close();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(registryClosed).toBe(false);
      release.resolve(undefined);
      await acceptedResult;
      await closing;
      expect(registryClosed).toBe(true);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([accepted, closing]);
    }
  });

  it("drains an admitted subscription cancellation without waiting for a stream", async () => {
    const factory = new InMemoryStorageFactory();
    const setup = { storageFactory: factory };
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("HeldSubscriptionCancel")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      undefined,
      undefined,
      setup,
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const deleteRecord = registry.delete.bind(registry);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(registry, "delete").mockImplementation(async (id) => {
      entered.resolve(undefined);
      await release.promise;
      return deleteRecord(id);
    });
    let registryClosed = false;
    const closeRegistry = registry.close.bind(registry);
    vi.spyOn(registry, "close").mockImplementation(async () => {
      registryClosed = true;
      await closeRegistry();
    });
    const cancellation = handlers.cancel(subscription);
    await entered.promise;
    const closing = context.close();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(registryClosed).toBe(false);
      release.resolve(undefined);
      await expect(cancellation).resolves.toMatchObject({ status: { status: { case: "ok" } } });
      await closing;
      expect(registryClosed).toBe(true);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([cancellation, closing]);
    }
  });

  it("coalesces cancellation while a native subscription observer is still attaching", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("AttachingSubscriptionCancel")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const snapshot = registry.snapshot.bind(registry);
    const snapshotEntered = Promise.withResolvers<undefined>();
    const releaseSnapshot = Promise.withResolvers<undefined>();
    vi.spyOn(registry, "snapshot").mockImplementation(async () => {
      snapshotEntered.resolve(undefined);
      await releaseSnapshot.promise;
      return snapshot();
    });
    const consume: SubscriptionRuntime["consume"] = Reflect.get(
      SubscriptionRuntime.prototype,
      "consume",
    );
    const attached = Promise.withResolvers<Awaited<ReturnType<typeof consume>>>();
    const consumeSpy = vi
      .spyOn(SubscriptionRuntime.prototype, "consume")
      .mockImplementation(function (this: SubscriptionRuntime, ...args) {
        return Reflect.apply(consume, this, args).then(
          (handle: Awaited<ReturnType<typeof consume>>) => {
            attached.resolve(handle);
            return handle;
          },
        );
      });
    const deleteRecord = registry.delete.bind(registry);
    const deleteEntered = Promise.withResolvers<undefined>();
    const releaseDelete = Promise.withResolvers<undefined>();
    const deletion = vi.spyOn(registry, "delete").mockImplementation(async (id) => {
      deleteEntered.resolve(undefined);
      await releaseDelete.promise;
      return deleteRecord(id);
    });
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const activation = iterator.next();
    let firstCancel: Promise<unknown> | undefined;
    let secondCancel: Promise<unknown> | undefined;
    try {
      await snapshotEntered.promise;
      firstCancel = Promise.resolve(handlers.cancel(subscription));
      secondCancel = Promise.resolve(handlers.cancel(subscription));
      await deleteEntered.promise;
      releaseDelete.resolve(undefined);
      for (const response of await Promise.all([firstCancel, secondCancel])) {
        expect(response).toMatchObject({ status: { status: { case: "ok" } } });
      }
      expect(deletion).toHaveBeenCalledOnce();
      releaseSnapshot.resolve(undefined);
      const first = await activation;
      expect((await attached.promise).closed).toBe(true);
      if (!first.done) {
        expect(first.value.response?.status?.status.case).toBe("ok");
      }
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("late", "Late"));
      await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
      expect(deletion).toHaveBeenCalledOnce();
    } finally {
      releaseDelete.resolve(undefined);
      releaseSnapshot.resolve(undefined);
      consumeSpy.mockRestore();
      await Promise.allSettled([activation, firstCancel, secondCancel]);
      await iterator.return?.();
      await context.close();
    }
  });

  it("treats command tenant domain and email variants as present", async () => {
    const singleTenantDispatches: string[] = [];
    const multitenantDispatches: string[] = [];
    const singleTenant = await buildTestContext(
      BoundedContext.singleTenant("Single").addCommandDispatcher(
        createCommandDispatcher((command) => singleTenantDispatches.push(command.id?.uuid ?? "")),
      ),
    );
    const multitenant = await buildTestContext(
      BoundedContext.multiTenant("Multi").addCommandDispatcher(
        createCommandDispatcher((command) => multitenantDispatches.push(command.id?.uuid ?? "")),
      ),
    );
    await requireTenantDirectory(multitenant.tenantIndex).keep(tenantEmail("tenant@example.test"));
    const singleServer = await startServices(singleTenant);

    try {
      const singleClient = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: singleServer.baseUrl }),
      );
      const inapplicable = await singleClient.post(
        createProjectionCommand("single-domain-tenant", tenantDomain("tenant.example")),
      );

      expect(inapplicable.status?.status.case).toBe("error");
      expect(errorMessage(inapplicable.status?.status)).toBe(
        "Tenant is not applicable for this command.",
      );
    } finally {
      await singleServer.close();
    }

    const multiServer = await startServices(multitenant);
    try {
      const multiClient = createClient(
        CommandService,
        createGrpcTransport({ baseUrl: multiServer.baseUrl }),
      );
      const accepted = await multiClient.post(
        createProjectionCommand("multi-email-tenant", tenantEmail("tenant@example.test")),
      );

      expect(accepted.status?.status.case).toBe("ok");
      expect(singleTenantDispatches).toEqual([]);
      expect(multitenantDispatches).toEqual(["multi-email-tenant"]);
    } finally {
      await multiServer.close();
    }
  });

  it("routes commands by registered type without posting to wrong contexts", async () => {
    const wrongPosts: string[] = [];
    const acceptedPosts: string[] = [];
    const [wrongContext, acceptedContext] = await buildTestContexts([
      BoundedContext.singleTenant("WrongCommandRoute").addCommandDispatcher({
        messageSchemas: () => [CreateNumberedProjectSchema],
        dispatch: (command) => {
          wrongPosts.push(command.id?.uuid ?? "");
          return Promise.reject(new Error("wrong Bounded Context touched"));
        },
      }),
      BoundedContext.singleTenant("AcceptedCommandRoute").addCommandDispatcher(
        createCommandDispatcher((command) => acceptedPosts.push(command.id?.uuid ?? "")),
      ),
    ]);
    const handlers = registeredCommandHandlersFor([
      required(wrongContext),
      required(acceptedContext),
    ]);

    const ack = await handlers.post(createProjectionCommand("command-routed"));

    expect(ack.status?.status.case).toBe("ok");
    expect(wrongPosts).toEqual([]);
    expect(acceptedPosts).toEqual(["command-routed"]);
  });

  it("rejects duplicate Command routes across one Application", async () => {
    const [firstContext] = await buildTestContexts([
      BoundedContext.singleTenant("FirstCommandRoute").addCommandDispatcher(
        createCommandDispatcher(() => undefined),
      ),
      BoundedContext.singleTenant("SecondCommandRoute").addCommandDispatcher(
        createCommandDispatcher(() => undefined),
      ),
    ]);
    expect(
      () => new SpineServices({ application: applicationFor(required(firstContext)) }),
    ).toThrow("Command");
  });

  it("rejects subscription tenant mismatches contractually", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const singleTenant = await buildTestContext(
      BoundedContext.singleTenant("SingleSubscription").add(repository),
    );
    const secondRepository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const singleServer = await startServices(singleTenant);
    try {
      const singleClient = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: singleServer.baseUrl }),
      );
      const inapplicable = await singleClient.subscribe(createTopic("tenant-a")).then(
        () => undefined,
        (error: unknown) => error as ConnectError,
      );
      expect(inapplicable?.code).toBe(Code.InvalidArgument);
      expect(inapplicable?.findDetails(ErrorSchema)[0]?.type).toBe("TENANT_INAPPLICABLE");
    } finally {
      await singleServer.close();
    }
    const multitenant = await buildTestContext(
      BoundedContext.multiTenant("MultiSubscription").add(secondRepository),
    );
    const multiServer = await startServices(multitenant);
    try {
      const multiClient = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: multiServer.baseUrl }),
      );
      const required = await multiClient.subscribe(createTopic()).then(
        () => undefined,
        (error: unknown) => error as ConnectError,
      );
      expect(required?.code).toBe(Code.InvalidArgument);
      expect(required?.findDetails(ErrorSchema)[0]?.type).toBe("TENANT_REQUIRED");
    } finally {
      await multiServer.close();
    }
  });

  it("treats subscription tenant domain and email variants as present", async () => {
    const single = await buildStateSubscriptionContext("SingleTenantVariants");
    try {
      await expect(
        Promise.resolve().then(() =>
          registeredSubscriptionHandlers(single).subscribe(
            createTopic(tenantDomain("tenant.example")),
          ),
        ),
      ).rejects.toMatchObject({ code: Code.InvalidArgument } satisfies Partial<ConnectError>);
    } finally {
      await single.close();
    }
    const index = new TestTenantIndex();
    const email = tenantEmail("tenant@example.test");
    const multitenant = await buildTestContext(
      BoundedContext.multiTenant("MultiTenantVariants")

        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      index,
    );
    try {
      await index.keep(email);
      const handlers = registeredSubscriptionHandlers(multitenant);
      const subscription = await handlers.subscribe(createTopic(email));
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const next = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(multitenant, subscription);
      await postEntityStateChanged(
        multitenant,
        ProjectOverviewSchema,
        createState("task-tenant", "Tenant"),
        undefined,
        email,
      );
      expect(
        unpackEntityState(
          (await withTimeout(next, "subscription tenant update")).value as SubscriptionUpdate,
        ),
      ).toEqual(createState("task-tenant", "Tenant"));
      await iterator.return?.();
    } finally {
      await multitenant.close();
    }
  });

  it("returns QueryResponse errors for query tenant mismatches", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const singleTenant = await buildTestContext(
      BoundedContext.singleTenant("Single").add(repository),
    );
    const secondRepository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const singleServer = await startServices(singleTenant);
    try {
      const singleClient = createClient(
        QueryService,
        createGrpcTransport({ baseUrl: singleServer.baseUrl }),
      );
      const inapplicable = await queryFailure(singleClient.read(createQuery("task-1", "tenant-a")));
      expect(inapplicable.code).toBe(Code.InvalidArgument);
      expect(inapplicable.findDetails(ErrorSchema)[0]?.type).toBe("TENANT_INAPPLICABLE");
      expect(responseErrorMessage(inapplicable)).toBe("Tenant is not applicable for this query.");
    } finally {
      await singleServer.close();
    }
    const multitenant = await buildTestContext(
      BoundedContext.multiTenant("Multi").add(secondRepository),
    );
    const multiServer = await startServices(multitenant);
    try {
      const multiClient = createClient(
        QueryService,
        createGrpcTransport({ baseUrl: multiServer.baseUrl }),
      );
      const missing = await queryFailure(multiClient.read(createQuery("task-1")));
      expect(missing.code).toBe(Code.InvalidArgument);
      expect(missing.findDetails(ErrorSchema)[0]?.type).toBe("TENANT_REQUIRED");
      expect(responseErrorMessage(missing)).toBe("Tenant is required for this query.");
    } finally {
      await multiServer.close();
    }
  });

  it("treats query tenant domain and email variants as present", async () => {
    const capturedTenantKeys: (TenantId | undefined)[] = [];
    const singleTenant = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      isMultitenant: false,
    });
    const { context: multitenant, stand } = await createRoutedFakeContext({
      isMultitenant: true,
      admittedTenants: [tenantDomain("tenant.example")],
      states: [
        {
          state: createState("task-1", "Tenant Domain"),
          tenantId: tenantDomain("tenant.example"),
          version: 11,
        },
      ],
      onQuery: (_plan, tenantId) => {
        capturedTenantKeys.push(tenantId);
      },
    });
    const singleHandlers = registeredQueryHandlers(singleTenant);
    const multiHandlers = registeredQueryHandlers(multitenant);

    const inapplicable = await queryFailure(
      singleHandlers.read(createQuery("task-1", tenantEmail("tenant@example.test"))),
    );
    const accepted = await multiHandlers.read(
      createQuery("task-1", tenantDomain("tenant.example")),
    );

    expect(inapplicable.code).toBe(Code.InvalidArgument);
    expect(responseErrorMessage(inapplicable)).toBe("Tenant is not applicable for this query.");
    expect(accepted.response?.status?.status.case).toBe("ok");
    expect(capturedTenantKeys).toEqual([tenantDomain("tenant.example")]);
    await stand.close();
  });

  it("treats include-all query tenant domain and email variants as present", async () => {
    const capturedTenantKeys: (TenantId | undefined)[] = [];
    const singleTenant = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      isMultitenant: false,
    });
    const { context: multitenant, stand } = await createRoutedFakeContext({
      isMultitenant: true,
      admittedTenants: [tenantDomain("tenant.example")],
      states: [
        {
          state: createState("task-1", "Tenant Domain"),
          tenantId: tenantDomain("tenant.example"),
          version: 11,
        },
      ],
      onQuery: (_plan, tenantId) => {
        capturedTenantKeys.push(tenantId);
      },
    });
    const singleHandlers = registeredQueryHandlers(singleTenant);
    const multiHandlers = registeredQueryHandlers(multitenant);

    const inapplicable = await queryFailure(
      singleHandlers.read(createIncludeAllQuery(tenantEmail("tenant@example.test"))),
    );
    const accepted = await multiHandlers.read(
      createIncludeAllQuery(tenantDomain("tenant.example")),
    );

    expect(inapplicable.code).toBe(Code.InvalidArgument);
    expect(responseErrorMessage(inapplicable)).toBe("Tenant is not applicable for this query.");
    expect(accepted.response?.status?.status.case).toBe("ok");
    expect(capturedTenantKeys).toEqual([tenantDomain("tenant.example")]);
    await stand.close();
  });

  it("activates and cancels explicit subscriptions over a real gRPC transport", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const server = await startServices(context);

    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );
      const subscription = await client.subscribe(createTopic());
      const updates = client.activate(subscription);
      const iterator = updates[Symbol.asyncIterator]();
      const nextUpdate = withTimeout(
        nextBusinessUpdate(iterator, subscription),
        "subscription update",
      );

      await delay(25);
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-1", "First"));

      const delivered = await nextUpdate;
      const update = delivered.value as SubscriptionUpdate | undefined;

      expect(subscription.id?.value).toMatch(/^s-/u);
      expect(subscription.topic?.target[0]?.type).toBe(ProjectOverviewSchema.typeName);
      expect(delivered.done).toBe(false);
      expect(update?.response?.status?.status.case).toBe("ok");
      expect(update?.subscription?.id).toEqual(subscription.id);
      if (update?.update.case !== "entityUpdates") {
        throw new Error("Expected entity subscription update.");
      }
      const state = update.update.value.update[0]?.kind;
      if (state?.case !== "state") {
        throw new Error("Expected entity state update.");
      }
      expect(AnyPacker.tryUnpack(state.value, ProjectOverviewSchema)).toEqual(
        createState("task-1", "First"),
      );

      const cancel = await withTimeout(client.cancel(subscription), "subscription cancellation");
      await seedContextState(context, ProjectOverviewSchema, createState("task-1", "Second"));

      expect(cancel.status?.status.case).toBe("ok");
    } finally {
      await server.close();
    }
  });

  it.each(["deleted", "replaced-reader"] as const)(
    "rejects a definition %s before native attachment without acknowledging it",
    async (change) => {
      const registry = new InMemorySubscriptionRegistry();
      const context = await buildTestContext(
        BoundedContext.singleTenant("DeletedDuringAttachment")
          .withSubscriptionRegistry(registry)
          .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      );
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic());
      const id = subscription.id;
      if (id === undefined) throw new Error("Expected subscription ID.");
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const cleanup = registry.cleanup.bind(registry);
      vi.spyOn(registry, "cleanup").mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await release.promise;
        return cleanup();
      });
      try {
        const first = handlers.activate(subscription)[Symbol.asyncIterator]().next();
        await entered.promise;
        await registry.delete(id);
        if (change === "replaced-reader") {
          await registry.create(subscription, { kind: "principal", id: "replacement-reader" });
          await registry.activate(id, { kind: "principal", id: "replacement-reader" });
        }
        release.resolve(undefined);
        const failure = await first.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ConnectError);
        if (change === "deleted") {
          expect((failure as ConnectError).code).toBe(Code.NotFound);
          expect((failure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
            type: "spine.client.SubscriptionValidationError",
            code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
          });
          expect(await registry.get(id)).toBeUndefined();
        } else {
          expect((failure as ConnectError).code).toBe(Code.PermissionDenied);
          expect((await registry.get(id))?.reader).toEqual({
            kind: "principal",
            id: "replacement-reader",
          });
        }
      } finally {
        release.resolve(undefined);
        await context.close();
      }
    },
  );

  it("rejects a changed Topic between lookup and activation without removing its successor", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("ChangedActivationTopic")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const id = subscription.id;
    if (id === undefined || subscription.topic === undefined)
      throw new Error("Expected canonical subscription.");
    const successor = clone(SubscriptionSchema, subscription);
    if (successor.topic === undefined) throw new Error("Expected successor Topic.");
    successor.topic.id = create(TopicIdSchema, { value: "successor-topic" });
    const activate = registry.activate.bind(registry);
    vi.spyOn(registry, "activate").mockImplementationOnce(async (nextId, reader) => {
      await registry.delete(nextId, reader);
      await registry.create(successor, reader);
      return activate(nextId, reader);
    });
    try {
      const failure = await handlers
        .activate(subscription)
        [Symbol.asyncIterator]()
        .next()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(ConnectError);
      expect((failure as ConnectError).code).toBe(Code.NotFound);
      expect((failure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
        type: "spine.client.SubscriptionValidationError",
        code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
      });
      expect((await registry.get(id))?.subscription.topic?.id?.value).toBe("successor-topic");
    } finally {
      await context.close();
    }
  });

  it("filters native Entity updates after Topic matching without changing stored state", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    const seen: ReadSideContext[] = [];
    class PublicState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, facts: ReadSideContext): ProjectOverview {
        seen.push(facts);
        state.name = "Visible";
        return state;
      }
    }
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("FilteredNativeStates")
        .add(repository)
        .addReadSideFilter(new PublicState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const next = nextBusinessUpdate(iterator, subscription);
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("filtered-1", "Raw"));
    const delivered = await next;
    const visible = delivered.value as SubscriptionUpdate | undefined;
    if (visible?.update.case !== "entityUpdates") throw new Error("Expected Entity delivery.");
    const state = visible.update.value.update[0]?.kind;
    if (state?.case !== "state") throw new Error("Expected Entity state.");
    expect(AnyPacker.unpack(state.value, ProjectOverviewSchema).name).toBe("Visible");
    expect(seen[0]?.operation.kind).toBe("subscription");
    await iterator.return?.();
    await context.close();
  });

  it("passes admitted reader, actor, Topic, and producing context to subscription policy", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    const seen: ReadSideContext[] = [];
    class ReaderState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, facts: ReadSideContext): ProjectOverview {
        seen.push(facts);
        return state;
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("TrustedFilterFacts")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new ReaderState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: () => ({
            reader: {
              principal: { id: "reader/alice" },
              authorityFacts: { roles: ["reader"] },
            },
          }),
        },
      },
    });
    const peer = {
      requestHeader: new Headers({ authorization: "local reader" }),
    } as HandlerContext;
    const subscription = await handlers.subscribe(createTopic(), peer);
    const iterator = handlers.activate(subscription, peer)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(
      context,
      ProjectOverviewSchema,
      createState("reader-1", "Visible"),
    );
    await withTimeout(next, "admitted reader update");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.principal?.id).toBe("reader/alice");
    expect(seen[0]?.authorityFacts).toEqual({ roles: ["reader"] });
    expect(seen[0]?.producingContext).toBe(context);
    expect(seen[0]?.actorContext).toEqual(subscription.topic?.context);
    expect(seen[0]?.operation).toMatchObject({
      kind: "subscription",
      subscription,
      topic: subscription.topic,
    });
    await iterator.return?.();
    await context.close();
  });

  it("stops a native activation and removes its backend binding after reader invalidation", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("InvalidatedNativeReader")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const invalidation = new AbortController();
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: () => ({
            reader: { principal: { id: "reader/alice" } },
            invalidated: invalidation.signal,
          }),
        },
      },
    });
    const peer = { requestHeader: new Headers() } as HandlerContext;
    const subscription = await handlers.subscribe(createTopic(), peer);
    const iterator = handlers.activate(subscription, peer)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const pending = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    invalidation.abort();
    await expect(withTimeout(pending, "invalidated reader stream")).resolves.toMatchObject({
      done: true,
    });
    expect(await registry.get(subscription.id ?? create(SubscriptionIdSchema))).toBeUndefined();
    await context.close();
  });

  it("removes a native Subscribe committed just before reader invalidation", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const original = registry.create.bind(registry);
    const invalidation = new AbortController();
    let createdId: string | undefined;
    registry.create = async (subscription, reader) => {
      const outcome = await original(subscription, reader);
      createdId = subscription.id?.value;
      invalidation.abort();
      return outcome;
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("InvalidatedNativeSubscribe")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: () => ({
            reader: { principal: { id: "reader/alice" } },
            invalidated: invalidation.signal,
          }),
        },
      },
    });
    const peer = { requestHeader: new Headers() } as HandlerContext;
    await expect(handlers.subscribe(createTopic(), peer)).rejects.toMatchObject({
      code: Code.Canceled,
    });
    if (createdId === undefined) throw new Error("Expected created native subscription ID.");
    expect(await registry.get(create(SubscriptionIdSchema, { value: createdId }))).toBeUndefined();
    await context.close();
  });

  it("reports cleanup failure after a committed native Subscribe is invalidated", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const createRecord = registry.create.bind(registry);
    const invalidation = new AbortController();
    let createdId: string | undefined;
    registry.create = async (subscription, reader) => {
      const outcome = await createRecord(subscription, reader);
      createdId = subscription.id?.value;
      invalidation.abort();
      return outcome;
    };
    const failure = new Error("registry cleanup failed");
    registry.delete = () => Promise.reject(failure);
    const context = await buildTestContext(
      BoundedContext.singleTenant("InvalidatedNativeCleanup")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: () => ({
            reader: { principal: { id: "reader/alice" } },
            invalidated: invalidation.signal,
          }),
        },
      },
    });
    const peer = { requestHeader: new Headers() } as HandlerContext;
    await expect(handlers.subscribe(createTopic(), peer)).rejects.toMatchObject({
      errors: [expect.objectContaining({ code: Code.Canceled }), failure],
    });
    if (createdId === undefined) throw new Error("Expected created native subscription ID.");
    expect(await registry.get(create(SubscriptionIdSchema, { value: createdId }))).toBeDefined();
    await context.close();
  });

  it("checks native Subscribe completion before returning a committed definition", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const createRecord = registry.create.bind(registry);
    const invalidation = new AbortController();
    let operation: AbortSignal | undefined;
    let liveAtInvalidation: boolean | undefined;
    let createdId: string | undefined;
    registry.create = async (subscription, reader) => {
      const outcome = await createRecord(subscription, reader);
      createdId = subscription.id?.value;
      queueMicrotask(() => {
        queueMicrotask(() => {
          liveAtInvalidation = operation?.aborted === false;
          invalidation.abort();
        });
      });
      return outcome;
    };
    const context = await buildTestContext(
      BoundedContext.singleTenant("NativeSubscribeCompletion")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: ({ signal }) => {
            operation = signal;
            return {
              reader: { principal: { id: "reader/alice" } },
              invalidated: invalidation.signal,
            };
          },
        },
      },
    });
    const peer = { requestHeader: new Headers() } as HandlerContext;
    const outcome = await Promise.resolve(handlers.subscribe(createTopic(), peer)).then(
      (value) => ({ kind: "created" as const, value }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    expect(liveAtInvalidation).toBe(true);
    if (createdId === undefined) throw new Error("Expected committed native subscription ID.");
    if (liveAtInvalidation) {
      expect(outcome).toMatchObject({ kind: "failed", error: { code: Code.Canceled } });
      expect(
        await registry.get(create(SubscriptionIdSchema, { value: createdId })),
      ).toBeUndefined();
    } else {
      expect(outcome.kind).toBe("created");
    }
    await context.close();
  });

  it("releases a native activation after ACK when its handler iterator returns", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("NativeIteratorReturn")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    let activation: AbortSignal | undefined;
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: ({ method, signal }) => {
            if (method === "Activate") activation = signal;
            return { reader: { principal: { id: "reader/alice" } } };
          },
        },
      },
    });
    const peer = new AbortController();
    const native = { requestHeader: new Headers(), signal: peer.signal } as HandlerContext;
    const subscription = await handlers.subscribe(createTopic(), native);
    const iterator = handlers.activate(subscription, native)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    await iterator.return?.();
    expect(activation?.aborted).toBe(true);
    expect(peer.signal.aborted).toBe(false);
    expect(await registry.get(subscription.id ?? create(SubscriptionIdSchema))).toBeUndefined();
    await context.close();
  });

  it("ends a successful unary native lifetime while its peer stays connected", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("NativeUnaryLifetime").add(
        new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }),
      ),
    );
    let operation: AbortSignal | undefined;
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: ({ signal }) => {
            operation = signal;
            return { reader: { principal: { id: "reader/alice" } } };
          },
        },
      },
    });
    const peer = new AbortController();
    const native = { requestHeader: new Headers(), signal: peer.signal } as HandlerContext;
    const subscription = await handlers.subscribe(createTopic(), native);
    expect(subscription.id?.value).toBeTruthy();
    expect(operation?.aborted).toBe(true);
    expect(peer.signal.aborted).toBe(false);
    await context.close();
  });

  it("lets a peer reader progress while another reader's policy waits", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    class ReaderPolicy extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(
        state: ProjectOverview,
        facts: ReadSideContext,
      ): ProjectOverview | Promise<ProjectOverview> {
        if (facts.principal?.id !== "reader/alice") return state;
        enter();
        return new Promise(() => undefined);
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("IndependentPolicyReaders")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new ReaderPolicy())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context, {
      readerAdmission: {
        direct: {
          authenticate: ({ headers }) => ({
            reader: {
              principal: { id: headers instanceof Headers ? (headers.get("x-reader") ?? "") : "" },
            },
          }),
        },
      },
    });
    const alice = { requestHeader: new Headers({ "x-reader": "reader/alice" }) } as HandlerContext;
    const bob = { requestHeader: new Headers({ "x-reader": "reader/bob" }) } as HandlerContext;
    const aliceSubscription = await handlers.subscribe(createTopic(), alice);
    const bobSubscription = await handlers.subscribe(createTopic(), bob);
    const aliceIterator = handlers.activate(aliceSubscription, alice)[Symbol.asyncIterator]();
    const bobIterator = handlers.activate(bobSubscription, bob)[Symbol.asyncIterator]();
    await Promise.all([
      expectActivationAcknowledgement(aliceIterator, aliceSubscription),
      expectActivationAcknowledgement(bobIterator, bobSubscription),
    ]);
    const aliceNext = aliceIterator.next();
    const bobNext = bobIterator.next();
    await Promise.all([
      awaitSubscriptionAttachment(context, aliceSubscription),
      awaitSubscriptionAttachment(context, bobSubscription),
    ]);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("peer-1", "First"));
    await withTimeout(entered, "blocked reader policy");
    expect(
      unpackEntityState(
        (await withTimeout(bobNext, "peer reader update")).value as SubscriptionUpdate | undefined,
      ),
    ).toEqual(createState("peer-1", "First"));
    await handlers.cancel(aliceSubscription, alice);
    await expect(withTimeout(aliceNext, "cancelled reader update")).resolves.toMatchObject({
      done: true,
    });
    const bobLater = bobIterator.next();
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("peer-2", "Second"));
    expect(
      unpackEntityState(
        (await withTimeout(bobLater, "later peer update")).value as SubscriptionUpdate | undefined,
      ),
    ).toEqual(createState("peer-2", "Second"));
    await bobIterator.return?.();
    await context.close();
  });

  it("applies BC then Server policy once to a native Entity subscription", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    const order: string[] = [];
    class VisibleState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor(private readonly stage: string) {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, facts: ReadSideContext): ProjectOverview {
        expect(facts.operation.kind).toBe("subscription");
        order.push(this.stage);
        state.name += ` ${this.stage}`;
        return state;
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("NativeFilterOrder")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new VisibleState("BC"))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const running = await new Server({
      readSideFilters: [new VisibleState("Server")],
    })
      .setApplication(applicationFor(context))
      .start();
    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: running.baseUrl }),
      );
      const subscription = await client.subscribe(createTopic());
      const iterator = client.activate(subscription)[Symbol.asyncIterator]();
      await expectActivationAcknowledgement(iterator, subscription);
      const next = iterator.next();
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("ordered-1", "Raw"));
      const delivered = await next;
      const visible = delivered.value as SubscriptionUpdate | undefined;
      if (visible?.update.case !== "entityUpdates") throw new Error("Expected Entity update.");
      const state = visible.update.value.update[0]?.kind;
      if (state?.case !== "state") throw new Error("Expected visible state.");
      expect(AnyPacker.unpack(state.value, ProjectOverviewSchema).name).toBe("Raw BC Server");
      expect(order).toEqual(["BC", "Server"]);
      await iterator.return?.();
    } finally {
      await running.close();
    }
  });

  it("reports the original Entity ID when policy removes the first matched state", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    class RemoveState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(): null {
        return null;
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("RemovedNativeState")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new RemoveState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(
      context,
      ProjectOverviewSchema,
      createState("removed-1", "Private"),
    );
    const delivered = await withTimeout(next, "removed Entity update");
    const visible = delivered.value as SubscriptionUpdate | undefined;
    expect(entityUpdateKind(visible)?.case).toBe("noLongerMatching");
    expect(
      AnyPacker.unpack(entityUpdateId(visible) ?? packMissing(), StringValueSchema).value,
    ).toBe("removed-1");
    await iterator.return?.();
    await context.close();
  });

  it("filters Event payloads while retaining their original envelope and suppressing removed events", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    class VisibleEvent extends ReadSideFilter<typeof ProjectSubmissionCreatedSchema> {
      constructor() {
        super(ProjectSubmissionCreatedSchema);
      }
      filter(event: ProjectSubmissionCreated): ProjectSubmissionCreated | null {
        if (event.name === "Hidden") return null;
        event.name = "Visible";
        return event;
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("FilteredNativeEvents")
        .addEventDispatcher(createDomainEventDispatcher(ProjectSubmissionCreatedSchema))
        .addReadSideFilter(new VisibleEvent()),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(
      createEventTopic(undefined, ProjectSubmissionCreatedSchema),
    );
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    const domainEvent = (id: string, name: string) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        context: createEventContext("project-1"),
        message: AnyPacker.pack(
          ProjectSubmissionCreatedSchema,
          create(ProjectSubmissionCreatedSchema, { id: "project-1", name }),
        ),
      });
    await context.eventBus().post(domainEvent("hidden", "Hidden"));
    await context.eventBus().post(domainEvent("visible", "Raw"));
    const delivered = await withTimeout(next, "visible Event update");
    const visible = delivered.value as SubscriptionUpdate | undefined;
    if (visible?.update.case !== "eventUpdates") throw new Error("Expected Event update.");
    const [event] = visible.update.value.event;
    expect(event?.id?.value).toBe("visible");
    expect(event?.context).toEqual(domainEvent("visible", "Raw").context);
    expect(
      AnyPacker.unpack(event?.message ?? packMissing(), ProjectSubmissionCreatedSchema).name,
    ).toBe("Visible");
    await iterator.return?.();
    await context.close();
  });

  it("retires a filtered subscription after policy failure without exposing private error details", async () => {
    class BrokenState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(): ProjectOverview {
        throw new Error("private filter detail");
      }
    }
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("FilteredFault")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BrokenState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("fault-1", "Raw"));
    await expect(next).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectError &&
        error.code === Code.Internal &&
        !error.message.includes("private filter detail"),
    );
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    expect(await registry.get(subscription.id)).toBeUndefined();
    await expect(handlers.subscribe(createTopic())).resolves.toBeDefined();
    await context.close();
  });

  it("does not yield a settled update when transport cancels before generator continuation", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    const transport = new AbortController();
    class CancelAfterSettle extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, facts: ReadSideContext): ProjectOverview {
        const signal = facts.signal;
        if (signal === undefined) throw new Error("Expected active policy signal.");
        const remove = signal.removeEventListener.bind(signal) as (
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: EventListenerOptions | boolean,
        ) => void;
        Object.defineProperty(signal, "removeEventListener", {
          configurable: true,
          value: (
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            options?: EventListenerOptions | boolean,
          ) => {
            remove(type, listener, options);
            transport.abort();
          },
        });
        return state;
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("CancelSettledUpdate")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new CancelAfterSettle())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers
      .activate(subscription, {
        requestHeader: new Headers(),
        signal: transport.signal,
      } as HandlerContext)
      [Symbol.asyncIterator]();
    try {
      await expectActivationAcknowledgement(iterator, subscription);
      const next = iterator.next();
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("cancel-after-settle", "Raw"),
      );
      await expect(next).resolves.toMatchObject({ done: true });
      expect(transport.signal.aborted).toBe(true);
    } finally {
      await iterator.return?.();
      await context.close();
    }
  });

  it("cancels a blocked filter, discards its late failure, and removes the retained record", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let fail!: (reason: Error) => void;
    const pending = new Promise<ProjectOverview>((_, reject) => {
      fail = reject;
    });
    class BlockedState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(): Promise<ProjectOverview> {
        enter();
        return pending;
      }
    }
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("CancelledPolicy")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BlockedState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("blocked-1", "Raw"));
    await withTimeout(entered, "policy entry");
    await handlers.cancel(subscription);
    await expect(withTimeout(next, "cancelled filtered stream")).resolves.toMatchObject({
      done: true,
    });
    fail(new Error("late private failure"));
    await Promise.resolve();
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    expect(await registry.get(subscription.id)).toBeUndefined();
    await context.close();
  });

  it("keeps native queue admission bounded while an asynchronous filter is blocked", async () => {
    const setup = { subscriptionQueueCapacity: 1 };
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const pending = Promise.withResolvers<ProjectOverview | null>();
    let filterSignal: AbortSignal | undefined;
    class BlockedState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(_state: ProjectOverview, facts: ReadSideContext): Promise<ProjectOverview | null> {
        filterSignal = facts.signal;
        enter();
        return pending.promise;
      }
    }
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("BoundedFilteredQueue")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BlockedState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      undefined,
      setup,
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("queue-1", "First"));
    await withTimeout(entered, "blocked queue policy");
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("queue-2", "Second"));
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("queue-3", "Third"));
    await expect(withTimeout(next, "overflowed filtered stream")).resolves.toMatchObject({
      done: true,
    });
    pending.resolve(null);
    await Promise.resolve();
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(filterSignal?.aborted).toBe(true);
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    expect(await registry.get(subscription.id)).toBeUndefined();
    await context.close();
  });

  it("stops a blocked policy when its producing subscription runtime closes", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let policySignal: AbortSignal | undefined;
    class BlockedState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(_state: ProjectOverview, facts: ReadSideContext): Promise<ProjectOverview> {
        policySignal = facts.signal;
        enter();
        return new Promise(() => undefined);
      }
    }
    const context = await buildTestContext(
      BoundedContext.singleTenant("RuntimeClosePolicy")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BlockedState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("closing-1", "Raw"));
    await withTimeout(entered, "policy before context close");
    await context.close();
    await expect(withTimeout(next, "runtime-closed delivery")).resolves.toMatchObject({
      done: true,
    });
    expect(policySignal?.aborted).toBe(true);
  });

  it("retires blocked delivery when a retained ID is replaced without deleting its successor", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    class BlockedState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(): Promise<ProjectOverview> {
        enter();
        return new Promise(() => undefined);
      }
    }
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("ReplacedPolicy")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BlockedState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const original = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(original)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, original);
    const oldNext = iterator.next();
    await awaitSubscriptionAttachment(context, original);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("replaced-1", "Raw"));
    await withTimeout(entered, "old policy before replacement");
    if (original.id === undefined) throw new Error("Expected subscription ID.");
    const replacement = clone(SubscriptionSchema, original);
    if (replacement.topic?.id === undefined) throw new Error("Expected Topic ID.");
    replacement.topic.id.value = "replacement-topic";
    await registry.delete(original.id);
    await registry.create(replacement, { kind: "anonymous" });
    await registry.activate(original.id, { kind: "anonymous" });
    const reconciled = await boundedContextAccess.consumeSubscription(
      context,
      original.id.value,
      () => undefined,
    );
    reconciled.unsubscribe();
    await expect(withTimeout(oldNext, "replaced filtered stream")).resolves.toMatchObject({
      done: true,
    });
    expect(await registry.get(original.id)).toMatchObject({ subscription: replacement });
    const newIterator = handlers.activate(replacement)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(newIterator, replacement);
    await newIterator.return?.();
    await context.close();
  });

  it("retires an active delivery when registry reconciliation makes its entry pending", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    class BlockedState extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(): Promise<ProjectOverview> {
        enter();
        return new Promise(() => undefined);
      }
    }
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("PendingPolicy")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addReadSideFilter(new BlockedState())
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expectActivationAcknowledgement(iterator, subscription);
    const next = iterator.next();
    await awaitSubscriptionAttachment(context, subscription);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("pending-1", "Raw"));
    await withTimeout(entered, "policy before pending reconciliation");
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    await registry.delete(subscription.id);
    await registry.create(subscription, { kind: "anonymous" });
    const reconciled = await boundedContextAccess.consumeSubscription(
      context,
      subscription.id.value,
      () => undefined,
    );
    reconciled.unsubscribe();
    await expect(withTimeout(next, "pending filtered stream")).resolves.toMatchObject({
      done: true,
    });
    expect(await registry.get(subscription.id)).toMatchObject({ phase: "pending" });
    await context.close();
  });

  it("stores the canonical subscription lifecycle in the context Stand registry", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("RegistrySubscriptions")
        .withSubscriptionRegistry(registry)
        .add(repository),
    );
    const handlers = registeredSubscriptionHandlers(context);

    const subscription = await handlers.subscribe(createTopic());
    const created = await registry.snapshot();

    expect(created).toHaveLength(1);
    expect(created[0]?.subscription).toEqual(subscription);
    expect(created[0]?.phase).toBe("pending");

    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await delay(25);

    const id = subscription.id;
    if (id === undefined) throw new Error("Subscription ID is required.");
    expect((await registry.get(id))?.phase).toBe("active");
    await handlers.cancel(subscription);
    await pending;
    expect(await registry.get(id)).toBeUndefined();
    await context.close();
  });

  it("activates a registry definition from another service instance", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const setup = { storageFactory: storageFactory };
    const firstContext = await buildTestContext(
      BoundedContext.singleTenant("SharedSubscriptions")
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      undefined,
      setup,
    );
    const first = registeredSubscriptionHandlers(firstContext);
    const second = registeredSubscriptionHandlers(firstContext);

    try {
      const subscription = await first.subscribe(createTopic());
      const iterator = second.activate(subscription)[Symbol.asyncIterator]();
      const pending = iterator.next();
      await delay(25);
      await postEntityStateChanged(
        firstContext,
        ProjectOverviewSchema,
        createState("task-shared", "Shared"),
      );

      const delivery = await withTimeout(pending, "cross-service subscription update");
      expect(delivery.done).toBe(false);
      await second.cancel(subscription);
      await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    } finally {
      await firstContext.close();
    }
  });

  it("delivers event_updates for activated event subscriptions", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Events").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);

    const subscription = await handlers.subscribe(createEventTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const nextUpdate = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "event subscription update",
    );

    await delay(25);
    const source = createAggregateEvent("event-created", "aggregate-1", "Created");
    await context.eventBus().post(source);

    const delivered = await nextUpdate;
    const update = delivered.value as SubscriptionUpdate | undefined;

    expect(delivered.done).toBe(false);
    expect(subscription.topic?.target[0]?.type).toBe(TaskCreatedSchema.typeName);
    expect(update?.response?.status?.status.case).toBe("ok");
    expect(update?.subscription?.id).toEqual(subscription.id);
    if (update?.update.case !== "eventUpdates") {
      throw new Error("Expected event subscription update.");
    }
    const event = update.update.value.event[0];
    if (event?.message === undefined) {
      throw new Error("Expected delivered event envelope.");
    }
    expect(event).toEqual(source);
    expect(event).not.toBe(source);
    expect(event.id?.value).toBe("event-created");
    expect(AnyPacker.tryUnpack(event.message, TaskCreatedSchema)).toEqual(
      create(TaskCreatedSchema, {
        id: create(GeneratedTaskIdSchema, { value: "aggregate-1" }),
        title: "Created",
        taskListId: create(TodoTaskListIdSchema, { value: "aggregate-1" }),
      }),
    );
    await iterator.return?.();
  });

  it("admits a registry-declared Event without a producer or consumer and rejects Commands", async () => {
    const context = await buildTestContext(BoundedContext.singleTenant("RegistryOnlyEvents"));
    expect(context.eventBus().acceptedEventTypes()).not.toContain(TaskCreatedSchema.typeName);
    const handlers = registeredSubscriptionHandlers(context);

    const topic = createEventTopic();
    required(topic.target[0]).criterion = {
      case: "filters",
      value: create(TargetFiltersSchema, {
        filter: [
          create(CompositeFilterSchema, {
            operator: CompositeFilter_CompositeOperator.ALL,
            filter: [
              create(FilterSchema, {
                fieldPath: { fieldName: ["title"] },
                operator: Filter_Operator.EQUAL,
                value: AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "Matched" }),
                ),
              }),
            ],
          }),
        ],
      }),
    };
    const subscription = await handlers.subscribe(topic);
    expect(subscription.topic?.target[0]?.type).toBe(TaskCreatedSchema.typeName);
    expect(() => handlers.subscribe(createEventTopic(undefined, CreateTaskSchema))).toThrow(
      "Unsupported subscription target.",
    );
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await context.eventBus().post(createAggregateEvent("registry-only", "task-1", "Matched"));
    const update = (await withTimeout(next, "registry Event emission")).value as
      SubscriptionUpdate | undefined;
    expect(update?.targetIndex).toBe(0);
    expect(
      update?.update.case === "eventUpdates" ? update.update.value.event[0]?.id?.value : undefined,
    ).toBe("registry-only");
    const afterExternal = iterator.next();
    const external = createAggregateEvent("external-copy", "task-1", "Matched");
    if (external.context === undefined) throw new Error("Expected Event context.");
    external.context.external = true;
    await context.eventBus().post(external);
    await context.eventBus().post(createAggregateEvent("after-external", "task-1", "Matched"));
    const local = (await withTimeout(afterExternal, "local Event after external copy")).value as
      SubscriptionUpdate | undefined;
    expect(
      local?.update.case === "eventUpdates" ? local.update.value.event[0]?.id?.value : undefined,
    ).toBe("after-external");
    expect(context.eventBus().acceptedEventTypes()).not.toContain(TaskCreatedSchema.typeName);
    await iterator.return?.();
  });

  it("keeps a closed event subscription detached when best-effort cleanup rejects", async () => {
    const setup = { subscriptionQueueCapacity: 1 };
    const context = await buildTestContext(
      BoundedContext.singleTenant("EventCleanup")
        .withSubscriptionRegistry(new RejectingDeleteRegistry())
        .addEventDispatcher(createDomainEventDispatcher(TaskCreatedSchema)),
      undefined,
      undefined,
      setup,
    );
    const services = new SpineServices({ application: applicationFor(context) });
    let handlers:
      | {
          subscribe(topic: Topic): Promise<Subscription>;
          activate(subscription: Subscription): AsyncIterable<SubscriptionUpdate>;
        }
      | undefined;
    services.register({
      service(schema: unknown, implementation: unknown) {
        if (schema === SubscriptionService) handlers = implementation as typeof handlers;
        return this;
      },
    } as never);
    if (handlers === undefined) throw new Error("SubscriptionService was not registered.");
    const subscription = await handlers.subscribe(createEventTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const first = iterator.next();
    await delay(25);
    await context.eventBus().post(createAggregateEvent("event-1", "aggregate-1", "First"));
    await first;
    await context.eventBus().post(createAggregateEvent("event-2", "aggregate-1", "Second"));
    await context.eventBus().post(createAggregateEvent("event-3", "aggregate-1", "Third"));
    await delay(25);

    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    await context.close();
  });

  it("redacts rejection details only from client event subscription updates", async () => {
    const internallyDispatched: ReturnType<typeof createRejectionEvent>[] = [];
    const context = await buildTestContext(
      BoundedContext.multiTenant("RejectionEvents").addEventDispatcher({
        messageSchemas: () => [TaskAlreadyDoneSchema],
        dispatch: (event) => {
          internallyDispatched.push(event);
          return Promise.resolve();
        },
      }),
    );
    await admitTenants(context, "tenant-rejected");
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(
      createEventTopic("tenant-rejected", TaskAlreadyDoneSchema),
    );
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const nextUpdate = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "rejection event subscription update",
    );
    const command = createAggregateCommand("command-rejected", "task-rejected");
    const source = createRejectionEvent(command, "rejection stack");

    await delay(25);
    await context.eventBus().post(source);

    const delivered = await nextUpdate;
    const update = delivered.value as SubscriptionUpdate | undefined;
    if (update?.update.case !== "eventUpdates") {
      throw new Error("Expected rejection event subscription update.");
    }
    const event = update.update.value.event[0];
    if (event === undefined) {
      throw new Error("Expected delivered rejection event envelope.");
    }
    const expected = clone(EventSchema, source);
    if (expected.context?.rejection === undefined) {
      throw new Error("Expected rejection event context.");
    }
    expected.context.rejection.command = undefined;
    // Model the legacy wire field only to verify client-side security redaction.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    expected.context.rejection.commandMessage = undefined;
    expected.context.rejection.stacktrace = "";

    expect(event).toEqual(expected);
    expect(event.context?.rejection?.command).toBeUndefined();
    // Verify that the legacy wire payload is absent from the client clone.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    expect(event.context?.rejection?.commandMessage).toBeUndefined();
    expect(event.context?.rejection?.stacktrace).toBe("");
    expect(source.context?.rejection?.command).toEqual(command);
    // Verify that security redaction did not mutate the role-correct legacy command payload.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    expect(source.context?.rejection?.commandMessage).toEqual(command.message);
    expect(source.context?.rejection?.stacktrace).toBe("rejection stack");
    expect(internallyDispatched).toEqual([source]);
    expect(internallyDispatched[0]?.context?.rejection).toEqual(source.context?.rejection);
    await iterator.return?.();
  });

  it("keeps multitenant event subscriptions isolated by tenant", async () => {
    const context = await buildTestContext(
      BoundedContext.multiTenant("TenantEvents").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    await admitTenants(context, "tenant-a", "tenant-b");
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createEventTopic("tenant-a"));
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const nextUpdate = nextBusinessUpdate(iterator, subscription);
    const attachment = await awaitSubscriptionAttachment(context, subscription);
    let settled = false;
    void nextUpdate.then(() => {
      settled = true;
    });

    await context
      .eventBus()
      .post(createAggregateEvent("event-tenant-b", "aggregate-1", "Tenant B", "tenant-b"));
    await Promise.resolve();
    expect(settled).toBe(false);

    await context
      .eventBus()
      .post(createAggregateEvent("event-tenant-a", "aggregate-1", "Tenant A", "tenant-a"));
    const delivered = await withTimeout(nextUpdate, "tenant event subscription update");
    const update = delivered.value as SubscriptionUpdate | undefined;

    expect(delivered.done).toBe(false);
    if (update?.update.case !== "eventUpdates") {
      throw new Error("Expected tenant event subscription update.");
    }
    expect(update.update.value.event.map((event) => event.id?.value)).toEqual(["event-tenant-a"]);
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("matches multitenant event subscriptions against past-message actor tenants", async () => {
    const context = await buildTestContext(
      BoundedContext.multiTenant("PastMessageTenantEvents").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    await admitTenants(context, "tenant-past", "tenant-other");
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createEventTopic("tenant-past"));
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const nextUpdate = nextBusinessUpdate(iterator, subscription);
    const attachment = await awaitSubscriptionAttachment(context, subscription);
    let settled = false;
    void nextUpdate.then(() => {
      settled = true;
    });

    await context
      .eventBus()
      .post(createPastMessageAggregateEvent("event-past-other", "tenant-other"));
    await Promise.resolve();
    expect(settled).toBe(false);
    await context
      .eventBus()
      .post(createPastMessageAggregateEvent("event-past-match", "tenant-past"));

    const delivered = await withTimeout(nextUpdate, "past-message tenant subscription update");
    const update = delivered.value as SubscriptionUpdate | undefined;

    expect(delivered.done).toBe(false);
    expect(update?.update.case).toBe("eventUpdates");
    expect(
      update?.update.case === "eventUpdates"
        ? update.update.value.event.map((event) => event.id?.value)
        : [],
    ).toEqual(["event-past-match"]);
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("isolates concurrent same-type event streams by full Command origin and tenant", async () => {
    const context = await buildTestContext(
      BoundedContext.multiTenant("CommandOriginEvents").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    await admitTenants(context, "tenant-a", "tenant-b");
    const handlers = registeredSubscriptionHandlers(context);
    const alice = createCommandOrigin("command-alice", "alice", "tenant-a");
    const bob = createCommandOrigin("command-bob", "bob", "tenant-a");
    const first = await handlers.subscribe(
      createOriginEventTopic("origin-alice", alice, "tenant-a"),
    );
    const second = await handlers.subscribe(createOriginEventTopic("origin-bob", bob, "tenant-a"));
    const firstIterator = handlers.activate(first)[Symbol.asyncIterator]();
    const secondIterator = handlers.activate(second)[Symbol.asyncIterator]();
    const firstUpdate = nextBusinessUpdate(firstIterator, first);
    const secondUpdate = nextBusinessUpdate(secondIterator, second);
    await awaitSubscriptionAttachment(context, first);
    await awaitSubscriptionAttachment(context, second);
    await context
      .eventBus()
      .post(
        createOriginAggregateEvent(
          "wrong-actor",
          createCommandOrigin("command-alice", "mallory", "tenant-a"),
        ),
      );
    await context
      .eventBus()
      .post(
        createOriginAggregateEvent(
          "wrong-tenant",
          createCommandOrigin("command-alice", "alice", "tenant-b"),
        ),
      );
    await context.eventBus().post(createOriginAggregateEvent("alice-event", alice));
    await context.eventBus().post(createOriginAggregateEvent("bob-event", bob));
    expect(eventIdsFromUpdate(await withTimeout(firstUpdate, "Alice origin update"))).toEqual([
      "alice-event",
    ]);
    expect(eventIdsFromUpdate(await withTimeout(secondUpdate, "Bob origin update"))).toEqual([
      "bob-event",
    ]);
    await firstIterator.return?.();
    await secondIterator.return?.();
    await context.close();
  });

  it("keeps duplicate activation and cancellation behavior for event subscriptions", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("EventLifecycle").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createEventTopic());
    const primaryIterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const firstUpdate = nextBusinessUpdate(primaryIterator, subscription);

    await delay(25);
    const duplicateIterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const duplicateDone = await withTimeout(
      duplicateIterator.next(),
      "duplicate event activation close",
    );

    await context.eventBus().post(createAggregateEvent("event-primary", "aggregate-1", "Primary"));
    const delivered = await withTimeout(firstUpdate, "primary event activation update");
    const afterCancel = primaryIterator.next();
    await handlers.cancel(subscription);

    await context
      .eventBus()
      .post(createAggregateEvent("event-after-cancel", "aggregate-1", "Late"));
    const closed = await withTimeout(afterCancel, "canceled event subscription close");

    expect(duplicateDone.done).toBe(true);
    expect(delivered.done).toBe(false);
    expect(closed.done).toBe(true);
  });

  it("rejects unsupported event subscription filters through the service boundary", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("FilteredEvents").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = create(TopicSchema, {});

    topic.id = create(TopicIdSchema, { value: "t-filtered-event" });
    topic.context = createActorContext();
    topic.target = [
      create(TargetSchema, {
        type: TaskCreatedSchema.typeName,
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, { idFilter: { id: [packStringId("task-1")] } }),
        },
      }),
    ];

    let thrown: unknown;
    try {
      await handlers.subscribe(topic);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConnectError);
    expect((thrown as ConnectError).code).toBe(Code.InvalidArgument);
    expect((thrown as ConnectError).rawMessage).toBe(
      "SubscriptionService.Subscribe Event id_filter must pack spine.core.EventId.",
    );
  });

  it("delivers an Event only when its ID and payload match the target", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("FilteredEventPayload").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createEventTopic();
    required(topic.target[0]).criterion = {
      case: "filters",
      value: create(TargetFiltersSchema, {
        idFilter: {
          id: [AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "match-id" }))],
        },
        filter: [
          create(CompositeFilterSchema, {
            operator: CompositeFilter_CompositeOperator.ALL,
            filter: [
              create(FilterSchema, {
                fieldPath: { fieldName: ["title"] },
                operator: Filter_Operator.EQUAL,
                value: AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "Matched" }),
                ),
              }),
            ],
          }),
        ],
      }),
    };
    const subscription = await handlers.subscribe(topic);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await context.eventBus().post(createAggregateEvent("wrong-id", "task-1", "Matched"));
    await context.eventBus().post(createAggregateEvent("match-id", "task-1", "Matched"));

    const update = (await withTimeout(next, "filtered Event payload")).value as
      SubscriptionUpdate | undefined;
    expect(update?.targetIndex).toBe(0);
    expect(
      update?.update.case === "eventUpdates"
        ? update.update.value.event.map((event) => event.id?.value)
        : [],
    ).toEqual(["match-id"]);
    await iterator.return?.();
  });

  it("ignores event topic masks and rejects false include-all values", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("MalformedEventTopics").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const masked = createEventTopic();
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    masked.fieldMask = create(FieldMaskSchema, { paths: ["does_not_exist"] });
    const disabled = createEventTopic();
    if (disabled.target[0]?.criterion.case !== "includeAll") {
      throw new Error("Expected an include-all event topic.");
    }
    disabled.target[0].criterion.value = false;

    expect(() => handlers.subscribe(masked)).not.toThrow();
    expect(() => handlers.subscribe(disabled)).toThrow(
      "SubscriptionService.Subscribe requires filters or include_all = true.",
    );
  });

  it("delivers complete events after activating a topic with an unknown mask path", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("UnknownEventMaskDelivery").addEventDispatcher(
        createDomainEventDispatcher(TaskCreatedSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createEventTopic();
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    topic.fieldMask = create(FieldMaskSchema, { paths: ["does_not_exist"] });
    const subscription = await handlers.subscribe(topic);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const next = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "unknown-mask event subscription update",
    );
    const attachment = await awaitSubscriptionAttachment(context, subscription);
    const source = createAggregateEvent("event-unknown-mask", "aggregate-1", "Full Event");

    await context.eventBus().post(source);

    const delivered = await next;
    const update = delivered.value as SubscriptionUpdate | undefined;
    expect(delivered.done).toBe(false);
    if (update?.update.case !== "eventUpdates") {
      throw new Error("Expected event subscription update.");
    }
    expect(update.update.value.event).toEqual([source]);
    expect(update.update.value.event[0]).not.toBe(source);
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("rejects internal event targets before listener attachment", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("InternalEvents").addEventDispatcher(
        createDomainEventDispatcher(Command_SystemPropertiesSchema),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createEventTopic();
    topic.target = [createEventSubscriptionTarget(Command_SystemPropertiesSchema)];

    let thrown: unknown;
    try {
      void handlers.subscribe(topic);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConnectError);
    expect((thrown as ConnectError).code).toBe(Code.InvalidArgument);
    expect((thrown as ConnectError).rawMessage).toBe("Unsupported subscription target.");
  });

  it("delivers subscription updates from real projection event handling", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks").add(createProjectionRepositoryWithHandlers()),
    );
    const handlers = registeredSubscriptionHandlers(context);

    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const nextUpdate = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "projection subscription update",
    );

    await delay(25);
    await context.eventBus().post(createProjectionEvent("event-projected", "task-projected"));

    const delivered = await nextUpdate;
    const update = delivered.value as SubscriptionUpdate | undefined;

    expect(delivered.done).toBe(false);
    if (update?.update.case !== "entityUpdates") {
      throw new Error("Expected entity subscription update.");
    }
    const state = update.update.value.update[0]?.kind;
    if (state?.case !== "state") {
      throw new Error("Expected entity state update.");
    }
    expect(AnyPacker.tryUnpack(state.value, ProjectOverviewSchema)).toEqual(
      createState("task-projected", "Task (projected)", 2),
    );
    await iterator.return?.();
  });

  it("matches subscription filters before delivering entity updates", async () => {
    const context = await buildStateSubscriptionContext("FilteredProjectUpdates");
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(
        createFilteredTopic({ id: "task-1", name: "Open" }),
      );
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const first = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-1", "Closed"));
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-2", "Open"));
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-1", "Open"));
      const delivered = await withTimeout(first, "filtered subscription update");
      expect(delivered.done).toBe(false);
      expect(unpackEntityState(delivered.value as SubscriptionUpdate | undefined)).toEqual(
        createState("task-1", "Open"),
      );
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("emits no-longer-matching when a filtered subscription stops matching", async () => {
    const context = await buildStateSubscriptionContext("NoLongerMatchingProjects");
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createFilteredTopic({ name: "Open" }));
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const next = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("task-1", "Closed"),
        createState("task-1", "Open"),
      );
      const delivered = await withTimeout(next, "no-longer-matching subscription update");
      const update = delivered.value as SubscriptionUpdate | undefined;
      expect(delivered.done).toBe(false);
      expect(entityUpdateKind(update)?.case).toBe("noLongerMatching");
      expect(entityUpdateKind(update)?.value).toBe(true);
      expect(
        AnyPacker.tryUnpack(entityUpdateId(update) ?? packMissing(), StringValueSchema)?.value,
      ).toBe("task-1");
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("rejects unsupported subscription filters before activation attaches Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopic({ name: "Open" });
    if (topic.target[0]?.criterion.case !== "filters") {
      throw new Error("Expected filtered topic.");
    }
    const filter = topic.target[0].criterion.value.filter[0]?.filter[0];
    if (filter === undefined) {
      throw new Error("Expected simple subscription filter.");
    }
    filter.operator = Filter_Operator.GREATER_THAN;

    await expect(Promise.resolve().then(() => handlers.subscribe(topic))).rejects.toThrow(
      "SubscriptionService.Subscribe supports only EQUAL field filters.",
    );
    expect(subscribeCalls).toBe(0);
  });

  it("rejects malformed subscription topics before activation attaches Stand delivery", async () => {
    const handlers = registeredSubscriptionHandlers(
      await createFakeContext({ stateTypes: [ProjectOverviewSchema.typeName] }),
    );
    const cases = [
      {
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "" }),
          target: [createSubscriptionTarget()],
          context: createActorContext(),
        }),
        message: "topic validation failed.",
      },
      {
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "t-missing-context" }),
          target: [createSubscriptionTarget()],
        }),
        message: "topic validation failed.",
      },
      {
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "t-missing-criterion" }),
          target: [create(TargetSchema, { type: ProjectOverviewSchema.typeName })],
          context: createActorContext(),
        }),
        message: "topic validation failed.",
      },
      {
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "t-include-none" }),
          target: [
            create(TargetSchema, {
              type: ProjectOverviewSchema.typeName,
              criterion: { case: "includeAll", value: false },
            }),
          ],
          context: createActorContext(),
        }),
        message: "SubscriptionService.Subscribe requires filters or include_all = true.",
      },
    ];

    for (const { topic, message } of cases) {
      expect(() => handlers.subscribe(topic)).toThrow(message);
    }
  });

  it("rejects empty subscription target filters before activation attaches Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "t-empty-filters" }),
      target: [
        create(TargetSchema, {
          type: ProjectOverviewSchema.typeName,
          criterion: {
            case: "filters",
            value: create(TargetFiltersSchema),
          },
        }),
      ],
      context: createActorContext(),
    });

    expect(() => handlers.subscribe(topic)).toThrow(
      "SubscriptionService.Subscribe requires an ID filter or field filter.",
    );
    expect(subscribeCalls).toBe(0);
  });

  it("ignores invalid wire field masks on state topics", async () => {
    const context = await buildStateSubscriptionContext("IgnoredStateMasks");
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const cases = [
        new Array(33).fill("name") as string[],
        ["n".repeat(129)],
        [".name"],
        ["name."],
        ["name..value"],
        ["missing"],
        ["name.value"],
      ];
      for (const fieldMask of cases) {
        const topic = createTopic();
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        topic.fieldMask = create(FieldMaskSchema, { paths: fieldMask });
        await expect(handlers.subscribe(topic)).resolves.toBeDefined();
      }
    } finally {
      await context.close();
    }
  });

  it("delivers complete states after activating a topic with a malformed mask path", async () => {
    const context = await buildTestContext(
      BoundedContext.singleTenant("MalformedStateMaskDelivery").add(
        createProjectionRepositoryWithHandlers(),
      ),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createTopic();
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    topic.fieldMask = create(FieldMaskSchema, { paths: ["name..value"] });
    const subscription = await handlers.subscribe(topic);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const next = withTimeout(
      nextBusinessUpdate(iterator, subscription),
      "malformed-mask state subscription update",
    );
    const attachment = await awaitSubscriptionAttachment(context, subscription);

    await context.eventBus().post(createProjectionEvent("event-malformed-mask", "task-mask"));

    const delivered = await next;
    expect(delivered.done).toBe(false);
    expect(unpackEntityState(delivered.value as SubscriptionUpdate | undefined)).toEqual(
      createState("task-mask", "Task (projected)", 2),
    );
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("rejects invalid subscription field filters before activation attaches Stand delivery", async () => {
    const handlers = registeredSubscriptionHandlers(
      await createFakeContext({ stateTypes: [ProjectOverviewSchema.typeName] }),
    );
    const longName = "n".repeat(129);
    const longPath = Array.from({ length: 17 }, () => "name");
    const cases = [
      {
        filter: create(FilterSchema, {
          fieldPath: { fieldName: [] },
          value: packStringId("Open"),
          operator: Filter_Operator.EQUAL,
        }),
        message: "topic validation failed.",
      },
      {
        filter: create(FilterSchema, {
          fieldPath: { fieldName: ["missing"] },
          value: packStringId("Open"),
          operator: Filter_Operator.EQUAL,
        }),
        message: 'SubscriptionService.Subscribe field filter "missing" is not a state field.',
      },
      {
        filter: create(FilterSchema, {
          fieldPath: { fieldName: [longName] },
          value: packStringId("Open"),
          operator: Filter_Operator.EQUAL,
        }),
        message: `SubscriptionService.Subscribe field filter "${longName}" is not a state field.`,
      },
      {
        filter: create(FilterSchema, {
          fieldPath: { fieldName: longPath },
          value: packStringId("Open"),
          operator: Filter_Operator.EQUAL,
        }),
        message: `SubscriptionService.Subscribe field filter "${longPath.join(".")}" is not a message path.`,
      },
      {
        filter: create(FilterSchema, {
          fieldPath: { fieldName: ["name"] },
          operator: Filter_Operator.EQUAL,
        }),
        message: "topic validation failed.",
      },
    ];

    for (const { filter, message } of cases) {
      const topic = createFilteredTopicWithCriteria({
        filter: [
          create(CompositeFilterSchema, {
            filter: [filter],
            operator: CompositeFilter_CompositeOperator.ALL,
          }),
        ],
      });

      expect(() => handlers.subscribe(topic)).toThrow(message);
    }
  });

  it("rejects wrong-type Any values for message-typed subscription field filters", async () => {
    const repository = new Repository({
      entityType: MessageIdProjection,
      schema: ProjectPortfolioSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("MessageIdTasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicForPortfolio({
      filter: [
        create(CompositeFilterSchema, {
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["id"] },
              value: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "wrong-id" })),
              operator: Filter_Operator.EQUAL,
            }),
          ],
          operator: CompositeFilter_CompositeOperator.ALL,
        }),
      ],
    });

    expect(() => handlers.subscribe(topic)).toThrow(
      "SubscriptionService.Subscribe field filter value must pack entity_metadata.ProjectOverviewId.",
    );
  });

  it("keeps returned subscription mutation from changing activation tenant or topic", async () => {
    const index = new TestTenantIndex();
    const context = await buildTestContext(
      BoundedContext.multiTenant("ClonedSubscriptionTenant")

        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      index,
    );
    try {
      await admitTenants(context, "tenant-a", "tenant-b");
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic("tenant-a"));
      const original = clone(SubscriptionSchema, subscription);
      subscription.topic = createFilteredTopic({ name: "Never", tenantId: "tenant-b" });
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const next = nextBusinessUpdate(iterator, original);
      await awaitSubscriptionAttachment(context, original);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("task-cloned", "Delivered"),
        undefined,
        "tenant-a",
      );
      const delivered = (await withTimeout(next, "clone-isolated subscription update"))
        .value as SubscriptionUpdate;
      expect(delivered.subscription?.topic).toEqual(original.topic);
      expect(unpackEntityState(delivered)).toEqual(createState("task-cloned", "Delivered"));
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("keeps delivered subscription metadata mutation from changing later updates", async () => {
    const context = await buildStateSubscriptionContext("ClonedSubscriptionUpdates");
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic());
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const first = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("first-delivered", "First"),
      );
      const firstUpdate = (await withTimeout(first, "first subscription update"))
        .value as SubscriptionUpdate;
      expect(firstUpdate.subscription?.id?.value).toBe(subscription.id?.value);
      if (firstUpdate.subscription?.id === undefined)
        throw new Error("Expected subscription metadata.");
      firstUpdate.subscription.id.value = "mutated-subscription";
      firstUpdate.subscription.topic = createFilteredTopic({ name: "Mutated" });
      const second = iterator.next();
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("second-delivered", "Second"),
      );
      const secondUpdate = (await withTimeout(second, "second subscription update"))
        .value as SubscriptionUpdate;
      expect(secondUpdate.subscription).toEqual(subscription);
      expect(unpackEntityState(secondUpdate)).toEqual(createState("second-delivered", "Second"));
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("rejects missing subscription IDs before lifecycle lookup", async () => {
    const handlers = registeredSubscriptionHandlers(
      await createFakeContext({ stateTypes: [ProjectOverviewSchema.typeName] }),
    );
    const iterator = handlers.activate(create(SubscriptionSchema))[Symbol.asyncIterator]();

    await expect(
      withTimeout(iterator.next(), "missing subscription ID activation"),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(() => handlers.cancel(create(SubscriptionSchema))).toThrow(ConnectError);
  });

  it("rejects lifecycle requests without a Topic or with no targets", () => {
    for (const request of [
      create(SubscriptionSchema),
      create(SubscriptionSchema, { topic: create(TopicSchema) }),
    ]) {
      expect(() => {
        ReadRequestStatus.checkLifecycleCriterion(request);
      }).toThrow("Subscription requires a target.");
    }
  });

  it("preserves recognized transport failures and sanitizes other read failures", () => {
    for (const code of [
      Code.Canceled,
      Code.Unauthenticated,
      Code.PermissionDenied,
      Code.Unavailable,
    ]) {
      expect(
        ReadRequestStatus.technical(new ConnectError("private detail", code), "Read failed."),
      ).toMatchObject({
        code,
        rawMessage: "Read failed.",
      });
    }
    expect(
      ReadRequestStatus.technical(
        new ConnectError("private detail", Code.InvalidArgument),
        "Read failed.",
      ).code,
    ).toBe(Code.Internal);
    expect(ReadRequestStatus.technical(new Error("private detail"), "Read failed.").code).toBe(
      Code.Internal,
    );
  });

  it("reports registry-missing and expired subscriptions with the structured unknown reason", async () => {
    for (const outcome of ["missing", "expired"] as const) {
      const context = await buildTestContext(
        BoundedContext.singleTenant(`Subscription-${outcome}`)
          .withSubscriptionRegistry(new InertActivationRegistry(outcome))
          .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
      );
      const handlers = registeredSubscriptionHandlers(context);

      try {
        const subscription = await handlers.subscribe(createTopic());
        const failure = await withTimeout(
          handlers.activate(subscription)[Symbol.asyncIterator]().next(),
          `${outcome} subscription activation`,
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ConnectError);
        expect((failure as ConnectError).code).toBe(Code.NotFound);
        expect((failure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
          type: "spine.client.SubscriptionValidationError",
          code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
        });
      } finally {
        await context.close();
      }
    }
  });

  it("rejects empty subscription ID filters before activation attaches Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "t-empty-id-filter" }),
      target: [
        create(TargetSchema, {
          type: ProjectOverviewSchema.typeName,
          criterion: {
            case: "filters",
            value: create(TargetFiltersSchema, {
              idFilter: { id: [] },
            }),
          },
        }),
      ],
      context: createActorContext(),
    });

    expect(() => handlers.subscribe(topic)).toThrow("topic validation failed.");
    expect(subscribeCalls).toBe(0);
  });

  it("delivers subscription updates matched by EITHER filters", async () => {
    const context = await buildStateSubscriptionContext("EitherFilteredProjects");
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(
        createFilteredTopicWithCriteria({
          filter: [
            create(CompositeFilterSchema, {
              filter: [
                create(FilterSchema, {
                  fieldPath: { fieldName: ["name"] },
                  value: packStringId("Closed"),
                  operator: Filter_Operator.EQUAL,
                }),
                create(FilterSchema, {
                  fieldPath: { fieldName: ["priority"] },
                  value: packInt32(7),
                  operator: Filter_Operator.EQUAL,
                }),
              ],
              operator: CompositeFilter_CompositeOperator.EITHER,
            }),
          ],
        }),
      );
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const next = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("task-1", "Open", 7),
      );
      const delivered = (await withTimeout(next, "either subscription")).value as
        SubscriptionUpdate | undefined;
      expect(unpackEntityState(delivered)).toEqual(createState("task-1", "Open", 7));
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("matches an Any-valued subscription column without unpacking its payload", async () => {
    const context = await buildStateSubscriptionContext("AnyFilteredProjects");
    try {
      const selected = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "selected" }));
      const other = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "other" }));
      const filter = create(FilterSchema, {
        fieldPath: { fieldName: ["attachment"] },
        value: selected,
        operator: Filter_Operator.EQUAL,
      });
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(
        createFilteredTopicWithCriteria({
          filter: [
            create(CompositeFilterSchema, {
              filter: [filter],
              operator: CompositeFilter_CompositeOperator.ALL,
            }),
          ],
        }),
      );
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const next = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        create(ProjectOverviewSchema, { id: "task-1", attachment: other }),
      );
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        create(ProjectOverviewSchema, { id: "task-2", attachment: selected }),
      );
      expect(
        unpackEntityState(
          (await withTimeout(next, "Any column subscription")).value as
            SubscriptionUpdate | undefined,
        )?.id,
      ).toBe("task-2");
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("matches declared Any Entity IDs in system-event subscription filters", async () => {
    const repository = new Repository({
      entityType: EnvelopeProjection,
      schema: ProjectEnvelopeSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("EnvelopeProjects")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const selected = AnyPacker.pack(
        ProjectOverviewIdSchema,
        create(ProjectOverviewIdSchema, { value: "selected" }),
      );
      const other = AnyPacker.pack(
        ProjectOverviewIdSchema,
        create(ProjectOverviewIdSchema, { value: "other" }),
      );
      const topic = create(TopicSchema, {
        id: create(TopicIdSchema, { value: "t-envelope-id" }),
        target: [
          create(TargetSchema, {
            type: ProjectEnvelopeSchema.typeName,
            criterion: {
              case: "filters",
              value: create(TargetFiltersSchema, {
                idFilter: { id: [selected] },
              }),
            },
          }),
        ],
        context: createActorContext(),
      });
      const subscription = await handlers.subscribe(topic);
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      await expectActivationAcknowledgement(iterator, subscription);
      const next = iterator.next();
      await postEntityStateChanged(
        context,
        ProjectEnvelopeSchema,
        create(ProjectEnvelopeSchema, { id: other, name: "Other" }),
      );
      await postEntityStateChanged(
        context,
        ProjectEnvelopeSchema,
        create(ProjectEnvelopeSchema, { id: selected, name: "Selected" }),
      );
      const delivered = (await withTimeout(next, "Any ID subscription"))
        .value as SubscriptionUpdate;
      const kind = entityUpdateKind(delivered);
      expect(kind?.case).toBe("state");
      if (kind?.case !== "state") throw new Error("Expected a state update.");
      expect(AnyPacker.unpack(kind.value, ProjectEnvelopeSchema).name).toBe("Selected");
      await iterator.return?.();
    } finally {
      await context.close();
    }
  });

  it("matches message-typed subscription ID filters and packs delivered message IDs", async () => {
    const repository = new Repository({
      entityType: MessageIdProjection,
      schema: ProjectPortfolioSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("MessageIdTasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const portfolioId = create(ProjectOverviewIdSchema, { value: "portfolio-message-id" });
    const subscription = await handlers.subscribe(createMessageIdFilteredTopic(portfolioId));
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const next = nextBusinessUpdate(iterator, subscription);
    const attachment = await awaitSubscriptionAttachment(context, subscription);

    await postEntityStateChanged(
      context,
      ProjectPortfolioSchema,
      create(ProjectPortfolioSchema, {
        id: create(ProjectOverviewIdSchema, { value: "ignored" }),
        name: "Ignored",
      }),
    );
    await postEntityStateChanged(
      context,
      ProjectPortfolioSchema,
      create(ProjectPortfolioSchema, {
        id: portfolioId,
        name: "Matched",
      }),
    );

    const delivered = (await withTimeout(next, "message-id subscription")).value as
      SubscriptionUpdate | undefined;

    expect(
      AnyPacker.tryUnpack(entityUpdateId(delivered) ?? packMissing(), ProjectOverviewIdSchema),
    ).toEqual(portfolioId);
    expect(
      AnyPacker.tryUnpack(entityUpdateKind(delivered)?.value as Any, ProjectPortfolioSchema),
    ).toEqual(
      create(ProjectPortfolioSchema, {
        id: portfolioId,
        name: "Matched",
      }),
    );
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("matches message-valued subscription fields by their encoded value", async () => {
    const repository = new Repository({
      entityType: MessageIdProjection,
      schema: ProjectPortfolioSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("MessageFieldTasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const portfolioId = create(ProjectOverviewIdSchema, { value: "portfolio-message-field" });
    const subscription = await handlers.subscribe(
      createFilteredTopicForPortfolio({
        filter: [
          create(CompositeFilterSchema, {
            filter: [
              create(FilterSchema, {
                fieldPath: { fieldName: ["id"] },
                value: AnyPacker.pack(ProjectOverviewIdSchema, portfolioId),
                operator: Filter_Operator.EQUAL,
              }),
            ],
            operator: CompositeFilter_CompositeOperator.ALL,
          }),
        ],
      }),
    );
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const next = nextBusinessUpdate(iterator, subscription);
    const attachment = await awaitSubscriptionAttachment(context, subscription);

    await postEntityStateChanged(
      context,
      ProjectPortfolioSchema,
      create(ProjectPortfolioSchema, {
        id: create(ProjectOverviewIdSchema, { value: "other-message-field" }),
        name: "Ignored",
      }),
    );
    await postEntityStateChanged(
      context,
      ProjectPortfolioSchema,
      create(ProjectPortfolioSchema, {
        id: clone(ProjectOverviewIdSchema, portfolioId),
        name: "Matched",
      }),
    );

    const delivered = (await withTimeout(next, "message field subscription")).value as
      SubscriptionUpdate | undefined;

    expect(
      AnyPacker.tryUnpack(entityUpdateId(delivered) ?? packMissing(), ProjectOverviewIdSchema),
    ).toEqual(portfolioId);
    expect(
      AnyPacker.tryUnpack(entityUpdateKind(delivered)?.value as Any, ProjectPortfolioSchema),
    ).toEqual(create(ProjectPortfolioSchema, { id: portfolioId, name: "Matched" }));
    attachment.unsubscribe();
    await iterator.return?.();
  });

  it("rejects malformed subscription ID filters before activation attaches Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const id = create(AnySchema, {
      typeUrl: `p/${UserIdSchema.typeName}`,
      value: new Uint8Array([0xff]),
    });
    const topic = createFilteredTopicWithCriteria({
      idFilter: { id: [packStringId("ignored")] },
    });
    if (
      topic.target[0]?.criterion.case !== "filters" ||
      topic.target[0].criterion.value.idFilter === undefined
    ) {
      throw new Error("Expected subscription ID filter.");
    }
    topic.target[0].criterion.value.idFilter.id[0] = id;
    expect(() => handlers.subscribe(topic)).toThrow("topic validation failed.");
    expect(subscribeCalls).toBe(0);
  });

  it("accepts a subscription ID filter with more than 100 IDs", async () => {
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicWithCriteria({
      idFilter: {
        id: Array.from({ length: 101 }, (_, index) => packStringId(`task-${String(index)}`)),
      },
    });

    const subscription = await handlers.subscribe(topic);
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { response: { status: { status: { case: "ok" } } } },
    });
    expect(subscription.id).toBeDefined();
    await iterator.return?.();
  });

  it("accepts deep subscription composites", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicWithCriteria({
      idFilter: { id: [packStringId("task-1")] },
      filter: [createNestedSubscriptionComposite(10)],
    });

    const subscription = await handlers.subscribe(topic);
    expect(subscription.id).toBeDefined();
    expect(subscribeCalls).toBe(0);
  });

  it("accepts wide nested subscription composites", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicWithCriteria({
      idFilter: { id: [packStringId("task-1")] },
      filter: [
        create(CompositeFilterSchema, {
          compositeFilter: Array.from({ length: 8 }, () =>
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.ALL,
              filter: [
                create(FilterSchema, {
                  fieldPath: { fieldName: ["name"] },
                  value: packStringId("Open"),
                  operator: Filter_Operator.EQUAL,
                }),
              ],
            }),
          ),
          operator: CompositeFilter_CompositeOperator.ALL,
        }),
      ],
    });

    const subscription = await handlers.subscribe(topic);
    expect(subscription.id).toBeDefined();
    expect(subscribeCalls).toBe(0);
  });

  it("validates fields in wide top-level subscription composites", async () => {
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        throw new Error("over-broad filters must not attach delivery.");
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicWithCriteria({
      filter: Array.from({ length: 9 }, () =>
        create(CompositeFilterSchema, {
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["missing"] },
              value: packStringId("Open"),
              operator: Filter_Operator.EQUAL,
            }),
          ],
          operator: CompositeFilter_CompositeOperator.ALL,
        }),
      ),
    });

    expect(() => handlers.subscribe(topic)).toThrow("is not a state field");
  });

  it("rejects empty undefined-operator subscription composites before activation attaches Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = createFilteredTopicWithCriteria({
      idFilter: { id: [packStringId("task-1")] },
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.CCF_CO_UNDEFINED,
        }),
      ],
    });

    expect(() => handlers.subscribe(topic)).toThrow("topic validation failed.");
    expect(subscribeCalls).toBe(0);
  });

  it("does not deliver pre-activation updates and tolerates unknown subscription cancellation", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(
      BoundedContext.singleTenant("Tasks")
        .add(repository)
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const server = await startServices(context);

    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );
      const subscription = await client.subscribe(createTopic());
      await seedContextState(context, ProjectOverviewSchema, createState("task-queued", "Queued"));

      const iterator = client.activate(subscription)[Symbol.asyncIterator]();
      const nextUpdate = withTimeout(
        nextBusinessUpdate(iterator, subscription),
        "post-activation subscription update",
      );
      await delay(25);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("task-live", "Live"),
      );
      const delivered = await nextUpdate;
      const update = delivered.value as SubscriptionUpdate | undefined;
      const unknown = create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: "s-missing" }),
        topic: createTopic(),
      });
      const unknownIterator = client.activate(unknown)[Symbol.asyncIterator]();
      const unknownFailure = await withTimeout(
        unknownIterator.next(),
        "unknown subscription rejection",
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      const cancel = await client.cancel(unknown);
      const missingIdCancel = await client.cancel(create(SubscriptionSchema)).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(delivered.done).toBe(false);
      if (update?.update.case !== "entityUpdates") {
        throw new Error("Expected entity subscription update.");
      }
      const state = update.update.value.update[0]?.kind;
      if (state?.case !== "state") {
        throw new Error("Expected entity state update.");
      }
      expect(AnyPacker.tryUnpack(state.value, ProjectOverviewSchema)).toEqual(
        createState("task-live", "Live"),
      );
      expect(unknownFailure).toMatchObject({ code: Code.NotFound });
      expect((unknownFailure as ConnectError).findDetails(ErrorSchema)[0]).toMatchObject({
        type: "spine.client.SubscriptionValidationError",
        code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
      });
      const nativeDetail = (unknownFailure as ConnectError).findDetails(ErrorSchema)[0];
      expect(
        fromBinary(
          ErrorSchema,
          Buffer.from(
            (unknownFailure as ConnectError).metadata.get("spine-error-bin") ?? "",
            "base64",
          ),
        ),
      ).toEqual(nativeDetail);
      expect(cancel.status?.status.case).toBe("ok");
      expect(missingIdCancel).toMatchObject({ code: Code.InvalidArgument });
      await client.cancel(subscription);
    } finally {
      await server.close();
    }
  });

  it("serializes simultaneous activation before the registry activation await", async () => {
    const registry = new GatedActivateRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("ActivationRace")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    const first = handlers.activate(subscription)[Symbol.asyncIterator]();
    const second = handlers.activate(subscription)[Symbol.asyncIterator]();
    const firstNext = first.next();
    const secondNext = second.next();

    await registry.activationStarted;
    registry.releaseActivation();

    const duplicate = await withTimeout(secondNext, "simultaneous duplicate activation close");
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("race", "Delivered"));
    const primary = await withTimeout(firstNext, "simultaneous primary activation update");

    expect(duplicate.done).toBe(true);
    expect(primary.done).toBe(false);
    expect(registry.activations).toBe(1);
    await first.return?.();
    await context.close();
  });

  it("surfaces attachment setup and registry cleanup failures together during activation", async () => {
    const registry = new FailingDeleteRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("SubscriptionCleanup")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    );
    const handlers = registeredSubscriptionHandlers(context);
    const subscription = await handlers.subscribe(createTopic());
    registry.failCleanup();

    try {
      await expect(
        handlers.activate(subscription)[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject({
        message: "Subscription activation and cleanup failed.",
        errors: [
          { message: "subscription attachment setup failed" },
          { message: "subscription registry cleanup failed" },
        ],
      });
      expect(registry.deletions).toBe(1);
    } finally {
      await context.close();
    }
  });

  it("warns once when detached closed-stream cleanup rejects without changing the stream outcome", async () => {
    const setup = { subscriptionQueueCapacity: 1 };
    const registry = new RejectingDeleteRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("CleanupWarning")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      undefined,
      setup,
    );
    const warn = vi.fn(() => Promise.reject(new Error("logger rejection")));
    const withMetadata = vi.fn(() => ({ warn }));
    const services = new SpineServices({ application: applicationFor(context) });
    spineServicesAccess.installLogger(services, { withMetadata } as unknown as ILogLayer);
    let handlers:
      | {
          subscribe(topic: Topic): Promise<Subscription>;
          activate(subscription: Subscription): AsyncIterable<SubscriptionUpdate>;
        }
      | undefined;
    services.register({
      service(schema: unknown, implementation: unknown) {
        if (schema === SubscriptionService) handlers = implementation as typeof handlers;
        return this;
      },
    } as never);
    if (handlers === undefined) throw new Error("SubscriptionService was not registered.");
    const subscription = await handlers.subscribe(createTopic());
    const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
    const first = iterator.next();
    await delay(25);
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("cleanup", "First"));
    await first;
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("cleanup", "Second"));
    await postEntityStateChanged(context, ProjectOverviewSchema, createState("cleanup", "Third"));
    await delay(25);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Subscription cleanup failed.");
    expect(withMetadata).toHaveBeenCalledWith({
      subscriptionId: subscription.id?.value,
      operation: "service.subscription_cleanup",
      reasonCode: "cleanup_failed",
    });
    expect(registry.deletions).toBe(1);
    await iterator.return?.();
    await context.close();
  });

  it("reserves an active update while activation is paused after its ACK", async () => {
    const setup = { subscriptionQueueCapacity: 1 };
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("ActivationAckCapacity")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      undefined,
      setup,
    );
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic());
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      await expectActivationAcknowledgement(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      for (const name of ["active", "waiting"]) {
        await postEntityStateChanged(context, ProjectOverviewSchema, createState(name, name));
      }
      if (subscription.id === undefined) throw new Error("Expected subscription ID.");
      expect(await registry.get(subscription.id)).toBeDefined();
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("overflow", "Overflow"),
      );
      expect(await withTimeout(iterator.next(), "closed activation queue")).toMatchObject({
        done: true,
      });
      expect(await registry.get(subscription.id)).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it("keeps a yielded update active until the stream advances", async () => {
    const setup = { subscriptionQueueCapacity: 0 };
    const context = await buildStateSubscriptionContext("YieldedCapacity", setup);
    try {
      const handlers = registeredSubscriptionHandlers(context);
      const subscription = await handlers.subscribe(createTopic());
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      await expectActivationAcknowledgement(iterator, subscription);
      const first = iterator.next();
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("active", "Active"));
      expect((await withTimeout(first, "first active update")).done).toBe(false);
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("overflow", "Overflow"),
      );
      expect(await withTimeout(iterator.next(), "closed yielded queue")).toMatchObject({
        done: true,
      });
    } finally {
      await context.close();
    }
  });

  it("closes slow subscription consumers when the update queue limit is exceeded", async () => {
    const setup = { subscriptionQueueCapacity: 1 };
    const registry = new InMemorySubscriptionRegistry();
    const context = await buildTestContext(
      BoundedContext.singleTenant("SlowSubscriptionQueue")
        .withSubscriptionRegistry(registry)
        .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
        .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
      undefined,
      undefined,
      setup,
    );
    try {
      const handlers = registeredSubscriptionHandlers(context, {
        subscriptionLimit: 1,
      });
      const subscription = await handlers.subscribe(createTopic());
      const iterator = handlers.activate(subscription)[Symbol.asyncIterator]();
      const first = nextBusinessUpdate(iterator, subscription);
      await awaitSubscriptionAttachment(context, subscription);
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-one", "One"));
      await withTimeout(first, "first slow subscription update");
      await postEntityStateChanged(context, ProjectOverviewSchema, createState("task-two", "Two"));
      await postEntityStateChanged(
        context,
        ProjectOverviewSchema,
        createState("task-three", "Three"),
      );
      expect(await withTimeout(iterator.next(), "closed slow subscription")).toMatchObject({
        done: true,
      });
      if (subscription.id === undefined) throw new Error("Expected subscription ID.");
      expect(await registry.get(subscription.id)).toBeUndefined();
      await expect(handlers.subscribe(createTopic())).resolves.toBeDefined();
    } finally {
      await context.close();
    }
  });

  it("fails unsupported subscription topics contractually", async () => {
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks"));
    const server = await startServices(context);

    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );

      await expect(client.subscribe(create(TopicSchema))).rejects.toMatchObject({
        code: Code.InvalidArgument,
      } satisfies Partial<ConnectError>);
    } finally {
      await server.close();
    }
  });

  it("rejects unknown subscription targets before attaching Stand delivery", async () => {
    let subscribeCalls = 0;
    const context = await createFakeContext({
      stateTypes: [ProjectOverviewSchema.typeName],
      subscribe: () => {
        subscribeCalls += 1;
        return {
          closed: false,
          unsubscribe: () => undefined,
        };
      },
    });
    const handlers = registeredSubscriptionHandlers(context);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "t-unknown-target" }),
      target: [
        create(TargetSchema, {
          type: "type.spine.io/example.UnknownState",
          criterion: {
            case: "includeAll",
            value: true,
          },
        }),
      ],
      context: createActorContext(),
    });

    expect(() => handlers.subscribe(topic)).toThrow("Unsupported subscription target.");
    expect(subscribeCalls).toBe(0);
  });

  it("fails known subscription topics with missing required fields", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    const server = await startServices(context);

    try {
      const client = createClient(
        SubscriptionService,
        createGrpcTransport({ baseUrl: server.baseUrl }),
      );
      const malformed = create(TopicSchema, {
        target: [
          create(TargetSchema, {
            type: ProjectOverviewSchema.typeName,
          }),
        ],
      });

      await expect(client.subscribe(malformed)).rejects.toMatchObject({
        code: Code.InvalidArgument,
      } satisfies Partial<ConnectError>);
    } finally {
      await server.close();
    }
  });

  it("fails known subscription topics with missing context or criterion directly", async () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const context = await buildTestContext(BoundedContext.singleTenant("Tasks").add(repository));
    const handlers = registeredSubscriptionHandlers(context);
    const target = create(TargetSchema, {
      type: ProjectOverviewSchema.typeName,
      criterion: {
        case: "includeAll",
        value: true,
      },
    });

    expect(() =>
      handlers.subscribe(
        create(TopicSchema, {
          id: create(TopicIdSchema, { value: "t-missing-context" }),
          target: [target],
        }),
      ),
    ).toThrow("topic validation failed.");
    expect(() =>
      handlers.subscribe(
        create(TopicSchema, {
          id: create(TopicIdSchema, { value: "t-missing-criterion" }),
          target: [
            create(TargetSchema, {
              type: ProjectOverviewSchema.typeName,
            }),
          ],
          context: createActorContext(),
        }),
      ),
    ).toThrow("topic validation failed.");
  });
});

function createCommandDispatcher(
  onDispatch: (command: ReturnType<typeof createProjectionCommand>) => void,
): CommandDispatcher {
  return {
    messageSchemas: () => [CreateReviewProjectSchema],
    dispatch: (command) => {
      onDispatch(command);
      return Promise.resolve();
    },
  };
}

function createDomainEventDispatcher(schema: MessageSchema): EventDispatcher {
  return {
    messageSchemas: () => [schema],
    dispatch: () => Promise.resolve(),
  };
}

function createValidatedCommandDispatcher(
  onDispatch: (command: ReturnType<typeof createValidatedCommand>) => void,
): CommandDispatcher {
  return {
    messageSchemas: () => [CreateReviewProjectSchema],
    dispatch: (command) => {
      onDispatch(command);
      return Promise.resolve();
    },
  };
}

function createFailingCommandDispatcher(): CommandDispatcher {
  return {
    messageSchemas: () => [CreateReviewProjectSchema],
    dispatch: () => Promise.reject(new Error("Dispatcher failed.")),
  };
}

function createProjectionRepositoryWithHandlers(): Repository<typeof TaskProjection> {
  const handlers = EntityHandlers.define(TaskProjection, ProjectOverviewSchema, (builder) => [
    builder.subscribe(TaskCreatedSchema, "subscribeTask"),
  ]);

  return new Repository({
    entityType: TaskProjection,
    schema: ProjectOverviewSchema,
    handlers,
  });
}

function createRejectingRepository(): Repository<typeof RejectingTaskAggregate> {
  const handlers = new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: RejectingTaskAggregate,
        stateSchema: ProjectSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "assignTask",
            input: { schema: CreateReviewProjectSchema, origin: "domestic" },
            outcomes: { returned: [TaskCreatedSchema], thrown: [TaskAlreadyDoneSchema] },
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0] as EntityHandlersMetadata<RejectingTaskAggregate, typeof ProjectSchema> | undefined;
  if (handlers === undefined) throw new Error("Expected rejecting Aggregate handlers.");

  return new Repository({
    entityType: RejectingTaskAggregate,
    schema: ProjectSchema,
    handlers,
  });
}

function createValidatingRepository(): Repository<typeof ValidatingTaskAggregate> {
  const handlers = EntityHandlers.define(
    ValidatingTaskAggregate,
    ReviewProjectSchema,
    (builder) => [builder.assign(CreateReviewProjectSchema, "assignTask")],
  );

  return new Repository({
    entityType: ValidatingTaskAggregate,
    schema: ReviewProjectSchema,
    handlers,
  });
}

function createTransitionViolatingRepository(): Repository<
  typeof TransitionViolatingTaskAggregate
> {
  const handlers = HandlerMetadataValues.defineArity(
    TransitionViolatingTaskAggregate,
    ProjectSchema,
    (builder) => [builder.assign(CreateReviewProjectSchema, "assignTask")],
    [
      {
        kind: "command-assignment",
        methodName: "assignTask",
        parameterCount: 1,
        outcomes: { returned: [ProjectSubmissionCreatedSchema], thrown: [] },
      },
    ],
  );

  return new Repository({
    entityType: TransitionViolatingTaskAggregate,
    schema: ProjectSchema,
    handlers,
    events: [ProjectSubmissionCreatedSchema],
  });
}

function createRollingBackTransitionRepository(): Repository<
  typeof RollingBackTransitionTaskAggregate
> {
  const handlers = HandlerMetadataValues.defineArity(
    RollingBackTransitionTaskAggregate,
    ProjectSchema,
    (builder) => [builder.assign(CreateReviewProjectSchema, "assignTask")],
    [
      {
        kind: "command-assignment",
        methodName: "assignTask",
        parameterCount: 1,
        outcomes: { returned: [ProjectSubmissionCreatedSchema], thrown: [] },
      },
    ],
  );

  return new Repository({
    entityType: RollingBackTransitionTaskAggregate,
    schema: ProjectSchema,
    handlers,
    events: [ProjectSubmissionCreatedSchema],
  });
}

function createProjectionCommand(id: string, tenantId?: TenantInput, name = "Task") {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: createActorContext(tenantId),
    }),
    message: AnyPacker.pack(
      CreateReviewProjectSchema,
      create(CreateReviewProjectSchema, { id: "task-1", name }),
    ),
  });
}

function createAggregateCommand(id: string, aggregateId: string, name = "Task") {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: createActorContext(),
    }),
    message: AnyPacker.pack(
      CreateReviewProjectSchema,
      create(CreateReviewProjectSchema, { id: aggregateId, name }),
    ),
  });
}

function createValidatedCommand(id: string, aggregateId: string, name: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: createActorContext(),
    }),
    message: AnyPacker.pack(
      CreateReviewProjectSchema,
      create(CreateReviewProjectSchema, {
        id: aggregateId,
        name,
      }),
    ),
  });
}

function createAggregateEvent(
  id: string,
  aggregateId: string,
  name: string,
  tenantId?: TenantInput,
) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: createEventContext(aggregateId, tenantId),
    message: AnyPacker.pack(
      TaskCreatedSchema,
      create(TaskCreatedSchema, {
        id: create(GeneratedTaskIdSchema, { value: aggregateId }),
        title: name,
        taskListId: create(TodoTaskListIdSchema, { value: aggregateId }),
      }),
    ),
  });
}

function createPastMessageAggregateEvent(id: string, tenantId: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      origin: {
        case: "pastMessage",
        value: create(OriginSchema, { actorContext: createActorContext(tenantId) }),
      },
    }),
    message: AnyPacker.pack(
      TaskCreatedSchema,
      create(TaskCreatedSchema, {
        id: create(GeneratedTaskIdSchema, { value: `aggregate-${id}` }),
        title: "Past message",
        taskListId: create(TodoTaskListIdSchema, { value: `aggregate-${id}` }),
      }),
    ),
  });
}

function createCommandOrigin(commandId: string, actor: string, tenantId: string): Origin {
  return create(OriginSchema, {
    message: create(MessageIdSchema, {
      id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: commandId })),
      typeName: CreateTaskSchema.typeName,
    }),
    actorContext: create(ActorContextSchema, {
      tenantId: tenantValue(tenantId),
      actor: create(UserIdSchema, { value: actor }),
      timestamp: create(TimestampSchema, { seconds: 100n }),
    }),
  });
}

function createOriginAggregateEvent(id: string, origin: Origin): Event {
  const event = createAggregateEvent(id, `task-${id}`, id);
  event.context = create(EventContextSchema, { origin: { case: "pastMessage", value: origin } });
  return event;
}

function createOriginEventTopic(id: string, origin: Origin, tenantId: string): Topic {
  const topic = createEventTopic(tenantId);
  topic.id = create(TopicIdSchema, { value: id });
  topic.target = [
    create(TargetSchema, {
      type: TaskCreatedSchema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.ALL,
              filter: [
                create(FilterSchema, {
                  fieldPath: { fieldName: ["context", "past_message"] },
                  operator: Filter_Operator.EQUAL,
                  value: AnyPacker.pack(OriginSchema, origin),
                }),
              ],
            }),
          ],
        }),
      },
    }),
  ];
  return topic;
}

function eventIdsFromUpdate(delivery: IteratorResult<SubscriptionUpdate, undefined>): string[] {
  const update = delivery.value;
  return update?.update.case === "eventUpdates"
    ? update.update.value.event.map((event) => event.id?.value ?? "")
    : [];
}

function createRejectionEvent(
  command: ReturnType<typeof createAggregateCommand>,
  stacktrace: string,
) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: "event-rejected" }),
    context: create(EventContextSchema, {
      timestamp: create(TimestampSchema, { seconds: 123n, nanos: 456 }),
      origin: {
        case: "importContext",
        value: createActorContext("tenant-rejected"),
      },
      producerId: AnyPacker.pack(
        StringValueSchema,
        create(StringValueSchema, { value: "producer-1" }),
      ),
      rejection: create(RejectionEventContextSchema, {
        command,
        commandMessage: AnyPacker.pack(
          CreateReviewProjectSchema,
          create(CreateReviewProjectSchema, { id: "task-rejected", name: "Task" }),
        ),
        stacktrace,
      }),
    }),
    message: AnyPacker.pack(
      TaskAlreadyDoneSchema,
      create(TaskAlreadyDoneSchema, {
        id: create(GeneratedTaskIdSchema, { value: "task-rejected" }),
      }),
    ),
  });
}

function createEventContext(producerId: string, tenantId?: TenantInput) {
  const context = create(EventContextSchema, {
    producerId: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: producerId })),
  });

  if (tenantId !== undefined) {
    context.origin = {
      case: "importContext",
      value: createActorContext(tenantId),
    };
  }

  return context;
}

function createValidatedEvent(id: string, aggregateId: string, name: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(
        StringValueSchema,
        create(StringValueSchema, { value: aggregateId }),
      ),
    }),
    message: AnyPacker.pack(
      ProjectSubmissionCreatedSchema,
      create(ProjectSubmissionCreatedSchema, { id: aggregateId, name }),
    ),
  });
}

function createProjectionEvent(id: string, entityId: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: entityId })),
      version: create(VersionSchema, { number: 1 }),
    }),
    message: AnyPacker.pack(
      TaskCreatedSchema,
      create(TaskCreatedSchema, {
        id: create(GeneratedTaskIdSchema, { value: entityId }),
        title: "Task",
        taskListId: create(TodoTaskListIdSchema, { value: entityId }),
      }),
    ),
  });
}

function createCommandWithoutId() {
  return create(CommandSchema, {
    message: AnyPacker.pack(
      CreateReviewProjectSchema,
      create(CreateReviewProjectSchema, { id: "task-1", name: "Task" }),
    ),
    context: create(CommandContextSchema, {
      actorContext: createActorContext(),
    }),
  });
}

function createQuery(id: string, tenantId?: TenantInput) {
  return createQueryWithIds([packStringId(id)], tenantId);
}

function createQueryWithIds(ids: ReturnType<typeof AnyPacker.pack>[], tenantId?: TenantInput) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: "q-1" }),
    target: create(TargetSchema, {
      type: ProjectOverviewSchema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          idFilter: { id: ids },
        }),
      },
    }),
    context: createActorContext(tenantId),
  });
}

function createMessageIdQuery(id: TaskId, incompatibleId?: ReturnType<typeof AnyPacker.pack>) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: "q-message-id" }),
    target: create(TargetSchema, {
      type: TaskSchema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          idFilter: { id: [incompatibleId ?? AnyPacker.pack(TaskIdSchema, id)] },
        }),
      },
    }),
    context: createActorContext(),
  });
}

function createColumnFilterQuery(
  column = "name",
  value: ReturnType<typeof AnyPacker.pack> = packStringId("First"),
  options: {
    readonly operator?: Filter_Operator;
    readonly compositeOperator?: CompositeFilter_CompositeOperator;
    readonly nested?: boolean;
  } = {},
  schema: MessageSchema = ProjectOverviewSchema,
) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: "q-column-filter" }),
    target: create(TargetSchema, {
      type: schema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              filter: [
                create(FilterSchema, {
                  fieldPath: { fieldName: [column] },
                  value,
                  operator: options.operator ?? Filter_Operator.EQUAL,
                }),
              ],
              operator: options.compositeOperator ?? CompositeFilter_CompositeOperator.ALL,
              compositeFilter:
                options.nested === true
                  ? [
                      create(CompositeFilterSchema, {
                        operator: CompositeFilter_CompositeOperator.ALL,
                        filter: [
                          create(FilterSchema, {
                            fieldPath: { fieldName: [column] },
                            value,
                            operator: options.operator ?? Filter_Operator.EQUAL,
                          }),
                        ],
                      }),
                    ]
                  : [],
            }),
          ],
        }),
      },
    }),
    context: createActorContext(),
  });
}

function createColumnFilterQueryWithFilters(filterCount: number, column = "name") {
  const query = createColumnFilterQuery(column, packStringId("Open"));
  if (query.target?.criterion.case !== "filters") {
    throw new Error("Expected test query filters.");
  }
  const composite = query.target.criterion.value.filter[0];
  if (composite === undefined) {
    throw new Error("Expected test query composite.");
  }
  composite.filter = new Array(filterCount).fill(undefined).map(() =>
    create(FilterSchema, {
      fieldPath: { fieldName: [column] },
      value: packStringId("Open"),
      operator: Filter_Operator.EQUAL,
    }),
  );

  return query;
}

function createColumnFilterQueryWithComposites(compositeCount: number) {
  const query = createColumnFilterQuery("name", packStringId("Open"));
  if (query.target?.criterion.case !== "filters") {
    throw new Error("Expected test query filters.");
  }
  query.target.criterion.value.filter = new Array(compositeCount).fill(undefined).map(() =>
    create(CompositeFilterSchema, {
      filter: [
        create(FilterSchema, {
          fieldPath: { fieldName: ["name"] },
          value: packStringId("Open"),
          operator: Filter_Operator.EQUAL,
        }),
      ],
      operator: CompositeFilter_CompositeOperator.ALL,
    }),
  );

  return query;
}

function createFormattedColumnFilterQuery(
  column: string,
  value: ReturnType<typeof AnyPacker.pack>,
  format: Query["format"],
  tenantId?: TenantInput,
) {
  const query = createColumnFilterQuery(column, value);
  query.context = createActorContext(tenantId);
  query.format = format;

  return query;
}

function createFormattedQuery(format: Query["format"]) {
  const query = createQuery("task-1");
  query.format = format;

  return query;
}

function createIncludeAllQuery(
  tenantId?: TenantInput,
  schema: MessageSchema = ProjectOverviewSchema,
) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: "q-empty" }),
    target: create(TargetSchema, {
      type: schema.typeName,
      criterion: {
        case: "includeAll",
        value: true,
      },
    }),
    context: createActorContext(tenantId),
  });
}

function createFormattedIncludeAllQuery(format: Query["format"], tenantId?: TenantInput) {
  const query = createIncludeAllQuery(tenantId);
  query.format = format;

  return query;
}

function createTopic(tenantId?: TenantInput) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: "t-1" }),
    target: [createSubscriptionTarget()],
    context: createActorContext(tenantId),
  });
}

function createIncludeAllTopic(schema: MessageSchema): Topic {
  const topic = createTopic();
  topic.target = [
    create(TargetSchema, {
      type: schema.typeName,
      criterion: { case: "includeAll", value: true },
    }),
  ];
  return topic;
}

function createEventTopic(tenantId?: TenantInput, schema: MessageSchema = TaskCreatedSchema) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: "t-event" }),
    target: [createEventSubscriptionTarget(schema)],
    context: createActorContext(tenantId),
  });
}

function createSubscriptionTarget() {
  return create(TargetSchema, {
    type: ProjectOverviewSchema.typeName,
    criterion: {
      case: "includeAll",
      value: true,
    },
  });
}

function createEventSubscriptionTarget(schema: MessageSchema = ProjectSchema) {
  return create(TargetSchema, {
    type: schema.typeName,
    criterion: {
      case: "includeAll",
      value: true,
    },
  });
}

function createFilteredTopic(options: {
  readonly id?: string;
  readonly name?: string;
  readonly priority?: number;
  readonly tenantId?: TenantInput;
  readonly fieldMask?: readonly string[];
}) {
  const simpleFilters = [
    ...(options.name === undefined
      ? []
      : [
          create(FilterSchema, {
            fieldPath: { fieldName: ["name"] },
            value: packStringId(options.name),
            operator: Filter_Operator.EQUAL,
          }),
        ]),
    ...(options.priority === undefined
      ? []
      : [
          create(FilterSchema, {
            fieldPath: { fieldName: ["priority"] },
            value: packInt32(options.priority),
            operator: Filter_Operator.EQUAL,
          }),
        ]),
  ];

  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: "t-filtered" }),
    target: [
      create(TargetSchema, {
        type: ProjectOverviewSchema.typeName,
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, {
            ...(options.id === undefined ? {} : { idFilter: { id: [packStringId(options.id)] } }),
            filter: [
              create(CompositeFilterSchema, {
                filter: simpleFilters,
                operator: CompositeFilter_CompositeOperator.ALL,
              }),
            ],
          }),
        },
      }),
    ],
    context: createActorContext(options.tenantId),
    ...(options.fieldMask === undefined
      ? {}
      : { fieldMask: create(FieldMaskSchema, { paths: [...options.fieldMask] }) }),
  });
}

function createFilteredTopicWithCriteria(
  filters: Partial<{
    readonly idFilter: { readonly id: Any[] };
    readonly filter: CompositeFilter[];
  }>,
) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: "t-filtered" }),
    target: [
      create(TargetSchema, {
        type: ProjectOverviewSchema.typeName,
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, filters),
        },
      }),
    ],
    context: createActorContext(),
  });
}

function createFilteredTopicForPortfolio(
  filters: Partial<{
    readonly idFilter: { readonly id: Any[] };
    readonly filter: CompositeFilter[];
  }>,
) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: "t-task-filtered" }),
    target: [
      create(TargetSchema, {
        type: ProjectPortfolioSchema.typeName,
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, filters),
        },
      }),
    ],
    context: createActorContext(),
  });
}

function createMessageIdFilteredTopic(id: ProjectOverviewId) {
  return createFilteredTopicForPortfolio({
    idFilter: { id: [AnyPacker.pack(ProjectOverviewIdSchema, id)] },
  });
}

function createNestedSubscriptionComposite(depth: number): CompositeFilter {
  return create(CompositeFilterSchema, {
    compositeFilter: depth <= 0 ? [] : [createNestedSubscriptionComposite(depth - 1)],
    filter:
      depth <= 0
        ? [
            create(FilterSchema, {
              fieldPath: { fieldName: ["name"] },
              value: packStringId("Open"),
              operator: Filter_Operator.EQUAL,
            }),
          ]
        : [],
    operator: CompositeFilter_CompositeOperator.ALL,
  });
}

function createActorContext(tenantId?: TenantInput) {
  return create(ActorContextSchema, {
    ...(tenantId === undefined
      ? {}
      : {
          tenantId: typeof tenantId === "string" ? tenantValue(tenantId) : tenantId,
        }),
    actor: create(UserIdSchema, { value: "user-1" }),
    timestamp: create(TimestampSchema, { seconds: 1n }),
  });
}

function tenantValue(value: string): TenantId {
  return create(TenantIdSchema, {
    kind: {
      case: "value",
      value,
    },
  });
}

async function admitTenants(context: BoundedContext, ...values: string[]): Promise<void> {
  await Promise.all(
    values.map((value) => requireTenantDirectory(context.tenantIndex).keep(tenantValue(value))),
  );
}

function tenantDomain(value: string): TenantId {
  return create(TenantIdSchema, {
    kind: {
      case: "domain",
      value: create(InternetDomainSchema, { value }),
    },
  });
}

function tenantEmail(value: string): TenantId {
  return create(TenantIdSchema, {
    kind: {
      case: "email",
      value: create(EmailAddressSchema, { value }),
    },
  });
}

function createState(id: string, name: string, priority = 1): ProjectOverview {
  return create(ProjectOverviewSchema, {
    id,
    name,
    priority,
  });
}

async function buildStateSubscriptionContext(
  name: string,
  setup: TestContextSetup = {},
): Promise<BoundedContext> {
  return buildTestContext(
    BoundedContext.singleTenant(name)
      .add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }))
      .addEventDispatcher(createDomainEventDispatcher(EntityLog.EntityStateChangedSchema)),
    undefined,
    undefined,
    setup,
  );
}

async function postEntityStateChanged(
  context: BoundedContext,
  schema: MessageSchema,
  state: Message,
  oldState?: Message,
  tenantId?: TenantInput,
): Promise<void> {
  const id = (state as Record<string, unknown>)[schema.fields[0]?.localName ?? "id"];
  const idSchema = schema.fields[0]?.message as MessageSchema | undefined;
  const packedId =
    idSchema !== undefined && id !== undefined
      ? AnyPacker.pack(idSchema, id as never)
      : AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: String(id) }));
  await (
    boundedContextAccess as unknown as {
      postSystemEvent(context: BoundedContext, event: Event): Promise<void>;
    }
  ).postSystemEvent(
    context,
    create(EventSchema, {
      id: { value: `state-change-${String(++stateChangeSequence)}` },
      context: createEventContext("state-change", tenantId),
      message: AnyPacker.pack(
        EntityLog.EntityStateChangedSchema,
        create(EntityLog.EntityStateChangedSchema, {
          entity: { id: packedId, typeName: schema.typeName },
          newState: AnyPacker.pack(schema, state),
          ...(oldState === undefined ? {} : { oldState: AnyPacker.pack(schema, oldState) }),
          signalId: [
            {
              id: AnyPacker.pack(
                StringValueSchema,
                create(StringValueSchema, { value: "test-signal" }),
              ),
              typeName: StringValueSchema.typeName,
            },
          ],
        }),
      ),
    }),
  );
}

function packStringId(id: string) {
  return AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }));
}

function packInt32(value: number) {
  return AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value }));
}

function unpackProjectOverviewState(state: Any | undefined) {
  return AnyPacker.tryUnpack(state ?? packMissing(), ProjectOverviewSchema);
}

function unpackEntityState(update: SubscriptionUpdate | undefined) {
  const kind = entityUpdateKind(update);

  return kind?.case === "state" ? unpackProjectOverviewState(kind.value) : undefined;
}

function entityUpdateKind(update: SubscriptionUpdate | undefined) {
  if (update?.update.case !== "entityUpdates") {
    return undefined;
  }

  return update.update.value.update[0]?.kind;
}

function entityUpdateId(update: SubscriptionUpdate | undefined) {
  if (update?.update.case !== "entityUpdates") {
    return undefined;
  }

  return update.update.value.update[0]?.id;
}

function packMissing() {
  return AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "missing" }));
}

function errorMessage(status: unknown) {
  if (
    typeof status !== "object" ||
    status === null ||
    !("case" in status) ||
    status.case !== "error"
  ) {
    return undefined;
  }
  const value = "value" in status ? status.value : undefined;

  return typeof value === "object" && value !== null && "message" in value
    ? value.message
    : undefined;
}

function errorType(status: unknown) {
  if (
    typeof status !== "object" ||
    status === null ||
    !("case" in status) ||
    status.case !== "error"
  ) {
    return undefined;
  }
  const value = "value" in status ? status.value : undefined;

  return typeof value === "object" && value !== null && "type" in value ? value.type : undefined;
}

function errorCode(status: unknown) {
  if (
    typeof status !== "object" ||
    status === null ||
    !("case" in status) ||
    status.case !== "error"
  )
    return undefined;
  const value = "value" in status ? status.value : undefined;
  return typeof value === "object" && value !== null && "code" in value ? value.code : undefined;
}

function validationDetails(status: unknown) {
  if (
    typeof status !== "object" ||
    status === null ||
    !("case" in status) ||
    status.case !== "error"
  ) {
    return undefined;
  }
  const value = "value" in status ? status.value : undefined;
  if (typeof value !== "object" || value === null || !("details" in value)) {
    return undefined;
  }

  return AnyPacker.tryUnpack(
    value.details as Parameters<typeof AnyPacker.unpack>[0],
    ValidationErrorSchema,
  );
}

function responseErrorMessage(response: unknown) {
  if (response instanceof ConnectError) return response.rawMessage;
  if (typeof response !== "object" || response === null || !("response" in response)) {
    return undefined;
  }
  const responseStatus = response.response;
  if (
    typeof responseStatus !== "object" ||
    responseStatus === null ||
    !("status" in responseStatus)
  ) {
    return undefined;
  }
  const status = responseStatus.status;
  if (typeof status !== "object" || status === null || !("status" in status)) {
    return undefined;
  }

  return errorMessage(status.status);
}

async function queryFailure(request: Promise<QueryResponse>): Promise<ConnectError> {
  const failure = await request.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ConnectError);
  return failure as ConnectError;
}

async function createRejectingReadContext(): Promise<BoundedContext> {
  return await createFakeContext({
    stateTypes: [ProjectOverviewSchema.typeName],
    queryVersioned: () => {
      throw new Error("unsupported query must not query storage.");
    },
    readAllVersioned: () => {
      throw new Error("unsupported query must not list storage.");
    },
    readVersioned: () => {
      throw new Error("unsupported query must not read storage.");
    },
  });
}

class GatedActivateRegistry extends InMemorySubscriptionRegistry {
  activations = 0;
  #release: (() => void) | undefined;
  #started: (() => void) | undefined;
  readonly activationStarted = new Promise<void>((resolve) => {
    this.#started = resolve;
  });

  releaseActivation(): void {
    this.#release?.();
  }

  override async activate(id: Parameters<InMemorySubscriptionRegistry["activate"]>[0]) {
    this.activations += 1;
    this.#started?.();
    await new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return await super.activate(id);
  }
}

class InertActivationRegistry extends InMemorySubscriptionRegistry {
  constructor(private readonly outcome: "missing" | "expired") {
    super();
  }

  override activate(
    id: Parameters<InMemorySubscriptionRegistry["activate"]>[0],
  ): ReturnType<InMemorySubscriptionRegistry["activate"]> {
    void id;
    return Promise.resolve(Object.freeze({ kind: this.outcome }));
  }
}

class FailingDeleteRegistry extends InMemorySubscriptionRegistry {
  deletions = 0;
  #cleanupFails = false;

  failCleanup(): void {
    this.#cleanupFails = true;
  }

  override delete(
    id: Parameters<InMemorySubscriptionRegistry["delete"]>[0],
  ): ReturnType<InMemorySubscriptionRegistry["delete"]> {
    void id;
    this.deletions += 1;
    return Promise.reject(new Error("subscription registry cleanup failed"));
  }

  override cleanup(): ReturnType<InMemorySubscriptionRegistry["cleanup"]> {
    return this.#cleanupFails
      ? Promise.reject(new Error("subscription attachment setup failed"))
      : super.cleanup();
  }
}

class RejectingDeleteRegistry extends InMemorySubscriptionRegistry {
  deletions = 0;

  override delete(
    id: Parameters<InMemorySubscriptionRegistry["delete"]>[0],
  ): ReturnType<InMemorySubscriptionRegistry["delete"]> {
    void id;
    this.deletions += 1;
    return Promise.reject(new Error("subscription registry cleanup failed"));
  }
}

async function createFakeContext(options: {
  readonly isMultitenant?: boolean;
  readonly admittedTenants?: readonly TenantId[];
  readonly commandTypes?: readonly string[];
  readonly eventTypes?: readonly string[];
  readonly stateTypes?: readonly string[];
  readonly post?: (command: ReturnType<typeof createProjectionCommand>) => Promise<void>;
  readonly readVersioned?: (
    schema: typeof ProjectOverviewSchema,
    id: unknown,
    options: { readonly tenantId?: TenantId },
  ) => Promise<{ readonly state: ProjectOverview; readonly version?: unknown } | undefined>;
  readonly readAllVersioned?: (
    schema: typeof ProjectOverviewSchema,
    options: { readonly tenantId?: TenantId },
  ) => Promise<readonly { readonly state: ProjectOverview; readonly version?: unknown }[]>;
  readonly queryVersioned?: (
    schema: typeof ProjectOverviewSchema,
    query: unknown,
    options: { readonly tenantId?: TenantId },
  ) => Promise<readonly { readonly state: ProjectOverview; readonly version?: unknown }[]>;
  readonly subscribe?: (
    schema: typeof ProjectOverviewSchema,
    callback: (update: {
      readonly typeName: string;
      readonly id: unknown;
      readonly previousState?: ProjectOverview;
      readonly state: ProjectOverview;
    }) => void,
    options: { readonly tenantId?: TenantId },
  ) => { readonly closed: boolean; unsubscribe(): void };
}): Promise<BoundedContext> {
  const commandTypes = options.commandTypes ?? [];
  const eventTypes = options.eventTypes ?? [];
  const stateTypes = options.stateTypes ?? [];
  const queryVersioned = options.queryVersioned ?? createFakeQueryVersioned(options);

  const fake = {
    name: { value: "FakeContext" },
    isMultitenant: options.isMultitenant ?? false,
    tenantIndex: {
      contains: (tenantId: TenantId) =>
        Promise.resolve(
          options.admittedTenants?.some(
            (admitted) => TenantBoundary.from(admitted).key === TenantBoundary.from(tenantId).key,
          ) ?? false,
        ),
    },
    commandBus: () =>
      Object.freeze({
        acceptedCommandTypes: () => commandTypes,
        post: options.post ?? (() => Promise.resolve()),
      }),
    eventBus: () =>
      Object.freeze({
        acceptedEventTypes: () => eventTypes,
        post: () => Promise.resolve(),
      }),
    registeredRepositories: () =>
      stateTypes.map((typeName) =>
        Object.freeze({
          entityFamily: "projection",
          metadata: {
            columns: [{ name: "name" }, { name: "priority" }],
          },
          stateSchema: ProjectOverviewSchema,
          typeName,
        }),
      ),
    stand: () =>
      Object.freeze({
        subscribe: options.subscribe ?? (() => ({ closed: false, unsubscribe: () => undefined })),
        readAllVersioned: options.readAllVersioned ?? (() => Promise.resolve([])),
        readVersioned: options.readVersioned ?? (() => Promise.resolve(undefined)),
        queryVersioned: queryVersioned ?? (() => Promise.resolve([])),
        queryPlanVersioned: queryVersioned ?? (() => Promise.resolve([])),
      }),
  } as unknown as BoundedContext;
  const index = new TestTenantIndex();
  for (const tenant of options.admittedTenants ?? []) await index.keep(tenant);
  const builder = options.isMultitenant
    ? BoundedContext.multiTenant(`FakeContext${String(++fakeContextSequence)}`)
    : BoundedContext.singleTenant(`FakeContext${String(++fakeContextSequence)}`);
  if (stateTypes.includes(ProjectOverviewSchema.typeName))
    builder.add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema }));
  const context = await buildTestContext(builder, undefined, index);
  installFakePorts();
  fakeContexts.set(context, fake);
  return context;
}

async function createRoutedFakeContext(options: {
  readonly isMultitenant?: boolean;
  readonly admittedTenants?: readonly TenantId[];
  readonly states?: readonly {
    readonly state: ProjectOverview;
    readonly tenantId?: TenantId;
    readonly version?: number;
  }[];
  readonly onQuery?: (plan: NormalizedQueryPlan<unknown>, tenantId?: TenantId) => void;
}): Promise<{ readonly context: BoundedContext; readonly stand: Stand }> {
  const storage = new InMemoryStorageFactory();
  observeStorageQueries(storage, (plan, tenantId) => options.onQuery?.(plan, tenantId));
  const index = new TestTenantIndex();
  for (const admitted of options.admittedTenants ?? []) await index.keep(admitted);
  const builder = options.isMultitenant
    ? BoundedContext.multiTenant("RoutedTestContext")
    : BoundedContext.singleTenant("RoutedTestContext");
  const context = await buildTestContext(
    builder.add(new Repository({ entityType: TaskProjection, schema: ProjectOverviewSchema })),
    undefined,
    index,
    { storageFactory: storage },
  );
  for (const entry of options.states ?? []) {
    await seedContextState(context, ProjectOverviewSchema, entry.state, {
      ...(entry.tenantId === undefined ? {} : { tenantId: entry.tenantId }),
      ...(entry.version === undefined
        ? {}
        : { version: create(VersionSchema, { number: entry.version }) }),
    });
  }
  return { context, stand: context.stand() };
}

function observeStorageQueries(
  storage: InMemoryStorageFactory,
  onQuery: (plan: NormalizedQueryPlan<unknown>, tenantId?: TenantId) => void,
): void {
  const createStorage = storage.createEntityStorage.bind(storage);
  vi.spyOn(storage, "createEntityStorage").mockImplementation((input) => {
    const handle = createStorage(input) as { readonly current: object; close(): void };
    const current = new Proxy(handle.current, {
      get(target, key, receiver): unknown {
        if (key !== "query") {
          const value = Reflect.get(target, key, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        const query = Reflect.get(target, key) as (
          plan: NormalizedQueryPlan<unknown>,
        ) => Promise<unknown>;
        return (plan: NormalizedQueryPlan<unknown>) => {
          const context = (input as { context: { tenantId?: TenantId } }).context;
          onQuery(plan, context.tenantId);
          return query.call(target, plan);
        };
      },
    });
    return new Proxy(handle, {
      get(target, key, receiver): unknown {
        return key === "current" ? current : (Reflect.get(target, key, receiver) as unknown);
      },
    });
  });
}

function createFakeQueryVersioned(options: {
  readonly readVersioned?: (
    schema: typeof ProjectOverviewSchema,
    id: unknown,
    options: { readonly tenantId?: TenantId },
  ) => Promise<{ readonly state: ProjectOverview; readonly version?: unknown } | undefined>;
  readonly readAllVersioned?: (
    schema: typeof ProjectOverviewSchema,
    options: { readonly tenantId?: TenantId },
  ) => Promise<readonly { readonly state: ProjectOverview; readonly version?: unknown }[]>;
}) {
  if (options.readVersioned !== undefined) {
    const readVersioned = options.readVersioned;
    return async (
      schema: typeof ProjectOverviewSchema,
      query: { readonly ids?: readonly unknown[]; readonly predicate?: unknown },
      readOptions: { readonly tenantId?: TenantId },
    ) => {
      const results = await Promise.all(
        (query.ids ?? normalizedTestIds(query.predicate)).map((id) =>
          readVersioned(schema, id, readOptions),
        ),
      );

      return results.filter((result) => result !== undefined);
    };
  }

  return options.readAllVersioned === undefined
    ? undefined
    : (
        schema: typeof ProjectOverviewSchema,
        _query: unknown,
        readOptions: { readonly tenantId?: TenantId },
      ) => options.readAllVersioned?.(schema, readOptions);
}

function normalizedTestIds(predicate: unknown): readonly unknown[] {
  if (typeof predicate !== "object" || predicate === null) return [];
  if (Reflect.get(predicate, "kind") === "ids") {
    const ids: unknown = Reflect.get(predicate, "ids");
    return Array.isArray(ids) ? ids : [];
  }
  const predicates: unknown = Reflect.get(predicate, "predicates");
  if (!Array.isArray(predicates)) return [];
  return predicates.flatMap(normalizedTestIds);
}

function registeredCommandHandlers(
  context: BoundedContext,
  options: Omit<ConstructorParameters<typeof SpineServices>[0], "application"> = {},
) {
  return registeredCommandHandlersFor([context], options);
}

function registeredCommandHandlersFor(
  contexts: readonly BoundedContext[],
  options: Omit<ConstructorParameters<typeof SpineServices>[0], "application"> = {},
) {
  let handlers:
    | {
        post(command: ReturnType<typeof createProjectionCommand>): Promise<Ack>;
      }
    | undefined;
  const services = new SpineServices({
    application: applicationFor(required(contexts[0])),
    ...options,
  });

  services.register({
    service(schema: unknown, implementation: unknown) {
      if (schema === CommandService) {
        handlers = implementation as typeof handlers;
      }
      return this;
    },
  } as never);

  if (handlers === undefined) {
    throw new Error("CommandService handlers were not registered.");
  }

  return handlers;
}

function registeredSubscriptionHandlers(
  context: BoundedContext,
  options: Omit<ConstructorParameters<typeof SpineServices>[0], "application"> = {},
) {
  let handlers:
    | {
        subscribe(topic: Topic, context?: HandlerContext): Subscription | Promise<Subscription>;
        activate(
          subscription: Subscription,
          context?: HandlerContext,
        ): AsyncIterable<SubscriptionUpdate>;
        cancel(subscription: Subscription, context?: HandlerContext): unknown;
      }
    | undefined;
  const services = new SpineServices({ application: applicationFor(context), ...options });

  services.register({
    service(schema: unknown, implementation: unknown) {
      if (schema === SubscriptionService) {
        handlers = implementation as typeof handlers;
      }
      return this;
    },
  } as never);

  if (handlers === undefined) {
    throw new Error("SubscriptionService handlers were not registered.");
  }

  return handlers;
}

async function awaitSubscriptionAttachment(context: BoundedContext, subscription: Subscription) {
  const id = subscription.id;
  if (id === undefined) throw new Error("Expected a subscription ID.");
  const registry = boundedContextAccess.subscriptionRegistry(context);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const entry = await registry.get(id);
    if (entry?.phase === "active") {
      return await boundedContextAccess.consumeSubscription(context, id.value, () => undefined);
    }
    await Promise.resolve();
  }

  throw new Error("Subscription did not become active.");
}

function registeredQueryHandlers(
  context: BoundedContext,
  options: Omit<ConstructorParameters<typeof SpineServices>[0], "application"> = {},
) {
  let handlers:
    | {
        read(query: Query): Promise<QueryResponse>;
      }
    | undefined;
  const services = new SpineServices({ application: applicationFor(context), ...options });

  services.register({
    service(schema: unknown, implementation: unknown) {
      if (schema === QueryService) {
        handlers = implementation as typeof handlers;
      }
      return this;
    },
  } as never);

  if (handlers === undefined) {
    throw new Error("QueryService handlers were not registered.");
  }

  return handlers;
}

async function startServices(context: BoundedContext): Promise<RunningServer> {
  const endpoint = await Server.atPort(0).setApplication(applicationFor(context)).start();
  testEndpoints.add(endpoint);
  return endpoint;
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

async function expectActivationAcknowledgement(
  iterator: AsyncIterator<SubscriptionUpdate>,
  subscription: Subscription,
): Promise<void> {
  const expected = clone(SubscriptionSchema, subscription);
  const acknowledgement = await withTimeout(
    iterator.next(),
    "subscription activation acknowledgement",
  );
  if (acknowledgement.done) throw new Error("Subscription ended before its activation ACK.");
  expect(acknowledgement.done).toBe(false);
  expect(acknowledgement.value.subscription?.id).toEqual(expected.id);
  expect(acknowledgement.value.subscription?.topic).toEqual(expected.topic);
  expect(acknowledgement.value.response?.status?.status.case).toBe("ok");
  expect(acknowledgement.value.update.case).toBeUndefined();
}

async function nextBusinessUpdate(
  iterator: AsyncIterator<SubscriptionUpdate>,
  subscription: Subscription,
): Promise<IteratorResult<SubscriptionUpdate>> {
  await expectActivationAcknowledgement(iterator, subscription);
  return iterator.next();
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForStoredEvents(eventStore: EventStore, count: number) {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    const events = await readStoredEvents(eventStore);
    if (events.length >= count) {
      return events;
    }
    await delay(5);
  }
  return await readStoredEvents(eventStore);
}

async function readStoredEvents(eventStore: EventStore): Promise<Event[]> {
  const events: Event[] = [];
  await eventStore.read(create(EventStreamQuerySchema), {
    onNext: (event) => events.push(event),
    onCompleted: () => undefined,
  });
  return events;
}
