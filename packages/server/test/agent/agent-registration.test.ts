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

import { clone, create, toBinary, type Message } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { AnySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AiModel, AiRegistry, ModelRef, type HistoryPage } from "@spine-event-engine/ai";
import { AnyPacker, SignalEnvelopes } from "@spine-event-engine/core";
import { Time } from "@spine-event-engine/core/time";
// prettier-ignore
import {
  CommandDispatchedToHandlerSchema,
  EntityStateChangedSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { EntityTypeNameSchema } from "@spine-event-engine/proto/generated/spine/system/server/entity_type_pb.js";
import {
  AgentHistoryEntrySchema,
  AgentIdSchema,
  AgentHistoryCursorSchema,
  type AgentHistoryCursor,
  AiContentDigestSchema,
  AiOperationIdSchema,
  ConversationIdSchema,
  ConversationRecordIdSchema,
  ConversationRecordSchema,
  GenerationRequestSchema,
  ModelCallAbandonedRecordSchema,
  ModelRequestRecordSchema,
} from "@spine-event-engine/proto/agent";
import {
  ActorContextSchema,
  EventIdSchema,
  CommandContextSchema,
  EventContextSchema,
  EventSchema,
  MessageIdSchema,
  TenantIdSchema,
  type Event,
} from "@spine-event-engine/proto";
import { InMemoryStorageFactory, type StorageFactory } from "@spine-event-engine/storage";
import { AgentHistoryStorageFactories } from "@spine-event-engine/storage/provider";
import type {
  AgentCommitInput,
  AgentHistoryStorage,
  AgentHistoryStorageInput,
  EntityCommitStorage,
  EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../../src/entity/entity.js";
import { BoundedContext, type BoundedContextBuilder } from "../../src/context/bounded-context.js";
import { Application } from "../../src/server/application.js";
import type { TenantIndex } from "../../src/context/tenant-index.js";
import { TestTenantIndex, requireTenantDirectory } from "../tenant-index-fixture.js";
import { Repository } from "../../src/repository/repository.js";
import { repositoryAccess } from "../../src/repository/repository.js";
import { readAgentHistoryPage } from "../../src/testing/index.js";
import { ReadSideFilter, type ReadSideContext } from "../../src/stand/read-side-filter.js";
import { serverTestFixturesProtoModule } from "../../test-fixtures/generated/proto-module.js";
void serverTestFixturesProtoModule;
import { EnvironmentType } from "../../src/server/environment.js";
import { ServerEnvironment } from "../../src/server/server-environment.js";
import { HandlerMetadataValues } from "../../src/handler/handler-metadata.js";
import {
  SupportReplyAgentIdSchema,
  type SupportReplyAgentId,
  SupportReplyAgentStateSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  DraftSupportReplySchema,
  type DraftSupportReply,
} from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  ProposedSupportReplySchema,
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
} from "../../test-fixtures/generated/entity-metadata/support_ai_types_pb.js";
import {
  SupportReplyDraftedSchema,
  type SupportReplyDrafted,
} from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import { InternalProjectQueueSchema } from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { modelRequest } from "../../../storage/test/entity/agent-history-fixtures.js";

class WaitingSupportAgent extends Agent<SupportReplyAgentId, typeof SupportReplyAgentStateSchema> {
  static latest: WaitingSupportAgent | undefined;
  static entered: (() => void) | undefined;
  static gate: Promise<void> | undefined;
  static invokeAfterWait = false;

  async draft(command: DraftSupportReply): Promise<SupportReplyDrafted> {
    WaitingSupportAgent.latest = this;
    WaitingSupportAgent.entered?.();
    if (command.question === "Wait for service") await WaitingSupportAgent.gate;
    if (command.question === "Wait for service" && WaitingSupportAgent.invokeAfterWait)
      await this.ai.invoke(proposal, {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "late-support" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: this.id.ticketNumber }),
          customerQuestion: command.question,
        }),
      });
    this.update((state) => Object.assign(state, { id: this.id, proposedReply: "Ready" }));
    return create(SupportReplyDraftedSchema, { agent: this.id, reply: "Ready" });
  }

  readBoundHistory(): Promise<HistoryPage<Event>> {
    return this.domainEventHistory({ pageSize: 1 });
  }
}

function waitingRepository(withModel = false) {
  return new Repository({
    entityType: WaitingSupportAgent,
    schema: SupportReplyAgentStateSchema,
    handlers: HandlerMetadataValues.defineArity(
      WaitingSupportAgent,
      SupportReplyAgentStateSchema,
      (builder) => [builder.assign(DraftSupportReplySchema, "draft")],
      [
        {
          kind: "command-assignment",
          methodName: "draft",
          parameterCount: 1,
          origin: "domestic",
          outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
        },
      ],
    ),
    ai: { models: withModel ? [proposal] : [] },
    events: [SupportReplyDraftedSchema],
  });
}

class FailingAgentReadFactory extends InMemoryStorageFactory {
  createdHistory = 0;
  closedHistory = 0;

  protected override createAgentHistoryStorage<Id>(
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id> {
    this.createdHistory += 1;
    const storage = super.createAgentHistoryStorage(input);
    const close = storage.close.bind(storage);
    storage.read = () => Promise.reject(new Error("history provider unavailable"));
    storage.close = () => {
      this.closedHistory += 1;
      close();
    };
    return storage;
  }
}

class CountingAgentHistoryFactory extends InMemoryStorageFactory {
  failNextHistory = false;
  historyOpens = 0;
  historyCloses = 0;

  protected override createAgentHistoryStorage<Id>(
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id> {
    if (this.failNextHistory) {
      this.failNextHistory = false;
      throw new Error("Agent history acquisition failed");
    }
    const storage = super.createAgentHistoryStorage(input);
    const close = storage.close.bind(storage);
    this.historyOpens += 1;
    storage.close = () => {
      this.historyCloses += 1;
      close();
    };
    return storage;
  }
}

class GatedProtectedAgentHistoryFactory extends CountingAgentHistoryFactory {
  armed = false;
  #entered!: () => void;
  #release!: () => void;
  #domainEventAppended!: () => void;

  /**
   * Resolves after the handler's domain Event is committed to Agent history.
   */
  readonly domainEventAppended = new Promise<void>((resolve) => {
    this.#domainEventAppended = resolve;
  });

  readonly entered = new Promise<void>((resolve) => {
    this.#entered = resolve;
  });
  readonly gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  /**
   * Signals the test only after the atomic Agent commit includes its domain Event.
   */
  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    const commitAgent = storage.commitAgent.bind(storage);
    storage.commitAgent = async <Id, State extends Message>(
      transition: AgentCommitInput<Id, State>,
    ) => {
      await commitAgent(transition);
      if (transition.historyEntries?.some((entry) => entry.item.case === "domainEvent"))
        this.#domainEventAppended();
    };
    return storage;
  }

  protected override createAgentHistoryStorage<Id>(
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id> {
    const storage = super.createAgentHistoryStorage(input);
    const read = storage.read.bind(storage);
    storage.read = async (request) => {
      if (this.armed) {
        this.#entered();
        await this.gate;
      }
      return read(request);
    };
    return storage;
  }

  release(): void {
    this.#release();
  }
}

const ai = (defaultModel?: ModelRef, deadlineMs = 1_000) =>
  AiRegistry.create({
    defaultModels: defaultModel === undefined ? {} : { generation: defaultModel },
    invocationLimits: {
      operations: 1,
      modelRequests: 1,
      toolCalls: 0,
      recordedReads: 1,
      deadlineMs,
      totalInputBytes: 4000,
      totalOutputBytes: 4000,
    },
  });

const proposal = AiModel.define({
  name: "draft-support-reply",
  version: "v1",
  kind: "generation",
  input: SupportTicketFactsSchema,
  output: ProposedSupportReplySchema,
  instructions: "Draft a reply for human review.",
  outputMode: "prompt-and-validate",
  limits: {
    modelRequests: 1,
    toolCalls: 0,
    deadlineMs: 1000,
    maxInputBytes: 4000,
    maxOutputBytes: 4000,
    maxOutputTokens: 100,
  },
});

async function collectHistoryIds<T>(
  read: (cursor?: AgentHistoryCursor) => Promise<HistoryPage<T>>,
  key: (item: T) => string,
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: AgentHistoryCursor | undefined;
  for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
    const page = await read(cursor);
    ids.push(...page.items.map(key));
    if (page.nextCursor === undefined) return ids;
    expect(page.nextCursor.value).not.toBe(cursor?.value);
    cursor = page.nextCursor;
  }
  throw new Error("Agent history did not reach an older-page boundary.");
}

function configureStorage(factory: StorageFactory): ServerEnvironment {
  return ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use({ storageFactory: factory });
    })
    .build();
}

const applications: Application[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((application) => application.close()));
});

async function buildContext(
  builder: BoundedContextBuilder,
  environment: ServerEnvironment,
  index: TenantIndex = new TestTenantIndex(),
): Promise<BoundedContext> {
  const application = await Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(index)
    .add(builder)
    .build();
  applications.push(application);
  const [context] = application.contexts();
  if (context === undefined) throw new Error("Expected the Agent Bounded Context.");
  return context;
}

describe("Agent registration readiness", () => {
  it("inherits environment AI and accepts a Bounded Context override", async () => {
    const inherited = ai();
    const override = ai();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ ai: inherited });
      })
      .build();
    expect(environment.ai).toBe(inherited);
    const first = await buildContext(
      BoundedContext.singleTenant("InheritedAgentAi")
        .persistSystemEvents()
        .add(waitingRepository()),
      environment,
    );
    await first.close();
    const second = await buildContext(
      BoundedContext.singleTenant("OverriddenAgentAi")
        .withAi(override)
        .persistSystemEvents()
        .add(waitingRepository()),
      ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ ai: inherited });
        })
        .build(),
    );
    await second.close();
  });

  it("still rejects Agent registration without environment or Bounded Context AI", async () => {
    const environment = configureStorage(new InMemoryStorageFactory());
    await expect(
      buildContext(
        BoundedContext.singleTenant("MissingAgentAi")
          .persistSystemEvents()
          .add(waitingRepository()),
        environment,
      ),
    ).rejects.toThrow("Agent registration requires an AI registry.");
  });

  it("drains protected Agent history reads and rejects an old Agent after rebind", async () => {
    const observed: ReadSideContext[] = [];
    class ProtectedReplyPolicy extends ReadSideFilter<typeof SupportReplyDraftedSchema> {
      constructor() {
        super(SupportReplyDraftedSchema);
      }
      filter(
        event: import("../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js").SupportReplyDrafted,
        read: ReadSideContext,
      ) {
        observed.push(read);
        event.reply = "Protected visible";
        return event;
      }
    }
    const factory = new GatedProtectedAgentHistoryFactory();
    const environment = configureStorage(factory);
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("ProtectedAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured)
        .addReadSideFilter(new ProtectedReplyPolicy()),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-protected-history" });
    await context.commandBus().post(
      SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Draft" }),
        context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
      }),
    );
    await factory.domainEventAppended;
    factory.armed = true;
    const agent = WaitingSupportAgent.latest;
    if (agent === undefined) throw new Error("Expected live Agent.");
    const admitted = agent.readBoundHistory();
    await factory.entered;
    const closing = repositoryAccess.clearRuntime(configured);
    expect(factory.historyCloses).toBe(0);
    await expect(agent.readBoundHistory()).rejects.toThrow("active runtime");
    factory.release();
    const page = await admitted;
    expect(page.items).toHaveLength(1);
    const entry = page.items[0];
    if (entry?.message === undefined) throw new Error("Expected a retained domain Event.");
    expect(AnyPacker.unpack(entry.message, SupportReplyDraftedSchema).reply).toBe(
      "Protected visible",
    );
    expect(observed[0]?.producingContext).toBe(context);
    expect(observed[0]?.principal).toBeUndefined();
    expect(observed[0]?.actorContext).toBeUndefined();
    await closing;
    expect(factory.historyCloses).toBe(1);
    await context.close();
    const rebound = await buildContext(
      BoundedContext.singleTenant("ProtectedAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      configureStorage(factory),
    );
    try {
      await expect(agent.readBoundHistory()).rejects.toThrow("active runtime");
    } finally {
      await rebound.close();
    }
  });

  it("closes retained Agent history after public reads fail", async () => {
    const factory = new FailingAgentReadFactory();
    const environment = configureStorage(factory);
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("FailingAgentReads")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-failing" });
    try {
      const historyCloses = factory.closedHistory;
      await expect(configured.agentHistory(id, {}).fullHistory({ pageSize: 1 })).rejects.toThrow(
        "history provider unavailable",
      );
      await expect(configured.agentHistory(id, {}).fullHistory({ pageSize: 1 })).rejects.toThrow(
        "history provider unavailable",
      );
      expect(factory.createdHistory).toBe(1);
      expect(factory.closedHistory).toBe(historyCloses);
    } finally {
      await context.close();
    }
    expect(factory.closedHistory).toBe(1);
  });

  it("shares retained Agent audit history across public and testing reads by tenant", async () => {
    const factory = new CountingAgentHistoryFactory();
    const environment = configureStorage(factory);
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.multiTenant("SharedAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-shared-history" });
    const tenantA = create(TenantIdSchema, { kind: { case: "value", value: "tenant-A" } });
    const tenantB = create(TenantIdSchema, { kind: { case: "value", value: "tenant-B" } });
    await requireTenantDirectory(context.tenantIndex).keep(tenantA);
    await requireTenantDirectory(context.tenantIndex).keep(tenantB);
    const before = factory.historyOpens;
    try {
      const reader = configured.agentHistory(id, { tenantId: tenantA });
      expect(await reader.fullHistory({ pageSize: 1 })).toEqual({ items: [] });
      expect(await reader.fullHistory({ pageSize: 1 })).toEqual({ items: [] });
      expect(
        await repositoryAccess.agentHistory(
          configured,
          id,
          { kind: "full" },
          { count: 1 },
          tenantA,
        ),
      ).toMatchObject({ entries: [] });
      expect(factory.historyOpens).toBe(before + 1);
      configured.setStateHistoryEnabled(true);
      expect(await reader.fullHistory({ pageSize: 1 })).toEqual({ items: [] });
      expect(factory.historyOpens).toBe(before + 1);
      expect(
        await configured.agentHistory(id, { tenantId: tenantB }).fullHistory({ pageSize: 1 }),
      ).toEqual({ items: [] });
      expect(factory.historyOpens).toBe(before + 2);
      expect(factory.historyCloses).toBe(0);
    } finally {
      await context.close();
    }
    expect(factory.historyCloses).toBe(factory.historyOpens);
  });

  it("retries Agent audit-history creation after a failed first acquisition", async () => {
    const factory = new CountingAgentHistoryFactory();
    const environment = configureStorage(factory);
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("RetryAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-retry-history" });
    factory.failNextHistory = true;
    try {
      await expect(configured.agentHistory(id, {}).fullHistory({ pageSize: 1 })).rejects.toThrow(
        "Agent history acquisition failed",
      );
      expect(factory.historyOpens).toBe(0);
      expect(await configured.agentHistory(id, {}).fullHistory({ pageSize: 1 })).toEqual({
        items: [],
      });
      expect(factory.historyOpens).toBe(1);
    } finally {
      await context.close();
    }
    expect(factory.historyCloses).toBe(1);
  });

  it("cancels empty Agent history before or during tenant admission without opening storage", async () => {
    const factory = new CountingAgentHistoryFactory();
    const environment = configureStorage(factory);
    const base = new TestTenantIndex();
    let entered!: () => void;
    let release!: () => void;
    const admissionEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pause = false;
    const index = {
      contains: async (tenant: import("@spine-event-engine/proto").TenantId) => {
        if (pause) {
          entered();
          await gate;
        }
        return base.contains(tenant);
      },
      all: () => base.all(),
      page: (request: import("../../src/context/tenant-index.js").TenantIndexRead) =>
        base.page(request),
      keep: (tenant: import("@spine-event-engine/proto").TenantId) => base.keep(tenant),
      remove: (tenant: import("@spine-event-engine/proto").TenantId) => base.remove(tenant),
      registeredAmong: (ids: readonly import("@spine-event-engine/proto").TenantId[]) =>
        base.registeredAmong(ids),
      onAdded: (callback: import("../../src/context/tenant-index.js").TenantIndexCallback) =>
        base.onAdded(callback),
      onRemoved: (callback: import("../../src/context/tenant-index.js").TenantIndexCallback) =>
        base.onRemoved(callback),
      close: () => base.close(),
    };
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.multiTenant("CanceledAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      environment,
      index,
    );
    const tenantId = create(TenantIdSchema, { kind: { case: "value", value: "tenant-A" } });
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-canceled-history" });
    const conversation = create(ConversationIdSchema, { value: "T-canceled-conversation" });
    await requireTenantDirectory(context.tenantIndex).keep(tenantId);
    try {
      const canceled = new AbortController();
      canceled.abort();
      const reader = configured.agentHistory(id, { tenantId, signal: canceled.signal });
      const calls = [
        reader.fullHistory({ pageSize: 1 }),
        reader.conversationHistory({ pageSize: 1, conversation }),
        reader.systemEventHistory({ pageSize: 1 }),
        reader.domainEventHistory({ pageSize: 1 }),
      ];
      for (const call of calls) await expect(call).rejects.toMatchObject({ code: Code.Canceled });
      expect(factory.historyOpens).toBe(0);
      const during = new AbortController();
      pause = true;
      const pending = configured
        .agentHistory(id, { tenantId, signal: during.signal })
        .fullHistory({ pageSize: 1 });
      await admissionEntered;
      during.abort();
      release();
      await expect(pending).rejects.toMatchObject({ code: Code.Canceled });
      expect(factory.historyOpens).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("isolates public Agent history by tenant and detaches returned entries", async () => {
    const observed: ReadSideContext[] = [];
    const conversationReads: ReadSideContext[] = [];
    class DropPrivateReply extends ReadSideFilter<typeof SupportReplyDraftedSchema> {
      constructor() {
        super(SupportReplyDraftedSchema);
      }
      filter(
        event: import("../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js").SupportReplyDrafted,
      ) {
        return event.reply === "Private" ? null : event;
      }
    }
    class RedactReply extends ReadSideFilter<typeof SupportReplyDraftedSchema> {
      constructor() {
        super(SupportReplyDraftedSchema);
      }
      filter(
        event: import("../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js").SupportReplyDrafted,
        context: ReadSideContext,
      ) {
        expect(context.operation.kind).toBe("history");
        observed.push(context);
        event.reply = "Visible reply";
        return event;
      }
    }
    class CaptureConversation extends ReadSideFilter<typeof ConversationRecordSchema> {
      constructor() {
        super(ConversationRecordSchema);
      }
      filter(
        record: import("@spine-event-engine/proto/agent").ConversationRecord,
        facts: ReadSideContext,
      ) {
        conversationReads.push(facts);
        return record;
      }
    }
    const factory = new InMemoryStorageFactory();
    const environment = configureStorage(factory);
    const baseIndex = new TestTenantIndex();
    let pauseAdmission = false;
    let entered!: () => void;
    let release!: () => void;
    const admissionEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const index = {
      contains: async (tenant: import("@spine-event-engine/proto").TenantId) => {
        if (pauseAdmission) {
          pauseAdmission = false;
          entered();
          await gate;
        }
        return baseIndex.contains(tenant);
      },
      all: () => baseIndex.all(),
      page: (request: import("../../src/context/tenant-index.js").TenantIndexRead) =>
        baseIndex.page(request),
      keep: (tenant: import("@spine-event-engine/proto").TenantId) => baseIndex.keep(tenant),
      remove: (tenant: import("@spine-event-engine/proto").TenantId) => baseIndex.remove(tenant),
      registeredAmong: (ids: readonly import("@spine-event-engine/proto").TenantId[]) =>
        baseIndex.registeredAmong(ids),
      onAdded: (callback: import("../../src/context/tenant-index.js").TenantIndexCallback) =>
        baseIndex.onAdded(callback),
      onRemoved: (callback: import("../../src/context/tenant-index.js").TenantIndexCallback) =>
        baseIndex.onRemoved(callback),
      close: () => baseIndex.close(),
    };
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.multiTenant("TenantAgentReads")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured)
        .addReadSideFilter(new DropPrivateReply())
        .addReadSideFilter(new RedactReply())
        .addReadSideFilter(new CaptureConversation()),
      environment,
      index,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-shared" });
    const tenantA = create(TenantIdSchema, { kind: { case: "value", value: "tenant-A" } });
    const tenantB = create(TenantIdSchema, { kind: { case: "value", value: "tenant-B" } });
    await requireTenantDirectory(context.tenantIndex).keep(tenantA);
    await requireTenantDirectory(context.tenantIndex).keep(tenantB);
    const actorContext = create(ActorContextSchema);
    const signal = new AbortController().signal;
    const scope = {
      tenantId: tenantA,
      actorContext,
      reader: {
        principal: { id: "reviewer-1" },
        authorityFacts: { roles: ["support"], permitted: true },
      },
      signal,
    };
    const reader = configured.agentHistory(id, scope);
    scope.tenantId = tenantB;
    scope.reader.principal.id = "changed";
    scope.reader.authorityFacts.roles.push("admin");
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "TenantAgentReads", multitenant: true, tenantId: tenantA },
      stateTypeName: SupportReplyAgentStateSchema.typeName,
      idText: (id: SupportReplyAgentId) =>
        Buffer.from(toBinary(AnySchema, AnyPacker.pack(SupportReplyAgentIdSchema, id))).toString(
          "base64",
        ),
      agent: (value: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeName: SupportReplyAgentStateSchema.typeName,
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, value),
        }),
    });
    try {
      const occurredAt = create(TimestampSchema, { seconds: 1n });
      const event = create(EventSchema, {
        id: create(EventIdSchema, { value: "tenant-event" }),
        message: AnyPacker.pack(
          SupportReplyDraftedSchema,
          create(SupportReplyDraftedSchema, { agent: id, reply: "Ready for review" }),
        ),
        context: create(EventContextSchema, { timestamp: occurredAt }),
      });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: occurredAt,
          item: { case: "domainEvent", value: event },
        }),
      );
      const privateAt = create(TimestampSchema, { seconds: 3n });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: privateAt,
          item: {
            case: "domainEvent",
            value: create(EventSchema, {
              id: create(EventIdSchema, { value: "private-event" }),
              message: AnyPacker.pack(
                SupportReplyDraftedSchema,
                create(SupportReplyDraftedSchema, { agent: id, reply: "Private" }),
              ),
              context: create(EventContextSchema, { timestamp: privateAt }),
            }),
          },
        }),
      );
      const conversation = create(ConversationIdSchema, { value: "tenant-draft" });
      const recordAt = create(TimestampSchema, { seconds: 2n });
      const record = create(ConversationRecordSchema, {
        id: create(ConversationRecordIdSchema, { value: "tenant-request" }),
        conversation,
        operation: create(AiOperationIdSchema, { value: "draft-support" }),
        whenOccurred: recordAt,
        content: AnyPacker.pack(
          GenerationRequestSchema,
          create(GenerationRequestSchema, {
            input: AnyPacker.pack(
              DraftSupportReplySchema,
              create(DraftSupportReplySchema, { agent: id, question: "Delivery?" }),
            ),
            instructions: "Draft for review.",
            outputSchemaJson: "{}",
            promptJson: "[]",
            digest: create(AiContentDigestSchema, { value: "a".repeat(64) }),
          }),
        ),
      });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: recordAt,
          item: { case: "conversationRecord", value: record },
        }),
      );
      const olderRecord = clone(ConversationRecordSchema, record);
      olderRecord.id = create(ConversationRecordIdSchema, { value: "tenant-older-request" });
      olderRecord.whenOccurred = create(TimestampSchema, { seconds: 0n });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: olderRecord.whenOccurred,
          item: { case: "conversationRecord", value: olderRecord },
        }),
      );
      const removed = await reader.domainEventHistory({ pageSize: 1 });
      expect(removed.items).toEqual([]);
      if (removed.nextCursor === undefined)
        throw new Error("Expected original continuation after removal.");
      const first = await reader.domainEventHistory({ pageSize: 1, cursor: removed.nextCursor });
      expect(first.items.map((item) => item.id?.value)).toEqual(["tenant-event"]);
      const visible = first.items[0]?.message;
      if (visible === undefined) throw new Error("Expected domain Event payload.");
      expect(AnyPacker.unpack(visible, SupportReplyDraftedSchema).reply).toBe("Visible reply");
      expect(observed[0]?.principal?.id).toBe("reviewer-1");
      expect(observed[0]?.authorityFacts).toEqual({ roles: ["support"], permitted: true });
      expect(observed[0]?.actorContext).toEqual(actorContext);
      expect(observed[0]?.effectiveTenant).toEqual(tenantA);
      expect(observed[0]?.signal).toBe(signal);
      const returnedId = first.items[0]?.id;
      if (returnedId === undefined) throw new Error("Expected returned Event ID.");
      returnedId.value = "locally-mutated";
      expect(
        (await reader.domainEventHistory({ pageSize: 1, cursor: removed.nextCursor })).items[0]?.id
          ?.value,
      ).toBe("tenant-event");
      expect(
        (await reader.conversationHistory({ pageSize: 1, conversation })).items[0]?.id?.value,
      ).toBe("tenant-request");
      const firstConversation = await reader.conversationHistory({ pageSize: 1, conversation });
      if (firstConversation.nextCursor === undefined) throw new Error("Expected continuation.");
      const cursor = clone(AgentHistoryCursorSchema, firstConversation.nextCursor);
      const expectedCursor = cursor.value;
      pauseAdmission = true;
      const secondReading = reader.conversationHistory({
        pageSize: 1,
        conversation,
        cursor,
      });
      await admissionEntered;
      cursor.value = "caller-mutated-cursor";
      release();
      const secondConversation = await secondReading;
      expect(secondConversation.items.map((item) => item.id?.value)).toEqual([
        "tenant-older-request",
      ]);
      const operation = conversationReads.at(-1)?.operation;
      expect(operation?.kind).toBe("history");
      if (operation?.kind === "history" && operation.history.source === "agent") {
        expect(operation.history.request.cursor?.value).toEqual(expectedCursor);
      }
      expect(secondConversation.nextCursor).toBeUndefined();
      await expect(
        configured.agentHistory(id, { tenantId: tenantB }).conversationHistory({
          pageSize: 1,
          conversation,
          cursor: firstConversation.nextCursor,
        }),
      ).rejects.toThrow("Invalid Agent history cursor");
      expect(
        await configured.agentHistory(id, { tenantId: tenantB }).fullHistory({ pageSize: 1 }),
      ).toEqual({ items: [] });
      expect(() => configured.agentHistory(id, {})).toThrow("requires tenantId");
      expect(() =>
        configured.agentHistory(create(TenantIdSchema) as unknown as SupportReplyAgentId, {
          tenantId: tenantA,
        }),
      ).toThrow("requires a");
      expect(() =>
        configured.agentHistory(id, null as unknown as { tenantId?: typeof tenantA }),
      ).toThrow("explicit scope");
      await expect(
        reader.conversationHistory({
          pageSize: 1,
          conversation: create(ConversationIdSchema),
        }),
      ).rejects.toThrow("requires a ConversationId");
    } finally {
      storage.close();
      await context.close();
    }
  });

  it("withholds internal Entity System Events before outward Agent history paging", async () => {
    const factory = new InMemoryStorageFactory();
    const environment = configureStorage(factory);
    const repository = waitingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("InternalAgentHistory")
        .withAi(ai())
        .persistSystemEvents()
        .add(repository),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-internal-history" });
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "InternalAgentHistory", multitenant: false },
      stateTypeName: SupportReplyAgentStateSchema.typeName,
      idText: (id: SupportReplyAgentId) =>
        Buffer.from(toBinary(AnySchema, AnyPacker.pack(SupportReplyAgentIdSchema, id))).toString(
          "base64",
        ),
      agent: (value: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeName: SupportReplyAgentStateSchema.typeName,
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, value),
        }),
    });
    const occurred = (seconds: number) => create(TimestampSchema, { seconds: BigInt(seconds) });
    const internalEvent = create(EventSchema, {
      id: create(EventIdSchema, { value: "internal-update" }),
      context: create(EventContextSchema, { timestamp: occurred(6) }),
      message: AnyPacker.pack(
        EntityStateChangedSchema,
        create(EntityStateChangedSchema, {
          entity: create(MessageIdSchema, {
            typeName: InternalProjectQueueSchema.typeName,
          }),
          newState: AnyPacker.pack(
            InternalProjectQueueSchema,
            create(InternalProjectQueueSchema, { id: "queue-1", queue: "ready" }),
          ),
        }),
      ),
    });
    const publicEvent = create(EventSchema, {
      id: create(EventIdSchema, { value: "public-domain" }),
      context: create(EventContextSchema, { timestamp: occurred(2) }),
      message: AnyPacker.pack(
        SupportReplyDraftedSchema,
        create(SupportReplyDraftedSchema, { agent: id, reply: "Ready" }),
      ),
    });
    try {
      for (const [seconds, item] of [
        [6, { case: "systemEvent", value: internalEvent }],
        [
          5,
          {
            case: "modelRequest",
            value: (() => {
              const request = modelRequest("internal-source", occurred(5));
              if (request.item.case !== "modelRequest") throw new Error("Expected model request.");
              return create(ModelRequestRecordSchema, {
                ...request.item.value,
                source: { case: "event", value: internalEvent },
              });
            })(),
          },
        ],
        [
          4,
          {
            case: "abandonment",
            value: create(ModelCallAbandonedRecordSchema, {
              id: "abandoned-internal",
              call: create(AiOperationIdSchema, { value: "internal-source" }),
              conversation: create(ConversationIdSchema, { value: "internal-source" }),
              whenAbandoned: occurred(4),
              source: { case: "event", value: internalEvent },
            }),
          },
        ],
        [2, { case: "domainEvent", value: publicEvent }],
      ] as const) {
        await storage.append(
          id,
          create(AgentHistoryEntrySchema, {
            whenOccurred: occurred(seconds),
            item,
          }),
        );
      }
      const reader = repository.agentHistory(id, {});
      const first = await reader.fullHistory({ pageSize: 2 });
      expect(first.items).toEqual([]);
      expect(first.nextCursor).toBeDefined();
      if (first.nextCursor === undefined) throw new Error("Expected hidden-page continuation.");
      const second = await reader.fullHistory({ pageSize: 2, cursor: first.nextCursor });
      expect(second.items.map((entry) => entry.item.case)).toEqual(["domainEvent"]);
      expect(second.nextCursor).toBeUndefined();
      expect((await reader.systemEventHistory({ pageSize: 2 })).items).toEqual([]);
      const local = await readAgentHistoryPage(context, repository, id, { pageSize: 4 });
      expect(local.items.map((entry) => entry.item.case)).toEqual([
        "systemEvent",
        "modelRequest",
        "abandonment",
        "domainEvent",
      ]);
    } finally {
      storage.close();
      await context.close();
    }
  });

  it("pages more than 100 retained typed entries across every public history view", async () => {
    const factory = new InMemoryStorageFactory();
    const environment = configureStorage(factory);
    const configured = waitingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("PagedAgentReads")
        .withAi(ai())
        .persistSystemEvents()
        .add(configured),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-paged" });
    const conversation = create(ConversationIdSchema, { value: "paged-draft" });
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "PagedAgentReads", multitenant: false },
      stateTypeName: SupportReplyAgentStateSchema.typeName,
      idText: (id: SupportReplyAgentId) =>
        Buffer.from(toBinary(AnySchema, AnyPacker.pack(SupportReplyAgentIdSchema, id))).toString(
          "base64",
        ),
      agent: (value: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeName: SupportReplyAgentStateSchema.typeName,
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, value),
        }),
    });
    let nanos = 0;
    const previousTime = Time.setProvider({
      currentTime: () => create(TimestampSchema, { seconds: 1_782_979_201n, nanos: nanos++ }),
    });
    const fullExpected: string[] = [];
    const domainExpected: string[] = [];
    const systemExpected: string[] = [];
    const conversationExpected: string[] = [];
    try {
      const command = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Delivery?" }),
        context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
      });
      for (let index = 0; index < 121; index += 1) {
        const suffix = index.toString().padStart(3, "0");
        const domainAt = Time.currentTime();
        const domainId = `domain-${suffix}`;
        const domain = create(EventSchema, {
          id: create(EventIdSchema, { value: domainId }),
          context: create(EventContextSchema, { timestamp: domainAt }),
          message: AnyPacker.pack(
            SupportReplyDraftedSchema,
            create(SupportReplyDraftedSchema, { agent: id, reply: `Draft ${suffix}` }),
          ),
        });
        await storage.append(
          id,
          create(AgentHistoryEntrySchema, {
            whenOccurred: domainAt,
            item: { case: "domainEvent", value: domain },
          }),
        );
        domainExpected.unshift(domainId);
        fullExpected.unshift(`domain:${domainId}`);

        const systemAt = Time.currentTime();
        const systemId = `system-${suffix}`;
        const system = create(EventSchema, {
          id: create(EventIdSchema, { value: systemId }),
          context: create(EventContextSchema, { timestamp: systemAt }),
          message: AnyPacker.pack(
            CommandDispatchedToHandlerSchema,
            create(CommandDispatchedToHandlerSchema, {
              receiver: create(MessageIdSchema, {
                id: AnyPacker.pack(SupportReplyAgentIdSchema, id),
                typeName: SupportReplyAgentStateSchema.typeName,
              }),
              payload: command,
              whenDispatched: systemAt,
              entityType: create(EntityTypeNameSchema, {
                impl: { case: "javaClassName", value: "WaitingSupportAgent" },
              }),
            }),
          ),
        });
        await storage.append(
          id,
          create(AgentHistoryEntrySchema, {
            whenOccurred: systemAt,
            item: { case: "systemEvent", value: system },
          }),
        );
        systemExpected.unshift(systemId);
        fullExpected.unshift(`system:${systemId}`);

        const recordAt = Time.currentTime();
        const recordId = `conversation-${suffix}`;
        const record = create(ConversationRecordSchema, {
          id: create(ConversationRecordIdSchema, { value: recordId }),
          conversation,
          operation: create(AiOperationIdSchema, { value: "draft-support" }),
          whenOccurred: recordAt,
          content: AnyPacker.pack(
            GenerationRequestSchema,
            create(GenerationRequestSchema, {
              input: AnyPacker.pack(
                DraftSupportReplySchema,
                create(DraftSupportReplySchema, { agent: id, question: "Delivery?" }),
              ),
              instructions: "Draft for review.",
              outputSchemaJson: "{}",
              promptJson: "[]",
              digest: create(AiContentDigestSchema, { value: "a".repeat(64) }),
            }),
          ),
        });
        await storage.append(
          id,
          create(AgentHistoryEntrySchema, {
            whenOccurred: recordAt,
            item: { case: "conversationRecord", value: record },
          }),
        );
        conversationExpected.unshift(recordId);
        fullExpected.unshift(`conversation:${recordId}`);
      }
      const reader = configured.agentHistory(id, {});
      const full = await collectHistoryIds(
        (cursor) =>
          reader.fullHistory({ pageSize: 57, ...(cursor === undefined ? {} : { cursor }) }),
        (entry) => {
          if (entry.item.case === "conversationRecord")
            return `conversation:${entry.item.value.id?.value ?? ""}`;
          if (entry.item.case === "systemEvent")
            return `system:${entry.item.value.id?.value ?? ""}`;
          if (entry.item.case === "domainEvent")
            return `domain:${entry.item.value.id?.value ?? ""}`;
          throw new Error("Unexpected Agent history category.");
        },
      );
      const domain = await collectHistoryIds(
        (cursor) =>
          reader.domainEventHistory({ pageSize: 43, ...(cursor === undefined ? {} : { cursor }) }),
        (event) => event.id?.value ?? "",
      );
      const system = await collectHistoryIds(
        (cursor) =>
          reader.systemEventHistory({ pageSize: 43, ...(cursor === undefined ? {} : { cursor }) }),
        (event) => event.id?.value ?? "",
      );
      const records = await collectHistoryIds(
        (cursor) =>
          reader.conversationHistory({
            pageSize: 43,
            conversation,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        (record) => record.id?.value ?? "",
      );
      expect(full).toEqual(fullExpected);
      expect(domain).toEqual(domainExpected);
      expect(system).toEqual(systemExpected);
      expect(records).toEqual(conversationExpected);
      expect(new Set(full).size).toBe(363);
    } finally {
      Time.setProvider(previousTime);
      storage.close();
      await context.close();
    }
  });
});
