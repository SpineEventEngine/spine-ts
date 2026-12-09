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
import { fromBinary } from "@bufbuild/protobuf";
import {
  AgentHistoryEntrySchema,
  type AgentHistoryEntry,
  type AgentId,
} from "@spine-event-engine/proto/agent";
import {
  AgentHistoryPages,
  AgentHistoryRecords,
  AgentHistorySql,
  type AgentHistoryCapacity,
  type AgentHistoryOrderKey,
  type AgentHistoryPage,
  type AgentHistoryRead,
  type AgentHistoryStorage,
  type AgentHistoryStorageInput,
  type StoragePreparationMode,
} from "@spine-event-engine/storage/provider";
import type { PoolClient } from "pg";
import { PostgresRecordStorage, type OnPublicOperation } from "./record-storage.js";

/**
 * Hashes stable auxiliary SQL identities.
 */
export const AgentHistoryHash = {
  /**
   * Returns a complete SHA-256 digest in hexadecimal.
   *
   * @param value Text used to identify a history table or its index.
   * @returns Full SHA-256 digest in hexadecimal.
   */
  value(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
  },
};

/**
 * Operates on one Agent state type's native immutable history table.
 *
 * @typeParam Id - Typed identifier of this Agent state.
 */
export class PostgresAgentHistory<Id> implements AgentHistoryStorage<Id> {
  /**
   * Declares no application-imposed history capacity.
   */
  readonly capacity: AgentHistoryCapacity = Object.freeze({});

  #open = true;

  #ready: Promise<void> | undefined;

  /**
   * Binds a repository to its tenant and per-type history table.
   *
   * @param input Registered state type and conversions for its Agent ID.
   * @param records Tenant-bound connection and table resolver.
   * @param onAdmit Admits the operation while the factory is open.
   * @param onPrepare Prepares the table through the factory when supplied.
   */
  constructor(
    private readonly input: AgentHistoryStorageInput<Id>,
    private readonly records: PostgresRecordStorage<string, AgentHistoryEntry>,
    private readonly onAdmit: OnPublicOperation,
    private readonly onPrepare?: (mode: StoragePreparationMode) => Promise<void>,
  ) {}

  /**
   * Writes one original history entry.
   *
   * @param entityId Typed ID of the Agent instance.
   * @param entry Complete Protobuf history entry.
   * @returns Completion after the entry is written or confirmed as an identical retry.
   */
  append(entityId: Id, entry: AgentHistoryEntry): Promise<void> {
    return this.appendAll(entityId, [entry]);
  }

  /**
   * Writes an immutable group within one database transaction.
   *
   * @param entityId Typed ID of the Agent instance.
   * @param entries Entries to append to the same Agent history.
   * @returns Completion after the transaction commits the entries.
   */
  appendAll(entityId: Id, entries: readonly AgentHistoryEntry[]): Promise<void> {
    return this.onAdmit(async () => {
      this.requireOpen();
      const agent = this.agent(entityId);
      const idText = this.input.idText(entityId);
      const rows = entries.map((entry) => AgentHistorySql.row(idText, agent, entry));
      if (rows.length === 0) return;
      await this.ready();
      const executor = this.records.historyExecutor();
      await executor.transaction(async (client) => {
        for (const row of rows) await PostgresAgentHistorySql.append(client, executor.table(), row);
      });
    });
  }

  /**
   * Reads the prepared request through its exact physical identity.
   *
   * @param entityId Typed ID of the Agent instance.
   * @param callId Logical ID of the prepared model request.
   * @returns Original request entry, or undefined when absent.
   */
  readModelRequest(entityId: Id, callId: string): Promise<AgentHistoryEntry | undefined> {
    return this.onAdmit(async () => {
      this.requireOpen();
      if (!callId) throw new TypeError("Agent model request lookup requires call identity.");
      await this.ready();
      const agent = this.agent(entityId);
      const idText = this.input.idText(entityId);
      const entryKey = AgentHistorySql.entryKey(idText, "request", callId);
      const executor = this.records.historyExecutor();
      return executor.using(async (client) => {
        const result = await client.query<{ bytes: Buffer }>(
          `SELECT bytes FROM ${executor.table()} WHERE entry_key=$1 AND agent_id=$2 AND entry_kind=$3 AND record_id=$4`,
          [
            Buffer.from(entryKey),
            Buffer.from(idText),
            AgentHistorySql.kind("request"),
            Buffer.from(callId),
          ],
        );
        const bytes = result.rows[0]?.bytes;
        return bytes === undefined
          ? undefined
          : AgentHistoryRecords.requestEntry(
              fromBinary(AgentHistoryEntrySchema, Uint8Array.from(bytes)),
              agent,
              callId,
            );
      });
    });
  }

  /**
   * Reads the requested native page in complete key order.
   *
   * @param request Agent instance, history view, boundary and page size.
   * @returns Ordered entries and the continuation for the next page.
   */
  read(request: AgentHistoryRead<Id>): Promise<AgentHistoryPage> {
    return this.onAdmit(async () => {
      this.requireOpen();
      await this.ready();
      this.validateView(request);
      const agent = this.agent(request.entityId);
      const idText = this.input.idText(request.entityId);
      return AgentHistoryPages.readByKey(request, agent, (after, limit) =>
        this.fetch(idText, request, after, limit),
      );
    });
  }

  /**
   * Closes this handle without removing stored entries.
   */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.records.close();
  }

  /**
   * Prepares one per-type table once per handle.
   *
   * @returns Completion after the table is ready for use.
   */
  private ready(): Promise<void> {
    return (this.#ready ??= this.initialize().catch((error: unknown) => {
      this.#ready = undefined;
      throw error;
    }));
  }

  /**
   * Binds the tenant, then creates or validates the physical layout.
   *
   * @returns Completion after the table and indexes are available.
   */
  private async initialize(): Promise<void> {
    const executor = this.records.historyExecutor();
    await executor.prepare();
    if (this.onPrepare !== undefined) await this.onPrepare("create");
    else
      await executor.using((client) =>
        PostgresAgentHistorySql.prepare(client, executor.table(), "create"),
      );
  }

  /**
   * Applies exact selectors before the native page limit.
   *
   * @param idText Instance ID converted by the registered repository.
   * @param request Agent instance, history view, boundary and page size.
   * @param after Exclusive boundary in native history order.
   * @param limit Number of rows requested by the page reader.
   * @returns Decoded entries in database order.
   */
  private async fetch(
    idText: string,
    request: AgentHistoryRead<Id>,
    after: AgentHistoryOrderKey | undefined,
    limit: number,
  ): Promise<readonly AgentHistoryEntry[]> {
    const executor = this.records.historyExecutor();
    const values: unknown[] = [Buffer.from(idText)];
    const clauses = ["md5(agent_id)=md5($1::bytea)", "agent_id=$1"];
    this.viewPredicate(request, values, clauses);
    if (after !== undefined) this.cursorPredicate(after, values, clauses);
    values.push(limit);
    const limitParameter = `$${String(values.length)}`;
    const sql =
      `SELECT bytes FROM ${executor.table()} WHERE ${clauses.join(" AND ")} ` +
      "ORDER BY when_seconds DESC, when_nanos DESC, entry_kind ASC, record_id ASC " +
      `LIMIT ${limitParameter}`;
    return executor.using(async (client) => {
      const result = await client.query<{ bytes: Buffer }>(sql, values);
      return result.rows.map((row) =>
        fromBinary(AgentHistoryEntrySchema, Uint8Array.from(row.bytes)),
      );
    });
  }

  /**
   * Adds the exact view selector before the native limit.
   *
   * @param request Selected history view.
   * @param values Bound SQL values.
   * @param clauses SQL predicates.
   */
  private viewPredicate(request: AgentHistoryRead<Id>, values: unknown[], clauses: string[]): void {
    if (request.view.kind === "conversation") {
      values.push(Buffer.from(request.view.conversation.value));
      const parameter = `$${String(values.length)}`;
      clauses.push(`md5(conversation_id)=md5(${parameter}::bytea)`, `conversation_id=${parameter}`);
    } else if (request.view.kind !== "full") {
      values.push(AgentHistorySql.kind(request.view.kind));
      clauses.push(`entry_kind=$${String(values.length)}`);
    }
  }

  /**
   * Adds the exclusive native order boundary.
   *
   * @param after Original key of the previous entry.
   * @param values Bound SQL values.
   * @param clauses SQL predicates.
   */
  private cursorPredicate(after: AgentHistoryOrderKey, values: unknown[], clauses: string[]): void {
    values.push(
      after.occurredAt.seconds.toString(),
      after.occurredAt.nanos,
      AgentHistorySql.kind(after.category),
      Buffer.from(after.recordId),
    );
    const n = values.length;
    const seconds = `$${String(n - 3)}`;
    const nanos = `$${String(n - 2)}`;
    const kind = `$${String(n - 1)}`;
    const record = `$${String(n)}`;
    clauses.push(
      `(when_seconds < ${seconds} OR (when_seconds = ${seconds} AND when_nanos < ${nanos}) OR ` +
        `(when_seconds = ${seconds} AND when_nanos = ${nanos} AND entry_kind > ${kind}) OR ` +
        `(when_seconds = ${seconds} AND when_nanos = ${nanos} AND entry_kind = ${kind} ` +
        `AND record_id > ${record}))`,
    );
  }

  /**
   * Checks the view and continuation category.
   *
   * @param request Agent instance, history view, boundary and page size.
   */
  private validateView(request: AgentHistoryRead<Id>): void {
    const kind = request.view.kind;
    if (kind === "conversation" && request.view.conversation.value.length === 0)
      throw new TypeError("Conversation history requires a ConversationId.");
    if (request.after !== undefined && kind !== "full" && request.after.category !== kind)
      throw new TypeError("Agent history boundary category does not match the view.");
  }

  /**
   * Checks the typed Agent ID against the state type selected for this table.
   *
   * @param entityId Typed ID of the Agent instance.
   * @returns Agent identity checked for this table.
   */
  private agent(entityId: Id): AgentId {
    const agent = this.input.agent(entityId);
    if (agent.stateTypeUrl !== this.input.stateTypeUrl)
      throw new TypeError("Agent history state type differs from registration.");
    return agent;
  }

  /**
   * Rejects a call after close.
   */
  private requireOpen(): void {
    if (!this.#open) throw new Error("Agent history storage handle is closed.");
  }
}

/**
 * Creates, checks, reads and writes the native PostgreSQL history layout.
 */
export const PostgresAgentHistorySql = {
  /**
   * Creates or validates the exact columns and indexes.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param mode Whether to create missing storage or validate existing storage.
   * @param customCreate Optional native-table create statement from the configured factory.
   * @returns Completion after the requested storage preparation.
   */
  async prepare(
    client: PoolClient,
    table: string,
    mode: StoragePreparationMode,
    customCreate?: string,
  ): Promise<void> {
    if (mode === "create")
      await client.query(
        customCreate ??
          `CREATE TABLE IF NOT EXISTS ${table} (` +
            `agent_id bytea NOT NULL, entry_kind smallint NOT NULL, record_id bytea NOT NULL, ` +
            `conversation_id bytea, when_seconds bigint NOT NULL, when_nanos integer NOT NULL, ` +
            `entry_key bytea NOT NULL PRIMARY KEY, bytes bytea NOT NULL)`,
      );
    await this.checkColumns(client, table);
    await this.checkPrimary(client, table);
    await this.checkUnique(client, table);
    await PostgresAgentIndexes.prepare(client, table, mode);
  },

  /**
   * Rejects extra unique keys that would exclude a distinct immutable entry.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after all extra unique keys are compatible.
   */
  async checkUnique(client: PoolClient, table: string): Promise<void> {
    const indexes = await client.query<{
      includes_entry_key: boolean;
      indimmediate: boolean;
      key_count: number;
      partial: boolean;
    }>(
      "SELECT EXISTS (SELECT 1 FROM generate_series(0, i.indnkeyatts - 1) AS position(n) " +
        "JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[position.n] " +
        "WHERE a.attname='entry_key') AS includes_entry_key, i.indimmediate, " +
        "i.indnkeyatts AS key_count, i.indpred IS NOT NULL AS partial FROM pg_index i " +
        "WHERE i.indrelid=to_regclass($1) AND i.indisunique AND NOT i.indisprimary",
      [table],
    );
    if (
      indexes.rows.some(
        (index) =>
          !index.includes_entry_key ||
          (!index.indimmediate && index.key_count === 1 && !index.partial),
      )
    )
      throw new Error("PostgreSQL Agent history unique index is incompatible.");
  },

  /**
   * Checks the exact native column types and nullability.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after column validation.
   */
  async checkColumns(client: PoolClient, table: string): Promise<void> {
    const columns = await client.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      generated: string;
      identity: string;
    }>(
      `SELECT attname AS column_name, format_type(atttypid, atttypmod) AS data_type, ` +
        `CASE WHEN attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable, ` +
        `attgenerated AS generated, attidentity AS identity ` +
        `FROM pg_attribute WHERE attrelid=to_regclass($1) AND attnum>0 AND NOT attisdropped`,
      [table],
    );
    const expected = new Map([
      ["agent_id", "bytea:NO"],
      ["entry_kind", "smallint:NO"],
      ["record_id", "bytea:NO"],
      ["conversation_id", "bytea:YES"],
      ["when_seconds", "bigint:NO"],
      ["when_nanos", "integer:NO"],
      ["entry_key", "bytea:NO"],
      ["bytes", "bytea:NO"],
    ]);
    if (
      columns.rows.length !== expected.size ||
      columns.rows.some(
        (row) =>
          expected.get(row.column_name) !== `${row.data_type}:${row.is_nullable}` ||
          row.generated !== "" ||
          row.identity !== "",
      )
    )
      throw new Error("PostgreSQL Agent history table is incompatible.");
  },

  /**
   * Checks the unique entry key used for immutable retries.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after primary-key validation.
   */
  async checkPrimary(client: PoolClient, table: string): Promise<void> {
    const primary = await client.query<{
      column_name: string;
      indisvalid: boolean;
      indisready: boolean;
      indimmediate: boolean;
    }>(
      "SELECT a.attname AS column_name, i.indisvalid, i.indisready, i.indimmediate FROM pg_index i " +
        "JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0] " +
        "WHERE i.indrelid=to_regclass($1) AND i.indisprimary AND i.indnkeyatts=1",
      [table],
    );
    if (
      primary.rows.length !== 1 ||
      primary.rows[0]?.column_name !== "entry_key" ||
      !primary.rows[0].indisvalid ||
      !primary.rows[0].indisready ||
      !primary.rows[0].indimmediate
    )
      throw new Error("PostgreSQL Agent history primary key is incompatible.");
  },

  /**
   * Writes a captured row or verifies the exact original identity and payload on retry.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param row Full original entry and its SQL column values.
   * @returns Completion after the entry is written or confirmed as an identical retry.
   */
  async append(
    client: PoolClient,
    table: string,
    row: ReturnType<typeof AgentHistorySql.row>,
  ): Promise<void> {
    const values = [
      Buffer.from(row.agentId),
      row.entryKind,
      Buffer.from(row.recordId),
      row.conversationId === null ? null : Buffer.from(row.conversationId),
      row.whenSeconds.toString(),
      row.whenNanos,
      Buffer.from(row.entryKey),
      Buffer.from(row.bytes),
    ];
    const inserted = await client.query(
      `INSERT INTO ${table} ` +
        "(agent_id,entry_kind,record_id,conversation_id,when_seconds,when_nanos,entry_key,bytes) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (entry_key) DO NOTHING RETURNING entry_key",
      values,
    );
    if (inserted.rowCount) return;
    await this.verifyRetry(client, table, row);
  },

  /**
   * Compares a duplicate key with its complete original identity and payload.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param row Candidate immutable entry.
   * @returns Completion when the retry is byte-identical.
   */
  async verifyRetry(
    client: PoolClient,
    table: string,
    row: ReturnType<typeof AgentHistorySql.row>,
  ): Promise<void> {
    const existing = await client.query<{
      agent_id: Buffer;
      entry_kind: number;
      record_id: Buffer;
      conversation_id: Buffer | null;
      when_seconds: string;
      when_nanos: number;
      bytes: Buffer;
    }>(
      "SELECT agent_id,entry_kind,record_id,conversation_id,when_seconds,when_nanos,bytes " +
        `FROM ${table} WHERE entry_key=$1`,
      [Buffer.from(row.entryKey)],
    );
    const prior = existing.rows[0];
    if (prior === undefined || !this.sameRow(prior, row))
      throw new Error("Agent history immutable identity or payload conflict.");
  },

  /**
   * Compares every original SQL field on a duplicate retry.
   *
   * @param prior Existing native row.
   * @param row Candidate immutable entry.
   * @returns Whether the original identity and payload match.
   */
  sameRow(
    prior: {
      agent_id: Buffer;
      entry_kind: number;
      record_id: Buffer;
      conversation_id: Buffer | null;
      when_seconds: string;
      when_nanos: number;
      bytes: Buffer;
    },
    row: ReturnType<typeof AgentHistorySql.row>,
  ): boolean {
    return (
      prior.agent_id.equals(row.agentId) &&
      prior.entry_kind === row.entryKind &&
      prior.record_id.equals(row.recordId) &&
      (row.conversationId === null
        ? prior.conversation_id === null
        : prior.conversation_id?.equals(row.conversationId) === true) &&
      BigInt(prior.when_seconds) === row.whenSeconds &&
      prior.when_nanos === row.whenNanos &&
      prior.bytes.equals(row.bytes)
    );
  },
};

/**
 * Verifies the three per-type native history indexes.
 */
export const PostgresAgentIndexes = {
  /**
   * Creates or checks ordered full, kind and conversation indexes.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param mode Whether to create missing storage or validate existing storage.
   * @returns Completion after the requested storage preparation.
   */
  async prepare(client: PoolClient, table: string, mode: StoragePreparationMode): Promise<void> {
    for (const [kind, columns] of [
      ["full", "md5(agent_id), when_seconds DESC, when_nanos DESC, entry_kind"],
      ["category", "md5(agent_id), entry_kind, when_seconds DESC, when_nanos DESC"],
      [
        "conversation",
        "md5(agent_id), md5(conversation_id), when_seconds DESC, when_nanos DESC, entry_kind",
      ],
    ] as const) {
      const name = `ah_${createHash("sha256").update(table).digest("hex").slice(0, 16)}_${kind}`;
      await this.ensure(client, table, name, columns, mode);
    }
  },

  /**
   * Checks one exact secondary index.
   *
   * @param client PostgreSQL connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param name Physical index name for this table.
   * @param columns Ordered expressions declared for this index.
   * @param mode Whether to create missing storage or validate existing storage.
   * @returns Completion after this index passes validation.
   */
  async ensure(
    client: PoolClient,
    table: string,
    name: string,
    columns: string,
    mode: StoragePreparationMode,
  ): Promise<void> {
    if (mode === "create")
      await client.query(`CREATE INDEX IF NOT EXISTS "${name}" ON ${table} (${columns})`);
    const result = await client.query<{
      definition: string;
      indisvalid: boolean;
      indisready: boolean;
      indisunique: boolean;
    }>(
      "SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid, " +
        "i.indisready, i.indisunique " +
        "FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid " +
        "WHERE i.indrelid=to_regclass($1) AND c.relname=$2",
      [table, name],
    );
    const index = result.rows[0];
    if (
      !index?.indisvalid ||
      !index.indisready ||
      index.indisunique ||
      !index.definition.includes(" USING btree ") ||
      !index.definition.includes(`(${columns})`) ||
      index.definition.includes(" WHERE ")
    )
      throw new Error("PostgreSQL Agent history index is incompatible.");
  },
};
