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
} from "./agent-history.js";
import { AgentHistoryRecords } from "./agent-history-record-spec.js";

/**
 * Combines native query chunks into one entry-count or byte-bounded history page.
 */
export const AgentHistoryPages = {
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
