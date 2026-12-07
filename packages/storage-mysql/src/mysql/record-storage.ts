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

import { create, fromBinary, ScalarType, toBinary, type Message } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  InboxMessageSchema,
  InboxMessageStatus,
  type InboxMessage,
  type ShardIndex,
} from "@spine-event-engine/proto/delivery";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { defaultStringifierRegistry, StringifierRegistry } from "@spine-event-engine/core";
import type {
  ColumnMapping,
  NormalizedQueryPlan,
  NormalizedQueryPredicate,
  QueryReadSignal,
  RecordEntry,
  RecordFilter,
  RecordOrder,
  RecordSpec,
  StorageQueryCapabilities,
  StorageContext,
} from "@spine-event-engine/storage";
import {
  ColumnMappings,
  defaultQueryCandidateLimit,
  RecordQuery,
  RecordStorage,
} from "@spine-event-engine/storage";

import type { MysqlResolvedTable, MysqlTableSpec } from "./table-spec.js";
import { resolvedMysqlTableSpec } from "./table-spec.js";
import {
  MysqlStorageDataError,
  MysqlStorageOperationError,
  MysqlStorageSchemaError,
  mysqlError,
} from "./errors.js";
import { MysqlColumnMapping } from "./column-mapping.js";
import { MysqlIdColumn } from "./id-column.js";
import type { StoragePreparationMode } from "@spine-event-engine/storage/provider";

const maximumNormalizedPlanBinds = 1_000;

/**
 * Admits a complete public provider operation before its callbacks run.
 *
 * @typeParam T Operation result.
 * @param work Complete public operation.
 * @returns Its tracked result.
 */
export type OnPublicOperation = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Describes the private connection lifecycle for a record-family handle.
 */
export interface MysqlRecordLifecycle {
  // prettier-ignore

  /**
   * Acquires one MySQL connection.
   *
   * @returns Resolves to an acquired connection.
   */
  acquire(): Promise<import("mysql2/promise").PoolConnection>;

  /**
   * Returns one MySQL connection to its pool.
   *
   * @param connection Provides the connection to release.
   */
  release(connection: import("mysql2/promise").PoolConnection): void;

  /**
   * Records an admitted operation through factory closure.
   *
   * @typeParam T Operation result.
   * @param work Complete admitted operation.
   * @returns The same operation result.
   */
  track?<T>(work: Promise<T>): Promise<T>;

  /**
   * Checks the factory intake fence.
   *
   * @returns Whether the factory accepts new public record work.
   */
  publicOpen?(): boolean;

  /**
   * Prepares the declared table before acquiring an operation connection.
   *
   * @returns Completion after shared physical readiness.
   */
  prepare?(): Promise<void>;

  /**
   * Prepares a required complete history index across handles.
   *
   * @param name Fixed index name.
   * @param columns Ordered complete index columns.
   * @returns Completion after compatibility.
   */
  prepareIndex?(name: string, columns: readonly string[]): Promise<void>;
}

/**
 * Stores one record family in one physical MySQL table.
 *
 * @typeParam I The record identifier type.
 * @typeParam R The stored Protobuf record type.
 */
export class MysqlRecordStorage<I, R extends Message> extends RecordStorage<I, R> {
  // prettier-ignore

  /**
   * Declares support for atomic compare-and-set operations.
   */
  override readonly atomicCompareAndSet = true;

  #ready: Promise<void> | undefined;

  /**
   * Keeps transaction connections separate across concurrent asynchronous calls.
   */
  readonly #bound = new AsyncLocalStorage<import("mysql2/promise").PoolConnection>();

  readonly #idColumn: MysqlIdColumn<I>;

  readonly #columnMapping: ColumnMapping<unknown>;

  /**
   * Returns the physical table name.
   *
   * @returns Returns the physical table name.
   */
  get tableName(): string {
    return this.table.tableName;
  }

  /**
   * Prepares and inspects the table before record operations.
   *
   * @returns Resolves after table creation and inspection complete.
   */
  async prepare(): Promise<void> {
    if (this.lifecycle.prepare !== undefined) await this.lifecycle.prepare();
    else await this.using(() => Promise.resolve());
  }

  /**
   * Reads a bounded package-local native history page.
   *
   * @param sql Parameterized SQL assembled by the Agent history provider.
   * @param values Bound scope, view, boundary, and limit values.
   * @returns Decoded original record envelopes.
   */
  async historyPage(sql: string, values: readonly unknown[]): Promise<readonly R[]> {
    return this.using(async (connection) => {
      const [rows] = await connection.query<PayloadRow[]>(sql, [...values]);
      try {
        return rows.map((row) => fromBinary(this.recordSpec.recordType, row.bytes));
      } catch (error) {
        throw mysqlError(MysqlStorageDataError, "Stored MySQL history data is invalid.", error);
      }
    });
  }

  /**
   * Creates one required complete Agent history index when absent.
   *
   * @param name Fixed provider index name.
   * @param columns Fixed complete index columns.
   * @returns Completion after the native index definition is checked.
   */
  async ensureHistoryIndex(name: string, columns: readonly string[]): Promise<void> {
    if (this.lifecycle.prepareIndex !== undefined)
      return this.lifecycle.prepareIndex(name, columns);
    await this.using((connection) =>
      new MysqlTableInitializer(
        this.table,
        this.tableSpec,
        this.createOperation,
      ).ensureHistoryIndex(connection, name, columns, "create"),
    );
  }

  /**
   * Creates a MySQL record-family storage handle.
   *
   * @param context Provides the storage context.
   * @param recordSpec Describes stored records.
   * @param table Describes the resolved physical table.
   * @param lifecycle Acquires and releases MySQL connections.
   * @param onClose Removes this handle from its provider.
   * @param createOperation Creates optional table-creation SQL.
   * @param tableSpec Supplies the canonical table layout.
   * @param stringifiers The schema-bound message stringifiers.
   * @param publicHandle Whether this is a public factory record handle.
   * @param prepareOnAccess Whether data access prepares this handle's table.
   */
  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    private readonly table: MysqlResolvedTable,
    private readonly lifecycle: MysqlRecordLifecycle,
    private readonly onClose: () => void,
    private readonly createOperation?: () => string,
    tableSpec?: MysqlTableSpec<I, R>,
    stringifiers: StringifierRegistry = defaultStringifierRegistry,
    private readonly publicHandle = false,
    private readonly prepareOnAccess = true,
  ) {
    super(context, recordSpec);
    this.#idColumn = new MysqlIdColumn(recordSpec.idType, stringifiers);
    this.#columnMapping = new MysqlColumnMapping(stringifiers);
    this.tableSpec =
      tableSpec ??
      resolvedMysqlTableSpec({
        tableName: table.tableName,
        sourceType: recordSpec.sourceType,
        recordType: recordSpec.recordType,
        idType: recordSpec.idType,
        declaredColumns: recordSpec.columns,
        declaredIndexes: recordSpec.indexes,
      });
  }

  private readonly tableSpec: MysqlTableSpec<I, R>;

  /**
   * Closes this record-family storage handle.
   */
  override close(): void {
    if (!this.isOpen()) return;
    super.close();
    this.onClose();
  }

  /**
   * Registers a complete public operation before invoking configurable callbacks.
   * @typeParam T Operation result type.
   * @param work Complete operation.
   * @returns Admitted operation outcome.
   */
  private admit<T>(work: () => Promise<T>): Promise<T> {
    if (!this.isOpen() || (this.publicHandle && this.lifecycle.publicOpen?.() === false))
      return Promise.reject(new Error("MySQL record storage is closed."));
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    void this.lifecycle.track?.(promise);
    try {
      void work().then(resolve, reject);
    } catch (error) {
      reject(error);
    }
    return promise;
  }

  /**
   * @inheritdoc
   */
  override index(query: RecordQuery<I> = {}): Promise<readonly I[]> {
    return this.admit(() => super.index(query));
  }

  /**
   * @inheritdoc
   */
  override query(query: RecordQuery<I> = {}): Promise<readonly R[]> {
    return this.admit(() => super.query(query));
  }

  /**
   * @inheritdoc
   */
  override queryEntries(query: RecordQuery<I> = {}): Promise<readonly RecordEntry<I, R>[]> {
    return this.admit(() => super.queryEntries(query));
  }

  /**
   * Executes a normalized plan under the factory admission fence.
   *
   * @param plan Normalized record query plan.
   * @returns Matching records.
   */
  override queryPlan(plan: NormalizedQueryPlan<I>): Promise<readonly R[]> {
    return this.admit(async () =>
      (await super.queryPlanEntries(plan)).map((entry) => entry.record),
    );
  }

  /**
   * Reads normalized entries under the factory admission fence.
   *
   * @param plan Normalized record query plan.
   * @param signal Optional cancellation for provider reads.
   * @returns Matching record entries.
   */
  override queryPlanEntries(
    plan: NormalizedQueryPlan<I>,
    signal?: QueryReadSignal,
  ): Promise<readonly RecordEntry<I, R>[]> {
    return this.admit(() => super.queryPlanEntries(plan, signal));
  }

  /**
   * Deletes the record identified by an ID.
   *
   * @param id Identifies the record to delete.
   * @returns Resolves whether a record was deleted.
   */
  override delete(id: I): Promise<boolean> {
    return this.admit(() => {
      this.validateId(id);
      return super.delete(id);
    });
  }

  /**
   * Reads the record identified by an ID.
   *
   * @param id Identifies the record to read.
   * @returns Resolves to the stored record when present.
   */
  override read(id: I): Promise<R | undefined> {
    return this.admit(() => {
      this.validateId(id);
      return super.read(id);
    });
  }

  /**
   * Reads two independently keyed families in one MySQL or MariaDB data statement.
   *
   * @typeParam J Other family identifier.
   * @typeParam T Other family record.
   * @param id First-family identifier.
   * @param other Second prepared record family.
   * @param otherId Second-family identifier.
   * @returns Both decoded images, including independent absence.
   */
  async readPair<J, T extends Message>(
    id: I,
    other: MysqlRecordStorage<J, T>,
    otherId: J,
  ): Promise<{ readonly first: R | undefined; readonly second: T | undefined }> {
    await this.prepare();
    await other.prepare();
    return this.using(async (connection) => {
      const [rows] = await connection.execute<PairRow[]>(
        `SELECT first_row.bytes AS first_bytes, second_row.bytes AS second_bytes
           FROM (SELECT 1) seed
           LEFT JOIN \`${this.table.tableName}\` first_row ON first_row.ID=?
           LEFT JOIN \`${other.table.tableName}\` second_row ON second_row.ID=?`,
        [this.idKey(id), other.idKey(otherId)] as never,
      );
      const row = rows[0];
      if (row === undefined) throw new MysqlStorageDataError("MySQL pair read returned no row.");
      return {
        first: row.first_bytes === null ? undefined : this.decode(row.first_bytes),
        second: row.second_bytes === null ? undefined : other.decode(row.second_bytes),
      };
    });
  }

  /**
   * Writes one record.
   *
   * @param record Provides the record to write.
   * @returns Resolves after the record is written.
   */
  override write(record: R): Promise<void> {
    return this.admit(() => {
      this.validateId(this.recordSpec.idValueIn(record));
      return super.write(record);
    });
  }

  /**
   * Writes a sequence of records.
   *
   * @param records Provides the records to write.
   * @returns Resolves after the records are written.
   */
  override writeAll(records: Iterable<R>): Promise<void> {
    return this.admit(() => {
      const stored = [...records];
      for (const record of stored) this.validateId(this.recordSpec.idValueIn(record));
      return super.writeAll(stored);
    });
  }

  /**
   * Rejects an oversized storage slot before beginning compare-and-set work.
   *
   * @param id Identifies the storage slot.
   * @param expected Provides the expected stored record.
   * @param next Provides the replacement record.
   * @returns Resolves whether the conditional mutation was applied.
   */
  override compareAndSet(id: I, expected: R | undefined, next: R | undefined): Promise<boolean> {
    return this.admit(() => {
      this.validateId(id);
      return super.compareAndSet(id, expected, next);
    });
  }

  /**
   * Writes an immutable record when an identical record is absent.
   *
   * @param record Provides the immutable record.
   * @returns Resolves after the record is written or confirmed identical.
   */
  writeImmutable(record: R): Promise<void> {
    return this.admit(() => this.writeImmutableAdmitted(record));
  }

  /**
   * Writes an immutable record within an admitted complete operation.
   *
   * @param record Original record.
   * @returns Completion after insertion or identical-content confirmation.
   */
  private async writeImmutableAdmitted(record: R): Promise<void> {
    const id = this.recordSpec.idValueIn(record);
    this.idKey(id);
    await this.using(async (connection) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await this.insertImmutableOn(connection, record);
          return;
        } catch (error) {
          if (!this.primaryCollision(error)) throw error;
          if (!(await this.immutableAbsent(connection, id, record))) return;
        }
      }
      throw new MysqlStorageOperationError("MySQL immutable record contention exceeded.");
    });
  }

  /**
   * Checks an immutable record without creating it.
   *
   * @param record Provides the immutable record to check.
   * @returns Resolves when the record is absent or identical.
   */
  assertImmutable(record: R): Promise<void> {
    return this.admit(() => this.assertImmutableAdmitted(record));
  }

  /**
   * Checks immutable content within an admitted complete operation.
   *
   * @param record Original record.
   * @returns Completion after absent or identical content is confirmed.
   */
  private async assertImmutableAdmitted(record: R): Promise<void> {
    const id = this.recordSpec.idValueIn(record);
    this.idKey(id);
    await this.using(async (connection) => {
      await this.immutableAbsent(connection, id, record);
    });
  }

  /**
   * Binds nested storage calls to a coordinator-owned connection.
   *
   * @param connection Provides the coordinator-owned connection.
   * @param work Performs the bound storage work.
   * @typeParam T The bound work's result type.
   * @returns Returns the work result.
   */
  async withConnection<T>(
    connection: import("mysql2/promise").PoolConnection,
    work: () => Promise<T>,
  ): Promise<T> {
    const bound = this.#bound.getStore();
    if (bound !== undefined) {
      if (bound !== connection)
        throw new Error("MySQL record handle is bound to another transaction.");
      return work();
    }
    return this.#bound.run(connection, async () => {
      await this.ready(connection);
      return await work();
    });
  }

  /**
   * Reads one record with the coordinator transaction's row/gap lock.
   *
   * @param id Identifies the record.
   * @returns Resolves to the stored record when present.
   */
  async readLocked(id: I): Promise<R | undefined> {
    return this.using((connection) => this.readOn(connection, id, true));
  }

  /**
   * Reads one producer's newest retained Events with the version bound in SQL.
   *
   * @param producer Packed Entity ID stored in the history column.
   * @param depth Maximum number of Events to return.
   * @param startingFromVersion Inclusive version ceiling, when continuing history.
   * @returns Decoded Events in reverse Entity version order.
   */
  queryEntityEvents(
    producer: unknown,
    depth: number,
    startingFromVersion?: bigint,
  ): Promise<readonly R[]> {
    if (!Number.isSafeInteger(depth) || depth <= 0)
      throw new RangeError("Entity Event history depth must be a positive safe integer.");
    return this.using(async (connection) => {
      const values: unknown[] = [this.queryValue("entity_id", producer)];
      const bound = startingFromVersion === undefined ? "" : " AND version <= ?";
      if (startingFromVersion !== undefined) values.push(startingFromVersion.toString());
      const [rows] = await connection.execute<PayloadRow[]>(
        `SELECT bytes FROM \`${this.table.tableName}\` WHERE entity_id = ?${bound} ` +
          `ORDER BY version DESC, created DESC LIMIT ${String(depth)}`,
        values as never,
      );
      return rows.map((row) => this.decode(row.bytes));
    });
  }

  /**
   * Marks the existing inbox message at an ID delivered without replacing its payload.
   *
   * @param id Complete inbox message ID.
   * @param deadline First completion deadline.
   * @returns Whether a pending inbox message changed.
   */
  markInboxDelivered(id: I, deadline: Timestamp): Promise<Timestamp | undefined> {
    return this.mutateInbox(async (connection) => {
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE \`${this.table.tableName}\` SET status=?, when_keep_until=? WHERE ID=? AND status=?`,
        [
          this.queryValue("status", InboxMessageStatus.DELIVERED),
          this.queryValue("when_keep_until", deadline),
          this.idKey(id),
          this.queryValue("status", InboxMessageStatus.TO_DELIVER),
        ] as never,
      );
      if (result.affectedRows === 1) return deadline;
      const [rows] = await connection.execute<PayloadRow[]>(
        `SELECT status, when_keep_until FROM \`${this.table.tableName}\` WHERE ID=?`,
        [this.idKey(id)] as never,
      );
      const row = rows[0];
      const deliveredStatus: number = InboxMessageStatus.DELIVERED;
      return Number(row?.status) === deliveredStatus
        ? this.inboxDeadline(row?.when_keep_until)
        : undefined;
    });
  }

  /**
   * Removes an inbox ID only while its current status is pending.
   *
   * @param id Complete inbox message ID.
   * @returns True when removed or absent; false when already delivered.
   */
  removePendingInbox(id: I): Promise<boolean> {
    return this.mutateInbox(async (connection) => {
      const [removed] = await connection.execute<ResultSetHeader>(
        `DELETE FROM \`${this.table.tableName}\` WHERE ID=? AND status=?`,
        [this.idKey(id), this.queryValue("status", InboxMessageStatus.TO_DELIVER)] as never,
      );
      if (removed.affectedRows === 1) return true;
      const [current] = await connection.execute<PayloadRow[]>(
        `SELECT ID FROM \`${this.table.tableName}\` WHERE ID=?`,
        [this.idKey(id)] as never,
      );
      return current.length === 0;
    });
  }

  /**
   * Deletes expired delivered inbox messages in one database statement.
   *
   * @param shard Selected shard.
   * @param now Inclusive retention deadline.
   * @returns Whether the provider applied the cleanup predicate.
   */
  removeExpiredInbox(shard: ShardIndex, now: Timestamp): Promise<boolean> {
    return this.mutateInbox(async (connection) => {
      await connection.execute(
        `DELETE FROM \`${this.table.tableName}\` WHERE shard_index=? AND shard_total=? ` +
          `AND status=? AND (when_keep_until IS NULL OR when_keep_until<=?)`,
        [
          this.queryValue("shard_index", shard.index),
          this.queryValue("shard_total", shard.ofTotal),
          this.queryValue("status", InboxMessageStatus.DELIVERED),
          this.queryValue("when_keep_until", now),
        ] as never,
      );
      return true;
    });
  }

  /**
   * Executes an inbox mutation while the record handle and its factory are open.
   *
   * @param work Issues the SQL for this inbox operation.
   * @typeParam T The operation result.
   * @returns The result from the admitted database operation.
   */
  private mutateInbox<T>(
    work: (connection: import("mysql2/promise").PoolConnection) => Promise<T>,
  ): Promise<T> {
    if (!this.isInboxLayout())
      throw new TypeError("Inbox mutation requires the framework inbox record layout.");
    return this.admit(() => this.using(work));
  }

  /**
   * Checks for the framework inbox layout and its mutable query columns.
   *
   * @returns Whether this record family supports inbox mutations.
   */
  private isInboxLayout(): boolean {
    const names = new Set(this.recordSpec.columns.map((column) => column.name));
    return (
      this.recordSpec.recordType.typeName === InboxMessageSchema.typeName &&
      ["status", "when_keep_until", "shard_index", "shard_total"].every((name) => names.has(name))
    );
  }

  /**
   * Adds authoritative mutable columns to inbox record reads.
   *
   * @returns Additional selected column names.
   */
  private inboxReadColumns(): string {
    return this.isInboxLayout() ? ", status, when_keep_until" : "";
  }

  /**
   * Applies mutable inbox columns over the original stored Protobuf bytes.
   *
   * @param record Decoded stored payload.
   * @param row Selected database row.
   * @returns The current record view.
   */
  private projectInbox(record: R, row: PayloadRow): R {
    if (!this.isInboxLayout()) return record;
    const inbox = record as unknown as InboxMessage;
    inbox.status = Number(row.status);
    inbox.keepUntil = this.inboxDeadline(row.when_keep_until);
    return record;
  }

  /**
   * Decodes the queryable first completion deadline at nanosecond precision.
   *
   * @param encoded Stored epoch nanoseconds, when present.
   * @returns The original deadline.
   */
  private inboxDeadline(encoded: bigint | string | null | undefined): Timestamp | undefined {
    if (encoded === null || encoded === undefined) return undefined;
    const nanos = BigInt(encoded);
    const seconds = nanos >= 0n ? nanos / 1_000_000_000n : (nanos - 999_999_999n) / 1_000_000_000n;
    return create(TimestampSchema, {
      seconds,
      nanos: Number(nanos - seconds * 1_000_000_000n),
    });
  }

  /**
   * Deletes one stored record.
   *
   * @param id Identifies the record to delete.
   * @returns Resolves whether a record was deleted.
   */
  protected async deleteRecord(id: I): Promise<boolean> {
    return this.using(async (connection) => {
      const [result] = await connection.execute<ResultSetHeader>(
        `DELETE FROM \`${this.table.tableName}\` WHERE ID=?`,
        [this.idKey(id)] as never,
      );
      return result.affectedRows === 1;
    });
  }

  /**
   * Reads one stored record.
   *
   * @param id Identifies the record to read.
   * @returns Resolves to the stored record when present.
   */
  protected async readRecord(id: I): Promise<R | undefined> {
    return this.using((connection) => this.readOn(connection, id));
  }

  /**
   * Reads stored record entries matching a query.
   *
   * @param query Specifies the record query.
   * @returns Resolves to matching record entries.
   */
  protected async queryRecordEntries(query: RecordQuery<I>): Promise<readonly RecordEntry<I, R>[]> {
    if (query.ids?.length === 0) return [];
    this.validateQuery(query);
    return this.using(async (connection) => {
      const sql = this.querySql(query);
      const [rows] = await connection.query<Row[]>(sql.sql, sql.values);
      try {
        return rows.map((row) => ({
          id: this.decodeId(row.ID),
          record: this.projectInbox(fromBinary(this.recordSpec.recordType, row.bytes), row),
        }));
      } catch (error) {
        throw mysqlError(MysqlStorageDataError, "Stored MySQL record data is invalid.", error);
      }
    });
  }

  /**
   * Returns the normalized query features genuinely executed by MySQL.
   *
   * @returns The normalized features executed by this provider.
   */
  protected override queryCapabilities(): StorageQueryCapabilities {
    return {
      comparisons: ["equal", "greaterThan", "lessThan", "greaterOrEqual", "lessOrEqual"],
      features: ["either", "nested", "order", "limit"],
    };
  }

  /**
   * Executes the complete candidate selection in contained, bound MySQL SQL.
   *
   * @param plan The validated normalized query plan.
   * @param signal Optional cancellation of the read.
   * @returns The selected record entries.
   */
  protected override async queryPlanRecordEntries(
    plan: NormalizedQueryPlan<I>,
    signal?: QueryReadSignal,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const compiled = this.planSql(plan);
    return this.using(async (connection) => {
      signal?.throwIfAborted();
      const [rows] = await connection.query<Row[]>(compiled.sql, compiled.values);
      signal?.throwIfAborted();
      try {
        return rows.map((row) => ({
          id: this.decodeId(row.ID),
          record: this.projectInbox(fromBinary(this.recordSpec.recordType, row.bytes), row),
        }));
      } catch (error) {
        throw mysqlError(MysqlStorageDataError, "Stored MySQL record data is invalid.", error);
      }
    });
  }

  /**
   * Compares and conditionally replaces one stored record.
   *
   * @param id Identifies the record to replace.
   * @param expected Provides the expected current record.
   * @param next Provides the replacement record.
   * @returns Resolves whether the replacement was applied.
   */
  protected async compareAndSetRecord(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.using((connection) =>
          this.compareAndSetOnce(connection, id, expected, next),
        );
        if (result !== undefined) return result;
      } catch (error) {
        if (attempt < 2 && mysqlDeadlock(error instanceof Error ? error.cause : error)) continue;
        throw mysqlError(MysqlStorageOperationError, "MySQL record operation failed.", error);
      }
    }
    throw new MysqlStorageOperationError("MySQL record compare-and-set contention exceeded.");
  }

  /**
   * Performs one compare-and-set attempt using a conditional statement.
   *
   * @param connection Provides the operation connection.
   * @param id Identifies the record slot.
   * @param expected Provides the expected materialized record.
   * @param next Provides the replacement materialized record.
   * @returns Whether the replacement was applied, or undefined after a guard miss.
   */
  private async compareAndSetOnce(
    connection: import("mysql2/promise").PoolConnection,
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean | undefined> {
    const row = await this.rawOn(connection, id);
    const raw = row?.bytes;
    const current = row === undefined ? undefined : this.projectInbox(this.decode(row.bytes), row);
    if (!same(this.recordSpec.recordType, current, expected?.record)) return false;
    if (next === undefined) {
      if (row === undefined) return true;
      const [deleted] = await connection.execute<ResultSetHeader>(
        `DELETE FROM \`${this.table.tableName}\` WHERE ID=? AND bytes=?${this.casInboxGuard()}`,
        [this.idKey(id), raw, ...this.casInboxValues(row)] as never,
      );
      return deleted.affectedRows === 1 ? true : undefined;
    }
    if (same(this.recordSpec.recordType, current, next.record)) return true;
    if (row === undefined) return this.casInsert(connection, id, next.record);
    const [result] = await connection.execute<ResultSetHeader>(this.casUpdateSql(), [
      ...this.recordValues(next.record, id).slice(1),
      this.idKey(id),
      raw,
      ...this.casInboxValues(row),
    ] as never);
    return result.affectedRows === 1 ? true : undefined;
  }

  /**
   * Writes a record after an absent compare-and-set slot.
   *
   * @param connection Current operation connection.
   * @param id Record slot identifier.
   * @param record Replacement record.
   * @returns True when inserted, or undefined after a concurrent insert.
   */
  private async casInsert(
    connection: import("mysql2/promise").PoolConnection,
    id: I,
    record: R,
  ): Promise<boolean | undefined> {
    try {
      await connection.execute(this.insertSql(), this.recordValues(record, id) as never);
      return true;
    } catch (error) {
      if (this.primaryCollision(error)) return undefined;
      throw error;
    }
  }

  /**
   * Writes materialized records independently in source order.
   *
   * @param records Provides the materialized records.
   * @returns Resolves after the records are written.
   */
  protected async writeAllRecords(
    records: readonly ReturnType<RecordSpec<I, R>["materialize"]>[],
  ): Promise<void> {
    for (const record of records) await this.writeRecord(record);
  }

  /**
   * Writes one materialized record.
   *
   * @param record Provides the materialized record.
   * @returns Resolves after the record is written.
   */
  protected async writeRecord(record: ReturnType<RecordSpec<I, R>["materialize"]>): Promise<void> {
    await this.using((connection) => this.writeOn(connection, record.record));
  }

  /**
   * Executes one record operation with an acquired connection.
   *
   * @param work Performs the database operation.
   * @typeParam T The database operation result type.
   * @returns Resolves to the operation result.
   */
  private async using<T>(
    work: (connection: import("mysql2/promise").PoolConnection) => Promise<T>,
  ): Promise<T> {
    const bound = this.#bound.getStore();
    if (bound !== undefined) {
      return work(bound);
    }
    if (this.prepareOnAccess && this.lifecycle.prepare !== undefined)
      await this.lifecycle.prepare();
    const connection = await this.lifecycle.acquire();
    try {
      await this.ready(connection);
      return await work(connection);
    } catch (error) {
      throw mysqlError(MysqlStorageOperationError, "MySQL record operation failed.", error);
    } finally {
      this.lifecycle.release(connection);
    }
  }

  /**
   * Creates and validates the physical table once for this handle.
   *
   * @param connection Provides the connection used for preparation.
   * @returns Resolves when the table is ready.
   */
  private async ready(connection: import("mysql2/promise").PoolConnection): Promise<void> {
    if (!this.prepareOnAccess || this.lifecycle.prepare !== undefined) return;
    this.#ready ??= new MysqlTableInitializer(this.table, this.tableSpec, this.createOperation)
      .prepare(connection, "create")
      .catch((error: unknown) => {
        this.#ready = undefined;
        throw mysqlError(
          MysqlStorageSchemaError,
          "MySQL record-family schema is incompatible.",
          error,
        );
      });
    await this.#ready;
  }

  /**
   * Reads one record on the supplied connection.
   *
   * @param connection Provides the connection used for reading.
   * @param id Identifies the record.
   * @param locked Whether to lock the selected row in the Agent transaction.
   * @returns Resolves to the stored record when present.
   */
  private async readOn(
    connection: import("mysql2/promise").PoolConnection,
    id: I,
    locked = false,
  ): Promise<R | undefined> {
    const [rows] = await connection.execute<PayloadRow[]>(
      `SELECT bytes${this.inboxReadColumns()} FROM \`${this.table.tableName}\` ` +
        `WHERE ID=?${locked ? " FOR UPDATE" : ""}`,
      [this.idKey(id)] as never,
    );
    if (rows[0] === undefined) return undefined;
    try {
      return this.projectInbox(fromBinary(this.recordSpec.recordType, rows[0].bytes), rows[0]);
    } catch (error) {
      throw mysqlError(MysqlStorageDataError, "Stored MySQL record data is invalid.", error);
    }
  }

  /**
   * Reads exact stored bytes for a conditional mutation.
   * @param connection Provides the operation connection.
   * @param id Identifies the row.
   * @returns Stored bytes and authoritative inbox columns, if present.
   */
  private async rawOn(
    connection: import("mysql2/promise").PoolConnection,
    id: I,
  ): Promise<PayloadRow | undefined> {
    const [rows] = await connection.execute<PayloadRow[]>(
      `SELECT bytes${this.inboxReadColumns()} FROM \`${this.table.tableName}\` WHERE ID=?`,
      [this.idKey(id)] as never,
    );
    return rows[0];
  }

  /**
   * Adds mutable inbox columns to a conditional SQL guard.
   *
   * @returns The additional SQL condition.
   */
  private casInboxGuard(): string {
    return this.isInboxLayout() ? " AND status<=>? AND when_keep_until<=>?" : "";
  }

  /**
   * Reads mutable inbox values for a conditional SQL guard.
   *
   * @param row Current database row.
   * @returns Status and first retention deadline, if this is inbox storage.
   */
  private casInboxValues(row: PayloadRow): readonly unknown[] {
    return this.isInboxLayout() ? [row.status, row.when_keep_until] : [];
  }

  /**
   * Decodes a raw record at the provider data-error boundary.
   * @param raw Supplies exact stored bytes.
   * @returns Decoded Protobuf record.
   */
  private decode(raw: Uint8Array): R {
    try {
      return fromBinary(this.recordSpec.recordType, raw);
    } catch (error) {
      throw mysqlError(MysqlStorageDataError, "Stored MySQL record data is invalid.", error);
    }
  }

  /**
   * Builds values for a selected storage slot and its materialized columns.
   * @param record Supplies the next record.
   * @param id Identifies the actual storage slot.
   * @returns Bound ID, bytes, and materialized columns.
   */
  private recordValues(record: R, id: I): unknown[] {
    const materialized = this.recordSpec.materialize(record);
    return [
      this.idKey(id),
      toBinary(this.recordSpec.recordType, record),
      ...this.recordSpec.columns.map((column) =>
        ColumnMappings.value(
          this.#columnMapping,
          column.type,
          materialized.columns.get(column.name),
        ),
      ),
    ];
  }

  /**
   * Builds the plain insert used by a first writer.
   * @returns Bound insert SQL.
   */
  private insertSql(): string {
    const names = ["ID", "bytes", ...this.recordSpec.columns.map((column) => column.name)];
    return (
      `INSERT INTO \`${this.table.tableName}\` (${names.map((name) => `\`${name}\``).join(", ")}) ` +
      `VALUES (${names.map(() => "?").join(", ")})`
    );
  }

  /**
   * Builds a guarded update of bytes and all materialized columns.
   * @returns Bound conditional-update SQL.
   */
  private casUpdateSql(): string {
    const names = ["bytes", ...this.recordSpec.columns.map((column) => column.name)];
    return (
      `UPDATE \`${this.table.tableName}\` SET ${names.map((name) => `\`${name}\`=?`).join(", ")} ` +
      `WHERE ID=? AND bytes=?${this.casInboxGuard()}`
    );
  }

  /**
   * Checks whether a uniqueness failure names the primary key.
   * @param error Supplies the driver failure.
   * @returns Whether the failed insert collided with the record ID.
   */
  private primaryCollision(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const failure = error as { code?: unknown; errno?: unknown; sqlMessage?: unknown };
    return (
      failure.code === "ER_DUP_ENTRY" &&
      failure.errno === 1062 &&
      typeof failure.sqlMessage === "string" &&
      /for key ['`](?:[^'`.]+\.)?PRIMARY['`]/i.test(failure.sqlMessage)
    );
  }

  /**
   * Checks that an immutable slot is absent or stores identical bytes.
   *
   * @param connection Provides the connection used for reading.
   * @param id Identifies the immutable slot.
   * @param record Provides the proposed immutable record.
   * @returns Resolves whether the slot is absent.
   */
  private async immutableAbsent(
    connection: import("mysql2/promise").PoolConnection,
    id: I,
    record: R,
  ): Promise<boolean> {
    const current = await this.readOn(connection, id);
    if (current === undefined) return true;
    if (same(this.recordSpec.recordType, current, record)) return false;
    throw new MysqlStorageOperationError("MySQL immutable record collides.");
  }

  /**
   * Writes one record on the supplied connection.
   *
   * @param connection Provides the connection used for writing.
   * @param record Provides the record to store.
   * @returns Resolves after the write.
   */
  private async writeOn(
    connection: import("mysql2/promise").PoolConnection,
    record: R,
  ): Promise<void> {
    const materialized = this.recordSpec.materialize(record);
    const columns = this.recordSpec.columns;
    const names = ["ID", "bytes", ...columns.map((column) => column.name)];
    const values = [
      this.idKey(materialized.id),
      toBinary(this.recordSpec.recordType, record),
      ...columns.map((column) =>
        ColumnMappings.value(
          this.#columnMapping,
          column.type,
          materialized.columns.get(column.name),
        ),
      ),
    ];
    const update = [
      "bytes=VALUES(bytes)",
      ...columns.map((column) => `\`${column.name}\`=VALUES(\`${column.name}\`)`),
    ];
    const fields = names.map((name) => `\`${name}\``).join(", ");
    const placeholders = names.map(() => "?").join(", ");
    await connection.execute(
      `INSERT INTO \`${this.table.tableName}\` (${fields}) VALUES (${placeholders}) ` +
        `ON DUPLICATE KEY UPDATE ${update.join(", ")}`,
      values as never,
    );
  }

  /**
   * Stores one immutable record without replacing an existing row.
   *
   * @param connection Provides the connection used for writing.
   * @param record Provides the immutable record.
   * @returns Resolves to the insertion result.
   */
  private async insertImmutableOn(
    connection: import("mysql2/promise").PoolConnection,
    record: R,
  ): Promise<ResultSetHeader> {
    const materialized = this.recordSpec.materialize(record);
    const columns = this.recordSpec.columns;
    const names = ["ID", "bytes", ...columns.map((column) => column.name)];
    const values = [
      this.idKey(materialized.id),
      toBinary(this.recordSpec.recordType, record),
      ...columns.map((column) =>
        ColumnMappings.value(
          this.#columnMapping,
          column.type,
          materialized.columns.get(column.name),
        ),
      ),
    ];
    const fields = names.map((name) => `\`${name}\``).join(", ");
    const placeholders = names.map(() => "?").join(", ");
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO \`${this.table.tableName}\` (${fields}) VALUES (${placeholders})`,
      values as never,
    );
    return result;
  }

  /**
   * Builds parameterized SQL for a legacy record query.
   *
   * @param query Specifies the legacy query.
   * @returns The SQL statement and bound values.
   */
  private querySql(query: RecordQuery<I>): { sql: string; values: unknown[] } {
    const values: unknown[] = [];
    const clauses = this.recordClauses(query, values);
    const order = query.sort ?? [];
    for (const item of order) this.assertColumn(item.field === "id" ? "ID" : item.field);
    if (query.after !== undefined) clauses.push(this.recordContinuation(query, order, values));
    const orders = [
      ...order.map(
        (item) =>
          `\`${item.field === "id" ? "ID" : item.field}\` ${item.direction === "desc" ? "DESC" : "ASC"}`,
      ),
      "ID ASC",
    ];
    let sql =
      `SELECT ID, bytes${this.inboxReadColumns()} FROM \`${this.table.tableName}\` ` +
      (clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")} `) +
      `ORDER BY ${orders.join(", ")}`;
    if (query.limit !== undefined) {
      sql += " LIMIT ?";
      values.push(query.limit);
      if (query.offset !== undefined) {
        sql += " OFFSET ?";
        values.push(query.offset);
      }
    } else if (query.offset !== undefined) {
      sql += " LIMIT 18446744073709551615 OFFSET ?";
      values.push(query.offset);
    }
    return { sql, values };
  }

  /**
   * Builds legacy ID and scalar-column clauses while retaining bind order.
   *
   * @param query The legacy record query.
   * @param values Receives the bound values.
   * @returns SQL clauses for IDs and column filters.
   */
  private recordClauses(query: RecordQuery<I>, values: unknown[]): string[] {
    const clauses: string[] = [];
    if (query.ids !== undefined) {
      clauses.push(`ID IN (${query.ids.map(() => "?").join(", ")})`);
      values.push(...query.ids.map((id) => this.idKey(id)));
    }
    for (const filter of query.filters ?? []) clauses.push(this.recordFilter(filter, values));
    return clauses;
  }

  /**
   * Builds one legacy scalar-column filter with individually bound choices.
   *
   * @param filter The scalar filter.
   * @param values Receives the bound choices.
   * @returns A false predicate, equality, or disjunction.
   */
  private recordFilter(filter: RecordFilter, values: unknown[]): string {
    const name = filter.column === "id" ? "ID" : filter.column;
    this.assertColumn(name);
    const accepted = RecordQuery.acceptedValues(filter);
    values.push(...accepted.map((value) => this.queryValue(name, value)));
    if (accepted.length === 0) return "1=0";
    if (accepted.length === 1) return `\`${name}\` <=> ?`;
    return `(${accepted.map(() => `\`${name}\` <=> ?`).join(" OR ")})`;
  }

  /**
   * Builds the legacy lexicographic continuation without changing its bind order.
   *
   * @param query The query with a continuation cursor.
   * @param order The validated sort fields.
   * @param values Receives the bound cursor values.
   * @returns The continuation SQL predicate.
   */
  private recordContinuation(
    query: RecordQuery<I>,
    order: readonly RecordOrder[],
    values: unknown[],
  ): string {
    const after = query.after;
    if (after === undefined) return "1=0";
    const terms = order.map((item, index) => {
      const prefix = order.slice(0, index).map((previous, position) => {
        const field = previous.field === "id" ? "ID" : previous.field;
        values.push(
          this.queryValue(field, field === "ID" ? after.id : after.values[position]?.value),
        );
        return `\`${field}\` <=> ?`;
      });
      const field = item.field === "id" ? "ID" : item.field;
      const value = this.queryValue(field, field === "ID" ? after.id : after.values[index]?.value);
      const prior = prefix.length === 0 ? "" : `${prefix.join(" AND ")} AND `;
      if (value === null)
        return `${prior}${item.direction === "desc" ? "1=0" : `\`${field}\` IS NOT NULL`}`;
      values.push(value);
      if (item.direction === "desc" && field !== "ID")
        return `${prior}(\`${field}\` < ? OR \`${field}\` IS NULL)`;
      return `${prior}\`${field}\` ${item.direction === "desc" ? "<" : ">"} ?`;
    });
    const prefixes = order.map((item, index) => {
      const field = item.field === "id" ? "ID" : item.field;
      values.push(this.queryValue(field, field === "ID" ? after.id : after.values[index]?.value));
      return `\`${field}\` <=> ?`;
    });
    terms.push(`${prefixes.length === 0 ? "" : `${prefixes.join(" AND ")} AND `}ID > ?`);
    values.push(this.idKey(after.id));
    return `(${terms.join(" OR ")})`;
  }

  /**
   * Builds parameterized SQL for a normalized query plan.
   *
   * @param plan Specifies the normalized query plan.
   * @returns The SQL statement and bound values.
   */
  private planSql(plan: NormalizedQueryPlan<I>): { sql: string; values: unknown[] } {
    const values: unknown[] = [];
    if (plan.candidateLimit === null) this.validateNativePlanPredicate(plan.predicate);
    const reconciled = plan.exhaustive === true || plan.candidateLimit === null;
    const safePredicate = plan.exhaustive
      ? this.exhaustivePredicate(plan.predicate)
      : plan.candidateLimit === null
        ? this.exhaustivePredicate(plan.predicate, true)
        : plan.predicate;
    const scanAll =
      plan.exhaustive === true && this.planBindCount(safePredicate) >= maximumNormalizedPlanBinds;
    const predicate =
      safePredicate === undefined || scanAll
        ? undefined
        : this.planPredicate(safePredicate, values);
    if (values.length >= maximumNormalizedPlanBinds) {
      throw new MysqlStorageOperationError(
        `MySQL normalized query exceeds the ${String(maximumNormalizedPlanBinds)}-parameter bind budget.`,
      );
    }
    const limit = this.planResultBound(plan);
    const exactLimit = this.planLimitIsExact(plan, reconciled, safePredicate, scanAll);
    if (limit !== undefined && exactLimit) values.push(limit);
    const limitClause = limit !== undefined && exactLimit ? " LIMIT ?" : "";
    return {
      sql:
        `SELECT ID, bytes${this.inboxReadColumns()} FROM \`${this.table.tableName}\` ` +
        (predicate === undefined ? "" : `WHERE ${predicate} `) +
        `ORDER BY ${this.planOrder(plan)}` +
        limitClause,
      values,
    };
  }

  /**
   * Validates original native terms before safe provider narrowing removes any text range.
   * @param predicate Original native predicate.
   */
  private validateNativePlanPredicate(predicate: NormalizedQueryPredicate<I> | undefined): void {
    if (this.planBindCount(predicate) >= maximumNormalizedPlanBinds)
      throw new MysqlStorageOperationError(
        `MySQL normalized query exceeds the ${String(maximumNormalizedPlanBinds)}-parameter bind budget.`,
      );
    const visit = (term: NormalizedQueryPredicate<I>): void => {
      if (term.kind === "comparison") this.planColumn(term.column);
      if (term.kind === "all" || term.kind === "either")
        for (const child of term.predicates) visit(child);
    };
    if (predicate !== undefined) visit(predicate);
  }

  /**
   * Checks whether a provider bound preserves the shared query prefix.
   * @param plan Normalized query plan.
   * @param reconciled Whether shared filtering and sorting follow the SQL read.
   * @param safePredicate Predicate sent to SQL.
   * @param scanAll Whether SQL predicate pushdown was disabled.
   * @returns Whether applying SQL LIMIT can leave the result prefix unchanged.
   */
  private planLimitIsExact(
    plan: NormalizedQueryPlan<I>,
    reconciled: boolean,
    safePredicate: NormalizedQueryPredicate<I> | undefined,
    scanAll: boolean,
  ): boolean {
    if (!reconciled) return true;
    const predicateExact = plan.exhaustive
      ? safePredicate === plan.predicate
      : this.exhaustivePredicate(plan.predicate) === plan.predicate;
    return !scanAll && predicateExact && this.exhaustiveOrderMatches(plan);
  }

  /**
   * Calculates the SQL bound before full byte ordering by the shared evaluator.
   *
   * @param plan Validated normalized query plan.
   * @returns Exact or candidate-budget SQL bound.
   */
  private planResultBound(plan: NormalizedQueryPlan<I>): number | undefined {
    if (plan.exhaustive) return plan.limit;
    const variableBytesOrder = (plan.order ?? []).some(({ column }) => {
      const type = this.recordSpec.columns.find((candidate) => candidate.name === column)?.type;
      return (
        type?.kind === "scalar" && type.scalar === ScalarType.BYTES && type.byteLength === undefined
      );
    });
    if (plan.candidateLimit === null) return variableBytesOrder ? undefined : plan.limit;
    const candidateLimit = plan.candidateLimit ?? defaultQueryCandidateLimit;
    return Math.min(
      variableBytesOrder ? Number.MAX_SAFE_INTEGER : (plan.limit ?? Number.MAX_SAFE_INTEGER),
      candidateLimit + 1,
    );
  }

  /**
   * Builds provider ordering with a deterministic ID tie-break.
   *
   * @param plan Supplies the requested column directions.
   * @returns SQL ordering terms.
   */
  private planOrder(plan: NormalizedQueryPlan<I>): string {
    return [
      ...(plan.order ?? []).map(
        (item) => `${this.planColumn(item.column)} ${item.direction === "desc" ? "DESC" : "ASC"}`,
      ),
      "ID ASC",
    ].join(", ");
  }

  /**
   * Returns only exhaustive filters with the same truth value in SQL and the evaluator.
   * Text and nullable comparisons use provider collation or NULL semantics, so an
   * unsafe branch of a disjunction requires a complete scan.
   *
   * @param predicate Predicate to inspect for safe SQL narrowing.
   * @param native Whether the native predicate may preserve equality and IDs.
   * @returns A safe necessary condition, or undefined for a complete scan.
   */
  private exhaustivePredicate(
    predicate: NormalizedQueryPredicate<I> | undefined,
    native = false,
  ): NormalizedQueryPredicate<I> | undefined {
    if (predicate === undefined) return undefined;
    if (predicate.kind === "ids") {
      if (native) return predicate;
      const sqlType = this.tableSpec.columns.find((column) => column.name === "ID")?.mysqlType;
      return (sqlType === "INT" && this.recordSpec.idType === "int32") ||
        (sqlType === "BIGINT" && this.recordSpec.idType === "int64")
        ? predicate
        : undefined;
    }
    if (predicate.kind === "comparison") {
      if (native) return this.nativeComparison(predicate);
      return this.exhaustiveComparisonSafe(predicate) ? predicate : undefined;
    }
    const children = predicate.predicates.map((child) => this.exhaustivePredicate(child, native));
    if (predicate.kind === "either")
      return children.every((child, index) => child === predicate.predicates[index])
        ? predicate
        : undefined;
    const retained = children.filter(
      (child): child is NormalizedQueryPredicate<I> => child !== undefined,
    );
    if (retained.length === 0) return undefined;
    return children.every((child, index) => child === predicate.predicates[index])
      ? predicate
      : { kind: "all", predicates: retained };
  }

  /**
   * Removes only text ranges whose provider collation can omit logical matches.
   * @param predicate Native comparison to narrow.
   * @returns Original comparison unless it is an unsafe text range.
   */
  private nativeComparison(
    predicate: Extract<NormalizedQueryPredicate<I>, { kind: "comparison" }>,
  ): NormalizedQueryPredicate<I> | undefined {
    const type = this.recordSpec.columns.find((item) => item.name === predicate.column)?.type;
    return type?.kind === "scalar" &&
      type.scalar === ScalarType.STRING &&
      predicate.operator !== "equal"
      ? undefined
      : predicate;
  }

  /**
   * Checks one comparison against both physical and logical column types.
   *
   * @param predicate Comparison to consider for SQL narrowing.
   * @returns Whether MySQL and the evaluator compare its values alike.
   */
  private exhaustiveComparisonSafe(
    predicate: Extract<NormalizedQueryPredicate<I>, { kind: "comparison" }>,
  ): boolean {
    this.planColumn(predicate.column);
    const sqlType = this.tableSpec.columns.find(
      (column) => column.name === predicate.column,
    )?.mysqlType;
    const value = predicate.value;
    return (
      this.columnSemanticsMatch(predicate.column, sqlType) &&
      (sqlType === "BOOLEAN"
        ? predicate.operator === "equal" && typeof value === "boolean"
        : sqlType === "BIGINT"
          ? typeof value === "bigint"
          : typeof value === "number" && Number.isSafeInteger(value))
    );
  }

  /**
   * Checks whether provider ordering can select the same limited prefix as the evaluator.
   *
   * @param plan Exhaustive plan with an application limit.
   * @returns Whether numeric SQL ordering and the ID tie-break are equivalent.
   */
  private exhaustiveOrderMatches(plan: NormalizedQueryPlan<I>): boolean {
    const idType = this.tableSpec.columns.find((column) => column.name === "ID")?.mysqlType;
    if (!(
      (idType === "INT" && this.recordSpec.idType === "int32") ||
      (idType === "BIGINT" && this.recordSpec.idType === "int64")
    ))
      return false;
    return (plan.order ?? []).every((item) => {
      const sqlType = this.tableSpec.columns.find(
        (column) => column.name === item.column,
      )?.mysqlType;
      return (
        (sqlType === "INT" || sqlType === "BIGINT") &&
        this.columnSemanticsMatch(item.column, sqlType)
      );
    });
  }

  /**
   * Checks that a physical numeric or Boolean column preserves its logical value type.
   *
   * @param column Declared query column.
   * @param sqlType Physical MySQL column type.
   * @returns Whether SQL comparison can agree with the shared evaluator.
   */
  private columnSemanticsMatch(column: string, sqlType: string | undefined): boolean {
    const type = this.recordSpec.columns.find((candidate) => candidate.name === column)?.type;
    if (sqlType === "INT" && type?.kind === "enum") return true;
    if (type?.kind !== "scalar") return false;
    if (sqlType === "BOOLEAN") return type.scalar === ScalarType.BOOL;
    if (sqlType === "INT")
      return [ScalarType.INT32, ScalarType.SINT32, ScalarType.SFIXED32].includes(type.scalar);
    return (
      sqlType === "BIGINT" &&
      !type.longAsString &&
      [ScalarType.INT64, ScalarType.SINT64, ScalarType.SFIXED64].includes(type.scalar)
    );
  }

  /**
   * Calculates predicate binds before selecting the complete-scan fallback.
   *
   * @param predicate Predicate tree whose leaves contribute bound values.
   * @returns Number of SQL parameters required by the predicate.
   */
  private planBindCount(predicate: NormalizedQueryPredicate<I> | undefined): number {
    if (predicate === undefined) return 0;
    if (predicate.kind === "ids") return predicate.ids.length;
    if (predicate.kind === "comparison") return this.systemDeletedFalse(predicate) ? 0 : 1;
    return predicate.predicates.reduce((count, child) => count + this.planBindCount(child), 0);
  }

  /**
   * Builds SQL for one normalized predicate and appends its bound values.
   *
   * @param predicate Specifies the predicate to compile.
   * @param values Receives the predicate's bound values.
   * @returns The predicate SQL.
   */
  private planPredicate(predicate: NormalizedQueryPredicate<I>, values: unknown[]): string {
    if (predicate.kind === "ids") {
      values.push(...predicate.ids.map((id) => this.idKey(id)));
      return `ID IN (${predicate.ids.map(() => "?").join(", ")})`;
    }
    if (predicate.kind === "comparison") {
      if (this.systemDeletedFalse(predicate)) return `${this.planColumn("deleted")} = FALSE`;
      const column = this.planColumn(predicate.column);
      const operator =
        predicate.operator === "equal"
          ? "="
          : predicate.operator === "greaterThan"
            ? ">"
            : predicate.operator === "lessThan"
              ? "<"
              : predicate.operator === "greaterOrEqual"
                ? ">="
                : "<=";
      values.push(this.planValue(predicate.column, predicate.value));
      return `${column} ${operator} ?`;
    }
    const joiner = predicate.kind === "all" ? " AND " : " OR ";
    return `(${predicate.predicates.map((child) => this.planPredicate(child, values)).join(joiner)})`;
  }

  /**
   * Checks the internal lifecycle equality that needs no SQL bind.
   * @param predicate Comparison inspected for the declared boolean column.
   * @returns Whether SQL can use its fixed false literal.
   */
  private systemDeletedFalse(
    predicate: Extract<NormalizedQueryPredicate<I>, { kind: "comparison" }>,
  ): boolean {
    const type = this.recordSpec.columns.find((item) => item.name === "deleted")?.type;
    return (
      predicate.column === "deleted" &&
      predicate.operator === "equal" &&
      predicate.value === false &&
      type?.kind === "scalar" &&
      type.scalar === ScalarType.BOOL
    );
  }

  /**
   * Returns the SQL spelling of a declared query column.
   *
   * @param column Specifies the column name.
   * @returns The column's SQL spelling.
   */
  private planColumn(column: string): string {
    if (column === "ID") return "ID";
    this.assertColumn(column);
    return `\`${column}\``;
  }

  /**
   * Converts a normalized query value for its declared column type.
   *
   * @param column Specifies the declared column.
   * @param value Provides the query value.
   * @returns The value accepted by the MySQL driver.
   */
  private planValue(column: string, value: unknown): unknown {
    const declared = this.recordSpec.columns.find((candidate) => candidate.name === column);
    if (declared === undefined)
      throw new MysqlStorageOperationError(`MySQL query column is not declared: ${column}`);
    return ColumnMappings.value(this.#columnMapping, declared.type, value);
  }

  /**
   * Validates all identifiers and columns in a legacy query.
   *
   * @param query Specifies the query to validate.
   */
  private validateQuery(query: RecordQuery<I>): void {
    try {
      for (const id of query.ids ?? []) this.idKey(id);
      for (const filter of query.filters ?? []) {
        const name = filter.column === "id" ? "ID" : filter.column;
        this.assertColumn(name);
        this.queryValue(name, filter.value);
      }
      for (const item of query.sort ?? [])
        this.assertColumn(item.field === "id" ? "ID" : item.field);
      if (query.after !== undefined) {
        this.idKey(query.after.id);
        for (let index = 0; index < (query.sort?.length ?? 0); index += 1) {
          const field = query.sort?.[index]?.field;
          if (field !== undefined && field !== "id")
            this.queryValue(field, query.after.values[index]?.value);
        }
      }
    } catch (error) {
      if (error instanceof Error && /too large/i.test(error.message))
        throw new MysqlStorageOperationError("MySQL storage identifier is too large.");
      throw mysqlError(MysqlStorageOperationError, "MySQL storage identifier is invalid.", error);
    }
  }

  /**
   * Validates that a query column is declared by this storage.
   *
   * @param name Specifies the physical column name.
   */
  private assertColumn(name: string): void {
    if (name !== "ID" && !this.recordSpec.columns.some((column) => column.name === name))
      throw new MysqlStorageOperationError(`MySQL query column is not declared: ${name}`);
  }

  /**
   * Converts a record identifier for use by the MySQL driver.
   *
   * @param id Provides the record identifier.
   * @returns The corresponding database value.
   */
  private idKey(id: I): unknown {
    return this.#idColumn.value(id);
  }

  /**
   * Validates that a record identifier can be stored.
   *
   * @param id Provides the record identifier.
   */
  private validateId(id: I): void {
    try {
      this.idKey(id);
    } catch (error) {
      if (error instanceof Error && /too large/i.test(error.message))
        throw new MysqlStorageOperationError("MySQL storage identifier is too large.");
      throw mysqlError(MysqlStorageOperationError, "MySQL storage identifier is invalid.", error);
    }
  }

  /**
   * Decodes a record identifier from a database value.
   *
   * @param key Provides the stored database value.
   * @returns The reconstructed record identifier.
   */
  private decodeId(key: unknown): I {
    return this.#idColumn.read(key);
  }

  /**
   * Converts a legacy query value for its declared column type.
   *
   * @param name Specifies the physical column name.
   * @param value Provides the query value.
   * @returns The value accepted by the MySQL driver.
   */
  private queryValue(name: string, value: unknown): unknown {
    if (name === "ID") return this.idKey(value as I);
    const column = this.recordSpec.columns.find((candidate) => candidate.name === name);
    if (column === undefined)
      throw new MysqlStorageOperationError(`MySQL query column is not declared: ${name}`);
    return ColumnMappings.value(this.#columnMapping, column.type, value);
  }
}

/**
 * Prepares one declared MySQL/MariaDB table without constructing Storage.
 *
 * @typeParam I Typed record identifier.
 * @typeParam R Stored record message.
 */
export class MysqlTableInitializer<I, R extends Message> {
  /**
   * Binds the canonical physical table declaration.
   *
   * @param table Resolved table identity.
   * @param spec Canonical physical layout.
   * @param customCreate Optional custom create SQL.
   */
  constructor(
    private readonly table: MysqlResolvedTable,
    private readonly spec: MysqlTableSpec<I, R>,
    private readonly customCreate?: () => string,
  ) {}

  /**
   * Creates when requested and inspects the complete physical layout.
   *
   * @param connection Active preparation connection.
   * @param mode Creation or read-only inspection.
   * @returns Completion after compatibility is proven.
   */
  async prepare(
    connection: import("mysql2/promise").PoolConnection,
    mode: StoragePreparationMode,
  ): Promise<void> {
    if (mode === "create") await connection.query(this.customCreate?.() ?? this.createSql());
    const nativeMetadata = await this.inspectColumns(connection);
    await this.inspectPrimary(connection, nativeMetadata);
    await this.inspectUnique(connection);
    await this.inspectEngine(connection);
    for (const index of this.spec.indexes ?? [])
      await this.ensureRecordIndex(connection, index.name, index.columns, mode);
  }

  /**
   * Builds default table creation SQL.
   *
   * @returns Canonical create-if-absent SQL.
   */
  private createSql(): string {
    const columns = this.spec.columns.map(mysqlColumnDefinition).join(", ");
    const primary = this.spec.primaryKey.map((name) => `\`${name}\``).join(", ");
    return (
      `CREATE TABLE IF NOT EXISTS \`${this.table.tableName}\` ` +
      `(${columns}, PRIMARY KEY (${primary})) ENGINE=InnoDB`
    );
  }

  /**
   * Inspects every declared physical column.
   *
   * @param connection Active preparation connection.
   * @returns Whether native column metadata is available.
   */
  private async inspectColumns(
    connection: import("mysql2/promise").PoolConnection,
  ): Promise<boolean> {
    const [columns] = await connection.query<ColumnRow[]>(
      "SELECT column_name AS column_name, column_type AS column_type, " +
        "is_nullable AS is_nullable, column_default AS column_default, " +
        "collation_name AS collation_name, extra AS extra " +
        "FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?",
      [this.table.tableName],
    );
    const expected = new Map(
      this.spec.columns.map((column) => [column.name.toLowerCase(), column]),
    );
    for (const column of this.spec.columns) {
      const actual = columns.find(
        (candidate) => candidate.column_name.toLowerCase() === column.name.toLowerCase(),
      );
      if (actual === undefined)
        throw new Error(`MySQL table ${this.table.tableName} lacks ${column.name}.`);
      this.assertCompatibleColumn(column, actual);
    }
    for (const column of columns)
      if (!expected.has(column.column_name.toLowerCase()))
        throw new Error(
          `MySQL table ${this.table.tableName} has incompatible extra column ${column.column_name}.`,
        );
    return columns.some((column) => column.column_type !== undefined);
  }

  /**
   * Inspects the declared primary key.
   *
   * @param connection Active preparation connection.
   * @param nativeMetadata Whether this metadata source reports native types.
   * @returns Completion after primary-key inspection.
   */
  private async inspectPrimary(
    connection: import("mysql2/promise").PoolConnection,
    nativeMetadata: boolean,
  ): Promise<void> {
    const [primary] = await connection.query<PrimaryKeyRow[]>(
      "SELECT column_name AS column_name, seq_in_index AS seq_in_index " +
        "FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? " +
        "AND index_name='PRIMARY' ORDER BY seq_in_index",
      [this.table.tableName],
    );
    if (
      nativeMetadata &&
      (primary.length !== this.spec.primaryKey.length ||
        primary.some(
          (column, index) =>
            column.column_name.toLowerCase() !== this.spec.primaryKey[index]?.toLowerCase(),
        ))
    )
      throw new Error(`MySQL table ${this.table.tableName} has an incompatible primary key.`);
  }

  /**
   * Rejects unrelated unique constraints on the family table.
   *
   * @param connection Active preparation connection.
   * @returns Completion after unique-key inspection.
   */
  private async inspectUnique(connection: import("mysql2/promise").PoolConnection): Promise<void> {
    const [indexes] = await connection.query<IndexRow[]>(
      "SELECT index_name AS index_name, non_unique AS non_unique, " +
        "column_name AS column_name, seq_in_index AS seq_in_index " +
        "FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? " +
        "ORDER BY index_name, seq_in_index",
      [this.table.tableName],
    );
    for (const index of groupedIndexes(indexes))
      if (
        index.nonUnique === 0 &&
        index.name.toLowerCase() !== "primary" &&
        !this.spec.primaryKey.every((name) =>
          index.columns.some((column) => column.toLowerCase() === name.toLowerCase()),
        )
      )
        throw new Error(
          `MySQL table ${this.table.tableName} has incompatible unique index ${index.name}.`,
        );
  }

  /**
   * Checks the table engine supported by this provider.
   *
   * @param connection Active preparation connection.
   * @returns Completion after engine inspection.
   */
  private async inspectEngine(connection: import("mysql2/promise").PoolConnection): Promise<void> {
    const [engines] = await connection.query<EngineRow[]>(
      "SELECT engine AS engine FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?",
      [this.table.tableName],
    );
    const engine = engines[0]?.engine;
    if (engine !== undefined && !["innodb", "myisam", "aria"].includes(engine.toLowerCase()))
      throw new Error(`MySQL table ${this.table.tableName} has unsupported engine ${engine}.`);
  }

  /**
   * Checks one declared column against native metadata.
   *
   * @param expected Canonical column.
   * @param actual Native column metadata.
   */
  private assertCompatibleColumn(
    expected: MysqlTableSpec<I, R>["columns"][number],
    actual: ColumnRow,
  ): void {
    if (!compatibleMysqlType(expected.mysqlType, actual.column_type))
      throw new Error(
        `MySQL table ${this.table.tableName} has an incompatible ${expected.name} type.`,
      );
    if (actual.is_nullable !== undefined && (actual.is_nullable === "YES") !== expected.nullable)
      throw new Error(
        `MySQL table ${this.table.tableName} has incompatible nullable ${expected.name}.`,
      );
    if (!sameDefault(expected.defaultSql, actual.column_default))
      throw new Error(
        `MySQL table ${this.table.tableName} has incompatible ${expected.name} default.`,
      );
    if (
      isBinaryType(expected.mysqlType) &&
      actual.collation_name !== undefined &&
      actual.collation_name !== null
    )
      throw new Error(
        `MySQL table ${this.table.tableName} has incompatible ${expected.name} collation.`,
      );
  }

  /**
   * Creates a missing lookup index and verifies its complete native definition.
   * @param connection Preparation connection.
   * @param name Table-scoped physical name.
   * @param columns Ordered complete columns.
   * @param mode Creation or check mode.
   * @returns Completion after the required index is verified compatible.
   */
  private async ensureRecordIndex(
    connection: import("mysql2/promise").PoolConnection,
    name: string,
    columns: readonly string[],
    mode: StoragePreparationMode,
  ): Promise<void> {
    let rows = await this.historyIndex(connection, name);
    if (rows.length === 0) {
      if (mode === "check") throw new MysqlStorageSchemaError("MySQL record index is missing.");
      const quoted = columns.map((column) => `\`${column.replaceAll("`", "``")}\``).join(", ");
      try {
        await connection.query(
          `CREATE INDEX \`${name.replaceAll("`", "``")}\` ` +
            `ON \`${this.table.tableName.replaceAll("`", "``")}\` (${quoted})`,
        );
      } catch (error) {
        if ((error as { code?: string }).code !== "ER_DUP_KEYNAME") throw error;
      }
      rows = await this.historyIndex(connection, name);
    }
    this.assertHistoryIndex(rows, columns);
    if (
      rows.some(
        (row) =>
          row.is_visible === "NO" ||
          row.ignored === "YES" ||
          (row.expression !== null && row.expression !== undefined),
      )
    )
      throw new MysqlStorageSchemaError("MySQL record index is incompatible.");
  }

  /**
   * Creates or checks one complete native Agent history index.
   *
   * @param connection Active preparation connection.
   * @param name Fixed provider index name.
   * @param columns Ordered complete index columns.
   * @param mode Creation or read-only inspection.
   * @returns Completion after exact compatibility.
   */
  async ensureHistoryIndex(
    connection: import("mysql2/promise").PoolConnection,
    name: string,
    columns: readonly string[],
    mode: StoragePreparationMode,
  ): Promise<void> {
    const existing = await this.historyIndex(connection, name);
    if (existing.length !== 0) {
      this.assertHistoryIndex(existing, columns);
      return;
    }
    if (mode === "check")
      throw new MysqlStorageSchemaError("MySQL Agent history index is missing.");
    if (!/^[a-z_]+$/u.test(name) || columns.some((column) => !/^[a-z_]+$/u.test(column)))
      throw new MysqlStorageSchemaError("MySQL Agent history index name is invalid.");
    const quoted = columns.map((column) => `\`${column}\``).join(", ");
    try {
      await connection.query(`CREATE INDEX \`${name}\` ON \`${this.table.tableName}\` (${quoted})`);
    } catch (error) {
      if ((error as { code?: string }).code !== "ER_DUP_KEYNAME") throw error;
    }
    this.assertHistoryIndex(await this.historyIndex(connection, name), columns);
  }

  /**
   * Reads a fixed Agent audit index definition.
   *
   * @param connection Active preparation connection.
   * @param name Fixed index name.
   * @returns Ordered native index components.
   */
  private async historyIndex(
    connection: import("mysql2/promise").PoolConnection,
    name: string,
  ): Promise<readonly IndexRow[]> {
    const [available] = await connection.query<{ column_name: string }[] & RowDataPacket[]>(
      "SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema='information_schema' " +
        "AND table_name='STATISTICS' AND column_name IN ('IS_VISIBLE', 'IGNORED', 'EXPRESSION')",
    );
    const fields = new Set(available.map(({ column_name }) => column_name.toUpperCase()));
    const optional = [
      ...(fields.has("IS_VISIBLE") ? ["is_visible AS is_visible"] : []),
      ...(fields.has("IGNORED") ? ["ignored AS ignored"] : []),
      ...(fields.has("EXPRESSION") ? ["expression AS expression"] : []),
    ];
    const [rows] = await connection.query<IndexRow[]>(
      "SELECT index_name AS index_name, non_unique AS non_unique, " +
        "column_name AS column_name, seq_in_index AS seq_in_index, " +
        "sub_part AS sub_part, collation AS collation, index_type AS index_type" +
        (optional.length === 0 ? " " : `, ${optional.join(", ")} `) +
        "FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? " +
        "AND index_name=? ORDER BY seq_in_index",
      [this.table.tableName, name],
    );
    return rows;
  }

  /**
   * Checks the complete ordered native index definition.
   *
   * @param rows Ordered native components.
   * @param columns Required complete columns.
   */
  private assertHistoryIndex(rows: readonly IndexRow[], columns: readonly string[]): void {
    if (
      rows.length !== columns.length ||
      rows.some(
        (row, index) =>
          row.column_name !== columns[index] ||
          Number(row.seq_in_index) !== index + 1 ||
          row.sub_part !== null ||
          Number(row.non_unique) !== 1 ||
          row.collation !== "A" ||
          row.index_type !== "BTREE",
      )
    )
      throw new MysqlStorageSchemaError("MySQL Agent history index is incompatible.");
  }
}

/**
 * One combined current-state and attributes result row.
 */
interface PairRow extends RowDataPacket {
  readonly first_bytes: Uint8Array | null;
  readonly second_bytes: Uint8Array | null;
}

/**
 * One exact record payload row.
 */
interface PayloadRow extends RowDataPacket {
  bytes: Uint8Array;
  status?: number | string;
  when_keep_until?: bigint | string | null;
}

interface Row extends PayloadRow {
  ID: unknown;
}

interface ColumnRow extends RowDataPacket {
  column_name: string;
  column_type?: string;
  is_nullable?: string;
  column_default?: string | null;
  collation_name?: string | null;
  extra?: string;
}

interface PrimaryKeyRow extends RowDataPacket {
  column_name: string;
  seq_in_index?: number;
}

interface EngineRow extends RowDataPacket {
  engine?: string;
}

interface IndexRow extends RowDataPacket {
  index_name: string;
  non_unique: number | string;
  column_name: string;
  seq_in_index: number | string;
  sub_part?: number | null;
  collation?: string | null;
  index_type?: string;
  is_visible?: string;
  ignored?: string;
  expression?: string | null;
}

function mysqlColumnDefinition(
  column: MysqlTableSpec<unknown, Message>["columns"][number],
): string {
  const nullable = column.nullable ? " NULL" : " NOT NULL";
  const defaultSql = column.defaultSql === undefined ? "" : ` DEFAULT ${column.defaultSql}`;
  return `\`${column.name}\` ${column.mysqlType}${nullable}${defaultSql}`;
}

function compatibleMysqlType(expected: string, actual: string | undefined): boolean {
  if (actual === undefined) return true;
  const normalize = (value: string): string =>
    value
      .toLowerCase()
      .replaceAll(/\s+/g, " ")
      // MariaDB reports legacy integer display widths while MySQL 8 does not.
      .replace(/\b(tinyint|smallint|mediumint|int|bigint)\(\d+\)/g, "$1");
  const normalizedExpected = normalize(expected);
  const actualSpelling = actual.toLowerCase().replaceAll(/\s+/g, " ");
  if (normalizedExpected === "boolean")
    return ["boolean", "tinyint", "tinyint(1)"].includes(actualSpelling);
  const normalizedActual = normalize(actual);
  const expectedCapacity = /^(varbinary|varchar)\((\d+)\)$/.exec(normalizedExpected);
  const actualCapacity = /^(varbinary|varchar)\((\d+)\)$/.exec(normalizedActual);
  if (expectedCapacity !== null)
    return (
      actualCapacity !== null &&
      actualCapacity[1] === expectedCapacity[1] &&
      (expectedCapacity[1] === "varbinary"
        ? Number(actualCapacity[2]) === Number(expectedCapacity[2])
        : Number(actualCapacity[2]) >= Number(expectedCapacity[2]))
    );
  if (normalizedExpected === "blob")
    return ["blob", "mediumblob", "longblob"].includes(normalizedActual);
  return normalizedExpected === normalizedActual;
}

function sameDefault(expected: string | undefined, actual: string | null | undefined): boolean {
  if (expected === undefined)
    return actual === undefined || actual === null || actual.toUpperCase() === "NULL";
  if (actual === undefined) return true;
  if (actual === null) return false;
  return normalizedDefault(actual) === normalizedDefault(expected);
}

function normalizedDefault(value: string): string {
  const normalized = value.replaceAll(/[()'\s]/g, "").toLowerCase();
  if (normalized === "false") return "0";
  if (normalized === "true") return "1";
  return normalized;
}

function isBinaryType(type: string): boolean {
  return /binary|blob/i.test(type);
}

function groupedIndexes(
  indexes: readonly IndexRow[],
): readonly { name: string; nonUnique: number; columns: readonly string[] }[] {
  const grouped = new Map<string, { name: string; nonUnique: number; columns: string[] }>();
  for (const index of indexes) {
    const existing = grouped.get(index.index_name) ?? {
      name: index.index_name,
      nonUnique: Number(index.non_unique),
      columns: [],
    };
    existing.columns[Number(index.seq_in_index) - 1] = index.column_name;
    grouped.set(index.index_name, existing);
  }
  return [...grouped.values()];
}

/**
 * Compares two Protobuf messages by their canonical binary form.
 *
 * @typeParam R The compared message type.
 * @param schema Specifies the message schema.
 * @param left Provides the first message.
 * @param right Provides the second message.
 * @returns Whether both values are absent or encode to identical bytes.
 */
function same<R extends Message>(
  schema: import("@bufbuild/protobuf/codegenv2").GenMessage<R>,
  left: R | undefined,
  right: R | undefined,
): boolean {
  return left === undefined || right === undefined
    ? left === right
    : Buffer.compare(toBinary(schema, left), toBinary(schema, right)) === 0;
}

function mysqlDeadlock(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ER_LOCK_DEADLOCK"
  );
}
