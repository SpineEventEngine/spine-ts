/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
import { createHash } from "node:crypto";
import { AiRegistry, Mcp, ModelRef, type AiScope } from "@spine-event-engine/ai";
import type { AiBackendDefinition } from "@spine-event-engine/ai/spi/adapter";
import { AnyPacker } from "@spine-event-engine/base";
import { Time } from "@spine-event-engine/time";
import { ActorContextSchema, CommandIdSchema, MessageIdSchema } from "@spine-event-engine/proto";
import {
  McpServerIdSchema,
  McpToolNameSchema,
  ToolEffect,
  AiOperationIdSchema,
  AiOutcome,
  ConversationIdSchema,
} from "@spine-event-engine/proto/agent";
import { describe, expect, it, vi } from "vitest";
import { AgentLiveBudget } from "../../src/agent/agent-live-budget.js";
import { AgentLiveMcpControls } from "../../src/agent/agent-live-mcp-controls.js";
import { AgentLiveMcpRuntime } from "../../src/agent/agent-live-mcp-runtime.js";
import type { AgentLiveAiAudit } from "../../src/agent/agent-live-ai-audit.js";
import { DraftSupportReplySchema } from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";

const protocolAgentId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-mcp-controls" });
const protocolScope: AiScope = {
  actor: create(ActorContextSchema),
  tenant: { kind: "single-tenant" },
  agent: create(MessageIdSchema, {
    id: AnyPacker.pack(SupportReplyAgentIdSchema, protocolAgentId),
    typeName: SupportReplyDraftSchema.typeName,
  }),
  source: create(MessageIdSchema, {
    id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "mcp-source" })),
    typeName: DraftSupportReplySchema.typeName,
  }),
};
const protocolBackend: AiBackendDefinition = {
  ref: ModelRef.of("support-mcp-control", "v1"),
  kind: "generation",
  supports: () => true,
  resolveIdentity: () => ({
    provider: "fixture",
    account: "support",
    endpoint: "memory",
    model: "support-mcp-control",
  }),
  authorizeUse: () => true,
  connect: (_scope, identity) => ({ model: {}, identity }),
  execute: () => Promise.reject(new Error("Protocol admission test must not execute a model.")),
};

describe("live MCP controls", () => {
  it("rejects incomplete protocol identity, undispatched calls, and stale physical tickets", async () => {
    const controller = new AbortController();
    const controls = new AgentLiveMcpControls({
      scope: protocolScope,
      registry: AiRegistry.create({ defaultModels: {} }),
      backend: protocolBackend,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-protocol" }),
        conversation: create(ConversationIdSchema, { value: "conversation-protocol" }),
      },
      signal: controller.signal,
      budget: new AgentLiveBudget({}),
      audit: { toolStarted: vi.fn(), toolFinished: vi.fn() } as unknown as AgentLiveAiAudit,
      onProposal: vi.fn(),
    });
    const request = { phase: "setup" as const, method: "initialize", inputBytes: 1 };
    await expect(controls.reserveMessage("", request)).rejects.toThrow("identity is empty");
    await expect(controls.reserveMessage("knowledge", { ...request, method: "" })).rejects.toThrow(
      "identity is empty",
    );
    await expect(
      controls.reserveMessage("knowledge", {
        phase: "call",
        method: "tools/call",
        toolCallId: "not-dispatched",
        inputBytes: 1,
      }),
    ).rejects.toThrow("not been dispatched");
    await expect(
      controls.reserveMessage("knowledge", {
        phase: "call",
        method: "tools/call",
        inputBytes: 1,
      }),
    ).rejects.toThrow("not been dispatched");
    const ticket = await controls.reserveMessage("knowledge", request);
    await controls.finishMessage(ticket.id, 0);
    expect(() => {
      controls.onReceived(ticket.id, 1);
    }).toThrow("no longer active");
    await expect(controls.finishMessage(ticket.id, 0)).rejects.toThrow("no longer active");
    controller.abort();
    await expect(controls.reserveMessage("knowledge", request)).rejects.toThrow("closed");
  });

  it("admits a provider tool proposal only once before asynchronous audit", async () => {
    const toolStarted = vi.fn(() => Promise.resolve());
    const controls = new AgentLiveMcpControls({
      scope: protocolScope,
      registry: AiRegistry.create({ defaultModels: {} }),
      backend: protocolBackend,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-duplicate" }),
        conversation: create(ConversationIdSchema, { value: "conversation-duplicate" }),
      },
      signal: new AbortController().signal,
      budget: new AgentLiveBudget({ toolCalls: 2 }),
      audit: { toolStarted, toolFinished: vi.fn() } as unknown as AgentLiveAiAudit,
      onProposal: vi.fn(),
    });
    const proposal = {
      ticketId: "physical-1",
      server: "knowledge",
      tool: "lookup",
      argumentsJson: "{}",
      providerCallId: "provider-call-1",
    };
    const facts = {
      server: create(McpServerIdSchema, { value: "knowledge" }),
      tool: create(McpToolNameSchema, { value: "lookup" }),
      argumentsJson: "{}",
      effect: ToolEffect.READ,
    };
    await expect(controls.admitTool(proposal, facts)).resolves.toBeTruthy();
    await expect(controls.admitTool(proposal, facts)).rejects.toThrow("already admitted");
    expect(toolStarted).toHaveBeenCalledOnce();
  });

  it("keeps input credit available after a rejected setup reservation", async () => {
    const budget = new AgentLiveBudget({ totalInputBytes: 10, totalOutputBytes: 12 });
    const controls = new AgentLiveMcpControls({
      scope: {} as never,
      registry: AiRegistry.create({ defaultModels: {} }),
      backend: {} as never,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-credit" }),
        conversation: create(ConversationIdSchema, { value: "conversation-credit" }),
      },
      signal: new AbortController().signal,
      budget,
      audit: { toolStarted: vi.fn(), toolFinished: vi.fn() } as unknown as AgentLiveAiAudit,
      maxToolCalls: 1,
      onProposal: vi.fn(),
    });
    await expect(
      controls.reserveMessage("knowledge", {
        phase: "setup",
        method: "initialize",
        inputBytes: 11,
        maxOutputBytes: 8,
      }),
    ).rejects.toMatchObject({ reason: "MODEL_BUDGET_EXCEEDED" });

    const ticket = await controls.reserveMessage("knowledge", {
      phase: "setup",
      method: "initialize",
      inputBytes: 10,
      maxOutputBytes: 8,
    });
    expect(ticket.maxOutputBytes).toBe(8);
    controls.onReceived(ticket.id, 3);
    await controls.finishMessage(ticket.id, 3);
    expect(budget.reservePhysical(0, 10, "protocol").maxOutputBytes).toBe(9);
  });

  it("reserves shared credit and tool count before asynchronous audit or dispatch", async () => {
    const auditGate = Promise.withResolvers<undefined>();
    const audit = {
      toolStarted: vi.fn(() => auditGate.promise),
      toolFinished: vi.fn(() => Promise.resolve()),
    } as unknown as AgentLiveAiAudit;
    const budget = new AgentLiveBudget({ toolCalls: 1, totalInputBytes: 30, totalOutputBytes: 20 });
    const onBudgetRefusal = vi.fn();
    const controls = new AgentLiveMcpControls({
      scope: {} as never,
      registry: AiRegistry.create({ defaultModels: {} }),
      backend: {} as never,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-1" }),
        conversation: create(ConversationIdSchema, { value: "conversation-1" }),
      },
      signal: new AbortController().signal,
      budget,
      audit,
      maxToolCalls: 1,
      onProposal: vi.fn(),
      onBudgetRefusal,
    });
    const call = {
      ticketId: "attempt-1",
      server: "knowledge",
      tool: "lookup",
      argumentsJson: "{}",
      providerCallId: "proposal-1",
    };
    const facts = {
      server: create(McpServerIdSchema, { value: "knowledge" }),
      tool: create(McpToolNameSchema, { value: "lookup" }),
      argumentsJson: "{}",
      effect: ToolEffect.READ,
    };
    const pending = controls.admitTool(call, facts);
    await expect(
      controls.admitTool({ ...call, providerCallId: "proposal-2" }, facts),
    ).rejects.toMatchObject({ reason: "TOOL_BUDGET_EXCEEDED" });
    expect(onBudgetRefusal).toHaveBeenCalledOnce();
    auditGate.resolve(undefined);
    const id = await pending;
    controls.markToolDispatched(id);
    expect(() => {
      controls.markToolDispatched(id);
    }).toThrow("already dispatched");
    const ticket = await controls.reserveMessage("knowledge", {
      phase: "call",
      method: "tools/call",
      toolCallId: id,
      inputBytes: 10,
      maxOutputBytes: 18,
    });
    expect(ticket.maxOutputBytes).toBe(18);
    controls.onReceived(ticket.id, 6);
    await controls.finishMessage(ticket.id, 6);
    expect(
      (
        await controls.reserveMessage("knowledge", {
          phase: "setup",
          method: "initialize",
          inputBytes: 5,
          maxOutputBytes: 18,
        })
      ).maxOutputBytes,
    ).toBe(14);
  });

  it.each([false, true])(
    "dispatches one accepted proposal and waits for delayed finish audit: %s",
    async (delayedFinish) => {
      const protocol = {
        identity: {
          serverId: "knowledge",
          revision: "v1",
          endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
        },
        discover: vi.fn(() =>
          Promise.resolve([
            { name: "lookup", description: "Find ticket", inputSchemaJson: '{"type":"object"}' },
          ]),
        ),
        validateArguments: vi.fn(),
        call: vi.fn(() =>
          Promise.resolve({
            content: [{ kind: "text" as const, text: "Found" }],
            isError: false,
          }),
        ),
        close: vi.fn(() => Promise.resolve()),
      };
      const registry = AiRegistry.create({ defaultModels: {} }).registerTools(
        Mcp.server({
          id: "knowledge",
          revision: "v1",
          authorizeConnect: () => true,
          transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
          tools: {
            lookup: {
              effect: "read",
              timeoutMs: 1_000,
              maxArgumentBytes: 128,
              maxResultBytes: 128,
              authorize: () => true,
            },
          },
        }),
      );
      const toolStarted = vi.fn(() => Promise.resolve());
      const finishEntered = Promise.withResolvers<undefined>();
      const finishGate = Promise.withResolvers<undefined>();
      const toolFinished = vi.fn(() => {
        finishEntered.resolve(undefined);
        return delayedFinish ? finishGate.promise : Promise.resolve();
      });
      const audit = { toolStarted, toolFinished } as unknown as AgentLiveAiAudit;
      const controls = new AgentLiveMcpControls({
        scope: {} as never,
        registry,
        backend: { mcp: { connect: () => Promise.resolve(protocol) } } as never,
        operation: {
          operation: create(AiOperationIdSchema, { value: "operation-1" }),
          conversation: create(ConversationIdSchema, { value: "conversation-1" }),
        },
        signal: new AbortController().signal,
        budget: new AgentLiveBudget({ toolCalls: 1, totalInputBytes: 100, totalOutputBytes: 100 }),
        audit,
        maxToolCalls: 1,
        onProposal: (invocation) => {
          if (invocation.providerCallId !== "proposal-1") throw new Error("Unmatched proposal.");
        },
      });
      const runtime = new AgentLiveMcpRuntime(controls, [{ server: "knowledge", tool: "lookup" }]);
      const catalog = await runtime.prepare();
      expect(catalog).toHaveLength(1);
      const invocation = {
        ticketId: "attempt-1",
        server: "knowledge",
        tool: "lookup",
        argumentsJson: "{}",
        providerCallId: "proposal-1",
      };
      const call = runtime.call(invocation);
      await finishEntered.promise;
      const closing = delayedFinish ? runtime.close() : undefined;
      if (delayedFinish) {
        await vi.waitFor(() => {
          expect(protocol.close).toHaveBeenCalledOnce();
        });
      }
      finishGate.resolve(undefined);
      await expect(call).resolves.toMatchObject({ text: ["Found"] });
      expect(protocol.call).toHaveBeenCalledTimes(1);
      expect(toolStarted).toHaveBeenCalledTimes(1);
      expect(toolFinished).toHaveBeenCalledTimes(1);
      await (closing ?? runtime.close());
      expect(protocol.close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["start", "write"] as const)(
    "settles a delayed %s tool audit after the deadline",
    async (phase) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      try {
        const start = Promise.withResolvers<undefined>();
        const entered = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        const remote = Promise.withResolvers<{ content: []; isError: false }>();
        const protocol = {
          identity: {
            serverId: "knowledge",
            revision: "v1",
            endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
          },
          discover: () =>
            Promise.resolve([{ name: "lookup", description: "Find", inputSchemaJson: "{}" }]),
          validateArguments: vi.fn(),
          call: vi.fn(() => {
            entered.resolve(undefined);
            return remote.promise;
          }),
          close: vi.fn(() => Promise.resolve()),
        };
        const registry = AiRegistry.create({ defaultModels: {} }).registerTools(
          Mcp.server({
            id: "knowledge",
            revision: "v1",
            authorizeConnect: () => true,
            transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
            tools: {
              lookup: {
                effect: phase === "write" ? "write" : "read",
                timeoutMs: 1_000,
                maxArgumentBytes: 128,
                maxResultBytes: 128,
                authorize: () => true,
              },
            },
          }),
        );
        const toolStarted = vi.fn(() => {
          if (phase === "start") {
            entered.resolve(undefined);
            return start.promise;
          }
          return Promise.resolve();
        });
        const toolFinished = vi.fn(() => finish.promise);
        const controls = new AgentLiveMcpControls({
          scope: protocolScope,
          registry,
          backend: { mcp: { connect: () => Promise.resolve(protocol) } } as never,
          operation: {
            operation: create(AiOperationIdSchema, { value: "operation-deadline" }),
            conversation: create(ConversationIdSchema, { value: "conversation-deadline" }),
          },
          signal: new AbortController().signal,
          deadlineEpochMs: Time.currentTimeMillis() + 10,
          budget: new AgentLiveBudget({
            toolCalls: 1,
            totalInputBytes: 100,
            totalOutputBytes: 100,
          }),
          audit: { toolStarted, toolFinished } as unknown as AgentLiveAiAudit,
          maxToolCalls: 1,
          onProposal: vi.fn(),
        });
        const runtime = new AgentLiveMcpRuntime(controls, [
          { server: "knowledge", tool: "lookup" },
        ]);
        await runtime.prepare();
        const call = runtime.call({
          ticketId: "attempt-deadline",
          server: "knowledge",
          tool: "lookup",
          argumentsJson: "{}",
          providerCallId: "proposal-deadline",
        });
        await entered.promise;
        await vi.advanceTimersByTimeAsync(11);
        const closing = runtime.close();
        if (phase === "start") start.resolve(undefined);
        await vi.waitFor(() => {
          expect(toolFinished).toHaveBeenCalledOnce();
        });
        expect(protocol.call).toHaveBeenCalledTimes(phase === "write" ? 1 : 0);
        await vi.waitFor(() => {
          expect(protocol.close).toHaveBeenCalledOnce();
        });
        finish.resolve(undefined);
        await expect(call).resolves.toMatchObject({
          outcome: phase === "write" ? AiOutcome.UNKNOWN : AiOutcome.FAILED,
        });
        await expect(closing).rejects.toThrow("MCP operation deadline or cancellation");
        expect(protocol.close).toHaveBeenCalledOnce();
        expect(toolStarted).toHaveBeenCalledOnce();
        expect(toolFinished).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { authorization: "denied", code: "AUTHENTICATION_REQUIRED" },
    { authorization: "throws", code: "UNAVAILABLE" },
  ])(
    "rejects a $authorization tool authorization before intent or protocol dispatch",
    async ({ authorization, code }) => {
      const protocol = {
        identity: {
          serverId: "knowledge",
          revision: "v1",
          endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
        },
        discover: vi.fn(() =>
          Promise.resolve([{ name: "lookup", description: "Find ticket", inputSchemaJson: "{}" }]),
        ),
        validateArguments: vi.fn(),
        call: vi.fn(),
        close: vi.fn(() => Promise.resolve()),
      };
      const registry = AiRegistry.create({ defaultModels: {} }).registerTools(
        Mcp.server({
          id: "knowledge",
          revision: "v1",
          authorizeConnect: () => true,
          transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
          tools: {
            lookup: {
              effect: "read",
              timeoutMs: 1_000,
              maxArgumentBytes: 128,
              maxResultBytes: 128,
              authorize: () => {
                if (authorization === "throws") throw new Error("private authorization detail");
                return false;
              },
            },
          },
        }),
      );
      const toolStarted = vi.fn();
      const toolFinished = vi.fn();
      const audit = { toolStarted, toolFinished } as unknown as AgentLiveAiAudit;
      const controls = new AgentLiveMcpControls({
        scope: {} as never,
        registry,
        backend: { mcp: { connect: () => Promise.resolve(protocol) } } as never,
        operation: {
          operation: create(AiOperationIdSchema, { value: "operation-refused" }),
          conversation: create(ConversationIdSchema, { value: "conversation-refused" }),
        },
        signal: new AbortController().signal,
        budget: new AgentLiveBudget({ toolCalls: 1, totalInputBytes: 100, totalOutputBytes: 100 }),
        audit,
        maxToolCalls: 1,
        onProposal: vi.fn(),
      });
      const failure = vi.spyOn(controls, "recordFailure");
      const runtime = new AgentLiveMcpRuntime(controls, [{ server: "knowledge", tool: "lookup" }]);

      await expect(runtime.prepare()).resolves.toHaveLength(1);
      const response = await runtime.call({
        ticketId: "attempt-refused",
        server: "knowledge",
        tool: "lookup",
        argumentsJson: "{}",
        providerCallId: "proposal-refused",
      });
      expect(response.outcome).toBe(AiOutcome.FAILED);
      expect(response.diagnostic?.value).toBeTruthy();
      expect(failure).toHaveBeenCalledExactlyOnceWith(code, false);
      expect(toolStarted).not.toHaveBeenCalled();
      expect(toolFinished).not.toHaveBeenCalled();
      expect(protocol.call).not.toHaveBeenCalled();
      await runtime.close();
    },
  );

  it("closes a connection completed after cancellation without discovering or reviving it", async () => {
    const connected = Promise.withResolvers<typeof protocol>();
    const entered = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    const protocol = {
      identity: {
        serverId: "knowledge",
        revision: "v1",
        endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
      },
      discover: vi.fn(),
      validateArguments: vi.fn(),
      call: vi.fn(),
      close: vi.fn(() => {
        closed.resolve(undefined);
        return Promise.resolve();
      }),
    };
    const registry = AiRegistry.create({ defaultModels: {} }).registerTools(
      Mcp.server({
        id: "knowledge",
        revision: "v1",
        authorizeConnect: () => true,
        transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
        tools: {
          lookup: {
            effect: "read",
            timeoutMs: 1_000,
            maxArgumentBytes: 128,
            maxResultBytes: 128,
            authorize: () => true,
          },
        },
      }),
    );
    const cancellation = new AbortController();
    const connect = vi.fn(() => {
      entered.resolve(undefined);
      return connected.promise;
    });
    const controls = new AgentLiveMcpControls({
      scope: {} as never,
      registry,
      backend: { mcp: { connect } } as never,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-late" }),
        conversation: create(ConversationIdSchema, { value: "conversation-late" }),
      },
      signal: cancellation.signal,
      budget: new AgentLiveBudget({ toolCalls: 1, totalInputBytes: 100, totalOutputBytes: 100 }),
      audit: { toolStarted: vi.fn(), toolFinished: vi.fn() } as unknown as AgentLiveAiAudit,
      maxToolCalls: 1,
      onProposal: vi.fn(),
    });
    const runtime = new AgentLiveMcpRuntime(controls, [{ server: "knowledge", tool: "lookup" }]);
    const preparing = runtime.prepare();
    await entered.promise;
    cancellation.abort();
    await expect(preparing).rejects.toThrow("MCP operation deadline or cancellation");
    connected.resolve(protocol);
    await closed.promise;
    expect(connect).toHaveBeenCalledTimes(1);
    expect(protocol.close).toHaveBeenCalledTimes(1);
    expect(protocol.discover).not.toHaveBeenCalled();
    expect(protocol.call).not.toHaveBeenCalled();
    await expect(runtime.prepare()).rejects.toThrow("closed");
    await runtime.close();
  });

  it("closes every connected server when a later discovery omits a configured tool", async () => {
    const locations = ["knowledge", "actions"] as const;
    const sessions = locations.map((id) => ({
      identity: {
        serverId: id,
        revision: "v1",
        endpoint: `sha256:${createHash("sha256").update(`https://${id}.test/mcp`).digest("hex")}`,
      },
      discover: vi.fn(() =>
        Promise.resolve(
          id === "knowledge"
            ? [{ name: "lookup", description: "Find ticket", inputSchemaJson: "{}" }]
            : [],
        ),
      ),
      validateArguments: vi.fn(),
      call: vi.fn(),
      close: vi.fn(() => Promise.resolve()),
    }));
    const registry = AiRegistry.create({ defaultModels: {} });
    for (const id of locations)
      registry.registerTools(
        Mcp.server({
          id,
          revision: "v1",
          authorizeConnect: () => true,
          transport: { kind: "streamable-http", url: `https://${id}.test/mcp` },
          tools: {
            [id === "knowledge" ? "lookup" : "submit"]: {
              effect: id === "knowledge" ? "read" : "write",
              timeoutMs: 1_000,
              maxArgumentBytes: 128,
              maxResultBytes: 128,
              authorize: () => true,
            },
          },
        }),
      );
    const connect = vi.fn(({ server }: { server: { id: string } }) =>
      Promise.resolve(sessions.find((session) => session.identity.serverId === server.id)),
    );
    const controls = new AgentLiveMcpControls({
      scope: {} as never,
      registry,
      backend: { mcp: { connect } } as never,
      operation: {
        operation: create(AiOperationIdSchema, { value: "operation-2" }),
        conversation: create(ConversationIdSchema, { value: "conversation-2" }),
      },
      signal: new AbortController().signal,
      budget: new AgentLiveBudget({ toolCalls: 2, totalInputBytes: 100, totalOutputBytes: 100 }),
      audit: { toolStarted: vi.fn(), toolFinished: vi.fn() } as unknown as AgentLiveAiAudit,
      maxToolCalls: 2,
      onProposal: vi.fn(),
    });
    const runtime = new AgentLiveMcpRuntime(controls, [
      { server: "knowledge", tool: "lookup" },
      { server: "actions", tool: "submit" },
    ]);

    await expect(runtime.prepare()).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(sessions[0]?.close).toHaveBeenCalledTimes(1);
    expect(sessions[1]?.close).toHaveBeenCalledTimes(1);
    expect(sessions.flatMap((session) => session.call.mock.calls)).toEqual([]);
    await expect(runtime.prepare()).rejects.toThrow("closed");
    await runtime.close();
  });
});
