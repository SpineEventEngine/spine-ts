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

import { AnyPacker } from "@spine-event-engine/core";
import { clone, ScalarType, toBinary } from "@bufbuild/protobuf";
import {
  AgentHistoryEntrySchema,
  AgentIdSchema,
  type AgentHistoryEntry,
  type AgentId,
  type ConversationId,
} from "@spine-event-engine/proto/agent";

import { AgentIdentity } from "../internal/agent-identity.js";
import { RecordColumn } from "../record/record-column.js";
import { ColumnTypes } from "../record/column-type.js";
import { RecordSpec } from "../record/record-spec.js";
import { StorageGroup } from "../record/storage-group.js";
import { AgentHistoryKeys } from "./agent-history.js";
import { AgentHistorySql } from "./agent-history-sql.js";

/**
 * Converts a packed Agent identifier through one repository ID codec.
 * @typeParam Id Repository identifier type.
 */
interface AgentSqlIdConversion<Id> {
  /**
   * Converts a typed repository ID to the configured storage text.
   */
  readonly idText: (id: Id) => string;

  /**
   * Restores a typed repository ID from the Agent identity when available.
   */
  readonly unpackId?: (packed: NonNullable<AgentId["entityId"]>) => Id | undefined;
}

/**
 * Typed selectors for a single Agent repository's SQL history.
 * @typeParam Id Concrete repository ID.
 */
export interface AgentSqlColumns<Id> {
  /**
   * Concrete Agent identifier encoded by the repository.
   */
  readonly agentId: RecordColumn<AgentHistoryEntry, Uint8Array, Id>;

  /**
   * Numeric kind of the enclosed history item.
   */
  readonly entryKind: RecordColumn<AgentHistoryEntry, number>;

  /**
   * Original record ID compared as UTF-8 bytes.
   */
  readonly recordId: RecordColumn<AgentHistoryEntry, Uint8Array, string>;

  /**
   * Conversation identifier of an exchange.
   */
  readonly conversationId: RecordColumn<AgentHistoryEntry, Uint8Array | null, ConversationId>;

  /**
   * Whole seconds of the history timestamp.
   */
  readonly whenSeconds: RecordColumn<AgentHistoryEntry, bigint>;

  /**
   * Nanoseconds within the recorded second.
   */
  readonly whenNanos: RecordColumn<AgentHistoryEntry, number>;
}

/**
 * Provides the direct entry layout and complete identity checks for providers.
 */
interface AgentHistoryLayout {
  /**
   * Returns the physical history family for one registered Agent state type.
   *
   * @param stateTypeName Registered state type name.
   * @returns Stable physical group for that type.
   */
  groupFor(stateTypeName: string): StorageGroup;

  /**
   * Captures and validates one entry for a typed Agent.
   * @param agent Expected Agent identity.
   * @param entry Prepared entry.
   * @returns Complete detached entry.
   */
  capture(agent: AgentId, entry: AgentHistoryEntry): AgentHistoryEntry;

  /**
   * Checks stored identity without repairing a decoded entry.
   * @param entry Decoded entry.
   * @param agent Requested Agent identity.
   * @returns Validated entry.
   */
  requireIdentity(entry: AgentHistoryEntry, agent: AgentId): AgentHistoryEntry;

  /**
   * Calculates the exact stored bytes after identity capture.
   * @param agent Expected Agent identity.
   * @param entry Prepared entry.
   * @returns Encoded byte count.
   */
  bytes(agent: AgentId, entry: AgentHistoryEntry): number;

  /**
   * Encodes the immutable entry identity before hashing.
   * @param entry Complete entry.
   * @returns Exact logical slot.
   */
  slot(entry: AgentHistoryEntry): string;

  /**
   * Encodes a prepared request identity for direct lookup.
   * @param agent Complete Agent identity.
   * @param callId Logical model call identifier.
   * @returns Exact logical slot.
   */
  requestSlot(agent: AgentId, callId: string): string;

  /**
   * Validates one directly read prepared request.
   * @param entry Decoded entry.
   * @param agent Requested Agent identity.
   * @param callId Logical model call identifier.
   * @returns Validated request entry.
   */
  requestEntry(entry: AgentHistoryEntry, agent: AgentId, callId: string): AgentHistoryEntry;

  /**
   * Encodes the complete typed Agent scope.
   * @param agent Complete Agent identity.
   * @returns Exact scope text.
   */
  scope(agent: AgentId): string;

  /**
   * Builds physical columns for direct stored entries.
   * @param digest Provider identity digest.
   * @returns Native record specification.
   */
  spec(digest: (value: string) => string): RecordSpec<string, AgentHistoryEntry>;

  /**
   * Returns the SQL history envelope using the repository's Agent ID conversion.
   *
   * @typeParam Id Concrete repository identifier.
   * @param idText Converts a captured typed Agent identity to the repository's ID text.
   * @param queryIdText Converts a typed query argument using the repository codec.
   * @returns The internal SQL record specification.
   */
  sqlSpec<Id = never>(
    idText: (agent: AgentId) => string,
    queryIdText?: (id: Id) => string,
  ): RecordSpec<Uint8Array, AgentHistoryEntry, AgentSqlColumns<Id>>;

  /**
   * Builds the configured converter for a captured Agent identity.
   *
   * @param input Repository ID conversion and optional unpack operation.
   * @returns Converter used for SQL history materialization.
   * @throws TypeError when materialization lacks an ID decoder.
   * @typeParam Id Repository identifier type.
   */
  sqlIdText<Id>(input: AgentSqlIdConversion<Id>): (agent: AgentId) => string;

  /**
   * Reads the validated Agent identity from a complete entry.
   * @param entry Complete entry.
   * @returns Typed Agent identity.
   */
  requiredAgent(entry: AgentHistoryEntry): AgentId;
}

/**
 * Materializes direct Agent history entries and their indexed columns.
 */
export const AgentHistoryRecords: AgentHistoryLayout = Object.freeze({
  /**
   * Uses the registered Proto state type name as its history group.
   *
   * @param stateTypeName Registered state type name.
   * @returns State-type-specific history group.
   */
  groupFor(stateTypeName: string): StorageGroup {
    const name = AnyPacker.typeNameFrom(stateTypeName);
    if (!name) throw new TypeError("Agent history requires a valid state type name.");
    return new StorageGroup(name);
  },

  /**
   * Detaches an entry, stamps an absent Agent identity, and rejects a different identity.
   * @param agent Expected complete typed Agent identity.
   * @param entry Prepared history entry.
   * @returns Independent complete entry for storage.
   */
  capture(agent: AgentId, entry: AgentHistoryEntry): AgentHistoryEntry {
    const expected = AgentIdentity.text(agent);
    const captured = clone(AgentHistoryEntrySchema, entry);
    if (captured.agent !== undefined && AgentIdentity.text(captured.agent) !== expected)
      throw new TypeError("Agent history identity conflict.");
    captured.agent ??= clone(AgentIdSchema, agent);
    AgentHistoryKeys.fromEntry(captured);
    return captured;
  },

  /**
   * Rejects a decoded entry without the requested complete Agent identity.
   * @param entry Decoded stored entry.
   * @param agent Requested Agent identity.
   * @returns The validated stored entry.
   */
  requireIdentity(entry: AgentHistoryEntry, agent: AgentId): AgentHistoryEntry {
    return HistoryIdentity.check(entry, AgentIdentity.text(agent));
  },

  /**
   * Counts the exact bytes stored for a complete direct entry.
   * @param agent Expected Agent identity.
   * @param entry Prepared history entry.
   * @returns Serialized byte count after identity capture.
   */
  bytes(agent: AgentId, entry: AgentHistoryEntry): number {
    return toBinary(AgentHistoryEntrySchema, this.capture(agent, entry)).length;
  },

  /**
   * Encodes one immutable logical record identity.
   * @param entry Complete history entry.
   * @returns Identity before provider hashing.
   */
  slot(entry: AgentHistoryEntry): string {
    const agent = entry.agent;
    if (agent === undefined) throw new TypeError("Agent history requires identity.");
    const key = AgentHistoryKeys.fromEntry(entry);
    return JSON.stringify([AgentIdentity.text(agent), key.category, key.recordId]);
  },

  /**
   * Encodes a prepared model request identity for direct lookup.
   * @param agent Complete Agent identity.
   * @param callId Logical model call identifier.
   * @returns Identity before provider hashing.
   */
  requestSlot(agent: AgentId, callId: string): string {
    if (!callId) throw new TypeError("Agent model request lookup requires call identity.");
    return JSON.stringify([AgentIdentity.text(agent), "request", callId]);
  },

  /**
   * Validates a directly read prepared model request.
   * @param entry Decoded stored entry.
   * @param agent Requested Agent identity.
   * @param callId Logical model call identifier.
   * @returns Complete validated entry.
   */
  requestEntry(entry: AgentHistoryEntry, agent: AgentId, callId: string): AgentHistoryEntry {
    this.requireIdentity(entry, agent);
    if (this.slot(entry) !== this.requestSlot(agent, callId) || entry.item.case !== "modelRequest")
      throw new Error("Agent model request identity conflict.");
    return entry;
  },

  /**
   * Encodes the complete Agent scope before provider hashing.
   * @param agent Complete typed Agent identity.
   * @returns Exact logical scope.
   */
  scope(agent: AgentId): string {
    return AgentIdentity.text(agent);
  },

  /**
   * Builds indexed provider columns for direct history entries.
   * @param digest Provider digest of a complete logical identity.
   * @returns Native record specification.
   */
  spec(digest: (value: string) => string): RecordSpec<string, AgentHistoryEntry> {
    const string = ColumnTypes.scalar(ScalarType.STRING);
    const conversation = (entry: AgentHistoryEntry): string =>
      entry.item.case === "conversationRecord" ? (entry.item.value.conversation?.value ?? "") : "";
    return new RecordSpec({
      sourceType: AgentHistoryEntrySchema,
      recordType: AgentHistoryEntrySchema,
      idKind: "string",
      extractId: (entry) => digest(this.slot(entry)),
      columns: [
        new RecordColumn("agent_key", string, (entry) => this.scope(this.requiredAgent(entry))),
        new RecordColumn("scope_digest", string, (entry) =>
          digest(this.scope(this.requiredAgent(entry))),
        ),
        new RecordColumn("category", string, (entry) => AgentHistoryKeys.fromEntry(entry).category),
        new RecordColumn("conversation_key", string, conversation),
        new RecordColumn("conversation_digest", string, (entry) => digest(conversation(entry))),
        new RecordColumn("order_key", string, (entry) =>
          AgentHistoryKeys.indexValue(AgentHistoryKeys.fromEntry(entry)),
        ),
      ],
    });
  },

  /**
   * Returns a binary SQL ID and complete selectors for the common record adapter.
   * @typeParam Id Concrete repository identifier.
   * @param idText Converts a captured typed Agent identity to repository ID text.
   * @param queryIdText Converts a typed query argument using the repository codec.
   * @returns The SQL history record specification.
   */
  sqlSpec<Id = never>(
    idText: (agent: AgentId) => string,
    queryIdText?: (id: Id) => string,
  ): RecordSpec<Uint8Array, AgentHistoryEntry, AgentSqlColumns<Id>> {
    const key = (entry: AgentHistoryEntry) => {
      const value = AgentHistoryKeys.fromEntry(entry);
      AgentHistoryKeys.validate(value);
      return value;
    };
    const agentText = (entry: AgentHistoryEntry) => idText(this.requiredAgent(entry));
    return new RecordSpec({
      sourceType: AgentHistoryEntrySchema,
      recordType: AgentHistoryEntrySchema,
      idKind: "binary32",
      extractId: (entry) => {
        const identity = key(entry);
        return AgentHistorySql.entryKey(agentText(entry), identity.category, identity.recordId);
      },
      namedColumns: AgentSqlColumns.create(agentText, key, queryIdText),
    });
  },

  /**
   * Returns repository ID text from a captured Agent identity.
   *
   * @param input Repository ID conversion and optional unpack operation.
   * @returns Converter for materializing SQL history records.
   * @throws TypeError when materialization lacks an ID decoder.
   * @typeParam Id Repository identifier type.
   */
  sqlIdText<Id>(input: AgentSqlIdConversion<Id>): (agent: AgentId) => string {
    return (agent) => {
      if (input.unpackId === undefined)
        throw new TypeError("Agent history SQL materialization requires unpackId.");
      const packed = agent.entityId;
      const id = packed === undefined ? undefined : input.unpackId(packed);
      if (id === undefined) throw new TypeError("Agent history identity cannot be unpacked.");
      return input.idText(id);
    };
  },

  /**
   * Reads the complete Agent identity required by a stored entry.
   * @param entry Complete history entry.
   * @returns Validated typed Agent identity.
   */
  requiredAgent(entry: AgentHistoryEntry): AgentId {
    if (entry.agent === undefined) throw new TypeError("Agent history requires identity.");
    AgentIdentity.text(entry.agent);
    return entry.agent;
  },
});

/**
 * Declares the six native SQL selectors from a validated Agent history entry.
 */
const AgentSqlColumns = Object.freeze({
  /**
   * Returns complete declared SQL selector readers.
   * @typeParam Id Concrete repository ID.
   * @param agentText Configured ID text for a captured entry.
   * @param key Validated entry identity and timestamp.
   * @param queryIdText Repository conversion used by the query handle.
   * @returns Typed history column declarations.
   */
  create<Id>(
    agentText: (entry: AgentHistoryEntry) => string,
    key: (entry: AgentHistoryEntry) => ReturnType<typeof AgentHistoryKeys.fromEntry>,
    queryIdText?: (id: Id) => string,
  ): AgentSqlColumns<Id> {
    return {
      agentId: new RecordColumn(
        "agent_id",
        ColumnTypes.scalar(ScalarType.BYTES),
        (entry) => Buffer.from(agentText(entry)),
        (id: Id) => {
          if (!queryIdText)
            throw new Error("Agent history query requires the repository ID codec.");
          return Buffer.from(queryIdText(id));
        },
      ),
      entryKind: new RecordColumn("entry_kind", ColumnTypes.scalar(ScalarType.INT32), (entry) =>
        AgentHistoryKeys.kind(key(entry).category),
      ),
      recordId: new RecordColumn(
        "record_id",
        ColumnTypes.scalar(ScalarType.BYTES),
        (entry) => Buffer.from(key(entry).recordId),
        (id: string) => Buffer.from(id),
      ),
      ...this.viewColumns(),
    };
  },

  /**
   * Returns conversation and timestamp columns shared by the indexed views.
   * @returns The conversation selector and both parts of the ordering timestamp.
   */
  viewColumns(): Pick<AgentSqlColumns<never>, "conversationId" | "whenSeconds" | "whenNanos"> {
    return {
      conversationId: new RecordColumn(
        "conversation_id",
        ColumnTypes.scalar(ScalarType.BYTES),
        (entry) =>
          entry.item.case === "conversationRecord" && entry.item.value.conversation !== undefined
            ? Buffer.from(entry.item.value.conversation.value)
            : null,
        (id: ConversationId) => Buffer.from(id.value),
      ),
      whenSeconds: new RecordColumn(
        "when_seconds",
        ColumnTypes.scalar(ScalarType.INT64),
        (entry) => this.occurredAt(entry).seconds,
      ),
      whenNanos: new RecordColumn(
        "when_nanos",
        ColumnTypes.scalar(ScalarType.INT32),
        (entry) => this.occurredAt(entry).nanos,
      ),
    };
  },

  /**
   * Returns the required occurrence timestamp from a captured entry.
   * @param entry Captured Agent history entry.
   * @returns Original occurrence timestamp.
   */
  occurredAt(entry: AgentHistoryEntry): NonNullable<AgentHistoryEntry["whenOccurred"]> {
    const timestamp = entry.whenOccurred;
    if (timestamp === undefined) throw new TypeError("Agent history requires an occurrence time.");
    return timestamp;
  },
});

/**
 * Compares a decoded history row with the scope prepared for an entire page.
 */
export const HistoryIdentity = {
  /**
   * Checks a decoded entry against the identity prepared for this read.
   *
   * @param entry One stored history entry.
   * @param expected Complete encoded identity of the requested Agent.
   * @returns The original entry if its identity and order key are valid.
   */
  check(entry: AgentHistoryEntry, expected: string): AgentHistoryEntry {
    if (entry.agent === undefined || AgentIdentity.text(entry.agent) !== expected)
      throw new Error("Agent history identity conflict.");
    AgentHistoryKeys.validate(AgentHistoryKeys.fromEntry(entry));
    return entry;
  },
};
