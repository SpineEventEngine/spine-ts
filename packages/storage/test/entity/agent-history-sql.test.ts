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

import { describe, expect, it } from "vitest";

import { AgentHistoryRecords, AgentHistorySql } from "../../src/provider.js";
import { conversation, event, modelRequest, occurredAt, scope } from "./agent-history-fixtures.js";

describe("SQL Agent history entries", () => {
  it("uses the same immutable key for an append and a direct model request lookup", () => {
    const id = scope.idText("T-proof");
    const agent = scope.agent("T-proof");
    const time = occurredAt(1789100002n, 123);
    const spec = AgentHistoryRecords.sqlSpec(() => id);
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-7", time));
    const row = spec.materialize(entry);
    expect(Buffer.from(spec.idValueIn(entry))).toEqual(Buffer.from(row.id));
    expect(spec.columns.map((column) => column.name)).toEqual([...row.columns.keys()]);
    expect(Buffer.from(row.id)).toEqual(
      Buffer.from(AgentHistorySql.entryKey(id, "request", "call-7")),
    );
    expect(row.id).toHaveLength(32);
    expect(row.columns.get("entry_kind")).toBe(3);
    expect(row.columns.get("conversation_id")).toBeNull();
    expect(row.columns.get("when_seconds")).toBe(time.seconds);
    expect(row.columns.get("when_nanos")).toBe(123);
    expect(row.record.agent).toEqual(agent);
  });

  it("rejects a domain Event without a record ID before it reaches SQL", () => {
    const agent = scope.agent("ticket");
    const entry = AgentHistoryRecords.capture(agent, event("", occurredAt(1n), false));
    const spec = AgentHistoryRecords.sqlSpec(() => scope.idText("ticket"));
    expect(() => spec.materialize(entry)).toThrow(/record ID/);
  });

  it("stores complete UTF-8 selectors and separates the fields in the entry key", () => {
    const time = occurredAt(1789100002n);
    const dialog = "会話".repeat(1024);
    const row = AgentHistoryRecords.sqlSpec(() => "à").materialize(
      AgentHistoryRecords.capture(scope.agent("à"), conversation("xy", dialog, time)),
    );
    expect(row.columns.get("agent_id")).toEqual(new TextEncoder().encode("à"));
    expect(row.columns.get("record_id")).toEqual(new TextEncoder().encode("xy"));
    expect(row.columns.get("conversation_id")).toEqual(new TextEncoder().encode(dialog));
    expect(Buffer.from(row.id)).not.toEqual(
      Buffer.from(AgentHistorySql.entryKey("àx", "conversation", "y")),
    );
    expect(Buffer.from(row.id)).not.toEqual(
      Buffer.from(AgentHistorySql.entryKey("à", "domain", "xy")),
    );
  });
});
