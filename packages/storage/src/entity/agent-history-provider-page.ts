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

import { Ordering } from "@spine-event-engine/core";
import { toBinary } from "@bufbuild/protobuf";
import {
  AgentHistoryEntrySchema,
  type AgentHistoryEntry,
  type AgentId,
} from "@spine-event-engine/proto/agent";

import {
  AgentHistoryKeys,
  type AgentHistoryPage,
  type AgentHistoryOrderKey,
  type AgentHistoryRead,
  type AgentHistoryStorageInput,
} from "./agent-history.js";
import type { RecordQueryBuilder } from "../record/record-query.js";
import type { RecordStorage } from "../record/record-storage.js";
import { AgentHistorySql } from "./agent-history-sql.js";
import { AgentHistoryRecords } from "./agent-history-record-spec.js";

/**
 * Combines native query chunks into one entry-count or byte-bounded history page.
 */
export const AgentHistoryPages = {
  /**
   * Reads one history view through the repository's typed SQL record layout.
   * @typeParam Id Concrete Agent identifier.
   * @param spec History columns bound to the repository ID type.
   * @param records Tenant-scoped record handle.
   * @param input Repository ID conversion.
   * @param request Requested view, page size and optional cursor.
   * @param agent Expected complete identity for returned entries.
   * @returns A page in native database order.
   */
  readSql<Id>(
    spec: ReturnType<typeof AgentHistoryRecords.sqlSpec<Id>>,
    records: RecordStorage<Uint8Array, AgentHistoryEntry>,
    input: AgentHistoryStorageInput<Id>,
    request: AgentHistoryRead<Id>,
    agent: AgentId,
  ): Promise<AgentHistoryPage> {
    const columns = spec.columns;
    const builder = this.sqlQuery(spec, request).forPaging();
    return this.readByKey(request, agent, (after, limit) => {
      if (after)
        builder.after({
          id: AgentHistorySql.entryKey(
            input.idText(request.entityId),
            after.category,
            after.recordId,
          ),
          values: [
            { column: columns.whenSeconds, value: after.occurredAt.seconds },
            { column: columns.whenNanos, value: after.occurredAt.nanos },
            { column: columns.entryKind, value: AgentHistoryKeys.kind(after.category) },
            { column: columns.recordId, value: after.recordId },
          ],
        });
      return records.query(builder.limit(limit).build());
    });
  },

  /**
   * Builds a typed selection for a history view before reading any pages.
   * @typeParam Id Concrete repository identifier.
   * @param spec History record layout.
   * @param request Requested Agent and history view.
   * @returns An ordered builder without the page boundary.
   */
  sqlQuery<Id>(
    spec: ReturnType<typeof AgentHistoryRecords.sqlSpec<Id>>,
    request: AgentHistoryRead<Id>,
  ): RecordQueryBuilder<Uint8Array, AgentHistoryEntry> {
    const kind = request.view.kind;
    if (kind === "conversation" && request.view.conversation.value.length === 0)
      throw new TypeError("Conversation history requires a ConversationId.");
    if (request.after !== undefined && kind !== "full" && request.after.category !== kind)
      throw new TypeError("Agent history boundary category does not match the view.");
    const columns = spec.columns;
    const builder = spec.queryBuilder().where(columns.agentId).isEqualTo(request.entityId);
    const view = request.view;
    if (view.kind === "conversation")
      builder.where(columns.conversationId).isEqualTo(view.conversation);
    else if (view.kind !== "full")
      builder.where(columns.entryKind).isEqualTo(AgentHistoryKeys.kind(view.kind));
    return builder
      .orderBy(columns.whenSeconds, Ordering.descending)
      .orderBy(columns.whenNanos, Ordering.descending)
      .orderBy(columns.entryKind, Ordering.ascending)
      .orderBy(columns.recordId, Ordering.ascending);
  },

  /**
   * Reads complete-key native query chunks until a count or byte boundary.
   *
   * @param input Positive count and byte bounds.
   * @param agent Requested complete Agent identity.
   * @param after Optional exclusive encoded boundary.
   * @param fetch Reads at most the requested count from one indexed provider view.
   * @returns Independent original entries and continuation status.
   */
  async read(
    input: { readonly count: number; readonly maxBytes?: number },
    agent: AgentId,
    after: string | undefined,
    fetch: (after: string | undefined, limit: number) => Promise<readonly AgentHistoryEntry[]>,
  ): Promise<AgentHistoryPage> {
    return HistoryChunks.read(input, agent, after, fetch, (key) =>
      AgentHistoryKeys.indexValue(key),
    );
  },

  /**
   * Reads a SQL history page using the timestamp, kind and record ID as the native cursor.
   *
   * @param input Request bounds and optional complete key of the previous entry.
   * @param agent Requested typed Agent identity.
   * @param fetch Selects a native query chunk strictly after the supplied key.
   * @returns Independent original entries and continuation status.
   */
  async readByKey(
    input: {
      readonly count: number;
      readonly maxBytes?: number;
      readonly after?: AgentHistoryOrderKey;
    },
    agent: AgentId,
    fetch: (
      after: AgentHistoryOrderKey | undefined,
      limit: number,
    ) => Promise<readonly AgentHistoryEntry[]>,
  ): Promise<AgentHistoryPage> {
    if (input.after !== undefined) AgentHistoryKeys.validate(input.after);
    return HistoryChunks.read(input, agent, input.after, fetch, (key) => key);
  },

  /**
   * Rejects malformed provider read bounds before query work.
   *
   * @param input Caller-supplied count and byte limits.
   */
  validate(input: { readonly count: number; readonly maxBytes?: number }): void {
    if (!Number.isSafeInteger(input.count) || input.count <= 0)
      throw new RangeError("Agent history count must be a positive safe integer.");
    if (
      input.maxBytes !== undefined &&
      (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0)
    )
      throw new RangeError("Agent history maxBytes must be a positive safe integer.");
  },

  /**
   * Validates a complete directly stored entry against the requested Agent.
   *
   * @param record Stored history entry.
   * @param agent Requested complete Agent identity.
   * @returns Complete original entry.
   */
  entry(record: AgentHistoryEntry, agent: AgentId): AgentHistoryEntry {
    return AgentHistoryRecords.requireIdentity(record, agent);
  },
};

/**
 * Fills a history page from either native cursor representation.
 */
const HistoryChunks = {
  /**
   * Reads native chunks until the requested page is complete.
   *
   * @typeParam Cursor Provider cursor encoding.
   * @param input Requested number of entries and byte budget.
   * @param agent Complete Agent identity.
   * @param after Exclusive initial boundary.
   * @param fetch Reads the next native chunk.
   * @param cursor Converts the last entry key into the provider's boundary.
   * @returns The selected entries and whether older entries remain.
   */
  async read<Cursor>(
    input: { readonly count: number; readonly maxBytes?: number },
    agent: AgentId,
    after: Cursor | undefined,
    fetch: (after: Cursor | undefined, limit: number) => Promise<readonly AgentHistoryEntry[]>,
    cursor: (key: AgentHistoryOrderKey) => Cursor,
  ): Promise<AgentHistoryPage> {
    AgentHistoryPages.validate(input);
    const entries: AgentHistoryEntry[] = [];
    let bytes = 0;
    let next = after;
    for (;;) {
      const limit = Math.min(128, input.count + 1 - entries.length);
      const records = await fetch(next, limit);
      const last = records.at(-1);
      if (last === undefined) return { entries: Object.freeze(entries), hasMore: false };
      for (const record of records) {
        const entry = AgentHistoryPages.entry(record, agent);
        if (entries.length === input.count)
          return { entries: Object.freeze(entries), hasMore: true };
        if (input.maxBytes !== undefined) {
          const length = toBinary(AgentHistoryEntrySchema, entry).length;
          if (length > input.maxBytes - bytes) {
            if (entries.length === 0)
              throw new RangeError("Agent history first entry exceeds maxBytes.");
            return { entries: Object.freeze(entries), hasMore: true };
          }
          bytes += length;
        }
        entries.push(entry);
      }
      if (records.length < limit) return { entries: Object.freeze(entries), hasMore: false };
      next = cursor(AgentHistoryKeys.fromEntry(last));
    }
  },
};
