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
import { type AgentHistoryEntry, type AgentId } from "@spine-event-engine/proto/agent";
import {
  AgentHistoryKeys,
  AgentHistoryPages,
  type AgentHistoryPage,
  type AgentHistoryRead,
  type AgentHistoryStorage,
  type AgentHistoryStorageInput,
} from "@spine-event-engine/storage/provider";
import { AgentHistoryRecords } from "@spine-event-engine/storage/provider";

import {
  DatastoreRecordStorage,
  DatastoreTransactions,
  type DatastorePageCursor,
  type DatastoreRangeFilter,
} from "./record-storage.js";
import { NativeTransactions, type NativeRow } from "./transaction-rows.js";

/**
 * Hashes complete identities into bounded physical IDs and indexed scope keys.
 */
export const AgentHistoryHash = {
  /**
   * Calculates the fixed-width digest of a complete logical identity.
   *
   * @param value Complete logical identity.
   * @returns Full SHA-256 hex digest.
   */
  value(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
  },
};

/**
 * Names one Datastore kind for a registered Agent state type.
 */
export const DatastoreAgentHistoryKinds: Readonly<{ of(groupName: string): string }> =
  Object.freeze({
    /**
     * Uses the qualified Proto state name and rejects names past Datastore's kind limit.
     *
     * @param groupName Qualified registered state Proto name.
     * @returns Kind containing all instances of that state type.
     */
    of(groupName: string): string {
      const kind = `spine_agent_history_${groupName}`;
      if (Buffer.byteLength(kind, "utf8") > 1_500)
        throw new Error("Datastore Agent history kind exceeds 1,500 bytes.");
      return kind;
    },
  });

/**
 * Stores Agent history in one Datastore kind per registered state type.
 *
 * @typeParam Id Typed Agent identifier.
 */
export class DatastoreAgentHistory<Id> implements AgentHistoryStorage<Id> {
  /**
   * Records whether this handle accepts calls.
   */
  #open = true;

  /**
   * Binds one typed Agent repository to the provider record handle.
   *
   * @param input Repository and complete tenant scope.
   * @param records Native record-family storage.
   * @param onAdmit Tracks a complete public batch through factory shutdown.
   */
  constructor(
    private readonly input: AgentHistoryStorageInput<Id>,
    private readonly records: DatastoreRecordStorage<string, AgentHistoryEntry>,
    private readonly onAdmit: (work: () => Promise<void>) => Promise<void> = (work) => work(),
  ) {}

  /**
   * Writes atomically appends one captured immutable audit group.
   * @param entityId Typed Agent identifier.
   * @param entries Original Agent audit entries.
   * @returns Completion after all rows commit or the group rolls back.
   */
  appendAll(entityId: Id, entries: readonly AgentHistoryEntry[]): Promise<void> {
    return this.onAdmit(() => this.appendAllAdmitted(entityId, entries));
  }

  /**
   * Performs an admitted native transaction for the complete audit group.
   *
   * @param entityId Typed Entity identifier.
   * @param entries Complete immutable history group.
   * @returns Completion after the complete immutable audit group commits atomically.
   */
  private async appendAllAdmitted(
    entityId: Id,
    entries: readonly AgentHistoryEntry[],
  ): Promise<void> {
    this.requireOpen();
    const agent = this.agent(entityId);
    const unique = new Map<string, NativeRow>();
    for (const entry of entries) {
      if (AgentHistoryKeys.indexValue(AgentHistoryKeys.fromEntry(entry)).length > 1500)
        throw new RangeError(
          "Agent history ordering key exceeds the Datastore indexed-value limit.",
        );
      const record = AgentHistoryRecords.capture(agent, entry);
      const slot = AgentHistoryRecords.slot(record);
      const row = this.records.comparisonEntity(record);
      const prior = unique.get(slot);
      if (prior !== undefined && !NativeTransactions.matchesPayload(prior.data, row))
        throw new Error("Datastore Agent history record ID conflicts with immutable content.");
      unique.set(slot, row);
    }
    if (unique.size === 0) return;
    const rows = [...unique.values()];
    try {
      await this.commitGroup(rows);
    } catch (error) {
      await this.resolveSingleConflict(rows, error);
    }
  }

  /**
   * Returns after confirming an identical winner for an aborted single-row transaction.
   *
   * @param rows Prepared rows from the attempted append.
   * @param error Transaction failure to preserve when no matching row exists.
   * @returns Completion only when the stored row has identical bytes.
   */
  private async resolveSingleConflict(rows: readonly NativeRow[], error: unknown): Promise<void> {
    if (rows.length !== 1 || !DatastoreTransactions.retry(error)) throw error;
    const row = rows[0];
    if (row === undefined) throw error;
    const stored = await this.records.readTransactionRow(row.key);
    if (stored === undefined) throw error;
    if (!NativeTransactions.matchesPayload(stored, row))
      throw new Error("Datastore Agent history record ID conflicts with immutable content.");
  }

  /**
   * Checks immutable rows and stages missing rows in one native transaction.
   *
   * @param rows Complete prepared provider rows.
   * @returns Completion after immutable rows commit in one native transaction.
   */
  private async commitGroup(rows: readonly NativeRow[]): Promise<void> {
    const tx = this.records.transaction();
    try {
      await tx.run();
      for (const row of rows) {
        const value = await tx.get(row.key, { wrapNumbers: true });
        const raw = (Array.isArray(value) ? value[0] : value) as
          Record<string | symbol, unknown> | undefined;
        if (raw === undefined) tx.save(this.records.checkedTransactionEntity(row));
        else if (!NativeTransactions.matchesPayload(raw, row))
          throw new Error("Datastore Agent history record ID conflicts with immutable content.");
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Writes one original entry or confirms byte-identical content.
   *
   * @param entityId Typed Agent identifier.
   * @param entry Complete history entry.
   * @returns Completion after immutable storage confirms the entry.
   */
  append(entityId: Id, entry: AgentHistoryEntry): Promise<void> {
    return this.appendAll(entityId, [entry]);
  }

  /**
   * Reads a bounded indexed page in full Timestamp/category/UTF-8 order.
   *
   * @param request Typed Agent, view, continuation, and response limits.
   * @returns Original entries and continuation status.
   */
  async read(request: AgentHistoryRead<Id>): Promise<AgentHistoryPage> {
    this.requireOpen();
    const agent = this.agent(request.entityId);
    const after =
      request.after === undefined ? undefined : AgentHistoryKeys.indexValue(request.after);
    this.validateView(request);
    return AgentHistoryPages.read(request, agent, after, (cursor, limit) =>
      this.fetch(agent, request, cursor, limit),
    );
  }

  /**
   * Reads a prepared request by its exact immutable primary identity.
   *
   * @param entityId Typed Agent identifier.
   * @param callId Logical model call ID.
   * @returns Original prepared request entry when present.
   */
  async readModelRequest(entityId: Id, callId: string): Promise<AgentHistoryEntry | undefined> {
    this.requireOpen();
    const agent = this.agent(entityId);
    const slot = AgentHistoryHash.value(AgentHistoryRecords.requestSlot(agent, callId));
    const record = await this.records.read(slot);
    return record === undefined
      ? undefined
      : AgentHistoryRecords.requestEntry(record, agent, callId);
  }

  /**
   * Checks that the typed ID resolves to this registered state type.
   *
   * @param entityId Typed Agent identifier.
   * @returns Complete Agent identity for this kind.
   */
  private agent(entityId: Id): AgentId {
    const agent = this.input.agent(entityId);
    if (agent.stateTypeName !== this.input.stateTypeName)
      throw new TypeError("Agent history state type differs from registration.");
    return agent;
  }

  /**
   * Closes this handle without deleting stored records.
   */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.records.close();
  }

  /**
   * Reads bounded native pages with complete scope and view predicates.
   *
   * @param agent Complete typed Agent identity.
   * @param request View and response bounds.
   * @param after Exclusive encoded order key.
   * @param limit Maximum native rows for this chunk.
   * @returns Complete original stored records.
   */
  private async fetch(
    agent: AgentId,
    request: AgentHistoryRead<Id>,
    after: string | undefined,
    limit: number,
  ): Promise<readonly AgentHistoryEntry[]> {
    const filters: DatastoreRangeFilter[] = [
      {
        property: "scope_digest",
        operator: "=",
        value: AgentHistoryHash.value(AgentHistoryRecords.scope(agent)),
      },
    ];
    this.viewPredicate(request, filters);
    if (after !== undefined) filters.push({ property: "order_key", operator: ">", value: after });
    const result: AgentHistoryEntry[] = [];
    let cursor: DatastorePageCursor | undefined;
    do {
      const page = await this.records.queryProviderPage({
        filters,
        order: [{ property: "order_key", direction: "asc" }],
        limit: limit - result.length,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const { record } of page.entries) result.push(this.assertScope(record, request));
      cursor = page.cursor;
      if (!page.hasMore) break;
    } while (result.length < limit && cursor !== undefined);
    return result;
  }

  /**
   * Adds one indexed category or conversation predicate.
   *
   * @param request Selected history view.
   * @param filters Mutable native Datastore filters.
   */
  private viewPredicate(request: AgentHistoryRead<Id>, filters: DatastoreRangeFilter[]): void {
    if (request.view.kind === "full") return;
    if (request.view.kind === "conversation") {
      const conversation = request.view.conversation.value;
      filters.push({
        property: "conversation_digest",
        operator: "=",
        value: AgentHistoryHash.value(conversation),
      });
      return;
    }
    filters.push({ property: "category", operator: "=", value: request.view.kind });
  }

  /**
   * Rejects a digest collision rather than exposing another repository's row.
   *
   * @param record Decoded original storage envelope.
   * @param request Selected view and conversation.
   * @returns Record after its complete scope is checked.
   */
  private assertScope(record: AgentHistoryEntry, request: AgentHistoryRead<Id>): AgentHistoryEntry {
    if (
      request.view.kind === "conversation" &&
      (record.item.case !== "conversationRecord" ||
        record.item.value.conversation?.value !== request.view.conversation.value)
    )
      throw new Error("Datastore Agent history conversation digest collides.");
    return record;
  }

  /**
   * Validates view identity and complete-key continuation category.
   *
   * @param request View and continuation key.
   */
  private validateView(request: AgentHistoryRead<Id>): void {
    const kind = request.view.kind;
    if (kind === "conversation" && request.view.conversation.value.length === 0)
      throw new TypeError("Conversation history requires a ConversationId.");
    if (request.after !== undefined && kind !== "full" && request.after.category !== kind)
      throw new TypeError("Agent history boundary category does not match the view.");
  }

  /**
   * Rejects calls after this handle closes.
   */
  private requireOpen(): void {
    if (!this.#open) throw new Error("Agent history storage handle is closed.");
  }
}
