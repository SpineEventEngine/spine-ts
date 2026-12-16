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

import { create, type Message, type MessageShape } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { TimestampSchema, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, RejectionThrowable, SignalEnvelopes, TypeUrl } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  CommandContextSchema,
  UserIdSchema,
  type CommandContext,
  type Event,
} from "@spine-event-engine/proto";
import {
  QueryIdSchema,
  type QueryResponse,
  QuerySchema,
  TargetFiltersSchema,
  TargetSchema,
} from "@spine-event-engine/proto/client";
import {
  Aggregate,
  BoundedContext,
  type BoundedContextBuilder,
  type EntityHandlersMetadata,
  EventRouting,
  HandlerRegistryIngestor,
  ProcessManager,
  Projection,
  Repository,
} from "@spine-event-engine/server";
import type { GeneratedHandlerRegistry } from "@spine-event-engine/server/spi/handler-registry";
import { describe, expect, it } from "vitest";
import { ApplicationTestSession } from "../test-fixtures/application-test-session.js";

import {
  ApproveProjectSchema,
  CreateProjectSchema,
  ScheduleProjectSchema,
  type ApproveProject,
  type CreateProject,
  type ScheduleProject,
} from "../generated/spine/server/testing/project_commands_pb.js";
import {
  ProjectCreatedSchema,
  ProjectScheduledSchema,
  type ProjectCreated,
  type ProjectScheduled,
} from "../generated/spine/server/testing/project_events_pb.js";
import { ProjectSchedulingRejectedSchema } from "../generated/spine/server/testing/project_rejections_pb.js";
import {
  CoordinationStateSchema,
  OrganizationIdSchema,
  PlanningIdSchema,
  PlanningStateSchema,
  PortfolioIdSchema,
  PortfolioStateSchema,
  ProjectIdSchema,
  ProjectProjectionStateSchema,
  ProjectStateSchema,
  StaffingIdSchema,
  StaffingStateSchema,
  type OrganizationId,
  type PlanningId,
  type PortfolioId,
  type ProjectId,
  type StaffingId,
} from "../generated/spine/server/testing/project_workflow_pb.js";

class Project extends Aggregate<ProjectId, typeof ProjectStateSchema> {
  static scheduledStatuses: string[] = [];
  static scheduleGate: (() => Promise<void>) | undefined;

  static reset(): void {
    this.scheduledStatuses = [];
    this.scheduleGate = undefined;
  }
  create(command: CreateProject): ProjectCreated {
    const project = command.project;
    if (project === undefined) throw new Error("CreateProject requires a project.");
    const organization = project.organization;
    if (organization === undefined) throw new Error("ProjectId requires an organization.");
    this.update((draft) =>
      Object.assign(draft, { id: project, name: command.name, status: "created" }),
    );
    return create(ProjectCreatedSchema, {
      organization,
      project,
      name: command.name,
    });
  }

  async schedule(command: ScheduleProject): Promise<ProjectScheduled> {
    await Project.scheduleGate?.();
    await Promise.resolve();
    if (command.status === "rejected") {
      throw RejectionThrowable.create(ProjectSchedulingRejectedSchema, { project: this.id });
    }
    Project.scheduledStatuses.push(command.status);
    this.update((draft) => Object.assign(draft, { status: command.status }));
    return create(ProjectScheduledSchema, { project: this.id, status: command.status });
  }

  react(event: ProjectCreated): ProjectScheduled | undefined {
    if (event.name !== "reactor-output") return undefined;
    return create(ProjectScheduledSchema, { project: this.id, status: "reacted" });
  }
}

class ProjectPlanning extends ProcessManager<PlanningId, typeof PlanningStateSchema> {
  react(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: this.id, projectName: event.name }));
  }
}
class ProjectStaffing extends ProcessManager<StaffingId, typeof StaffingStateSchema> {
  react(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: this.id, projectName: event.name }));
  }
}
class ProjectCoordinator extends ProcessManager<ProjectId, typeof CoordinationStateSchema> {
  command(event: ProjectCreated): ScheduleProject {
    this.update((draft) => Object.assign(draft, { id: this.id, projectName: event.name }));
    return create(ScheduleProjectSchema, { project: this.id, status: "scheduled" });
  }

  approve(command: ApproveProject, context: CommandContext): ScheduleProject {
    this.update((draft) => Object.assign(draft, { id: this.id, projectName: command.status }));
    expect(context.$typeName).toBe(CommandContextSchema.typeName);
    return create(ScheduleProjectSchema, { project: command.project, status: command.status });
  }
}
class Portfolio extends Projection<PortfolioId, typeof PortfolioStateSchema> {
  subscribe(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: this.id, name: event.name }));
  }
}
class ProjectProjection extends Projection<ProjectId, typeof ProjectProjectionStateSchema> {
  subscribe(event: ProjectCreated): void {
    this.update((draft) => Object.assign(draft, { id: this.id, name: event.name }));
  }
}

const generatedHandlerRegistry: GeneratedHandlerRegistry = {
  receivers: [
    {
      receiverKind: "entity",
      receiverType: Project,
      stateSchema: ProjectStateSchema,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "create",
          input: { schema: CreateProjectSchema, origin: "domestic" },
          outcomes: { returned: [ProjectCreatedSchema], thrown: [] },
          parameterCount: 1,
        },
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [ProjectScheduledSchema], thrown: [] },
          parameterCount: 1,
        },
        {
          kind: "command-assignment",
          methodName: "schedule",
          input: { schema: ScheduleProjectSchema, origin: "domestic" },
          outcomes: {
            returned: [ProjectScheduledSchema],
            thrown: [ProjectSchedulingRejectedSchema],
          },
          parameterCount: 1,
        },
      ],
    },
    {
      receiverKind: "entity",
      receiverType: ProjectPlanning,
      stateSchema: PlanningStateSchema,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    },
    {
      receiverKind: "entity",
      receiverType: ProjectStaffing,
      stateSchema: StaffingStateSchema,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    },
    {
      receiverKind: "entity",
      receiverType: ProjectCoordinator,
      stateSchema: CoordinationStateSchema,
      handlers: [
        {
          kind: "command-reaction",
          methodName: "command",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [ScheduleProjectSchema], thrown: [] },
          parameterCount: 1,
        },
        {
          kind: "command-substitution",
          methodName: "approve",
          input: { schema: ApproveProjectSchema, origin: "domestic" },
          outcomes: { returned: [ScheduleProjectSchema], thrown: [] },
          parameterCount: 2,
        },
      ],
    },
    {
      receiverKind: "entity",
      receiverType: Portfolio,
      stateSchema: PortfolioStateSchema,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "subscribe",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    },
    {
      receiverKind: "entity",
      receiverType: ProjectProjection,
      stateSchema: ProjectProjectionStateSchema,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "subscribe",
          input: { schema: ProjectCreatedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    },
  ],
};
const generatedHandlers = new HandlerRegistryIngestor().ingest(generatedHandlerRegistry);
function handlersFor<Instance extends object, Schema extends GenMessage<Message>>(
  entityType: object,
  stateSchema: Schema,
): EntityHandlersMetadata<Instance, Schema> {
  const handlers = generatedHandlers.find(
    (candidate) =>
      candidate.entityType === entityType && candidate.entity.fullTypeName === stateSchema.typeName,
  );
  if (handlers === undefined) throw new Error("Generated handler fixture is missing an Entity.");
  return handlers as EntityHandlersMetadata<Instance, Schema>;
}

function organization(code: string): OrganizationId {
  return create(OrganizationIdSchema, { code });
}
function projectId(code: string, number: number): ProjectId {
  return create(ProjectIdSchema, { organization: organization(code), number });
}
function planningId(code: string, number: number): PlanningId {
  return create(PlanningIdSchema, { organization: organization(code), number });
}
function staffingId(code: string, number: number): StaffingId {
  return create(StaffingIdSchema, { organization: organization(code), number });
}
function portfolioId(code: string, number: number): PortfolioId {
  return create(PortfolioIdSchema, { organization: organization(code), number });
}
function query<Id extends Message>(schema: GenMessage<Message>, idSchema: GenMessage<Id>, id: Id) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: crypto.randomUUID() }),
    target: create(TargetSchema, {
      type: TypeUrl.from(schema),
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, { idFilter: { id: [AnyPacker.pack(idSchema, id)] } }),
      },
    }),
  });
}
function queryState<Schema extends GenMessage<Message>>(
  response: QueryResponse,
  schema: Schema,
): MessageShape<Schema> {
  if (response.message.length !== 1) {
    throw new Error(
      `Expected one Query response state, received ${String(response.message.length)}.`,
    );
  }
  const state = response.message[0]?.state;
  if (state === undefined) throw new Error("Query response state is missing.");
  const unpacked = AnyPacker.tryUnpack(state, schema);
  if (unpacked === undefined)
    throw new Error(`Query response does not contain ${schema.typeName}.`);
  return unpacked;
}

function producedMessage(
  signal: { readonly message?: Any | undefined } | undefined,
  name: string,
): Any {
  expect(signal, `${name} envelope is required.`).toBeDefined();
  if (signal === undefined) throw new Error(`${name} envelope is required.`);
  expect(signal.message, `${name} payload is required.`).toBeDefined();
  if (signal.message === undefined) throw new Error(`${name} payload is required.`);
  return signal.message;
}
function projectRepository(): Repository<typeof Project> {
  return new Repository({
    entityType: Project,
    schema: ProjectStateSchema,
    handlers: handlersFor<Project, typeof ProjectStateSchema>(Project, ProjectStateSchema),
    events: [ProjectCreatedSchema, ProjectScheduledSchema, ProjectSchedulingRejectedSchema],
  });
}
function planningRepository(
  eventRouting: EventRouting<PlanningId>,
): Repository<typeof ProjectPlanning> {
  return new Repository({
    entityType: ProjectPlanning,
    schema: PlanningStateSchema,
    handlers: handlersFor<ProjectPlanning, typeof PlanningStateSchema>(
      ProjectPlanning,
      PlanningStateSchema,
    ),
    eventRouting,
  });
}
function staffingRepository(
  eventRouting: EventRouting<StaffingId>,
): Repository<typeof ProjectStaffing> {
  return new Repository({
    entityType: ProjectStaffing,
    schema: StaffingStateSchema,
    handlers: handlersFor<ProjectStaffing, typeof StaffingStateSchema>(
      ProjectStaffing,
      StaffingStateSchema,
    ),
    eventRouting,
  });
}
function coordinationRepository(): Repository<typeof ProjectCoordinator> {
  return new Repository({
    entityType: ProjectCoordinator,
    schema: CoordinationStateSchema,
    handlers: handlersFor<ProjectCoordinator, typeof CoordinationStateSchema>(
      ProjectCoordinator,
      CoordinationStateSchema,
    ),
  });
}
function portfolioRepository(
  eventRouting: EventRouting<PortfolioId>,
): Repository<typeof Portfolio> {
  return new Repository({
    entityType: Portfolio,
    schema: PortfolioStateSchema,
    handlers: handlersFor<Portfolio, typeof PortfolioStateSchema>(Portfolio, PortfolioStateSchema),
    eventRouting,
  });
}
function projectProjectionRepository(): Repository<typeof ProjectProjection> {
  return new Repository({
    entityType: ProjectProjection,
    schema: ProjectProjectionStateSchema,
    handlers: handlersFor<ProjectProjection, typeof ProjectProjectionStateSchema>(
      ProjectProjection,
      ProjectProjectionStateSchema,
    ),
  });
}
function routeTo<Id extends Message>(id: Id): EventRouting<Id> {
  return EventRouting.create<Id>().route(ProjectCreatedSchema, () => [id]);
}
function context(
  portfolioRouting: EventRouting<PortfolioId>,
  planning: PlanningId,
  staffing: StaffingId,
  deliveredRejections?: Event[],
): BoundedContextBuilder {
  const builder = BoundedContext.singleTenant("project event routing")
    .add(projectRepository())
    .add(planningRepository(routeTo(planning)))
    .add(staffingRepository(routeTo(staffing)))
    .add(coordinationRepository())
    .add(portfolioRepository(portfolioRouting))
    .add(projectProjectionRepository());
  if (deliveredRejections !== undefined) {
    builder.addEventDispatcher({
      messageSchemas: () => [ProjectSchedulingRejectedSchema],
      dispatch: (event) => {
        deliveredRejections.push(event);
        return Promise.resolve();
      },
    });
  }
  return builder;
}
async function awaitProjectWorkflowStates(
  boundedContext: BoundedContext,
  project: ProjectId,
  planning: PlanningId,
  staffing: StaffingId,
  portfolio: PortfolioId,
  options: { readonly portfolioExpected: boolean; readonly projectStatus?: string } = {
    portfolioExpected: true,
    projectStatus: "scheduled",
  },
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const [
      projectState,
      planningState,
      staffingState,
      coordinationState,
      portfolioState,
      projectionState,
    ] = await Promise.all([
      boundedContext
        .stand()
        .queryVersioned(ProjectStateSchema, { ids: [project] })
        .then((rows) => rows[0]?.state),
      boundedContext
        .stand()
        .queryVersioned(PlanningStateSchema, { ids: [planning] })
        .then((rows) => rows[0]?.state),
      boundedContext
        .stand()
        .queryVersioned(StaffingStateSchema, { ids: [staffing] })
        .then((rows) => rows[0]?.state),
      boundedContext
        .stand()
        .queryVersioned(CoordinationStateSchema, { ids: [project] })
        .then((rows) => rows[0]?.state),
      boundedContext
        .stand()
        .queryVersioned(PortfolioStateSchema, { ids: [portfolio] })
        .then((rows) => rows[0]?.state),
      boundedContext
        .stand()
        .queryVersioned(ProjectProjectionStateSchema, { ids: [project] })
        .then((rows) => rows[0]?.state),
    ]);
    if (
      projectState?.name === "roadmap" &&
      projectState.status === (options.projectStatus ?? "scheduled") &&
      planningState !== undefined &&
      staffingState !== undefined &&
      coordinationState !== undefined &&
      (options.portfolioExpected ? portfolioState !== undefined : portfolioState === undefined) &&
      projectionState !== undefined
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for persisted project workflow states.");
}
async function createProject(boundedContext: BoundedContext, id: ProjectId): Promise<void> {
  await boundedContext.commandBus().post(
    SignalEnvelopes.command({
      context: projectCommandContext(),
      schema: CreateProjectSchema,
      message: create(CreateProjectSchema, { project: id, name: "roadmap" }),
    }),
  );
}
async function approveProject(boundedContext: BoundedContext, id: ProjectId): Promise<void> {
  await boundedContext.commandBus().post(
    SignalEnvelopes.command({
      context: projectCommandContext(),
      schema: ApproveProjectSchema,
      message: create(ApproveProjectSchema, { project: id, status: "approved" }),
    }),
  );
}
function projectCommandContext(): CommandContext {
  return create(CommandContextSchema, {
    actorContext: create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "project-test-user" }),
      timestamp: create(TimestampSchema, { seconds: 1_700_000_000n }),
    }),
  });
}
function ids() {
  return {
    project: projectId("org-a", 1),
    planning: planningId("org-a", 2),
    staffing: staffingId("org-a", 3),
    portfolio: portfolioId("org-a", 4),
  };
}
function expectProjectWorkflowIds(
  project: ProjectId,
  planning: PlanningId,
  staffing: StaffingId,
  portfolio: PortfolioId,
): void {
  expect(planning.$typeName).not.toBe(project.$typeName);
  expect(staffing.$typeName).not.toBe(project.$typeName);
  expect(portfolio.$typeName).not.toBe(project.$typeName);
  expect(planning.$typeName).not.toBe(staffing.$typeName);
  expect(planning.$typeName).not.toBe(portfolio.$typeName);
  expect(staffing.$typeName).not.toBe(portfolio.$typeName);
  expect(CreateProjectSchema.typeName).not.toBe(ProjectStateSchema.typeName);
  expect(ScheduleProjectSchema.typeName).not.toBe(ProjectStateSchema.typeName);
  expect(ProjectCreatedSchema.fields[0]?.localName).toBe("organization");
  expect(ProjectCreatedSchema.fields[0]?.message?.typeName).toBe(OrganizationIdSchema.typeName);
  expect(ProjectCreatedSchema.fields[1]?.localName).toBe("project");
  for (const schema of [ProjectIdSchema, PlanningIdSchema, StaffingIdSchema, PortfolioIdSchema]) {
    expect(schema.fields[0]?.localName).toBe("organization");
    expect(schema.fields[0]?.message?.typeName).toBe(OrganizationIdSchema.typeName);
    expect(schema.fields[1]?.localName).toBe("number");
    expect(schema.fields[1]?.fieldKind).toBe("scalar");
  }
}

describe("project workflow Event routing", () => {
  it("delivers a client and server-context Command through a command-substituting Process Manager", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const session = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    const boundedContext = session.context;
    try {
      await createProject(boundedContext, project);
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio);
      await approveProject(boundedContext, project);
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio, {
        portfolioExpected: true,
        projectStatus: "approved",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        name: "roadmap",
        status: "approved",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(CoordinationStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        projectName: "approved",
      });
    } finally {
      await session.close();
    }
  });

  it("drains a command substitution's produced command when the context closes immediately", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const session = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    const boundedContext = session.context;
    Project.reset();
    await createProject(boundedContext, project);
    await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio);
    await approveProject(boundedContext, project);
    await boundedContext.close();
    await session.close();
    expect(Project.scheduledStatuses).toContain("approved");
  });

  it("settles a Process Manager Event while its published Command handler is held", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    Project.reset();
    Project.scheduleGate = () => {
      entered.resolve(undefined);
      return release.promise;
    };
    const session = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    const boundedContext = session.context;
    try {
      const posting = createProject(boundedContext, project);
      await entered.promise;
      await posting;
      expect(Project.scheduledStatuses).not.toContain("scheduled");
      await expect(
        boundedContext
          .stand()
          .queryVersioned(CoordinationStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ projectName: "roadmap" });
      const closing = boundedContext.close();
      release.resolve(undefined);
      await closing;
      expect(Project.scheduledStatuses).toContain("scheduled");
    } finally {
      release.resolve(undefined);
      await session.close();
      Project.reset();
    }
  });

  it("updates custom- and producer-ID-routed persisted Entity states", async () => {
    const { project, planning, staffing, portfolio } = ids();
    expectProjectWorkflowIds(project, planning, staffing, portfolio);
    const session = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    const boundedContext = session.context;
    try {
      await createProject(boundedContext, project);
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio);
      await expect(
        boundedContext
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        name: "roadmap",
        status: "scheduled",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(PlanningStateSchema, { ids: [planning] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: planning,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(StaffingStateSchema, { ids: [staffing] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: staffing,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(CoordinationStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(PortfolioStateSchema, { ids: [portfolio] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: portfolio,
        name: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(ProjectProjectionStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ id: project, name: "roadmap" });
    } finally {
      await session.close();
    }
  });

  it("suppresses only the portfolio with an empty custom Event route", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const none = EventRouting.create<PortfolioId>().route(ProjectCreatedSchema, () => []);
    const session = await ApplicationTestSession.open(context(none, planning, staffing));
    const boundedContext = session.context;
    try {
      await createProject(boundedContext, project);
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio, {
        portfolioExpected: false,
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(PortfolioStateSchema, { ids: [portfolio] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(
        boundedContext
          .stand()
          .queryVersioned(ProjectStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        name: "roadmap",
        status: "scheduled",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(PlanningStateSchema, { ids: [planning] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: planning,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(StaffingStateSchema, { ids: [staffing] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: staffing,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(CoordinationStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({
        id: project,
        projectName: "roadmap",
      });
      await expect(
        boundedContext
          .stand()
          .queryVersioned(ProjectProjectionStateSchema, { ids: [project] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ id: project, name: "roadmap" });
    } finally {
      await session.close();
    }
  });

  it("reaches the same persisted states through the public client API", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const blackBox = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    const boundedContext = blackBox.context;
    try {
      const scope = blackBox.asGuest();
      const posted = await scope.post(
        CreateProjectSchema,
        create(CreateProjectSchema, { project, name: "roadmap" }),
      );
      expect(posted.kind).toBe("ok");
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio);
      const producedEvents = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (events) => events.length === 2,
      );
      expect(
        AnyPacker.tryUnpack(
          producedMessage(producedEvents[0], "ProjectCreated"),
          ProjectCreatedSchema,
        ),
      ).toMatchObject({
        project,
        name: "roadmap",
      });
      expect(
        AnyPacker.tryUnpack(
          producedMessage(producedEvents[1], "ProjectScheduled"),
          ProjectScheduledSchema,
        ),
      ).toEqual(create(ProjectScheduledSchema, { project, status: "scheduled" }));
      const approved = await scope.post(
        ApproveProjectSchema,
        create(ApproveProjectSchema, { project, status: "approved" }),
      );
      expect(approved.kind).toBe("ok");
      const producedCommands = await blackBox.eventually(
        () => blackBox.assertCommands(),
        (commands) => commands.length === 2,
      );
      expect(
        AnyPacker.tryUnpack(
          producedMessage(producedCommands[0], "scheduled ScheduleProject"),
          ScheduleProjectSchema,
        ),
      ).toEqual(create(ScheduleProjectSchema, { project, status: "scheduled" }));
      expect(
        AnyPacker.tryUnpack(
          producedMessage(producedCommands[1], "approved ScheduleProject"),
          ScheduleProjectSchema,
        ),
      ).toEqual(create(ScheduleProjectSchema, { project, status: "approved" }));
      const results = await blackBox.eventually(
        () =>
          Promise.all([
            scope.send(query(ProjectStateSchema, ProjectIdSchema, project)),
            scope.send(query(PlanningStateSchema, PlanningIdSchema, planning)),
            scope.send(query(StaffingStateSchema, StaffingIdSchema, staffing)),
            scope.send(query(CoordinationStateSchema, ProjectIdSchema, project)),
            scope.send(query(PortfolioStateSchema, PortfolioIdSchema, portfolio)),
            scope.send(query(ProjectProjectionStateSchema, ProjectIdSchema, project)),
          ]),
        (candidate) => {
          const state = candidate[0].message[0]?.state;
          return (
            candidate.every((response) => response.message.length === 1) &&
            state !== undefined &&
            AnyPacker.tryUnpack(state, ProjectStateSchema)?.status === "approved"
          );
        },
      );
      expect(queryState(results[0], ProjectStateSchema)).toMatchObject({
        id: project,
        name: "roadmap",
        status: "approved",
      });
      expect(queryState(results[1], PlanningStateSchema)).toMatchObject({
        id: planning,
        projectName: "roadmap",
      });
      expect(queryState(results[2], StaffingStateSchema)).toMatchObject({
        id: staffing,
        projectName: "roadmap",
      });
      expect(queryState(results[3], CoordinationStateSchema)).toMatchObject({
        id: project,
        projectName: "approved",
      });
      expect(queryState(results[4], PortfolioStateSchema)).toMatchObject({
        id: portfolio,
        name: "roadmap",
      });
      expect(queryState(results[5], ProjectProjectionStateSchema)).toMatchObject({
        id: project,
        name: "roadmap",
      });
    } finally {
      await blackBox.close();
    }
  });

  it("captures a committed Aggregate reactor Event once in production order", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const blackBox = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing),
    );
    try {
      const posted = await blackBox
        .asGuest()
        .post(
          CreateProjectSchema,
          create(CreateProjectSchema, { project, name: "reactor-output" }),
        );
      expect(posted.kind).toBe("ok");
      const events = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (candidate) => candidate.length >= 3,
      );
      expect(
        AnyPacker.tryUnpack(producedMessage(events[0], "ProjectCreated"), ProjectCreatedSchema),
      ).toMatchObject({ project, name: "reactor-output" });
      expect(
        AnyPacker.tryUnpack(
          producedMessage(events[1], "reacted ProjectScheduled"),
          ProjectScheduledSchema,
        ),
      ).toEqual(create(ProjectScheduledSchema, { project, status: "reacted" }));
      expect(
        events.filter(
          (event) =>
            event.message !== undefined &&
            AnyPacker.tryUnpack(event.message, ProjectScheduledSchema)?.status === "reacted",
        ),
      ).toHaveLength(1);
    } finally {
      await blackBox.close();
    }
  });

  it("delivers an async domain rejection without capturing it as a committed event", async () => {
    const { project, planning, staffing, portfolio } = ids();
    const deliveredRejections: Event[] = [];
    const blackBox = await ApplicationTestSession.open(
      context(routeTo(portfolio), planning, staffing, deliveredRejections),
    );
    const boundedContext = blackBox.context;
    try {
      const scope = blackBox.asGuest();
      await scope.post(
        CreateProjectSchema,
        create(CreateProjectSchema, { project, name: "roadmap" }),
      );
      await awaitProjectWorkflowStates(boundedContext, project, planning, staffing, portfolio);
      const eventsBeforeRejection = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (events) => events.length === 2,
      );

      await scope.post(
        ScheduleProjectSchema,
        create(ScheduleProjectSchema, { project, status: "rejected" }),
      );
      const rejection = await blackBox.eventually(
        () => deliveredRejections[0],
        (event) => event !== undefined,
      );
      expect(rejection, "ProjectSchedulingRejected envelope is required.").toBeDefined();
      if (rejection === undefined)
        throw new Error("ProjectSchedulingRejected envelope is required.");
      expect(rejection.message, "ProjectSchedulingRejected payload is required.").toBeDefined();
      if (rejection.message === undefined)
        throw new Error("ProjectSchedulingRejected payload is required.");
      expect(AnyPacker.tryUnpack(rejection.message, ProjectSchedulingRejectedSchema)).toEqual(
        create(ProjectSchedulingRejectedSchema, { project }),
      );
      expect(blackBox.assertEvents()).toEqual(eventsBeforeRejection);
    } finally {
      await blackBox.close();
    }
  });
});
