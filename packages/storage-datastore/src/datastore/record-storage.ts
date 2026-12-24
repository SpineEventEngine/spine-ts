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

import {
  clearField,
  equals,
  fromBinary,
  toBinary,
  isMessage,
  type Message,
} from "@bufbuild/protobuf";
import { timestampFromDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import { InboxMessageSchema, InboxMessageStatus } from "@spine-event-engine/proto/delivery";
import type { google } from "@google-cloud/datastore/build/protos/protos.js";
import type {
  ResolvedRecordPredicate,
  ResolvedRecordQuery,
} from "@spine-event-engine/storage/provider";
import { maximumNativeQueryInteger, type DatastoreInboxMutations } from "./inbox-mutations.js";
import { and, Datastore, or, PropertyFilter } from "@google-cloud/datastore";
import { defaultStringifierRegistry, StringifierRegistry } from "@spine-event-engine/core";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import {
  ColumnMappings,
  RecordStorage,
  type NormalizedQueryPlan,
  type NormalizedQueryPredicate,
  type RecordEntry,
  type InboxRecordEntry,
  RecordQuery,
  type RecordSpec,
  type StorageContext,
  type StorageGroup,
  type StorageQueryCapabilities,
} from "@spine-event-engine/storage";
import { RecordPredicateTraversal, TenantBoundary } from "@spine-event-engine/storage/provider";
import {
  DatastoreSizeError,
  datastoreEntityMaxBytes,
  NativeTransactions,
} from "./transaction-rows.js";

import { DatastoreColumnMapping } from "./column-mapping.js";
import { DatastoreRecordIndexes } from "./record-indexes.js";
import { RecordKinds } from "./record-kind.js";
import { DatastoreIdColumn } from "./id-column.js";
import {
  DefaultNamespaceConverter,
  NamespaceAssignments,
  type NamespaceConverter,
} from "./namespace.js";
const payloadProperty = "bytes";
const maxMutationsPerBatch = 500;
const maxCasAttempts = 3;
const casRetryDelayMs = 100;
const wrappedReadOptions = { wrapNumbers: true } as const;
// Datastore Lookup accepts at most 1,000 keys per RPC:
// https://docs.cloud.google.com/datastore/docs/concepts/limits
const maximumLookupKeys = 1_000;
// https://docs.cloud.google.com/datastore/docs/concepts/queries#in
const maximumInValues = 30;

/**
 * Describes one provider-side Datastore range filter.
 *
 * This is deliberately package-private adapter machinery. It is used by the
 * generated Entity-history implementation to keep large histories on the
 * provider rather than materializing them in Node.js.
 */
export interface DatastoreRangeFilter {
  // prettier-ignore

  /**
   * Names the Datastore property compared by this filter.
   */
  readonly property: string;

  /**
   * Selects the comparison applied by Datastore.
   */
  readonly operator: "=" | "<" | "<=" | ">" | ">=";

  /**
   * Provides the value on the right side of the comparison.
   */
  readonly value: unknown;
}

/**
 * Describes a bounded provider-side page over one Datastore record kind.
 */
export interface DatastorePageQuery {
  // prettier-ignore

  /**
   * Narrows the page with provider-side comparisons.
   */
  readonly filters?: readonly DatastoreRangeFilter[];

  /**
   * Specifies the columns and directions to order by in Datastore.
   */
  readonly order?: readonly { readonly property: string; readonly direction: "asc" | "desc" }[];

  /**
   * Continues after the last row returned by the preceding provider page.
   */
  readonly cursor?: DatastorePageCursor;

  /**
   * Limits the number of rows decoded for this page.
   */
  readonly limit: number;
}

/**
 * Returns one Datastore page and the native cursor for the next page.
 *
 * @typeParam I Record identifier type in the page.
 * @typeParam R Generated record message type in the page.
 */
export interface DatastorePage<I, R extends Message> {
  // prettier-ignore

  /**
   * Contains the decoded records in provider order.
   */
  readonly entries: readonly RecordEntry<I, R>[];

  /**
   * Continues the next request after this page.
   */
  readonly cursor: DatastorePageCursor | undefined;

  /**
   * Tells whether Datastore reported another page.
   */
  readonly hasMore: boolean;
}

/**
 * Opaque continuation returned by the Datastore client.
 */
export type DatastorePageCursor = Buffer | string;

/**
 * Private flat Datastore-entity codec for one record storage handle.
 *
 * @typeParam I Identifier type encoded in Datastore keys.
 * @typeParam R Generated record message type encoded as payload bytes.
 */
class FlatEntityCodec<I, R extends Message> {
  readonly #kind: string;

  readonly #namespace: string | undefined;

  readonly #idColumn: DatastoreIdColumn<I>;

  readonly #columnMapping: DatastoreColumnMapping;

  /**
   * Indicates that status and retention are mutable inbox properties.
   */
  readonly inbox: boolean;

  /**
   * Initializes the Datastore kind, tenant namespace, ID codec, and column mapping.
   *
   * @param context Storage tenant context.
   * @param recordSpec Generated record and column contract.
   * @param client Datastore client supplying the default namespace.
   * @param group Optional storage group used in the physical kind.
   * @param kind Optional explicit physical kind.
   * @param namespaceConverter Converts tenant IDs to Datastore namespaces.
   * @param stringifiers Converts message-valued IDs and columns.
   * @param namespace Preselected native tenant namespace.
   */
  constructor(
    context: StorageContext,
    private readonly recordSpec: RecordSpec<I, R>,
    client: Datastore,
    private readonly group: StorageGroup | undefined,
    kind: string | undefined,
    namespaceConverter: NamespaceConverter,
    stringifiers: StringifierRegistry,
    namespace?: string,
  ) {
    this.inbox =
      recordSpec.recordType.typeName === InboxMessageSchema.typeName &&
      recordSpec.columns.some((column) => column.name === "when_keep_until");
    DatastoreRecordIndexes.validate(recordSpec.indexes);
    this.#kind =
      kind ?? RecordKinds.of(recordSpec.sourceType.typeName, recordSpec.recordType.typeName, group);
    if (this.#kind.trim().length === 0 || Buffer.byteLength(this.#kind, "utf8") > 1_500)
      throw new Error("Datastore record kind must be non-blank and at most 1,500 bytes.");
    const boundary = TenantBoundary.of(context);
    this.#namespace =
      namespace ??
      (boundary.single
        ? client.namespace
        : namespaceConverter.toNamespace(
            boundary.tenantId as NonNullable<typeof boundary.tenantId>,
          ));
    this.#idColumn = new DatastoreIdColumn(recordSpec.idType, stringifiers);
    this.#columnMapping = new DatastoreColumnMapping(stringifiers);
  }

  /**
   * Builds a namespaced Datastore key for a record identifier.
   *
   * @param client Datastore client that creates keys.
   * @param id Typed record identifier.
   * @returns Physical key for this kind and namespace.
   */
  key(client: Datastore, id: I): ReturnType<Datastore["key"]> {
    return client.key({
      path: [this.#kind, this.idName(id)],
      ...(this.#namespace === undefined ? {} : { namespace: this.#namespace }),
    });
  }

  /**
   * Returns the canonical Datastore key name for a logical record ID.
   *
   * @param id Typed record identifier.
   * @returns Key name shared by equivalent logical IDs.
   */
  idName(id: I): string {
    return this.#idColumn.value(id);
  }

  /**
   * Encodes record bytes and declared materialized columns as entity properties.
   *
   * @param record Generated record to serialize.
   * @param columns Materialized column values by declared name.
   * @returns Datastore property map including the binary payload.
   */
  encode(record: R, columns: ReadonlyMap<string, unknown>): Record<string, unknown> {
    const data: Record<string, unknown> = {
      [payloadProperty]: Buffer.from(
        toBinary(this.recordSpec.recordType, record, {
          writeUnknownFields:
            this.recordSpec.recordType.typeName === AgentHistoryEntrySchema.typeName,
        }),
      ),
    };

    for (const [name, value] of columns) {
      data[name] = this.columnValue(name, value);
    }

    return data;
  }

  /**
   * Decodes a record ID from an entity's physical key.
   *
   * @param entity Raw Datastore entity.
   * @param client Client whose key symbol identifies the entity key.
   * @returns Typed record identifier.
   */
  id(entity: Record<string | symbol, unknown>, client: Datastore): I {
    const key = datastoreKey(entity, client.KEY);
    const name = datastoreKeyName(key);
    if (typeof name !== "string") {
      throw new Error("Datastore entity has no valid Spine record identifier.");
    }
    return this.#idColumn.read(name);
  }

  /**
   * Decodes the message and storage revision returned in a single inbox page result.
   *
   * @param item Native entity and storage metadata.
   * @param client Client used to construct the complete physical key.
   * @param maxEntitySizeBytes Configured entity size limit.
   * @returns A detached entry with the revision of a pending inbox message.
   */
  inboxEntry(
    item: google.datastore.v1.IEntityResult,
    client: Datastore,
    maxEntitySizeBytes: number | false,
  ): InboxRecordEntry<I, R> {
    const properties = item.entity?.properties;
    const key = item.entity?.key?.path?.at(-1)?.name;
    const bytes = properties?.bytes?.blobValue;
    if (!key || !properties || bytes == null)
      throw new Error("Datastore inbox message is incomplete.");
    const id = this.#idColumn.read(key);
    const status: InboxMessageStatus = Number(properties.status?.integerValue);
    const until = properties.when_keep_until?.timestampValue;
    const record = this.decode({
      bytes: typeof bytes === "string" ? Buffer.from(bytes, "base64") : bytes,
      status,
      when_keep_until: until
        ? new Date(Number(until.seconds) * 1000 + Math.floor((until.nanos ?? 0) / 1_000_000))
        : undefined,
    });
    const mutationToken = this.inboxToken(item, client, maxEntitySizeBytes, status, id, properties);
    return {
      id,
      record,
      ...(mutationToken === undefined ? {} : { mutationToken }),
    };
  }

  /**
   * Attaches the projected delivery size to a pending page revision when required.
   *
   * @param item Native page result.
   * @param client Client used to construct the complete key.
   * @param maxEntitySizeBytes Configured entity size limit.
   * @param status Stored inbox status.
   * @param id Decoded inbox record ID.
   * @param properties Complete native property map.
   * @returns Opaque revision token with optional size metadata.
   */
  private inboxToken(
    item: google.datastore.v1.IEntityResult,
    client: Datastore,
    maxEntitySizeBytes: number | false,
    status: InboxMessageStatus,
    id: I,
    properties: NonNullable<google.datastore.v1.IEntity["properties"]>,
  ): unknown {
    if (status !== InboxMessageStatus.TO_DELIVER || item.version == null) return undefined;
    const version = String(item.version);
    if (maxEntitySizeBytes === false || maxEntitySizeBytes >= datastoreEntityMaxBytes)
      return version;
    const size = NativeTransactions.inboxDeliverySize(this.key(client, id), properties);
    return { version, size };
  }

  /**
   * Marks the binary record payload as excluded from Datastore indexes.
   *
   * @param data Entity property map being saved.
   * @returns Payload property name to leave unindexed.
   */
  unindexedProperties(data: Readonly<Record<string, unknown>>): readonly string[] {
    void data;
    if (this.recordSpec.recordType.typeName === AgentHistoryEntrySchema.typeName)
      return [payloadProperty, "agent_key", "conversation_key"];
    return [payloadProperty];
  }

  /**
   * Creates a provider query for this handle's kind and namespace.
   *
   * @param client Datastore client that creates queries.
   * @returns Query scoped to this record family.
   */
  createQuery(client: Datastore): ReturnType<Datastore["createQuery"]> {
    return this.#namespace === undefined
      ? client.createQuery(this.#kind)
      : client.createQuery(this.#namespace, this.#kind);
  }

  /**
   * Validates a declared column and returns its Datastore property name.
   *
   * @param column Requested record column name.
   * @returns Datastore property name for the column.
   */
  columnProperty(column: string): string {
    if (!this.recordSpec.columns.some((candidate) => candidate.name === column)) {
      throw new Error(`Datastore record column "${column}" is not declared.`);
    }
    return column;
  }

  /**
   * Returns the tenant namespace selected for this handle.
   *
   * @returns Datastore namespace, if tenant scoping requires one.
   */
  namespace(): string | undefined {
    return this.#namespace;
  }

  /**
   * Returns the native mapping selected for this codec.
   * @returns The exact namespace and kind used by provider operations.
   */
  mapping(): { readonly namespace: string | undefined; readonly kind: string } {
    return { namespace: this.#namespace, kind: this.#kind };
  }

  /**
   * Converts a declared record column value to its provider representation.
   *
   * @param column Declared record column name.
   * @param value Runtime column value.
   * @returns Datastore-compatible column value.
   */
  columnValue(column: string, value: unknown): unknown {
    const declared = this.recordSpec.columns.find((candidate) => candidate.name === column);
    if (declared === undefined)
      throw new Error(`Datastore record column "${column}" is not declared.`);
    return ColumnMappings.value(this.#columnMapping, declared.type, value);
  }

  /**
   * Decodes a generated record from an entity's binary payload.
   *
   * @param entity Raw Datastore entity containing the payload.
   * @returns Generated record, retaining unknown fields for Agent history.
   */
  decode(entity: Record<string | symbol, unknown>): R {
    const payload = entity[payloadProperty];

    if (!(payload instanceof Uint8Array)) {
      throw new Error("Datastore entity cannot be decoded.");
    }

    try {
      const bytes = Buffer.isBuffer(payload) ? Uint8Array.from(payload) : payload;
      const record = fromBinary(this.recordSpec.recordType, bytes, {
        readUnknownFields: this.recordSpec.recordType.typeName === AgentHistoryEntrySchema.typeName,
      });
      if (this.inbox && isMessage(record, InboxMessageSchema)) {
        record.status = Number(entity.status);
        if (entity.when_keep_until instanceof Date)
          record.keepUntil = timestampFromDate(entity.when_keep_until);
        else clearField(record, InboxMessageSchema.field.keepUntil);
      }
      return record;
    } catch {
      throw new Error("Datastore entity cannot be decoded.");
    }
  }
}

function datastoreKey(entity: Record<string | symbol, unknown>, property: unknown): unknown {
  return typeof property === "symbol" ? entity[property] : undefined;
}

function datastoreKeyName(key: unknown): unknown {
  if (typeof key !== "object" || key === null) return undefined;
  const value = key as Record<string, unknown>;
  return value.name ?? (Array.isArray(value.path) ? value.path.at(-1) : undefined);
}

/**
 * Provides one Datastore-backed storage handle for a record family.
 *
 * @typeParam I Record identifier type used by this handle.
 * @typeParam R Generated record message type stored by this handle.
 */
export class DatastoreRecordStorage<I, R extends Message> extends RecordStorage<I, R> {
  // prettier-ignore

  /**
   * Declares atomic conditional mutations for compatible Datastore handles.
   */
  override readonly atomicCompareAndSet = true;

  readonly #codec: FlatEntityCodec<I, R>;

  /**
   * Creates a Datastore-backed record storage handle.
   *
   * @param context Storage tenancy and naming context.
   * @param recordSpec Schema, identifier, and column materialization contract.
   * @param client Injected Datastore client owned by the factory.
   * @param group The optional generated storage group.
   * @param kind The optional physical Datastore kind override.
   * @param namespaceConverter Converts complete tenants to native namespaces.
   * @param stringifiers Converts message-valued IDs and declared columns.
   * @param namespace Preselected native tenant namespace.
   * @param inboxMutations Native inbox channel shared by the factory.
   * @param maxEntitySizeBytes Maximum complete stored entity size, or false.
   */
  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    readonly client: Datastore,
    group?: StorageGroup,
    kind?: string,
    namespaceConverter: NamespaceConverter = new DefaultNamespaceConverter(),
    stringifiers: StringifierRegistry = defaultStringifierRegistry,
    namespace?: string,
    private readonly inboxMutations?: DatastoreInboxMutations | undefined,
    private readonly maxEntitySizeBytes: number | false = false,
  ) {
    super(context, recordSpec);
    this.#codec = new FlatEntityCodec(
      context,
      recordSpec,
      client,
      group,
      kind,
      namespaceConverter instanceof NamespaceAssignments
        ? namespaceConverter
        : new NamespaceAssignments(namespaceConverter),
      stringifiers,
      namespace,
    );
  }

  /**
   * Returns the physical mapping captured when this handle opened.
   * @returns The exact namespace and kind used for its records.
   * @internal
   */
  nativeMapping(): { readonly namespace: string | undefined; readonly kind: string } {
    return this.#codec.mapping();
  }

  /**
   * Prepares one resolved physical row for an enclosing transaction.
   *
   * @param record The record to materialize.
   * @returns The Datastore key and property map.
   * @internal
   */
  transactionEntity(record: R): {
    readonly key: ReturnType<Datastore["key"]>;
    readonly data: Record<string, unknown>;
    readonly excludeFromIndexes: readonly string[];
  } {
    return this.prepareRow(this.recordSpec.materialize(record));
  }

  /**
   * Prepares an immutable row for comparison before deciding whether to write it.
   *
   * @param record Expected immutable record.
   * @returns Encoded row without a write-size check.
   */
  comparisonEntity(record: R): ReturnType<DatastoreRecordStorage<I, R>["transactionEntity"]> {
    return this.prepareRow(this.recordSpec.materialize(record), false);
  }

  /**
   * Checks a prepared row only when it will be written.
   *
   * @param row Already encoded transaction row.
   * @returns The same row after the configured size check.
   */
  checkedTransactionEntity(
    row: ReturnType<DatastoreRecordStorage<I, R>["transactionEntity"]>,
  ): ReturnType<DatastoreRecordStorage<I, R>["transactionEntity"]> {
    NativeTransactions.validateEntity(row, this.maxEntitySizeBytes);
    return row;
  }

  /**
   * Prepares and checks a materialized row before any provider mutation.
   *
   * @param record Materialized record to encode.
   * @param check Whether this row will be written immediately.
   * @returns Complete native row.
   */
  private prepareRow(
    record: ReturnType<RecordSpec<I, R>["materialize"]>,
    check = true,
  ): {
    readonly key: ReturnType<Datastore["key"]>;
    readonly data: Record<string, unknown>;
    readonly excludeFromIndexes: readonly string[];
  } {
    const data = this.#codec.encode(record.record, record.columns);
    const row = {
      key: this.#codec.key(this.client, record.id),
      data,
      excludeFromIndexes: this.#codec.unindexedProperties(data),
    };
    if (check) this.checkedTransactionEntity(row);
    return row;
  }

  /**
   * Returns the exact tenant-scoped native key for a typed record ID.
   *
   * @param id Complete persisted record identity.
   * @returns Native key for the typed record identity.
   */
  transactionKey(id: I): ReturnType<Datastore["key"]> {
    return this.#codec.key(this.client, id);
  }

  /**
   * Decodes one entity read by a provider-owned multi-record transaction.
   *
   * @param entity The raw Datastore entity returned inside that transaction.
   * @returns The decoded record.
   * @internal
   */
  decodeTransactionEntity(entity: Record<string | symbol, unknown>): R {
    return this.#codec.decode(entity);
  }

  /**
   * Reads a raw row after a single immutable transaction was aborted.
   *
   * @param key Complete native key to inspect.
   * @returns Current encoded row or absence.
   */
  async readTransactionRow(
    key: ReturnType<Datastore["key"]>,
  ): Promise<Record<string | symbol, unknown> | undefined> {
    return DatastoreResults.first(
      await this.provider(() => this.client.get(key, wrappedReadOptions)),
    );
  }

  /**
   * Compares a native batched result with one requested Datastore identity.
   *
   * @param entity Raw entity from a batched transaction get.
   * @param key Requested complete native key.
   * @returns Whether the entity has that exact namespace, kind, and path.
   */
  matchesTransactionKey(
    entity: Record<string | symbol, unknown>,
    key: ReturnType<Datastore["key"]>,
  ): boolean {
    const actual = entity[this.client.KEY] as ReturnType<Datastore["key"]> | undefined;
    return (
      actual !== undefined &&
      (actual.namespace ?? "") === (key.namespace ?? "") &&
      JSON.stringify(actual.path) === JSON.stringify(key.path)
    );
  }

  /**
   * Checks whether one transaction-read entity is the exact expected record.
   *
   * @param entity The raw Datastore entity returned inside that transaction.
   * @param expected The expected record snapshot.
   * @returns Whether the persisted payload exactly matches the snapshot.
   * @internal
   */
  matchesTransactionEntity(entity: Record<string | symbol, unknown>, expected: R): boolean {
    if (this.#codec.inbox)
      return equals(this.recordSpec.recordType, this.#codec.decode(entity), expected);
    const expectedData = this.comparisonEntity(expected).data[payloadProperty];
    return RecordValues.payloadEqual(entity[payloadProperty], expectedData);
  }

  /**
   * Reads one bounded, fully provider-executed page.
   *
   * Entity history uses the returned cursor to read the next page.
   *
   * @param request The provider filters, ordering, continuation, and row limit.
   * @returns The decoded page and an explicit continuation when more rows remain.
   * @internal
   */
  async queryProviderPage(request: DatastorePageQuery): Promise<DatastorePage<I, R>> {
    if (!Number.isSafeInteger(request.limit) || request.limit <= 0)
      throw new Error("Datastore provider page limit must be a positive integer.");
    const query = this.providerQuery(request);
    const response = await this.provider(() => this.client.runQuery(query, wrappedReadOptions));
    const entities = DatastoreResults.entities(response);
    const info = DatastoreResults.queryInfo(response);
    const entries = entities.map((entity) => ({
      id: this.#codec.id(entity, this.client),
      record: this.#codec.decode(entity),
    }));
    const next = info.more ? info.cursor : undefined;
    if (
      next !== undefined &&
      request.cursor !== undefined &&
      (typeof next === "string"
        ? next === request.cursor
        : Buffer.isBuffer(request.cursor) && next.equals(request.cursor))
    )
      throw new Error("Datastore provider page continuation did not advance.");
    return {
      entries,
      cursor: next,
      hasMore: info.more,
    };
  }

  /**
   * Builds the ordered query for a provider history page.
   *
   * @param request The ordered filters, page size and any continuation.
   * @returns A native Datastore query ready to execute.
   */
  private providerQuery(request: DatastorePageQuery): ReturnType<Datastore["createQuery"]> {
    const query = this.#codec.createQuery(this.client);
    for (const filter of request.filters ?? []) {
      query.filter(
        new PropertyFilter(
          filter.property,
          filter.operator,
          this.#codec.columnValue(filter.property, filter.value),
        ),
      );
    }
    const order = request.order ?? [];
    for (const item of order) query.order(item.property, { descending: item.direction === "desc" });
    if (request.cursor !== undefined) query.start(request.cursor);
    query.limit(Math.min(request.limit, maximumNativeQueryInteger));
    return query;
  }

  /**
   * Deletes a bounded group of provider entries.
   *
   * @param entries The entries selected by a preceding provider page.
   * @returns Completes after the provider deletes the group.
   * @internal
   */
  async deleteProviderEntries(entries: readonly RecordEntry<I, R>[]): Promise<void> {
    if (entries.length === 0) return;
    if (entries.length > 128)
      throw new Error("Datastore provider delete group must contain no more than 128 entries.");
    await this.provider(() =>
      this.client.delete(entries.map((entry) => this.#codec.key(this.client, entry.id))),
    );
  }

  /**
   * Deletes the record at one storage slot.
   *
   * @param id The storage slot identifier.
   * @returns Whether a record was deleted.
   */
  protected async deleteRecord(id: I): Promise<boolean> {
    const key = this.#codec.key(this.client, id);
    const entity = DatastoreResults.first(
      await this.provider(() => this.client.get(key, wrappedReadOptions)),
    );

    if (entity === undefined) {
      return false;
    }

    await this.provider(() => this.client.delete(key));
    return true;
  }

  /**
   * Reads an exact shard page with the native revision for each pending message.
   *
   * @param request Framework inbox filters, chronological ordering and continuation.
   * @returns The requested inbox entries and their private update metadata.
   */
  async queryInboxEntries(request: RecordQuery<I>): Promise<readonly InboxRecordEntry<I, R>[]> {
    const inbox = this.requireInbox();
    const resolved = RecordQuery.resolve(request, this.recordSpec);
    if (RecordQuery.isEmpty(resolved)) return [];
    const query = this.#codec.createQuery(this.client);
    DatastoreQueryPushdown.translate(
      query,
      resolved,
      (id) => this.transactionKey(id),
      (name) => this.#codec.columnProperty(name),
      (name, value) => this.#codec.columnValue(name, value),
    );
    if (request.limit !== undefined) query.limit(request.limit);
    const messages = await this.provider(() => inbox.page(query));
    return messages.map((item) =>
      this.#codec.inboxEntry(item, this.client, this.maxEntitySizeBytes),
    );
  }

  /**
   * Marks the current inbox ID delivered without writing the signal payload.
   *
   * @param id Complete inbox ID.
   * @param deadline Deadline supplied by the application storage clock.
   * @param token Native revision returned by the page.
   * @returns First stored deadline or undefined if the message cannot be acknowledged.
   */
  markInboxDelivered(id: I, deadline: Timestamp, token?: unknown): Promise<Timestamp | undefined> {
    const inbox = this.requireInbox();
    const key = this.transactionKey(id);
    return this.provider(() => inbox.markDelivered(key, deadline, token));
  }

  /**
   * Removes a duplicate if its current stored status is still pending.
   *
   * @param id Complete inbox ID.
   * @param token Pending revision from the ordinary page, when available.
   * @returns True when the message was removed or was already absent.
   */
  removePendingInbox(id: I, token?: unknown): Promise<boolean> {
    const inbox = this.requireInbox();
    return this.provider(() => inbox.removePending(this.transactionKey(id), token));
  }

  /**
   * Returns the native operations for an open framework inbox handle.
   *
   * @returns The factory's native inbox adapter.
   */
  private requireInbox(): DatastoreInboxMutations {
    if (!this.isOpen() || !this.#codec.inbox || !this.inboxMutations)
      throw new Error("Datastore inbox operations require an open inbox handle.");
    return this.inboxMutations;
  }

  /**
   * Reads a maintenance batch after the last visited storage slot.
   *
   * @internal
   * @param query Batch selection.
   * @param after Last visited slot, even if deleted.
   * @returns A detached batch in storage order.
   */
  override scan(query: RecordQuery<I>, after?: I): Promise<readonly RecordEntry<I, R>[]> {
    return this.readBatch(query, after);
  }

  /**
   * Executes a record query in Datastore order.
   *
   * @param selection The record query.
   * @param traversal Optional position in an internal maintenance scan.
   * @returns Provider-selected storage entries.
   */
  protected async queryRecordEntries(
    selection: RecordQuery<I>,
    traversal?: { readonly after?: I },
  ): Promise<readonly RecordEntry<I, R>[]> {
    const request = RecordQuery.resolve(selection, this.recordSpec);
    if (RecordQuery.isEmpty(request)) return [];
    if (
      traversal === undefined &&
      request.ids !== undefined &&
      request.ids.length > maximumInValues &&
      request.predicate === undefined &&
      request.sort === undefined &&
      request.limit === undefined
    )
      return this.lookupRecordEntries(request.ids);
    return this.queryPages(request.limit, (query) => {
      if (traversal) {
        if (traversal.after !== undefined)
          query.filter(
            new PropertyFilter("__key__", ">", this.#codec.key(this.client, traversal.after)),
          );
        query.order("__key__");
      }
      DatastoreQueryPushdown.translate(
        query,
        request,
        (id) => this.#codec.key(this.client, id),
        (column) => this.#codec.columnProperty(column),
        (column, value) => this.#codec.columnValue(column, value),
      );
    });
  }

  /**
   * Reads the records for exact storage keys in native provider batches.
   *
   * @param ids Requested storage slot IDs.
   * @returns Present records, once per distinct storage slot.
   */
  private async lookupRecordEntries(ids: readonly I[]): Promise<readonly RecordEntry<I, R>[]> {
    const keys = new Map<string, ReturnType<Datastore["key"]>>();
    for (const id of ids) {
      const key = this.#codec.key(this.client, id);
      keys.set(JSON.stringify([key.namespace ?? "", key.path]), key);
    }
    const entries: RecordEntry<I, R>[] = [];
    const distinct = [...keys.values()];
    for (let start = 0; start < distinct.length; start += maximumLookupKeys) {
      const batch = distinct.slice(start, start + maximumLookupKeys);
      const response = await this.provider(() => this.client.get(batch, wrappedReadOptions));
      for (const entity of DatastoreResults.entities(response)) {
        entries.push({
          id: this.#codec.id(entity, this.client),
          record: this.#codec.decode(entity),
        });
      }
    }
    return entries;
  }

  /**
   * Returns the supported Datastore query capabilities.
   *
   * @returns The supported query capabilities.
   */
  protected override queryCapabilities(): StorageQueryCapabilities {
    return {
      comparisons: ["equal", "greaterThan", "lessThan", "greaterOrEqual", "lessOrEqual"],
      features: ["order", "limit"],
    };
  }

  /**
   * Returns the final provider selection for a normalized query plan.
   *
   * @param plan The normalized query plan.
   * @returns The selected storage entries in Datastore order.
   */
  protected override async queryPlanRecordEntries(
    plan: NormalizedQueryPlan<I>,
  ): Promise<readonly RecordEntry<I, R>[]> {
    if (plan.predicate !== undefined && DatastoreQueryPushdown.legal(plan) === undefined)
      throw new TypeError(
        "Datastore normalized query has an illegal predicate or inequality ordering.",
      );
    for (const order of plan.order ?? []) this.#codec.columnProperty(order.column);
    return this.queryPages(plan.limit, (query) => {
      DatastoreQueryPushdown.plan(
        query,
        plan,
        (id) => this.#codec.key(this.client, id),
        (column) => this.#codec.columnProperty(column),
        (column, value) => this.#codec.columnValue(column, value),
      );
    });
  }

  /**
   * Reads consecutive Datastore pages and applies the remaining limit to each request.
   *
   * @param limit Maximum result count supplied by the caller.
   * @param onConfigure Adds the native predicates and requested ordering to each query.
   * @returns Decoded records in the order received from Datastore.
   */
  private async queryPages(
    limit: number | undefined,
    onConfigure: (query: ReturnType<Datastore["createQuery"]>) => void,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const entries: RecordEntry<I, R>[] = [];
    let cursor: Buffer | string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const query = this.#codec.createQuery(this.client);
      onConfigure(query);
      if (limit !== undefined)
        query.limit(Math.min(limit - entries.length, maximumNativeQueryInteger));
      if (cursor !== undefined) query.start(cursor);
      const response = await this.provider(() => this.client.runQuery(query, wrappedReadOptions));
      for (const entity of DatastoreResults.entities(response)) {
        entries.push({
          id: this.#codec.id(entity, this.client),
          record: this.#codec.decode(entity),
        });
      }
      if (limit !== undefined && entries.length >= limit) return entries;
      const info = DatastoreResults.queryInfo(response);
      if (!info.more) return entries;
      const next = info.cursor;
      const key = typeof next === "string" ? next : next.toString("base64");
      if (seen.has(key)) throw new Error("Datastore query continuation did not advance.");
      seen.add(key);
      cursor = next;
    }
  }

  /**
   * Reads the record at one storage slot.
   *
   * @param id The storage slot identifier.
   * @returns The stored record, if present.
   */
  protected async readRecord(id: I): Promise<R | undefined> {
    const entity = DatastoreResults.first(
      await this.provider(() =>
        this.client.get(this.#codec.key(this.client, id), wrappedReadOptions),
      ),
    );

    return entity === undefined ? undefined : this.#codec.decode(entity);
  }

  /**
   * Compares and conditionally replaces the record at one storage slot.
   *
   * @param id The storage slot identifier.
   * @param expected The expected materialized record.
   * @param next The replacement materialized record, if any.
   * @returns Whether the conditional mutation was applied.
   */
  protected async compareAndSetRecord(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < maxCasAttempts; attempt += 1) {
      try {
        return await this.attemptCompareAndSet(id, expected, next);
      } catch (error) {
        if (error instanceof DatastoreSizeError) throw error;
        if (attempt + 1 < maxCasAttempts && DatastoreTransactions.retry(error)) {
          await DatastoreTransactions.wait(attempt);
          continue;
        }
        throw DatastoreTransactions.redact(error);
      }
    }

    throw new Error("Datastore compare-and-set retry limit was reached.");
  }

  /**
   * Executes one transactional compare-and-set attempt against the stored payload.
   *
   * @param id Record slot selected for mutation.
   * @param expected Required prior materialized record, or absence.
   * @param next Replacement materialized record, or deletion.
   * @returns True when the expected payload matched and commit completed.
   */
  private async attemptCompareAndSet(
    id: I,
    expected: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
    next: ReturnType<RecordSpec<I, R>["materialize"]> | undefined,
  ): Promise<boolean> {
    const key = this.#codec.key(this.client, id);
    const transaction = this.transaction();
    try {
      await transaction.run();
      const entity = DatastoreResults.first(await transaction.get(key, wrappedReadOptions));
      if (
        entity === undefined
          ? expected !== undefined
          : expected === undefined || !this.matchesTransactionEntity(entity, expected.record)
      ) {
        await transaction.rollback();
        return false;
      }
      if (next === undefined) transaction.delete(key);
      else transaction.save(this.prepareRow(next));
      await transaction.commit();
      return true;
    } catch (error) {
      await transaction.rollback().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Writes materialized records.
   *
   * @param records The materialized records to write.
   * @returns Completes when the records are written.
   */
  protected async writeAllRecords(
    records: readonly ReturnType<RecordSpec<I, R>["materialize"]>[],
  ): Promise<void> {
    for (let offset = 0; offset < records.length; offset += maxMutationsPerBatch) {
      const rows = records
        .slice(offset, offset + maxMutationsPerBatch)
        .map((record) => this.prepareRow(record));
      await this.provider(() => this.client.save(rows));
    }
  }

  /**
   * Writes one materialized record.
   *
   * @param record The materialized record to write.
   * @returns Completes when the record is written.
   */
  protected async writeRecord(record: ReturnType<RecordSpec<I, R>["materialize"]>): Promise<void> {
    const row = this.prepareRow(record);
    await this.provider(() => this.client.save(row));
  }

  /**
   * Executes a provider operation and hides provider error details from callers.
   *
   * @typeParam T Result produced by the provider operation.
   * @param operation Provider request to execute.
   * @returns Provider result after successful execution.
   */
  private async provider<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DatastoreSizeError) throw error;
      throw new Error("Datastore provider operation failed.", { cause: error });
    }
  }

  /**
   * Creates a transaction scoped to this handle's selected namespace.
   *
   * @returns The namespace-scoped Datastore transaction.
   * @internal
   */
  transaction(): ReturnType<Datastore["transaction"]> {
    const transaction = this.client.transaction();
    const namespace = this.#codec.namespace();
    if (namespace !== undefined) transaction.namespace = namespace;
    return transaction;
  }
}

/**
 * Compares decoded query values and persisted payload bytes.
 */
class RecordValueMethods {
  // prettier-ignore

  /**
   * Compares two persisted payload byte arrays.
   *
   * @param left First persisted payload candidate.
   * @param right Second persisted payload candidate.
   * @returns True only when both are byte arrays with identical bytes.
   */
  payloadEqual(left: unknown, right: unknown): boolean {
    return (
      left instanceof Uint8Array &&
      right instanceof Uint8Array &&
      left.byteLength === right.byteLength &&
      left.every((value, index) => value === right[index])
    );
  }
}

/**
 * Exposes comparisons for decoded query values and persisted payload bytes.
 */
const RecordValues = Object.freeze(new RecordValueMethods());

/**
 * Translates safe normalized record queries to Datastore query operations.
 */

class DatastoreQueryPushdownHelper {
  // prettier-ignore

  /**
   * Translates a resolved record query into native filters and ordering.
   *
   * @typeParam I Record identifier type used by the query.
   * @param query Mutable Datastore query receiving filters and ordering.
   * @param recordQuery Resolved record query to translate.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a column value for the provider.
   */
  translate<I>(
      query: ReturnType<Datastore["createQuery"]>,
      recordQuery: ResolvedRecordQuery<I>,
      keyFor: (id: I) => ReturnType<Datastore["key"]>,
      columnProperty: (column: string) => string,
      columnValue: (column: string, value: unknown) => unknown,
    ): void {
      this.translateFilters(query, recordQuery, keyFor, columnProperty, columnValue);
      for (const order of recordQuery.sort ?? []) {
        query.order(columnProperty(order.field), {
          descending: order.direction === "desc",
        });
      }
    }

  /**
   * Applies ID and column filters to one native query.
   * @typeParam I Record identifier type.
   * @param query Mutable Datastore query.
   * @param recordQuery Resolved record query.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a column value for the provider.
   */
  private translateFilters<I>(
    query: ReturnType<Datastore["createQuery"]>,
    recordQuery: ResolvedRecordQuery<I>,
    keyFor: (id: I) => ReturnType<Datastore["key"]>,
    columnProperty: (column: string) => string,
    columnValue: (column: string, value: unknown) => unknown,
  ): void {
    if (recordQuery.ids !== undefined && recordQuery.ids.length > 0) {
      const keys = recordQuery.ids.map(keyFor);
      const first = recordQuery.ids[0];
      if (first === undefined) throw new Error("Datastore record query ID is invalid.");
      const key = keyFor(first);
      query.filter(
        new PropertyFilter(
          "__key__",
          keys.length === 1 ? "=" : "IN",
          keys.length === 1 ? key : keys,
        ),
      );
    }
    if (!recordQuery.predicate) return;

    const root = recordQuery.predicate;
    for (const condition of root.kind === "all" ? root.predicates : [root])
      query.filter(this.recordFilter(condition, columnProperty, columnValue));
  }

  /**
   * Builds a native Datastore comparison or group of comparisons.
   *
   * @param condition Encoded column predicate.
   * @param columnProperty Resolves a declared column to a native property.
   * @param columnValue Converts the operand to the Datastore representation.
   * @returns Datastore filter for this predicate.
   */
  private recordFilter(
    condition: ResolvedRecordPredicate,
    columnProperty: (column: string) => string,
    columnValue: (column: string, value: unknown) => unknown,
  ): PropertyFilter<string> | ReturnType<typeof and> {
    return RecordPredicateTraversal.map<
      ResolvedRecordPredicate,
      PropertyFilter<string> | ReturnType<typeof and>
    >(condition, (node, children) => {
      if (node.kind !== "comparison") return node.kind === "all" ? and(children) : or(children);
      const { column, operator, value } = node;
      const name = columnProperty(column);
      if (operator === "in") {
        const values = (value as readonly unknown[]).map((item) => columnValue(column, item));
        return new PropertyFilter(
          name,
          values.length === 1 ? "=" : "IN",
          values.length === 1 ? values[0] : values,
        );
      }
      return new PropertyFilter(
        name,
        operator === "equal" ? "=" : operator === "lessThan" ? "<" : ">",
        columnValue(column, value),
      );
    });
  }

  /**
   * Applies the all-or-nothing legal portion of a normalized query plan.
   *
   * @typeParam I Record identifier type used by the plan.
   * @param query Mutable Datastore query receiving safe clauses.
   * @param plan Normalized plan whose predicate and ordering are inspected.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a column value for the provider.
   */
  plan<I>(
    query: ReturnType<Datastore["createQuery"]>,
    plan: NormalizedQueryPlan<I>,
    keyFor: (id: I) => ReturnType<Datastore["key"]>,
    columnProperty: (column: string) => string,
    columnValue: (column: string, value: unknown) => unknown,
  ): void {
    const legal = this.legal(plan);
    if (legal !== undefined) {
      this.predicate(query, legal, keyFor, columnProperty, columnValue);
    }
    if (legal !== undefined || plan.predicate === undefined) {
      for (const order of plan.order ?? []) {
        query.order(columnProperty(order.column), { descending: order.direction === "desc" });
      }
    }
  }

  /**
   * Returns the predicate only when every clause satisfies provider restrictions.
   *
   * @typeParam I Record identifier type in ID predicates.
   * @param plan Normalized plan checked for supported predicate shape and ordering.
   * @returns Predicate when Datastore can execute it completely.
   */
  legal<I>(plan: NormalizedQueryPlan<I>): NormalizedQueryPredicate<I> | undefined {
    const predicate = plan.predicate;
    if (predicate === undefined) return undefined;
    const leaves = predicate.kind === "all" ? predicate.predicates : [predicate];
    let idCount = 0;
    const inequalityColumns = new Set<string>();
    for (const leaf of leaves) {
      if (leaf.kind !== "ids" && leaf.kind !== "comparison") return undefined;
      if (leaf.kind === "ids") {
        idCount += leaf.ids.length;
        if (idCount > maximumInValues)
          throw new TypeError("Datastore IN supports at most 30 ID values.");
        continue;
      }
      if (leaf.operator !== "equal") {
        inequalityColumns.add(leaf.column);
      }
    }
    if (inequalityColumns.size > 1) return undefined;
    const inequalityColumn = inequalityColumns.values().next().value;
    const firstOrder = plan.order?.[0];
    if (
      inequalityColumn !== undefined &&
      firstOrder !== undefined &&
      firstOrder.column !== inequalityColumn
    )
      return undefined;
    return predicate;
  }

  /**
   * Adds one already-legal normalized predicate to the provider query.
   *
   * @typeParam I Record identifier type in ID predicates.
   * @param query Mutable Datastore query receiving provider filters.
   * @param predicate Normalized predicate approved for provider execution.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a comparison value for the provider.
   */
  predicate<I>(
    query: ReturnType<Datastore["createQuery"]>,
    predicate: NormalizedQueryPredicate<I>,
    keyFor: (id: I) => ReturnType<Datastore["key"]>,
    columnProperty: (column: string) => string,
    columnValue: (column: string, value: unknown) => unknown,
  ): void {
    if (predicate.kind === "all") {
      predicate.predicates.forEach((child) => {
        this.predicate(query, child, keyFor, columnProperty, columnValue);
      });
      return;
    }
    if (predicate.kind === "ids") {
      const keys = predicate.ids.map(keyFor);
      const firstKey = keys[0];
      if (keys.length === 1 && firstKey !== undefined) {
        query.filter(new PropertyFilter("__key__", "=", firstKey));
      } else {
        query.filter(new PropertyFilter("__key__", "IN", keys));
      }
      return;
    }
    if (predicate.kind !== "comparison") return;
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
    query.filter(
      new PropertyFilter(
        columnProperty(predicate.column),
        operator,
        columnValue(predicate.column, predicate.value),
      ),
    );
  }
}

/**
 * Frozen Datastore query pushdown operations.
 */
const DatastoreQueryPushdown = Object.freeze(new DatastoreQueryPushdownHelper());

/**
 * Protects transaction failures and coordinates bounded CAS retries.
 */

class DatastoreTransactionsHelper {
  // prettier-ignore

  /**
   * Replaces transaction errors with a stable public failure message.
   *
   * @param error Provider failure whose details must be hidden.
   * @returns New error without provider details.
   */
  redact(error: unknown): Error {
      return new Error("Datastore transaction failed.", { cause: error });
    }

  /**
   * Checks for a safe-to-retry Datastore transaction conflict.
   *
   * @param error Provider failure to classify.
   * @returns True for non-sensitive Datastore conflict code 10.
   */
  retry(error: unknown): boolean {
    return (
      error instanceof Error &&
      !/(credential|payload|secret)/i.test(error.message) &&
      Reflect.get(error, "code") === 10
    );
  }

  /**
   * Waits using exponential jitter before a bounded CAS retry.
   *
   * @param attempt Zero-based retry attempt used for backoff.
   * @returns Completes after the randomized delay.
   */
  async wait(attempt: number): Promise<void> {
    const exponentialDelay = casRetryDelayMs * 2 ** attempt;
    const jitter = Math.floor(Math.random() * exponentialDelay);
    await new Promise<void>((resolve) => setTimeout(resolve, exponentialDelay + jitter));
  }
}

/**
 * Frozen Datastore transaction retry and redaction operations.
 */
export const DatastoreTransactions: Readonly<DatastoreTransactionsHelper> = Object.freeze(
  new DatastoreTransactionsHelper(),
);

/**
 * Validates Datastore read and query response shapes.
 */

class DatastoreResultsHelper {
  // prettier-ignore

  /**
   * Reads the optional first entity from a Datastore read response.
   *
   * @param response Raw provider read response.
   * @returns First validated entity, if a row was returned.
   */
  first(response: unknown): Record<string | symbol, unknown> | undefined {
      if (!Array.isArray(response))
        throw new Error("Datastore returned an invalid entity response.");
      const entity = (response as unknown[])[0];
      return entity === undefined ? undefined : this.entity(entity);
    }

  /**
   * Reads entity rows from a Datastore query response.
   *
   * @param response Raw provider query response.
   * @returns Validated entity objects in provider order.
   */
  entities(response: unknown): readonly Record<string | symbol, unknown>[] {
    if (!Array.isArray(response) || !Array.isArray(response[0])) {
      throw new Error("Datastore returned an invalid query response.");
    }
    return (response[0] as unknown[]).map((value) => this.entity(value));
  }

  /**
   * Reads the provider continuation and the remaining-row indication.
   *
   * @param response Raw provider query response.
   * @returns Validated cursor and whether another page exists.
   */
  queryInfo(
    response: unknown,
  ):
    | { readonly cursor: Buffer | string; readonly more: true }
    | { readonly cursor: Buffer | string | undefined; readonly more: false } {
    if (!Array.isArray(response) || typeof response[1] !== "object" || response[1] === null)
      throw new Error("Datastore returned an invalid query response.");
    const info = response[1] as Record<string, unknown>;
    const cursor = info.endCursor;
    const moreResults = info.moreResults;
    if (
      moreResults !== "NO_MORE_RESULTS" &&
      moreResults !== "MORE_RESULTS_AFTER_LIMIT" &&
      moreResults !== "MORE_RESULTS_AFTER_CURSOR"
    )
      throw new Error("Datastore returned an invalid query response.");
    const more =
      moreResults === "MORE_RESULTS_AFTER_LIMIT" || moreResults === "MORE_RESULTS_AFTER_CURSOR";
    if (more) {
      if (!(cursor instanceof Buffer || typeof cursor === "string"))
        throw new Error("Datastore returned an invalid query response.");
      if (cursor.length === 0) throw new Error("Datastore query continuation is malformed.");
      return { cursor, more: true };
    }
    return {
      cursor: cursor instanceof Buffer || typeof cursor === "string" ? cursor : undefined,
      more: false,
    };
  }

  /**
   * Validates one provider entity object.
   *
   * @param value Candidate entity returned by Datastore.
   * @returns Record-like entity object.
   */
  entity(value: unknown): Record<string | symbol, unknown> {
    if (typeof value !== "object" || value === null) {
      throw new Error("Datastore returned an invalid entity response.");
    }
    return value as Record<string | symbol, unknown>;
  }
}

/**
 * Frozen Datastore provider response parsing operations.
 */
const DatastoreResults = Object.freeze(new DatastoreResultsHelper());
