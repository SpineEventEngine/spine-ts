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

import type { Timestamp } from "@bufbuild/protobuf/wkt";
import {
  CallModelSchema,
  type AgentHistoryEntry,
  type AgentId,
  type ConversationId,
} from "@spine-event-engine/proto/agent";
import { AnyPacker } from "@spine-event-engine/core";

import type { StorageContext } from "../storage/storage.js";

/**
 * Identifies one existing record in the Agent history order.
 */
export interface AgentHistoryOrderKey {
  /**
   * Original occurrence timestamp, with full seconds and nanoseconds.
   */
  readonly occurredAt: Timestamp;

  /**
   * Selects the category tie-break after equal timestamps.
   */
  readonly category:
    "conversation" | "system" | "domain" | "request" | "attempt" | "handled" | "abandoned";

  /**
   * Immutable record or Event ID.
   */
  readonly recordId: string;
}

/**
 * Selects one indexed view of the Agent's append-only history.
 */
export type AgentHistoryView =
  | AgentHistoryFullView
  | AgentHistoryConversationView
  | AgentHistorySystemView
  | AgentHistoryDomainView;

/**
 * Selects every recorded category.
 */
interface AgentHistoryFullView {
  /**
   * Identifies the full view.
   */
  readonly kind: "full";
}

/**
 * Selects records of one conversation.
 */
interface AgentHistoryConversationView {
  /**
   * Identifies the conversation view.
   */
  readonly kind: "conversation";

  /**
   * Existing conversation identifier.
   */
  readonly conversation: ConversationId;
}

/**
 * Selects recorded Agent System Events.
 */
interface AgentHistorySystemView {
  /**
   * Identifies the System view.
   */
  readonly kind: "system";
}

/**
 * Selects recorded Agent domain Events.
 */
interface AgentHistoryDomainView {
  /**
   * Identifies the domain view.
   */
  readonly kind: "domain";
}

/**
 * Identifies a repository and its complete tenant boundary for Agent history.
 *
 * @typeParam Id Typed Agent identifier.
 */
export interface AgentHistoryStorageInput<Id> {
  /**
   * Bounded Context and complete tenant selection.
   */
  readonly context: StorageContext;

  /**
   * Registered Agent state type name selecting one physical history family.
   */
  readonly stateTypeName: string;

  /**
   * Converts the repository identifier to stable storage text, unique for each
   * distinct repository ID. SQL history materialization also requires
   * `unpackId` to recover this text from a captured Agent identity.
   *
   * @param id Repository identifier.
   * @returns Stable, distinct ID text for physical lookup.
   */
  readonly idText: (id: Id) => string;

  /**
   * Restores the repository identifier from a captured Agent identity.
   *
   * SQL providers compose this with `idText` to materialize a captured record.
   * It may be omitted when a typed ID is supplied to each write; SQL queries
   * and preparation also work without it.
   * @param packed Packed repository identifier.
   * @returns Restored repository identifier, if valid.
   */
  readonly unpackId?: (packed: NonNullable<AgentId["entityId"]>) => Id | undefined;

  /**
   * Creates the complete typed Agent identity from a repository identifier.
   * @param id Repository identifier.
   * @returns Complete typed Agent identity.
   */
  readonly agent: (id: Id) => AgentId;
}

/**
 * Selects a bounded provider page after an optional complete ordering key.
 *
 * @typeParam Id Typed Agent identifier.
 */
export interface AgentHistoryRead<Id> {
  /**
   * Typed Agent identifier in the configured repository scope.
   */
  readonly entityId: Id;

  /**
   * Full, conversation, System, or domain index.
   */
  readonly view: AgentHistoryView;

  /**
   * Last returned key from the preceding page, when continuing.
   */
  readonly after?: AgentHistoryOrderKey;

  /**
   * Maximum number of entries to return; any positive safe integer is allowed.
   */
  readonly count: number;

  /**
   * Optional maximum sum of serialized AgentHistoryEntry byte lengths.
   */
  readonly maxBytes?: number;
}

/**
 * Returns one bounded page and indicates whether older entries remain.
 */
export interface AgentHistoryPage {
  /**
   * Independent copies of complete Proto history entries.
   */
  readonly entries: readonly AgentHistoryEntry[];

  /**
   * True when another entry follows this page in the selected view.
   */
  readonly hasMore: boolean;
}

/**
 * Provider bounds for complete stored Agent audit rows and one atomic group.
 */
export interface AgentHistoryCapacity {
  /**
   * Maximum encoded AgentHistoryEntry bytes, when the provider imposes one.
   */
  readonly historyRecordBytes?: number;

  /**
   * Maximum native transaction payload bytes, when the provider imposes one.
   */
  readonly transactionPayloadBytes?: number;
}

/**
 * Provider handle for one repository state type and tenant boundary.
 *
 * @typeParam Id Typed Agent identifier.
 */
export interface AgentHistoryStorage<Id> {
  /**
   * Physical bounds used to preflight live Agent audit writes.
   */
  readonly capacity: AgentHistoryCapacity;

  /**
   * Adds one immutable history entry. Repeating the append with identical content succeeds.
   *
   * @param entityId Typed Agent identifier.
   * @param entry Complete conversation, System, or domain entry.
   * @returns Resolves after the history entry is stored.
   */
  append(entityId: Id, entry: AgentHistoryEntry): Promise<void>;

  /**
   * Writes atomically adds one immutable group of conversation and System audit rows.
   *
   * @param entityId Typed Agent identifier.
   * @param entries Complete rows, or an empty no-op group.
   * @returns Completion after all rows and indexes are committed together.
   */
  appendAll(entityId: Id, entries: readonly AgentHistoryEntry[]): Promise<void>;

  /**
   * Reads a bounded live continuation from one indexed view.
   *
   * @param request Scope, view, complete-key boundary, and response bounds.
   * @returns Independent entries and whether older results remain.
   */
  read(request: AgentHistoryRead<Id>): Promise<AgentHistoryPage>;

  /**
   * Reads one prepared model request by its exact immutable history identity.
   *
   * @param entityId Typed Agent identifier.
   * @param callId Logical model call identifier.
   * @returns The complete request entry when present.
   */
  readModelRequest(entityId: Id, callId: string): Promise<AgentHistoryEntry | undefined>;

  /**
   * Closes this handle without deleting any recorded history.
   */
  close(): void;
}

const minSeconds = -62135596800n;
const maxSeconds = 253402300799n;
const categoryRank: Readonly<Record<AgentHistoryOrderKey["category"], number>> = {
  conversation: 0,
  system: 1,
  domain: 2,
  request: 3,
  attempt: 4,
  handled: 5,
  abandoned: 6,
};

/**
 * Operations on the complete, provider-independent ordering key.
 */
export interface AgentHistoryKeyOperations {
  /**
   * Returns the numeric category used to order entries with equal timestamps.
   *
   * @param category Entry category recorded by the history Proto.
   * @returns Stable ordering rank of that category.
   */
  kind(category: AgentHistoryOrderKey["category"]): number;

  /**
   * Validates the timestamp and immutable ID used for native history paging.
   *
   * @param key Entry identity and timestamp, or a cursor with those same fields.
   */
  validate(key: AgentHistoryOrderKey): void;

  /**
   * Reads the original ordering key from a history entry.
   *
   * @param entry Complete history entry.
   * @returns Original complete ordering key.
   */
  fromEntry(entry: AgentHistoryEntry): AgentHistoryOrderKey;

  /**
   * Encodes a key for binary-collated provider indexes.
   *
   * @param key Original complete ordering key.
   * @returns Prefix-safe sortable index value.
   */
  indexValue(key: AgentHistoryOrderKey): string;

  /**
   * Compares two keys in newest-first order.
   *
   * @param left First complete key.
   * @param right Second complete key.
   * @returns Negative, zero, or positive comparison.
   */
  compare(left: AgentHistoryOrderKey, right: AgentHistoryOrderKey): number;
}

/**
 * Builds and compares the provider-independent complete Agent history key.
 */
export const AgentHistoryKeys: AgentHistoryKeyOperations = Object.freeze({
  /**
   * Returns the numeric category used to order entries with equal timestamps.
   *
   * @param category Entry category recorded by the history Proto.
   * @returns Stable ordering rank of that category.
   */
  kind(category: AgentHistoryOrderKey["category"]): number {
    const rank = categoryRank[category];
    if (typeof rank !== "number") throw new TypeError("Agent history category is required.");
    return rank;
  },

  /**
   * Validates the timestamp and immutable ID used for native history paging.
   *
   * @param key Entry identity and timestamp, or a cursor with those same fields.
   */
  validate(key: AgentHistoryOrderKey): void {
    HistoryValidation.timestamp(key.occurredAt);
    if (!key.recordId.length) throw new TypeError("Agent history record ID is required.");
    if (!key.recordId.isWellFormed())
      throw new URIError("Agent history record ID requires valid Unicode.");
  },

  /**
   * Validates enclosed time and identity while reading the complete key.
   *
   * @param entry Recorded Proto oneof.
   * @returns Complete key after validating the enclosed occurrence time.
   */
  fromEntry(entry: AgentHistoryEntry): AgentHistoryOrderKey {
    const occurredAt = entry.whenOccurred;
    const item = entry.item;
    if (occurredAt === undefined || item.case === undefined)
      throw new TypeError("Agent history requires an occurrence time and one item.");
    if (item.case === "conversationRecord") {
      const record = item.value;
      if (record.conversation?.value === undefined || record.conversation.value.length === 0)
        throw new TypeError("Conversation history requires a ConversationId.");
      HistoryValidation.sameTime(occurredAt, record.whenOccurred);
      return { occurredAt, category: "conversation", recordId: record.id?.value ?? "" };
    }
    if (item.case === "modelRequest" || item.case === "submissionAttempt")
      return HistoryValidation.modelCommandKey(entry, occurredAt);
    if (item.case === "handledOutcome" || item.case === "abandonment")
      return HistoryValidation.modelOutcomeKey(entry, occurredAt);
    const event = item.value;
    HistoryValidation.sameTime(occurredAt, event.context?.timestamp);
    return {
      occurredAt,
      category: item.case === "systemEvent" ? "system" : "domain",
      recordId: event.id?.value ?? "",
    };
  },

  /**
   * Encodes the full key for binary-collated history range indexes.
   *
   * @param key Original complete history key.
   * @returns Fixed-width reverse time, category rank, and prefix-safe UTF-8 hex ID.
   */
  indexValue(key: AgentHistoryOrderKey): string {
    AgentHistoryKeys.validate(key);
    const seconds = (maxSeconds - key.occurredAt.seconds).toString().padStart(12, "0");
    const nanos = (999999999 - key.occurredAt.nanos).toString().padStart(9, "0");
    const rank = AgentHistoryKeys.kind(key.category);
    const id = Utf8Ids.hex(key.recordId);
    return `${seconds}${nanos}${String(rank)}${id}!`;
  },

  /**
   * Compares complete keys in newest-first Agent history order.
   *
   * @param left First complete key.
   * @param right Second complete key.
   * @returns Negative, zero, or positive key comparison.
   */
  compare(left: AgentHistoryOrderKey, right: AgentHistoryOrderKey): number {
    const first = this.indexValue(left);
    const second = this.indexValue(right);
    return first < second ? -1 : first > second ? 1 : 0;
  },
});

/**
 * Encodes valid Unicode IDs as unsigned UTF-8 byte hex for prefix-safe keys.
 */
const Utf8Ids = Object.freeze({
  /**
   * Encodes an identifier without locale collation or platform byte APIs.
   *
   * @param value Existing immutable record ID.
   * @returns Lowercase two-digit hex for every UTF-8 byte.
   */
  hex(value: string): string {
    const encoded = encodeURIComponent(value);
    let result = "";
    for (let index = 0; index < encoded.length; index += 1) {
      if (encoded[index] === "%") {
        result += encoded.slice(index + 1, index + 3).toLowerCase();
        index += 2;
      } else {
        result += encoded.charCodeAt(index).toString(16).padStart(2, "0");
      }
    }
    return result;
  },
});

/**
 * Validates original occurrence times before indexing.
 */
const HistoryValidation = Object.freeze({
  /**
   * Checks handled and abandoned model history identity and occurrence time.
   *
   * @param entry Handled or abandonment history entry.
   * @param occurredAt Wrapper occurrence time.
   * @returns Complete outcome order key.
   */
  modelOutcomeKey(entry: AgentHistoryEntry, occurredAt: Timestamp): AgentHistoryOrderKey {
    const item = entry.item;
    if (item.case !== "handledOutcome" && item.case !== "abandonment")
      throw new TypeError("Expected a model outcome history entry.");
    const time = item.case === "handledOutcome" ? item.value.whenHandled : item.value.whenAbandoned;
    this.sameTime(occurredAt, time);
    if (!item.value.call?.value || !item.value.conversation?.value)
      throw new TypeError("Model outcome history requires call and conversation IDs.");
    if (item.case === "handledOutcome" && item.value.outcome === undefined)
      throw new TypeError("Handled model outcome history requires its complete Event.");
    if (item.case === "abandonment" && item.value.source.case === undefined)
      throw new TypeError("Model abandonment history requires its triggering signal.");
    return {
      occurredAt,
      category: item.case === "handledOutcome" ? "handled" : "abandoned",
      recordId: item.value.id,
    };
  },

  /**
   * Validates the prepared Command envelope and indexes its logical call.
   *
   * @param entry Prepared model request or submission attempt.
   * @param occurredAt Wrapper occurrence time.
   * @returns Complete order key for a model Command entry.
   */
  modelCommandKey(entry: AgentHistoryEntry, occurredAt: Timestamp): AgentHistoryOrderKey {
    const item = entry.item;
    if (item.case !== "modelRequest" && item.case !== "submissionAttempt")
      throw new TypeError("Expected a model Command history entry.");
    const command = item.case === "modelRequest" ? item.value.request : item.value.command;
    const payload = command?.message && AnyPacker.tryUnpack(command.message, CallModelSchema);
    const callId = payload?.call?.id?.value;
    if (!callId) throw new TypeError("Model request history requires a CallModel Command.");
    if (item.case === "modelRequest" && item.value.source.case === undefined)
      throw new TypeError("Model request history requires its triggering signal.");
    const time =
      item.case === "modelRequest" ? payload.call?.whenRequested : item.value.whenAttempted;
    HistoryValidation.sameTime(occurredAt, time);
    if (item.case === "submissionAttempt")
      HistoryValidation.sameTime(occurredAt, payload.whenSubmissionAttempted);
    return {
      occurredAt,
      category: item.case === "modelRequest" ? "request" : "attempt",
      recordId: item.case === "modelRequest" ? callId : item.value.id,
    };
  },

  /**
   * Verifies an enclosed occurrence time.
   *
   * @param wrapper History wrapper occurrence time.
   * @param enclosed Enclosed record or Event occurrence time.
   */
  sameTime(wrapper: Timestamp, enclosed: Timestamp | undefined): void {
    this.timestamp(wrapper);
    if (wrapper.seconds !== enclosed?.seconds || wrapper.nanos !== enclosed.nanos)
      throw new TypeError("Agent history wrapper time must equal its recorded occurrence time.");
  },

  /**
   * Checks the complete Protobuf Timestamp range.
   *
   * @param value Original occurrence time.
   */
  timestamp(value: Timestamp): void {
    if (
      typeof value.seconds !== "bigint" ||
      value.seconds < minSeconds ||
      value.seconds > maxSeconds
    )
      throw new RangeError("Agent history timestamp seconds are outside the Protobuf range.");
    if (!Number.isInteger(value.nanos) || value.nanos < 0 || value.nanos > 999999999)
      throw new RangeError("Agent history timestamp nanoseconds are outside the Protobuf range.");
  },
});
