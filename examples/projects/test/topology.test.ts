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

import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";
import { AnyPacker } from "@spine-event-engine/base";
import { SignalEnvelopes } from "@spine-event-engine/core";
import { ActorContextSchema, UserIdSchema } from "@spine-event-engine/proto";
import { CommandService } from "@spine-event-engine/proto/client";
import { TargetFiltersSchema, TargetSchema } from "@spine-event-engine/proto/client";
import { QueryIdSchema, QuerySchema } from "@spine-event-engine/proto/client";
import { QueryService } from "@spine-event-engine/proto/client";
import { TopicIdSchema, TopicSchema } from "@spine-event-engine/proto/client";
import { SubscriptionService } from "@spine-event-engine/proto/client";
import {
  Application,
  ApplicationBuilder,
  ServerEnvironment,
  SignalMetadata,
} from "@spine-event-engine/server";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  CreateProjectSchema,
  EnrollPersonSchema,
} from "../generated/spine/examples/projects/commands_pb.js";
import { ProjectSummarySchema } from "../generated/spine/examples/projects/read_models_pb.js";
import { CreateTaskSchema } from "../generated/spine/examples/projects/commands_pb.js";
import {
  AuditManagerSchema,
  CleanupManagerSchema,
  DueDateManagerSchema,
  NotificationManagerSchema,
  ProjectLifecycleManagerSchema,
  StatusManagerSchema,
  SubscriptionFanoutManagerSchema,
  TaskAssignmentSchema,
  TaskDependencyManagerSchema,
  TaskListSchema,
  WorkloadManagerSchema,
} from "../generated/spine/examples/projects/read_models_pb.js";
import { TaskSchema } from "../generated/spine/examples/projects/entities_pb.js";
import { serverEnvironmentAccess } from "../../../packages/server/dist/server/server-environment.js";

const metadata = new SignalMetadata();

describe("project-management load example", () => {
  it("closes its Application after the endpoint closes", async () => {
    const { startProjectManagementServer } = await import("../dist/src/index.js");
    const closeApplication = vi.spyOn(Application.prototype, "close");
    const server = await startProjectManagementServer({ port: 0 });

    await server.close();

    expect(closeApplication).toHaveBeenCalledOnce();
  });

  it("closes its Application when the requested port is occupied", async () => {
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP port.");
    const { startProjectManagementServer } = await import("../dist/src/index.js");
    const closeApplication = vi.spyOn(Application.prototype, "close");
    closeApplication.mockClear();
    try {
      await expect(
        startProjectManagementServer({ host: "127.0.0.1", port: address.port }),
      ).rejects.toThrow();
      expect(closeApplication).toHaveBeenCalledOnce();
    } finally {
      listener.close();
      closeApplication.mockRestore();
    }
  });

  it("retains environment storage when failed Application cleanup cannot finish", async () => {
    const { startProjectManagementServer } = await import("../dist/src/index.js");
    const buildFailure = new Error("Application build failed");
    const cleanupFailure = new Error("partial Bounded Context close failed");
    const build = vi
      .spyOn(ApplicationBuilder.prototype, "build")
      .mockRejectedValueOnce(buildFailure);
    const closeBuilder = vi
      .spyOn(ApplicationBuilder.prototype, "close")
      .mockRejectedValueOnce(cleanupFailure);
    const closeEnvironment = vi.spyOn(ServerEnvironment.prototype, "close");
    closeEnvironment.mockClear();
    try {
      const failure = await startProjectManagementServer().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([buildFailure, cleanupFailure]);
      expect(closeBuilder).toHaveBeenCalledOnce();
      expect(closeEnvironment).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
      closeBuilder.mockRestore();
      closeEnvironment.mockRestore();
    }
  });

  it("passes one shared weight service to restored TaskAssignment instances", async () => {
    const { createProjectManagementContext } = await import("../dist/src/index.js");
    let weightCalls = 0;
    const weights = {
      weightFor() {
        weightCalls++;
        return 3;
      },
    };
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(createProjectManagementContext(weights))
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    const taskId = "weighted-task";
    const actorContext = create(ActorContextSchema, {
      ...metadata.actorContext({ actor: create(UserIdSchema, { value: "weighted-user" }) }),
      timestamp: metadata.timestamp(),
    });

    try {
      await context.commandBus().post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: CreateTaskSchema,
          message: create(CreateTaskSchema, { id: taskId, projectId: "weighted-project" }),
        }),
      );
      await vi.waitFor(async () => {
        expect(
          await context
            .stand()
            .queryVersioned(TaskSchema, { ids: [taskId] })
            .then((rows) => rows[0]?.state),
        ).toBeDefined();
      });
      await vi.waitFor(async () => {
        expect(
          await context
            .stand()
            .queryVersioned(TaskListSchema, { ids: ["weighted-project"] })
            .then((rows) => rows[0]?.state),
        ).toMatchObject({
          id: "weighted-project",
          name: taskId,
        });
      });
      await context.commandBus().post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: CreateTaskSchema,
          message: create(CreateTaskSchema, { id: taskId, projectId: "weighted-project" }),
        }),
      );
      await vi.waitFor(() => {
        expect(weightCalls).toBe(2);
      });
      await vi.waitFor(async () => {
        expect(
          await context
            .stand()
            .queryVersioned(TaskAssignmentSchema, { ids: [taskId] })
            .then((rows) => rows[0]),
        ).toMatchObject({
          state: { updates: 6 },
          version: { number: 2 },
        });
      });
    } finally {
      await application.close();
    }
  });

  it("uses the default assignment weight for new and restored managers", async () => {
    const { createProjectManagementContext } = await import("../dist/src/index.js");
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(createProjectManagementContext())
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    const taskId = "default-weight-task";
    const actorContext = metadata.actorContext({
      actor: create(UserIdSchema, { value: "default-weight-user" }),
    });

    try {
      for (let index = 0; index < 2; index++) {
        await context.commandBus().post(
          SignalEnvelopes.command({
            context: metadata.commandContext({ actorContext }),
            schema: CreateTaskSchema,
            message: create(CreateTaskSchema, { id: taskId, projectId: "default-project" }),
          }),
        );
        await vi.waitFor(async () => {
          expect(
            await context
              .stand()
              .queryVersioned(TaskSchema, { ids: [taskId] })
              .then((rows) => rows[0]?.state),
          ).toBeDefined();
        });
      }

      await vi.waitFor(async () => {
        expect(
          await context
            .stand()
            .queryVersioned(TaskAssignmentSchema, { ids: [taskId] })
            .then((rows) => rows[0]),
        ).toMatchObject({
          state: { updates: 2 },
          version: { number: 2 },
        });
      });
    } finally {
      await application.close();
    }
  });

  it("routes two task Events to the same project-keyed TaskList row", async () => {
    const { createProjectManagementContext } = await import("../dist/src/index.js");
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(createProjectManagementContext())
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    const projectId = "shared-project";
    const actorContext = metadata.actorContext({
      actor: create(UserIdSchema, { value: "project-list-user" }),
    });
    try {
      for (const taskId of ["shared-task-one", "shared-task-two"]) {
        await context.commandBus().post(
          SignalEnvelopes.command({
            context: metadata.commandContext({ actorContext }),
            schema: CreateTaskSchema,
            message: create(CreateTaskSchema, { id: taskId, projectId }),
          }),
        );
        await vi.waitFor(async () => {
          expect(
            await context
              .stand()
              .queryVersioned(TaskListSchema, { ids: [projectId] })
              .then((rows) => rows[0]?.state),
          ).toMatchObject({
            id: projectId,
            name: taskId,
          });
        });
      }
      await expect(
        context
          .stand()
          .queryVersioned(TaskListSchema, { ids: ["shared-task-one"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await application.close();
    }
  });

  it("provides the generated-domain runtime", () => {
    const modulePath = fileURLToPath(new URL("../dist/src/index.js", import.meta.url));

    expect(existsSync(modulePath)).toBe(true);
  });

  it("registers exactly three aggregates, twenty projections, and ten process managers", async () => {
    const { createProjectManagementContext, projectManagementTopology } =
      await import("../dist/src/index.js");
    expect(projectManagementTopology.aggregates).toHaveLength(3);
    expect(projectManagementTopology.projections).toHaveLength(20);
    expect(projectManagementTopology.processManagers).toHaveLength(10);
    expect(new Set(projectManagementTopology.projections.map((entry) => entry.event))).toEqual(
      new Set(["ProjectCreated", "TaskCreated", "PersonEnrolled"]),
    );
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(createProjectManagementContext())
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    try {
      const repositories = context.registeredRepositories();
      expect(repositories).toHaveLength(33);
      expect(
        repositories.filter((repository) => repository.entityFamily === "aggregate"),
      ).toHaveLength(3);
      expect(
        repositories.filter((repository) => repository.entityFamily === "projection"),
      ).toHaveLength(20);
      expect(
        repositories.filter((repository) => repository.entityFamily === "process-manager"),
      ).toHaveLength(10);
    } finally {
      await application.close();
    }
  });

  it("reacts to real Events in all nine fixed-topology Process Managers", async () => {
    const { createProjectManagementContext } = await import("../dist/src/index.js");
    const environment = ServerEnvironment.newBuilder().build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(createProjectManagementContext())
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    const actorContext = metadata.actorContext({
      actor: create(UserIdSchema, { value: "process-manager-user" }),
    });
    const projectId = "process-project";
    const taskId = "process-task";
    const personId = "process-person";
    const cases = [
      { schema: NotificationManagerSchema, id: projectId },
      { schema: ProjectLifecycleManagerSchema, id: projectId },
      { schema: AuditManagerSchema, id: projectId },
      { schema: SubscriptionFanoutManagerSchema, id: projectId },
      { schema: DueDateManagerSchema, id: taskId },
      { schema: StatusManagerSchema, id: taskId },
      { schema: WorkloadManagerSchema, id: taskId },
      { schema: TaskDependencyManagerSchema, id: taskId },
      { schema: CleanupManagerSchema, id: personId },
    ] as const;
    try {
      await context.commandBus().post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: CreateProjectSchema,
          message: create(CreateProjectSchema, { id: projectId, name: "Process project" }),
        }),
      );
      await context.commandBus().post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: CreateTaskSchema,
          message: create(CreateTaskSchema, { id: taskId, projectId }),
        }),
      );
      await context.commandBus().post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: EnrollPersonSchema,
          message: create(EnrollPersonSchema, { id: personId, displayName: "Process person" }),
        }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      for (const { schema, id } of cases) {
        const persisted = await context
          .stand()
          .queryVersioned(schema, { ids: [id] })
          .then((rows) => rows[0]);
        expect(persisted, schema.typeName).toMatchObject({
          state: { id, updates: 1 },
          version: { number: 1 },
        });
      }
    } finally {
      await application.close();
    }
  });

  it("uses real local gRPC command, query, and subscription paths", async () => {
    const { startProjectManagementServer } = await import("../dist/src/index.js");
    const server = await startProjectManagementServer({ host: "127.0.0.1", port: 0 });
    const session = new Http2SessionManager(server.baseUrl);
    const transport = createGrpcTransport({ baseUrl: server.baseUrl, sessionManager: session });
    const commands = createClient(CommandService, transport);
    const queries = createClient(QueryService, transport);
    const subscriptions = createClient(SubscriptionService, transport);
    const id = "project-grpc";
    const actorContext = create(ActorContextSchema, {
      ...metadata.actorContext({ actor: create(UserIdSchema, { value: "load-user" }) }),
      timestamp: metadata.timestamp(),
    });
    const subscription = await subscriptions.subscribe(createTopic(id, actorContext));
    const controller = new AbortController();
    const updates = subscriptions
      .activate(subscription, { signal: controller.signal })
      [Symbol.asyncIterator]();
    const ready = await updates.next();
    expect(ready.done).toBe(false);
    if (ready.done) throw new Error("Expected subscription activation acknowledgement.");
    expect(ready.value.subscription?.id?.value).toBe(subscription.id?.value);
    expect(ready.value.response?.status?.status.case).toBe("ok");
    expect(ready.value.update.case).toBeUndefined();
    const nextUpdate = updates.next();

    try {
      const acknowledgement = await commands.post(
        SignalEnvelopes.command({
          context: metadata.commandContext({ actorContext }),
          schema: CreateProjectSchema,
          message: create(CreateProjectSchema, { id, name: "gRPC project" }),
        }),
      );
      expect(acknowledgement.status?.status.case).toBe("ok");

      const response = await readEventually(queries, id, actorContext);
      const summary = response.message
        .map((row) =>
          row.state === undefined
            ? undefined
            : AnyPacker.tryUnpack(row.state, ProjectSummarySchema),
        )
        .find((candidate) => candidate?.id === id);
      expect(summary?.name).toBe("gRPC project");

      const update = await nextUpdate;
      expect(update.done).toBe(false);
      if (update.done) throw new Error("Expected a ProjectSummary update.");
      expect(update.value.update.case).toBe("entityUpdates");
      if (update.value.update.case === "entityUpdates")
        expect(
          update.value.update.value.update.some(
            (row) =>
              row.kind.case === "state" &&
              AnyPacker.tryUnpack(row.kind.value, ProjectSummarySchema)?.id === id,
          ),
        ).toBe(true);
    } finally {
      controller.abort();
      await updates.return?.();
      session.abort();
      await server.close();
    }
  }, 15_000);
});

async function readEventually(
  queries: ReturnType<typeof createClient<typeof QueryService>>,
  id: string,
  actorContext: ReturnType<typeof metadata.actorContext>,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await queries.read(createQuery(id, actorContext));
    if (response.response?.status?.status.case === "ok" && response.message.length > 0)
      return response;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`ProjectSummary ${id} was not visible within 5000ms.`);
}

function createQuery(id: string, actorContext: ReturnType<typeof metadata.actorContext>) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: `query-${id}-${String(Date.now())}` }),
    target: create(TargetSchema, {
      type: ProjectSummarySchema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          idFilter: {
            id: [AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }))],
          },
        }),
      },
    }),
    context: actorContext,
  });
}

function createTopic(id: string, actorContext: ReturnType<typeof metadata.actorContext>) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: `project-topic-${id}` }),
    target: [
      create(TargetSchema, {
        type: ProjectSummarySchema.typeName,
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, {
            idFilter: {
              id: [AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }))],
            },
          }),
        },
      }),
    ],
    context: actorContext,
  });
}
