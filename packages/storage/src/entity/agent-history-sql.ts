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

import { createHash } from "node:crypto";
import { toBinary } from "@bufbuild/protobuf";
import {
  AgentHistoryEntrySchema,
  type AgentHistoryEntry,
  type AgentId,
} from "@spine-event-engine/proto/agent";

import { AgentHistoryRecords } from "./agent-history-record-spec.js";
import {
  AgentHistoryKeys,
  historyEntryKind,
  validateHistoryKey,
  type AgentHistoryOrderKey,
} from "./agent-history.js";

/**
 * One immutable SQL history entry, including the original Proto and all query columns.
 */
interface SqlHistoryRow {
  /**
   * Repository-configured UTF-8 Agent instance ID.
   */
  readonly agentId: Uint8Array;

  /**
   * Numeric kind of the enclosed record or Event.
   */
  readonly entryKind: number;

  /**
   * Original record or Event identifier as UTF-8.
   */
  readonly recordId: Uint8Array;

  /**
   * Conversation selector for exchanges, otherwise SQL NULL.
   */
  readonly conversationId: Uint8Array | null;

  /**
   * Seconds of the original timestamp.
   */
  readonly whenSeconds: bigint;

  /**
   * Nanoseconds within the same second.
   */
  readonly whenNanos: number;

  /**
   * Complete serialized history entry.
   */
  readonly bytes: Uint8Array;

  /**
   * SHA-256 digest identifying the immutable row within the type's table.
   */
  readonly entryKey: Uint8Array;
}

/**
 * Produces the same physical entry identity for SQL appends, Agent commits and lookups.
 */
export const AgentHistorySql: Readonly<{
  /**
   * Returns the stable numeric rank of an entry kind.
   */
  kind(category: AgentHistoryOrderKey["category"]): number;

  /**
   * Returns the entry key for an instance, kind and original record ID.
   */
  entryKey(
    idText: string,
    category: AgentHistoryOrderKey["category"],
    recordId: string,
  ): Uint8Array;

  /**
   * Builds the immutable SQL row from a typed Agent and its original entry.
   */
  row(idText: string, agent: AgentId, entry: AgentHistoryEntry): SqlHistoryRow;
}> = Object.freeze({
  kind: historyEntryKind,

  /**
   * Hashes the UTF-8 byte length of the instance ID, the ID, the entry kind and the record ID.
   * The length separates the variable-width fields even when an identifier contains a delimiter.
   *
   * @param idText Instance ID from the repository's configured conversion.
   * @param category Kind of stored history entry.
   * @param recordId Original immutable record ID.
   * @returns Raw SHA-256 bytes for the unique entry key.
   */
  entryKey(
    idText: string,
    category: AgentHistoryOrderKey["category"],
    recordId: string,
  ): Uint8Array {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength(idText));
    const kind = Buffer.alloc(2);
    kind.writeUInt16BE(historyEntryKind(category));
    return createHash("sha256")
      .update(length)
      .update(idText)
      .update(kind)
      .update(recordId)
      .digest();
  },

  /**
   * Captures the typed Agent identity in the Proto and projects its native SQL columns.
   *
   * @param idText Instance ID from the repository's configured conversion.
   * @param agent Complete typed Agent identity.
   * @param entry Original immutable history entry.
   * @returns Native storage values including the complete Proto payload.
   */
  row(idText: string, agent: AgentId, entry: AgentHistoryEntry): SqlHistoryRow {
    const captured = AgentHistoryRecords.capture(agent, entry);
    const key = AgentHistoryKeys.fromEntry(captured);
    validateHistoryKey(key);
    const conversation =
      captured.item.case === "conversationRecord" ? captured.item.value.conversation : undefined;
    return {
      agentId: Buffer.from(idText),
      entryKind: historyEntryKind(key.category),
      recordId: Buffer.from(key.recordId),
      conversationId: conversation === undefined ? null : Buffer.from(conversation.value),
      whenSeconds: key.occurredAt.seconds,
      whenNanos: key.occurredAt.nanos,
      bytes: toBinary(AgentHistoryEntrySchema, captured),
      entryKey: this.entryKey(idText, key.category, key.recordId),
    };
  },
});
