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
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { MysqlRecordStorage, type OnPublicOperation } from "./record-storage.js";
import { MysqlAgentTransaction } from "./agent-transaction.js";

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
 * Declares full, kind and conversation per-type history indexes.
 */
export const AgentHistoryIndexes = [
  ["agent_history_full", ["agent_id(128)", "when_seconds", "when_nanos", "entry_kind"]],
  ["agent_history_category", ["agent_id(128)", "entry_kind", "when_seconds", "when_nanos"]],
  [
    "agent_history_conversation",
    ["agent_id(128)", "conversation_id(128)", "when_seconds", "when_nanos", "entry_kind"],
  ],
] as const;

/**
 * Maximum byte length of a native MySQL BLOB column.
 */
const AgentHistoryBlobBytes = 65_535;

/**
 * Maximum byte length of a native MySQL LONGBLOB column.
 */
const AgentHistoryPayloadBytes = 4_294_967_295;

/**
 * Operates on one Agent state type's native immutable history table.
 *
 * @typeParam Id - Typed identifier of this Agent state.
 */
export class MysqlAgentHistory<Id> implements AgentHistoryStorage<Id> {
  /**
   * Declares the native LONGBLOB payload capacity.
   */
  readonly capacity: AgentHistoryCapacity = Object.freeze({
    historyRecordBytes: AgentHistoryPayloadBytes,
  });

  #open = true;

  #ready: Promise<void> | undefined;

  #mariaDb: Promise<boolean> | undefined;

  /**
   * Binds one typed repository to its tenant table.
   *
   * @param input Registered state type and conversions for its Agent ID.
   * @param records Tenant-bound connection and table resolver.
   * @param onAdmit Admits the operation while the factory is open.
   * @param transaction Runs a batch on one connection with rollback on failure.
   * @param onPrepare Prepares the table through the factory when supplied.
   */
  constructor(
    private readonly input: AgentHistoryStorageInput<Id>,
    private readonly records: MysqlRecordStorage<string, AgentHistoryEntry>,
    private readonly onAdmit: OnPublicOperation = (work) => work(),
    private readonly transaction?: MysqlAgentTransaction | undefined,
    private readonly onPrepare?: ((mode: StoragePreparationMode) => Promise<void>) | undefined,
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
      if (this.transaction === undefined)
        throw new Error("MySQL Agent history transaction is unavailable.");
      await this.ready();
      await this.transaction.commit([this.records.tableName], async (connection) => {
        for (const row of rows)
          await MysqlAgentHistorySql.append(connection, this.records.tableName, row);
      });
    });
  }

  /**
   * Reads one prepared request by its complete immutable identity.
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
      const key = AgentHistorySql.entryKey(idText, "request", callId);
      return this.records.historyUsing(async (connection) => {
        const [rows] = await connection.query<(RowDataPacket & { bytes: Buffer })[]>(
          `SELECT bytes FROM \`${this.records.tableName}\` ` +
            "WHERE entry_key=? AND agent_id=? AND entry_kind=? AND record_id=?",
          [
            Buffer.from(key),
            Buffer.from(idText),
            AgentHistorySql.kind("request"),
            Buffer.from(callId),
          ],
        );
        const bytes = rows[0]?.bytes;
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
   * Returns the pending or completed table preparation.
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
   * Creates or validates this type's physical table.
   *
   * @returns Completion after the table and indexes are available.
   */
  private async initialize(): Promise<void> {
    if (this.onPrepare !== undefined) await this.onPrepare("create");
    else
      await this.records.historyUsing((connection) =>
        MysqlAgentHistorySql.prepare(connection, this.records.tableName, "create"),
      );
  }

  /**
   * Applies full selectors before the native limit.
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
    const values: unknown[] = [Buffer.from(idText)];
    const clauses = ["agent_id=?"];
    this.viewPredicate(request, values, clauses);
    if (after !== undefined) this.cursorPredicate(after, values, clauses);
    values.push(limit);
    const mariaDb = await this.isMariaDb();
    const select =
      `SELECT ${mariaDb ? "" : "/*+ SET_VAR(max_sort_length=65535) */ "}` +
      `bytes FROM \`${this.records.tableName}\` WHERE ${clauses.join(" AND ")} ` +
      "ORDER BY when_seconds DESC, when_nanos DESC, entry_kind ASC, record_id ASC LIMIT ?";
    const sql = mariaDb ? `SET STATEMENT max_sort_length=65535 FOR ${select}` : select;
    return this.records.historyPage(sql, values);
  }

  /**
   * Adds the exact view selector before the database limit.
   *
   * @param request Selected history view.
   * @param values Bound SQL values.
   * @param clauses SQL predicates.
   */
  private viewPredicate(request: AgentHistoryRead<Id>, values: unknown[], clauses: string[]): void {
    if (request.view.kind === "conversation") {
      values.push(Buffer.from(request.view.conversation.value));
      clauses.push("conversation_id=?");
    } else if (request.view.kind !== "full") {
      values.push(AgentHistorySql.kind(request.view.kind));
      clauses.push("entry_kind=?");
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
    const seconds = after.occurredAt.seconds.toString();
    const nanos = after.occurredAt.nanos;
    const kind = AgentHistorySql.kind(after.category);
    values.push(
      seconds,
      seconds,
      nanos,
      seconds,
      nanos,
      kind,
      seconds,
      nanos,
      kind,
      Buffer.from(after.recordId),
    );
    clauses.push(
      "(when_seconds < ? OR (when_seconds = ? AND when_nanos < ?) OR " +
        "(when_seconds = ? AND when_nanos = ? AND entry_kind > ?) OR " +
        "(when_seconds = ? AND when_nanos = ? AND entry_kind = ? AND record_id > ?))",
    );
  }

  /**
   * Checks the selected MySQL-family server once for statement-local sort configuration.
   *
   * @returns Whether this connection pool uses MariaDB.
   */
  private isMariaDb(): Promise<boolean> {
    return (this.#mariaDb ??= this.records
      .historyUsing(async (connection) => {
        const [rows] = await connection.query<(RowDataPacket & { version: string })[]>(
          "SELECT VERSION() AS version",
        );
        return rows[0]?.version.toLowerCase().includes("mariadb") ?? false;
      })
      .catch((error: unknown) => {
        this.#mariaDb = undefined;
        throw error;
      }));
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
 * Creates, checks and writes the native MySQL/MariaDB history table.
 */
export const MysqlAgentHistorySql = {
  /**
   * Creates or validates the exact columns, primary key and indexes.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param mode Whether to create missing storage or validate existing storage.
   * @param customCreate Optional native-table create statement from the configured factory.
   * @returns Completion after the requested storage preparation.
   */
  async prepare(
    connection: PoolConnection,
    table: string,
    mode: StoragePreparationMode,
    customCreate?: string,
  ): Promise<void> {
    if (mode === "create")
      await connection.query(
        customCreate ??
          `CREATE TABLE IF NOT EXISTS \`${table}\` (` +
            "agent_id BLOB NOT NULL, entry_kind SMALLINT UNSIGNED NOT NULL, record_id BLOB NOT NULL, " +
            "conversation_id BLOB NULL, when_seconds BIGINT NOT NULL, when_nanos INT NOT NULL, " +
            "entry_key BINARY(32) NOT NULL PRIMARY KEY, bytes LONGBLOB NOT NULL) ENGINE=InnoDB",
      );
    await this.checkColumns(connection, table);
    await this.checkPrimary(connection, table);
    await this.checkUnique(connection, table);
    await this.checkIndexes(connection, table, mode);
  },

  /**
   * Rejects extra unique keys that would exclude a distinct immutable entry.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after all extra unique keys are compatible.
   */
  async checkUnique(connection: PoolConnection, table: string): Promise<void> {
    const [indexes] = await connection.query<
      (RowDataPacket & { index_name: string; column_name: string; sub_part: number | null })[]
    >(
      "SELECT index_name AS index_name, column_name AS column_name, sub_part AS sub_part " +
        "FROM information_schema.statistics WHERE table_schema=DATABASE() " +
        "AND table_name=? AND index_name<>'PRIMARY' AND non_unique=0 ORDER BY index_name, seq_in_index",
      [table],
    );
    const grouped = Map.groupBy(indexes, (index) => index.index_name);
    for (const columns of grouped.values())
      if (!columns.some((column) => column.column_name === "entry_key" && column.sub_part === null))
        throw new Error("MySQL Agent history unique index is incompatible.");
  },

  /**
   * Checks the exact native column types and nullability.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after column validation.
   */
  async checkColumns(connection: PoolConnection, table: string): Promise<void> {
    const [columns] = await connection.query<
      (RowDataPacket & {
        column_name: string;
        column_type: string;
        is_nullable: string;
        extra: string;
      })[]
    >(
      "SELECT column_name AS column_name, column_type AS column_type, " +
        "is_nullable AS is_nullable, extra AS extra FROM information_schema.columns " +
        "WHERE table_schema=DATABASE() AND table_name=?",
      [table],
    );
    const expected = new Map([
      ["agent_id", "blob:NO"],
      ["entry_kind", "smallint unsigned:NO"],
      ["record_id", "blob:NO"],
      ["conversation_id", "blob:YES"],
      ["when_seconds", "bigint:NO"],
      ["when_nanos", "int:NO"],
      ["entry_key", "binary(32):NO"],
      ["bytes", "longblob:NO"],
    ]);
    if (
      columns.length !== expected.size ||
      columns.some(
        (row) =>
          expected.get(row.column_name) !==
            `${row.column_type.replace(/^(smallint|int|bigint)\(\d+\)/, "$1")}:${row.is_nullable}` ||
          row.extra !== "",
      )
    )
      throw new Error("MySQL Agent history table is incompatible.");
  },

  /**
   * Checks the InnoDB engine and unique entry key.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @returns Completion after engine and primary-key validation.
   */
  async checkPrimary(connection: PoolConnection, table: string): Promise<void> {
    const [tables] = await connection.query<(RowDataPacket & { engine: string })[]>(
      "SELECT engine AS engine FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?",
      [table],
    );
    if (tables[0]?.engine.toLowerCase() !== "innodb")
      throw new Error("MySQL Agent history requires InnoDB.");
    const [primary] = await connection.query<
      (RowDataPacket & { column_name: string; sub_part: number | null })[]
    >(
      "SELECT column_name AS column_name, sub_part AS sub_part FROM information_schema.statistics " +
        "WHERE table_schema=DATABASE() AND table_name=? AND index_name='PRIMARY' " +
        "ORDER BY seq_in_index",
      [table],
    );
    if (
      primary.length !== 1 ||
      primary[0]?.column_name !== "entry_key" ||
      primary[0].sub_part !== null
    )
      throw new Error("MySQL Agent history primary key is incompatible.");
  },

  /**
   * Checks the three secondary indexes for this type's table.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param mode Creates missing indexes or checks existing ones.
   * @returns Completion after index validation.
   */
  async checkIndexes(
    connection: PoolConnection,
    table: string,
    mode: StoragePreparationMode,
  ): Promise<void> {
    for (const [name, columns] of AgentHistoryIndexes) {
      if (mode === "create")
        await connection
          .query(`CREATE INDEX \`${name}\` ON \`${table}\` (${columns.join(", ")})`)
          .catch((error: unknown) => {
            if ((error as { code?: string }).code !== "ER_DUP_KEYNAME") throw error;
          });
      const [indexes] = await connection.query<
        (RowDataPacket & {
          column_name: string;
          sub_part: number | null;
          non_unique: number | string;
        })[]
      >(
        "SELECT column_name AS column_name, sub_part AS sub_part, non_unique AS non_unique " +
          "FROM information_schema.statistics WHERE table_schema=DATABASE() " +
          "AND table_name=? AND index_name=? ORDER BY seq_in_index",
        [table, name],
      );
      const actual = indexes.map(
        (index) =>
          `${index.column_name}${index.sub_part === null ? "" : `(${String(index.sub_part)})`}`,
      );
      if (
        JSON.stringify(actual) !== JSON.stringify(columns) ||
        indexes.some((index) => Number(index.non_unique) !== 1)
      )
        throw new Error("MySQL Agent history index is incompatible.");
    }
  },

  /**
   * Writes a captured row or verifies the complete original on retry.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param row Full original entry and its SQL column values.
   * @returns Completion after the entry is written or confirmed as an identical retry.
   */
  async append(
    connection: PoolConnection,
    table: string,
    row: ReturnType<typeof AgentHistorySql.row>,
  ): Promise<void> {
    for (const value of [row.agentId, row.recordId, row.conversationId])
      if (value !== null && value.byteLength > AgentHistoryBlobBytes)
        throw new Error("MySQL Agent history BLOB exceeds 65535 bytes.");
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
    try {
      await connection.query(
        `INSERT INTO \`${table}\` ` +
          "(agent_id,entry_kind,record_id,conversation_id,when_seconds,when_nanos,entry_key,bytes) " +
          "VALUES (?,?,?,?,?,?,?,?)",
        values,
      );
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "ER_DUP_ENTRY") throw error;
    }
    await this.verifyRetry(connection, table, row);
  },

  /**
   * Compares a duplicate key with its complete original identity and payload.
   *
   * @param connection MySQL-family connection for this operation.
   * @param table Physical table selected for this Agent state type.
   * @param row Candidate immutable entry.
   * @returns Completion when the retry is byte-identical.
   */
  async verifyRetry(
    connection: PoolConnection,
    table: string,
    row: ReturnType<typeof AgentHistorySql.row>,
  ): Promise<void> {
    const [existing] = await connection.query<
      (RowDataPacket & {
        agent_id: Buffer;
        entry_kind: number;
        record_id: Buffer;
        conversation_id: Buffer | null;
        when_seconds: string;
        when_nanos: number;
        bytes: Buffer;
      })[]
    >(
      "SELECT agent_id,entry_kind,record_id,conversation_id,when_seconds,when_nanos,bytes " +
        `FROM \`${table}\` WHERE entry_key=? LOCK IN SHARE MODE`,
      [Buffer.from(row.entryKey)],
    );
    const prior = existing[0];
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
