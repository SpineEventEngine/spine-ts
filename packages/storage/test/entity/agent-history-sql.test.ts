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

import { fromBinary } from "@bufbuild/protobuf";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import { describe, expect, it } from "vitest";

import { AgentHistorySql } from "../../src/provider.js";
import { conversation, modelRequest, occurredAt, scope } from "./agent-history-fixtures.js";

describe("SQL Agent history entries", () => {
  it("uses the same immutable key for an append and a direct model request lookup", () => {
    const id = scope.idText("T-proof");
    const agent = scope.agent("T-proof");
    const time = occurredAt(1789100002n, 123);
    const row = AgentHistorySql.row(id, agent, modelRequest("call-7", time));
    expect(row.entryKey).toEqual(AgentHistorySql.entryKey(id, "request", "call-7"));
    expect(row.entryKey).toHaveLength(32);
    expect(row.entryKind).toBe(3);
    expect(row.conversationId).toBeNull();
    expect(row.whenSeconds).toBe(time.seconds);
    expect(row.whenNanos).toBe(123);
    expect(fromBinary(AgentHistoryEntrySchema, row.bytes).agent).toEqual(agent);
  });

  it("stores complete UTF-8 selectors and separates the fields in the entry key", () => {
    const time = occurredAt(1789100002n);
    const dialog = "会話".repeat(1024);
    const row = AgentHistorySql.row("à", scope.agent("à"), conversation("xy", dialog, time));
    expect(row.agentId).toEqual(Buffer.from("à"));
    expect(row.recordId).toEqual(Buffer.from("xy"));
    expect(row.conversationId).toEqual(Buffer.from(dialog));
    expect(row.entryKey).not.toEqual(AgentHistorySql.entryKey("àx", "conversation", "y"));
    expect(row.entryKey).not.toEqual(AgentHistorySql.entryKey("à", "domain", "xy"));
  });
});
