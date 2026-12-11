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
import type { Message } from "@bufbuild/protobuf";
import type { PoolClient } from "pg";
import type { StoragePreparationMode } from "@spine-event-engine/storage/provider";

import { PostgresDataTypes } from "./data-type.js";
import type { PostgresColumnSpec, PostgresTableSpec } from "./storage-factory.js";
import type { PostgresDdlType } from "./data-type.js";
import {
  PostgresRollbackErrors,
  PostgresStorageErrors,
  PostgresStorageSchemaError,
  PostgresTransactionErrors,
} from "./errors.js";
import { PostgresRecordIndexes } from "./record-indexes.js";

/**
 * Prepares one PostgreSQL record-family table.
 */
export class PostgresTableInitializer {
  /**
   * Creates a private initializer for one resolved PostgreSQL table.
   *
   * @param lifecycle Acquires clients and supplies the stable database lock identity.
   * @param schema Names the resolved PostgreSQL schema.
   * @param table Describes the canonical record-family layout.
   * @param customCreate Optionally supplies caller-defined create-table SQL.
   */
  constructor(
    private readonly lifecycle: PostgresClientLifecycle,
    private readonly schema: string,
    private readonly table: PostgresTableSpec<unknown, never>,
    private readonly customCreate?: () => string,
  ) {}

  /**
   * Prepares or checks the table for one caller attempt.
   *
   * @param mode Creation or read-only checking.
   * @returns Completion of initialization.
   */
  prepare(mode: StoragePreparationMode = "create"): Promise<void> {
    return this.attempt(mode).catch((error: unknown) => this.retry(error, mode));
  }

  /**
   * Retries initialization only after an admitted transaction conflict.
   *
   * @param error Initial table-preparation failure.
   * @param mode The creation or check mode to retry.
   * @returns Completion of the retry attempt.
   */
  private retry(error: unknown, mode: StoragePreparationMode): Promise<void> {
    if (!PostgresTransactionErrors.retryable(error)) throw PostgresStorageErrors.operation(error);
    return this.attempt(mode);
  }

  /**
   * Creates and verifies the table inside one transaction.
   *
   * @param mode Creation or read-only compatibility checking.
   * @returns Completion after the physical requirement is verified.
   */
  private async attempt(mode: StoragePreparationMode): Promise<void> {
    const client = await this.lifecycle.acquire();
    let discard: Error | undefined;
    try {
      if (mode === "check") {
        await this.verify(client);
        for (const index of this.table.indexes ?? [])
          await PostgresRecordIndexes.ensure(
            client,
            this.schema,
            this.table.tableName,
            index,
            mode,
          );
        return;
      }
      await client.query("BEGIN");
      await this.lock(client);
      await client.query(this.customCreate?.() ?? PostgresTableDdl.create(this.table, this.schema));
      await this.verify(client);
      for (const index of this.table.indexes ?? [])
        await PostgresRecordIndexes.ensure(client, this.schema, this.table.tableName, index, mode);
      await client.query("COMMIT");
    } catch (error) {
      if (mode === "create")
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = PostgresRollbackErrors.discard(error);
        }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  /**
   * Acquires the transaction lock for this physical table.
   *
   * @param client PostgreSQL transaction client.
   * @returns PostgreSQL lock-query result.
   */
  private lock(client: PoolClient): Promise<unknown> {
    return client.query("SELECT pg_advisory_xact_lock($1)", [
      PostgresLocks.key(this.lifecycle.lockIdentity ?? "", this.schema, this.table.tableName),
    ]);
  }

  /**
   * Verifies columns, primary key, and unsupported unique constraints.
   *
   * @param client PostgreSQL transaction client.
   * @returns Completion after catalog verification.
   */
  private async verify(client: PoolClient): Promise<void> {
    const columns = await PostgresCatalog.columns(client, this.schema, this.table.tableName);
    PostgresCatalog.assertColumns(this.table.columns, columns);
    const primary = await PostgresCatalog.primaryKey(client, this.schema, this.table.tableName);
    PostgresCatalog.assertPrimary(this.table.primaryKey, primary);
    PostgresCatalog.assertUnique(
      await PostgresCatalog.unique(client, this.schema, this.table.tableName),
    );
  }
}

interface PostgresClientLifecycle {
  readonly acquire: () => Promise<PoolClient>;
  readonly lockIdentity?: string;
}

interface ColumnRow {
  readonly column_name: string;
  readonly data_type: string;
  readonly character_maximum_length?: number | null;
  readonly is_nullable: string;
  readonly column_default: string | null;
}

interface KeyRow {
  readonly column_name: string;
  readonly ordinal_position: number;
}

interface UniqueRow extends KeyRow {
  readonly constraint_name: string;
}

/**
 * Renders ordinary and Agent history tables from one resolved physical specification.
 */
export const PostgresTableDdl: Readonly<{
  /**
   * Renders one resolved PostgreSQL table specification.
   * @param table Resolved table and physical columns.
   * @param schema Resolved schema selected by the initializer.
   * @returns Schema-qualified create-table SQL.
   * @typeParam I Record identifier type.
   * @typeParam R Stored Protobuf record type.
   */
  create<I, R extends Message>(table: PostgresTableSpec<I, R>, schema: string): string;
}> = Object.freeze({
  /**
   * Returns canonical schema-qualified idempotent table creation SQL.
   * @param table Resolved table and physical columns.
   * @param schema Resolved schema selected by the initializer.
   * @returns Create-table SQL for the supplied specification.
   * @typeParam I Record identifier type.
   * @typeParam R Stored Protobuf record type.
   */
  create<I, R extends Message>(table: PostgresTableSpec<I, R>, schema: string): string {
    const columns = table.columns.map(PostgresSql.column).join(", ");
    const primary = table.primaryKey.map(PostgresSql.identifier).join(", ");
    const qualified = PostgresSql.qualified(schema, table.tableName);
    return `CREATE TABLE IF NOT EXISTS ${qualified} (${columns}, PRIMARY KEY (${primary}))`;
  },
});

const PostgresSql = Object.freeze({
  /**
   * Returns one safely quoted PostgreSQL identifier.
   *
   * @param value Identifier spelling.
   * @returns Safely quoted identifier.
   */
  identifier(value: string): string {
    return `"${value.replaceAll('"', '""')}"`;
  },

  /**
   * Builds one quoted schema-qualified table identifier.
   *
   * @param schema PostgreSQL schema name.
   * @param table PostgreSQL table name.
   * @returns Qualified table reference.
   */
  qualified(schema: string, table: string): string {
    return `${PostgresSql.identifier(schema)}.${PostgresSql.identifier(table)}`;
  },

  /**
   * Renders one physical column declaration.
   *
   * @param column PostgreSQL column specification.
   * @returns Column DDL fragment.
   */
  column(column: PostgresColumnSpec): string {
    const nullable = column.nullable ? "" : " NOT NULL";
    const fallback = column.defaultSql === undefined ? "" : ` DEFAULT ${column.defaultSql}`;
    return `${PostgresSql.identifier(column.name)} ${column.postgresType}${nullable}${fallback}`;
  },
});

const PostgresCatalog = Object.freeze({
  /**
   * Reads the ordered column catalog for one table.
   *
   * @param client PostgreSQL transaction client.
   * @param schema PostgreSQL schema name.
   * @param table PostgreSQL table name.
   * @returns Catalog column rows.
   */
  async columns(client: PoolClient, schema: string, table: string): Promise<readonly ColumnRow[]> {
    const result = await client.query<ColumnRow>(
      "SELECT column_name, data_type, character_maximum_length, is_nullable, column_default " +
        "FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position",
      [schema, table],
    );
    return result.rows;
  },

  /**
   * Reads the ordered primary-key catalog for one table.
   *
   * @param client PostgreSQL transaction client.
   * @param schema PostgreSQL schema name.
   * @param table PostgreSQL table name.
   * @returns Primary-key column rows.
   */
  async primaryKey(client: PoolClient, schema: string, table: string): Promise<readonly KeyRow[]> {
    const result = await client.query<KeyRow>(
      "SELECT kcu.column_name, kcu.ordinal_position FROM information_schema.table_constraints tc " +
        "JOIN information_schema.key_column_usage kcu USING (constraint_catalog, constraint_schema, constraint_name) " +
        "WHERE tc.table_schema=$1 AND tc.table_name=$2 AND tc.constraint_type = 'PRIMARY KEY' " +
        "ORDER BY kcu.ordinal_position",
      [schema, table],
    );
    return result.rows;
  },

  /**
   * Reads user-defined unique constraints for one table.
   *
   * @param client PostgreSQL transaction client.
   * @param schema PostgreSQL schema name.
   * @param table PostgreSQL table name.
   * @returns Unique-constraint rows.
   */
  async unique(client: PoolClient, schema: string, table: string): Promise<readonly UniqueRow[]> {
    const result = await client.query<UniqueRow>(
      "SELECT tc.constraint_name, kcu.column_name, kcu.ordinal_position FROM information_schema.table_constraints tc " +
        "JOIN information_schema.key_column_usage kcu USING (constraint_catalog, constraint_schema, constraint_name) " +
        "WHERE tc.table_schema=$1 AND tc.table_name=$2 AND tc.constraint_type = 'UNIQUE' " +
        "ORDER BY tc.constraint_name, kcu.ordinal_position",
      [schema, table],
    );
    return result.rows;
  },

  /**
   * Verifies the complete physical column set.
   *
   * @param expected Required column specifications.
   * @param actual Catalog column rows.
   */
  assertColumns(expected: readonly PostgresColumnSpec[], actual: readonly ColumnRow[]): void {
    if (actual.length !== expected.length) PostgresCatalog.incompatible();
    for (const expectedColumn of expected) {
      const actualColumn = actual.find(({ column_name }) => column_name === expectedColumn.name);
      if (actualColumn === undefined || !PostgresCatalog.sameColumn(expectedColumn, actualColumn))
        PostgresCatalog.incompatible();
    }
  },

  /**
   * Verifies the ordered primary-key columns.
   *
   * @param expected Required primary-key column names.
   * @param actual Catalog primary-key rows.
   */
  assertPrimary(expected: readonly string[], actual: readonly KeyRow[]): void {
    if (
      actual.length !== expected.length ||
      actual.some(({ column_name }, index) => column_name !== expected[index])
    )
      PostgresCatalog.incompatible();
  },

  /**
   * Rejects unexpected user-defined unique constraints.
   *
   * @param actual Catalog unique-constraint rows.
   */
  assertUnique(actual: readonly UniqueRow[]): void {
    if (actual.length > 0) PostgresCatalog.incompatible();
  },

  /**
   * Compares one expected column with its catalog row.
   *
   * @param expected Required column specification.
   * @param actual Catalog column row.
   * @returns Whether type, nullability, and default match.
   */
  sameColumn(expected: PostgresColumnSpec, actual: ColumnRow): boolean {
    return (
      PostgresCatalog.type(expected.postgresType, actual) &&
      (actual.is_nullable === "YES") === expected.nullable &&
      PostgresCatalog.default(expected.defaultSql) ===
        PostgresCatalog.default(actual.column_default)
    );
  },

  /**
   * Compares one canonical DDL type with a catalog type.
   *
   * @param expected Canonical PostgreSQL DDL type name.
   * @param actual Catalog column row.
   * @returns Whether both describe the same PostgreSQL type.
   */
  type(expected: PostgresDdlType, actual: ColumnRow): boolean {
    if (expected === PostgresDataTypes.varchar512)
      return actual.data_type === "character varying" && actual.character_maximum_length === 512;
    if (expected === PostgresDataTypes.integer) return actual.data_type === "integer";
    return expected.toLowerCase() === actual.data_type.toLowerCase();
  },

  /**
   * Normalizes a catalog or expected default expression.
   *
   * @param value Default expression.
   * @returns Normalized expression or `null` when absent.
   */
  default(value: string | null | undefined): string | null {
    return value === undefined || value === null ? null : value.trim().toLowerCase();
  },

  /**
   * Throws the stable incompatible-schema error.
   *
   * @returns This operation never returns.
   */
  incompatible(): never {
    throw new PostgresStorageSchemaError("PostgreSQL table schema is incompatible.");
  },
});

/**
 * Calculates the same physical-table advisory lock across preparation paths.
 */
export const PostgresLocks: Readonly<{
  key(database: string, schema: string, table: string): bigint;
}> = Object.freeze({
  /**
   * Calculates the advisory lock key for one physical table.
   *
   * @param database Stable database connection identity.
   * @param schema PostgreSQL schema name.
   * @param table PostgreSQL table name.
   * @returns Signed 64-bit advisory-lock key.
   */
  key(database: string, schema: string, table: string): bigint {
    return createHash("sha256")
      .update("spine-postgres-table\u0000")
      .update(database)
      .update("\u0000")
      .update(schema)
      .update("\u0000")
      .update(table)
      .digest()
      .readBigInt64BE();
  },
});
