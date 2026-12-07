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
  ScalarType,
  toBinary,
  isMessage,
  type Message,
} from "@bufbuild/protobuf";
import { timestampFromDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import { InboxMessageSchema, InboxMessageStatus } from "@spine-event-engine/proto/delivery";
import type { google } from "@google-cloud/datastore/build/protos/protos.js";
import type { DatastoreInboxMutations } from "./inbox-mutations.js";
import { and, Datastore, or, PropertyFilter } from "@google-cloud/datastore";
import { defaultStringifierRegistry, StringifierRegistry } from "@spine-event-engine/core";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import {
  ColumnMappings,
  defaultQueryCandidateLimit,
  RecordStorage,
  StorageQueryEvaluator,
  StorageQueryPolicy,
  type NormalizedQueryPlan,
  type NormalizedQueryPredicate,
  type QueryReadSignal,
  type RecordEntry,
  type InboxRecordEntry,
  type RecordQuery,
  type RecordSpec,
  type RecordIndex,
  type StorageContext,
  type StorageGroup,
  type StorageQueryCapabilities,
} from "@spine-event-engine/storage";
import { TenantBoundary } from "@spine-event-engine/storage/provider";
import { StorageQueryValues } from "@spine-event-engine/storage/provider";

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
   * Defines the stable provider-side ordering of the page.
   */
  readonly order?: readonly { readonly property: string; readonly direction: "asc" | "desc" }[];

  /**
   * Continues after the last row returned by the preceding provider page.
   */
  readonly cursor?: DatastorePageCursor;

  /**
   * Limits the number of rows decoded for this page.
   *
   * @param indexes Declared lookup index requirements.
   */
  readonly limit: number;
}

/**
 * Returns one bounded Datastore page and its explicit keyset continuation.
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
 * Identifies the last provider row in a stable ordered page.
 */
export interface DatastorePageCursor {
  // prettier-ignore

  /**
   * Values for the requested provider ordering.
   */
  readonly values: readonly unknown[];

  /**
   * Physical key used as the deterministic final tie-breaker.
   */
  readonly key: unknown;
}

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
   * @param maxClientSideScan Optional local materialization budget.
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
    private readonly maxClientSideScan: number | undefined,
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
   * Decodes a query result once and reads its declared columns from that record.
   *
   * @param entity Datastore entity returned by the query.
   * @param client Client that supplies the key for this entity.
   * @returns The record, its identifier, and its column values.
   */
  queryEntry(entity: Record<string | symbol, unknown>, client: Datastore): QueriedEntry<I, R> {
    const record = this.decode(entity);
    return {
      id: this.id(entity, client),
      record,
      columns: new Map(
        this.recordSpec.columns.map((column) => [column.name, column.valueIn(record)]),
      ),
    };
  }

  /**
   * Decodes the message and storage revision returned in a single inbox page result.
   *
   * @param item Native entity and storage metadata.
   * @returns A detached entry with the revision of a pending inbox message.
   */
  inboxEntry(item: google.datastore.v1.IEntityResult): InboxRecordEntry<I, R> {
    const properties = item.entity?.properties;
    const key = item.entity?.key?.path?.at(-1)?.name;
    const bytes = properties?.bytes?.blobValue;
    if (!key || bytes == null) throw new Error("Datastore inbox message is incomplete.");
    const status: InboxMessageStatus = Number(properties?.status?.integerValue);
    const until = properties?.when_keep_until?.timestampValue;
    const record = this.decode({
      bytes: typeof bytes === "string" ? Buffer.from(bytes, "base64") : bytes,
      status,
      when_keep_until: until
        ? new Date(Number(until.seconds) * 1000 + Math.floor((until.nanos ?? 0) / 1_000_000))
        : undefined,
    });
    return {
      id: this.#idColumn.read(key),
      record,
      ...(status === InboxMessageStatus.TO_DELIVER && item.version != null
        ? { mutationToken: String(item.version) }
        : {}),
    };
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
   * Returns a row limit with one sentinel when a local scan budget is configured.
   *
   * @returns The overflow-detection limit, or infinity without a scan budget.
   */
  queryLimit(): number {
    return this.maxClientSideScan === undefined
      ? Number.POSITIVE_INFINITY
      : this.maxClientSideScan + 1;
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
   * Captures ordered values and the physical key from the final page entity.
   *
   * @param entity Last raw Datastore entity in a page.
   * @param order Provider ordering used for the page.
   * @param keySymbol Client symbol for the physical entity key.
   * @returns Stable keyset continuation for the next page.
   */
  pageCursor(
    entity: Record<string | symbol, unknown>,
    order: readonly { readonly property: string; readonly direction: "asc" | "desc" }[],
    keySymbol: unknown,
  ): DatastorePageCursor {
    const key = datastoreKey(entity, keySymbol);
    const record = this.decode(entity);
    const values = order.map((item) => {
      if (item.property === "__key__") return key;
      const column = this.recordSpec.columns.find((candidate) => candidate.name === item.property);
      return column === undefined
        ? undefined
        : ColumnMappings.value(this.#columnMapping, column.type, column.valueIn(record));
    });
    if (key === undefined || values.some((value) => value === undefined))
      throw new Error("Datastore provider page continuation is malformed.");
    return { values, key };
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

function keysetFilter(
  order: readonly { readonly property: string; readonly direction: "asc" | "desc" }[],
  cursor: DatastorePageCursor,
  keyDirection: "asc" | "desc" = order.at(-1)?.direction ?? "asc",
) {
  if (cursor.values.length !== order.length || cursor.key === undefined)
    throw new Error("Datastore provider page continuation is malformed.");
  const fields = [...order, { property: "__key__", direction: keyDirection }];
  const values = [...cursor.values, cursor.key];
  const alternatives = fields.map((field, index) => {
    const equal = fields
      .slice(0, index)
      .map((prior, priorIndex) => new PropertyFilter(prior.property, "=", values[priorIndex]));
    const operator = field.direction === "asc" ? ">" : "<";
    const current = new PropertyFilter(field.property, operator, values[index]);
    return equal.length === 0 ? current : and([...equal, current]);
  });
  return or(alternatives);
}

function sameCursor(left: DatastorePageCursor, right: DatastorePageCursor | undefined): boolean {
  return (
    right !== undefined && JSON.stringify(left, cursorJson) === JSON.stringify(right, cursorJson)
  );
}

function cursorJson(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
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
   * @param maxClientSideScan Optional maximum candidate records to materialize locally.
   * @param group The optional generated storage group.
   * @param kind The optional physical Datastore kind override.
   * @param namespaceConverter Converts complete tenants to native namespaces.
   * @param stringifiers Converts message-valued IDs and declared columns.
   * @param namespace Preselected native tenant namespace.
   * @param inboxMutations Native inbox channel shared by the factory.
   */
  constructor(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    readonly client: Datastore,
    maxClientSideScan: number | undefined,
    group?: StorageGroup,
    kind?: string,
    namespaceConverter: NamespaceConverter = new DefaultNamespaceConverter(),
    stringifiers: StringifierRegistry = defaultStringifierRegistry,
    namespace?: string,
    private readonly inboxMutations?: DatastoreInboxMutations | undefined,
  ) {
    super(context, recordSpec);
    this.#codec = new FlatEntityCodec(
      context,
      recordSpec,
      client,
      maxClientSideScan,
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
    const materialized = this.recordSpec.materialize(record);
    const data = this.#codec.encode(materialized.record, materialized.columns);
    return {
      key: this.#codec.key(this.client, materialized.id),
      data,
      excludeFromIndexes: this.#codec.unindexedProperties(data),
    };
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
    const expectedData = this.transactionEntity(expected).data[payloadProperty];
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
    if (!Number.isSafeInteger(request.limit) || request.limit <= 0 || request.limit > 128)
      throw new Error(
        "Datastore provider page limit must be a positive integer no greater than 128.",
      );
    const query = this.providerQuery(request);
    const order = request.order ?? [];
    const response = await this.provider(() => this.client.runQuery(query, wrappedReadOptions));
    const entities = DatastoreResults.entities(response);
    const info = DatastoreResults.queryInfo(response);
    const entries = entities.map((entity) => ({
      id: this.#codec.id(entity, this.client),
      record: this.#codec.decode(entity),
    }));
    const cursor = entities.at(-1);
    if (info.more && cursor === undefined)
      throw new Error("Datastore provider page continuation is malformed.");
    const next =
      cursor === undefined ? undefined : this.#codec.pageCursor(cursor, order, this.client.KEY);
    if (info.more && request.cursor !== undefined && sameCursor(request.cursor, next))
      throw new Error("Datastore provider page continuation did not advance.");
    return {
      entries,
      cursor: info.more ? next : undefined,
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
    if (!order.some((item) => item.property === "__key__"))
      query.order("__key__", {
        descending: order.at(-1)?.direction === "desc",
      });
    if (request.cursor !== undefined) {
      const continuation = keysetFilter(order, request.cursor);
      query.filter(continuation);
    }
    query.limit(request.limit);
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
    if (request.filters?.some((filter) => Array.isArray(filter.value) && !filter.value.length))
      return [];
    const query = this.#codec.createQuery(this.client);
    DatastoreQueryPushdown.translate(
      query,
      request,
      (id) => this.transactionKey(id),
      (name) => this.#codec.columnProperty(name),
      (name, value) => this.#codec.columnValue(name, value),
      true,
    );
    if (request.limit === undefined) throw new TypeError("An inbox page needs a page size.");
    query.limit(request.limit);
    if (request.offset !== undefined) query.offset(request.offset);
    const messages = await this.provider(() => inbox.page(query));
    return messages.map((item) => this.#codec.inboxEntry(item));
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
   * Returns records matching a query.
   *
   * @param _query The record query.
   * @returns The matching storage entries.
   */
  protected async queryRecordEntries(
    _query: RecordQuery<I>,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const exactPage = DatastoreRecordQuery.isKeysetPage(_query, this.recordSpec.indexes);
    const providerLimit = this.queryPageLimit(_query);
    if (!Number.isFinite(providerLimit)) return this.exhaustiveLegacyEntries(_query);
    const query = this.#codec.createQuery(this.client);
    DatastoreQueryPushdown.translate(
      query,
      _query,
      (id) => this.#codec.key(this.client, id),
      (column) => this.#codec.columnProperty(column),
      (column, value) => this.#codec.columnValue(column, value),
      exactPage,
    );
    query.limit(providerLimit);
    const entities = DatastoreResults.entities(
      await this.provider(() => this.client.runQuery(query, wrappedReadOptions)),
    );
    if (
      !exactPage &&
      providerLimit === this.#codec.queryLimit() &&
      entities.length >= providerLimit
    ) {
      throw new DatastoreQueryLimitError(providerLimit - 1);
    }
    if (exactPage)
      return entities.map((entity) => ({
        id: this.#codec.id(entity, this.client),
        record: this.#codec.decode(entity),
      }));
    const entries = entities.map((entity) => this.#codec.queryEntry(entity, this.client));
    return LocalQueryResults.apply(entries, _query);
  }

  /**
   * Reads provider cursor pages until local filters and ordering have every candidate.
   *
   * @param request The legacy query to evaluate.
   * @returns Exact filtered and ordered entries.
   */
  private async exhaustiveLegacyEntries(
    request: RecordQuery<I>,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const entries: QueriedEntry<I, R>[] = [];
    let cursor: Buffer | string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const query = this.#codec.createQuery(this.client);
      DatastoreQueryPushdown.translate(
        query,
        request,
        (id) => this.#codec.key(this.client, id),
        (column) => this.#codec.columnProperty(column),
        (column, value) => this.#codec.columnValue(column, value),
        false,
      );
      query.limit(128);
      if (cursor !== undefined) query.start(cursor);
      const response = await this.provider(() => this.client.runQuery(query, wrappedReadOptions));
      for (const entity of DatastoreResults.entities(response))
        entries.push(this.#codec.queryEntry(entity, this.client));
      const info = DatastoreResults.queryInfo(response);
      if (!info.more) return LocalQueryResults.apply(entries, request);
      const next = info.cursor;
      const key = typeof next === "string" ? next : next.toString("base64");
      if (seen.has(key)) throw new Error("Datastore query continuation did not advance.");
      seen.add(key);
      cursor = next;
    }
  }

  /**
   * Returns the safe native row limit for one record query.
   *
   * @param query Requested record query.
   * @returns Exact page size, configured candidate limit, or infinity for cursor paging.
   */
  private queryPageLimit(query: RecordQuery<I>): number {
    return DatastoreRecordQuery.limit(query, this.#codec.queryLimit(), this.recordSpec.indexes);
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
   * Returns candidate records for a normalized query plan.
   *
   * @param plan The normalized query plan.
   * @param signal Optional cancellation for paged reads.
   * @param eligible Optional page-local eligibility check.
   * @returns The candidate storage entries.
   */
  protected override async queryPlanRecordEntries(
    plan: NormalizedQueryPlan<I>,
    signal?: QueryReadSignal,
    eligible?: (entry: RecordEntry<I, R>) => boolean,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const legal = DatastoreQueryPushdown.legal(plan);
    const largeIds =
      plan.exhaustive && plan.predicate !== undefined
        ? DatastoreQueryPushdown.largeIdSet(plan.predicate, plan.order)
        : undefined;
    if (plan.predicate !== undefined && legal === undefined && largeIds === undefined)
      throw new TypeError(
        "Datastore normalized query has an illegal predicate or inequality ordering.",
      );
    for (const order of plan.order ?? []) this.#codec.columnProperty(order.column);
    if (plan.exhaustive) {
      if (largeIds !== undefined) return this.largeIdPlanEntries(largeIds, signal);
      return this.exhaustivePlanEntries(plan, true, signal);
    }
    if (plan.candidateLimit === null)
      return this.exhaustivePlanEntries(plan, true, signal, eligible);
    return this.boundedPlanEntries(plan);
  }

  /**
   * Reads a current-Entity prefix after page-local lifecycle eligibility.
   *
   * @param plan Validated no-budget native query plan.
   * @param eligible Determines whether a decoded current record is live.
   * @param signal Optional cancellation between provider pages.
   * @returns Immutable entries selected by the shared evaluator.
   */
  async queryEligiblePlanEntries(
    plan: NormalizedQueryPlan<I>,
    eligible: (entry: RecordEntry<I, R>) => boolean,
    signal?: QueryReadSignal,
  ): Promise<readonly RecordEntry<I, R>[]> {
    if (!this.isOpen()) throw new Error("RecordStorage is closed.");
    signal?.throwIfAborted();
    StorageQueryPolicy.validate(plan, this.queryCapabilities());
    if (plan.exhaustive || plan.candidateLimit !== null)
      throw new TypeError("Eligible plan reads require a native no-budget query.");
    const candidates = await this.queryPlanRecordEntries(plan, signal, eligible);
    signal?.throwIfAborted();
    const materialized = candidates.map(({ id, record }) => {
      const stored = this.recordSpec.materialize(record);
      return { id, record: stored.record, columns: stored.columns };
    });
    return StorageQueryEvaluator.evaluate(materialized, plan).map(({ id, record }) =>
      Object.freeze({
        id: this.recordSpec.cloneId(id),
        record: this.recordSpec.cloneRecord(record),
      }),
    );
  }

  /**
   * Reads a mandatory large ID set through provider-legal key batches.
   *
   * @param ids Explicit IDs that every matching record must have.
   * @param signal Optional cancellation between ID batches.
   * @returns Unique candidates for global predicate and ordering evaluation.
   */
  private async largeIdPlanEntries(
    ids: readonly I[],
    signal?: QueryReadSignal,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const unique = new Map<string, I>();
    for (const id of ids) unique.set(this.#codec.idName(id), id);
    const selected = [...unique.values()];
    const entries: RecordEntry<I, R>[] = [];
    for (let start = 0; start < selected.length; start += 30) {
      signal?.throwIfAborted();
      const batch = selected.slice(start, start + 30);
      entries.push(
        ...(await this.exhaustivePlanEntries(
          { exhaustive: true, predicate: { kind: "ids", ids: batch } },
          true,
          signal,
        )),
      );
    }
    return entries;
  }

  /**
   * Reads every provider page before storage applies the global query semantics.
   *
   * @param plan Validated normalized query plan.
   * @param pushdown Whether the provider can apply the predicate and ordering.
   * @param signal Optional cancellation between provider pages.
   * @param eligible Optional page-local eligibility check.
   * @returns Every candidate entry in provider page order.
   */
  private async exhaustivePlanEntries(
    plan: NormalizedQueryPlan<I>,
    pushdown: boolean,
    signal?: QueryReadSignal,
    eligible?: (entry: RecordEntry<I, R>) => boolean,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const entries: RecordEntry<I, R>[] = [];
    let scanned = 0;
    let cursor: Buffer | string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const remaining = this.nativePrefixLookahead(plan, entries.length);
      const scanBudget = plan.exhaustive ? Infinity : this.#codec.queryLimit() - scanned;
      const page = await this.readPlanPage(
        plan,
        pushdown,
        cursor,
        Math.min(128, remaining, scanBudget),
        signal,
      );
      scanned += page.entries.length;
      entries.push(...(eligible === undefined ? page.entries : page.entries.filter(eligible)));
      if (!plan.exhaustive && scanned >= this.#codec.queryLimit())
        throw new DatastoreQueryLimitError(this.#codec.queryLimit() - 1);
      if (this.nativePrefixComplete(plan, entries)) return entries;
      if (!page.info.more) return entries;
      const next = page.info.cursor;
      const key = typeof next === "string" ? next : next.toString("base64");
      if (seen.has(key)) throw new Error("Datastore query continuation did not advance.");
      seen.add(key);
      cursor = next;
    }
  }

  /**
   * Returns a native page size with one lookahead row for a finite prefix.
   * @param plan Normalized plan for the provider read.
   * @param count Candidate rows already read.
   * @returns Maximum useful rows before checking the boundary again.
   */
  private nativePrefixLookahead(plan: NormalizedQueryPlan<I>, count: number): number {
    if (plan.exhaustive || plan.limit === undefined) return Infinity;
    return count <= plan.limit ? Math.max(1, plan.limit + 1 - count) : Infinity;
  }

  /**
   * Stops only after provider ordering has advanced beyond the first ordered term.
   * A complete boundary tie lets the shared evaluator apply its logical ID order.
   * @param plan Normalized plan for the provider read.
   * @param entries Candidate rows already read.
   * @returns Whether later provider pages cannot change the requested prefix.
   */
  private nativePrefixComplete(
    plan: NormalizedQueryPlan<I>,
    entries: readonly RecordEntry<I, R>[],
  ): boolean {
    if (plan.exhaustive || plan.predicate !== undefined || plan.limit === undefined) return false;
    if (entries.length <= plan.limit) return false;
    const first = plan.order?.[0];
    if (first === undefined) return false;
    const column = this.recordSpec.columns.find((item) => item.name === first.column);
    if (column?.type.kind !== "scalar") return false;
    const boundaryEntry = entries[plan.limit - 1];
    const lookaheadEntry = entries.at(-1);
    if (boundaryEntry === undefined || lookaheadEntry === undefined) return false;
    const boundary = this.recordSpec.materialize(boundaryEntry.record).columns.get(first.column);
    const lookahead = this.recordSpec.materialize(lookaheadEntry.record).columns.get(first.column);
    if (column.type.scalar === ScalarType.STRING) {
      // Datastore UTF-8 and JavaScript code-unit order agree through ASCII.
      return (
        typeof boundary === "string" &&
        typeof lookahead === "string" &&
        /^[ -~]*$/.test(boundary) &&
        /^[ -~]*$/.test(lookahead) &&
        first.direction === "asc" &&
        boundary < lookahead
      );
    }
    return (
      column.type.scalar === ScalarType.INT32 &&
      typeof boundary === "number" &&
      typeof lookahead === "number" &&
      Number.isFinite(boundary) &&
      Number.isFinite(lookahead) &&
      (first.direction === "asc" ? boundary < lookahead : boundary > lookahead)
    );
  }

  /**
   * Reads one bounded native page and checks cancellation around provider work.
   *
   * @param plan Normalized query plan.
   * @param pushdown Whether provider predicates and order apply.
   * @param cursor Continuation from the prior page.
   * @param limit Maximum rows for this page.
   * @param signal Optional cancellation of the read.
   * @returns Decoded page entries and continuation information.
   */
  private async readPlanPage(
    plan: NormalizedQueryPlan<I>,
    pushdown: boolean,
    cursor: Buffer | string | undefined,
    limit: number,
    signal?: QueryReadSignal,
  ): Promise<{
    readonly entries: RecordEntry<I, R>[];
    readonly info: ReturnType<typeof DatastoreResults.queryInfo>;
  }> {
    signal?.throwIfAborted();
    const query = this.planQuery(plan, pushdown);
    query.limit(limit);
    if (cursor !== undefined) query.start(cursor);
    const response = await this.provider(() => this.client.runQuery(query, wrappedReadOptions));
    signal?.throwIfAborted();
    return {
      entries: DatastoreResults.entities(response).map((entity) => ({
        id: this.#codec.id(entity, this.client),
        record: this.#codec.decode(entity),
      })),
      info: DatastoreResults.queryInfo(response),
    };
  }

  /**
   * Reads candidates for a plan with a finite provider budget.
   *
   * @param plan Validated normalized query plan.
   * @returns Candidate entries within the provider's configured bound.
   */
  private async boundedPlanEntries(
    plan: NormalizedQueryPlan<I>,
  ): Promise<readonly RecordEntry<I, R>[]> {
    const query = this.planQuery(plan, true);
    const providerLimit = Math.min(
      this.#codec.queryLimit(),
      plan.limit ?? Number.POSITIVE_INFINITY,
      (plan.candidateLimit ?? defaultQueryCandidateLimit) + 1,
    );
    query.limit(providerLimit);
    const entities = DatastoreResults.entities(
      await this.provider(() => this.client.runQuery(query, wrappedReadOptions)),
    );
    if (entities.length >= providerLimit && providerLimit === this.#codec.queryLimit()) {
      throw new DatastoreQueryLimitError(providerLimit - 1);
    }
    return entities.map((entity) => ({
      id: this.#codec.id(entity, this.client),
      record: this.#codec.decode(entity),
    }));
  }

  /**
   * Builds one Datastore query with safe predicate and order pushdown.
   *
   * @param plan Normalized query plan to translate.
   * @param pushdown Whether the plan is legal for provider filtering.
   * @returns Query without a page bound or cursor.
   */
  private planQuery(
    plan: NormalizedQueryPlan<I>,
    pushdown: boolean,
  ): ReturnType<Datastore["createQuery"]> {
    const query = this.#codec.createQuery(this.client);
    if (pushdown) {
      const { predicate: original, ...rest } = plan;
      const predicate =
        plan.exhaustive || plan.candidateLimit === null
          ? this.safePlanPredicate(original)
          : original;
      DatastoreQueryPushdown.plan(
        query,
        predicate === undefined ? rest : { ...rest, predicate },
        (id) => this.#codec.key(this.client, id),
        (column) => this.#codec.columnProperty(column),
        (column, value) => this.#codec.columnValue(column, value),
      );
    }
    if (
      (plan.exhaustive || plan.candidateLimit === null) &&
      (!pushdown || (plan.order?.length ?? 0) === 0)
    )
      query.order("__key__");
    return query;
  }

  /**
   * Returns provider filters that cannot remove a shared-evaluator match.
   *
   * @param predicate Validated predicate to narrow.
   * @returns A safe provider predicate, or undefined for a full local comparison.
   */
  private safePlanPredicate(
    predicate: NormalizedQueryPredicate<I> | undefined,
  ): NormalizedQueryPredicate<I> | undefined {
    if (predicate === undefined) return undefined;
    const leaves = predicate.kind === "all" ? predicate.predicates : [predicate];
    const retained = leaves.filter((leaf) => {
      if (leaf.kind !== "comparison") return true;
      const type = this.recordSpec.columns.find((item) => item.name === leaf.column)?.type;
      return (
        type?.kind !== "scalar" || type.scalar !== ScalarType.STRING || leaf.operator === "equal"
      );
    });
    if (retained.length === 0) return undefined;
    return retained.length === leaves.length ? predicate : { kind: "all", predicates: retained };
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
      else {
        const data = this.#codec.encode(next.record, next.columns);
        transaction.save({ key, data, excludeFromIndexes: this.#codec.unindexedProperties(data) });
      }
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
      const rows = records.slice(offset, offset + maxMutationsPerBatch).map((record) => {
        const data = this.#codec.encode(record.record, record.columns);
        return {
          key: this.#codec.key(this.client, record.id),
          data,
          excludeFromIndexes: this.#codec.unindexedProperties(data),
        };
      });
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
    const data = this.#codec.encode(record.record, record.columns);
    const key = this.#codec.key(this.client, record.id);
    await this.provider(() =>
      this.client.save({
        key,
        data,
        excludeFromIndexes: this.#codec.unindexedProperties(data),
      }),
    );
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
   * Compares canonical local values for equality.
   *
   * @param left First decoded query value.
   * @param right Second decoded query value.
   * @returns True when the query evaluator considers the values equal.
   */
  equal(left: unknown, right: unknown): boolean {
      return StorageQueryValues.equal(left, right);
    }

  /**
   * Compares canonical local values for ordering.
   *
   * @param left First decoded query value.
   * @param right Second decoded query value.
   * @returns Signed query sort comparison.
   */
  compare(left: unknown, right: unknown): number {
    return StorageQueryValues.compare(left, right);
  }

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
 * Raised when a query would exceed the adapter's configured finite client-side scan budget.
 */
export class DatastoreQueryLimitError extends Error {
  // prettier-ignore

  /**
   * Creates the scan-budget error.
   *
   * @param maxClientSideScan Configured maximum number of locally scanned candidates.
   */
  constructor(readonly maxClientSideScan: number) {
    super(`Datastore query exceeded the client-side scan limit of ${String(maxClientSideScan)}.`);
    this.name = "DatastoreQueryLimitError";
  }
}

/**
 * Pairs a decoded record with its materialized query columns.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Generated record message type.
 */
interface QueriedEntry<I, R extends Message> extends RecordEntry<I, R> {
  readonly columns: ReadonlyMap<string, unknown>;
}

/**
 * Translates safe normalized record queries to Datastore query operations.
 */

class DatastoreQueryPushdownHelper {
  // prettier-ignore

  /**
   * Translates the legacy record-query surface.
   *
   * @typeParam I Record identifier type used by the query.
   * @param query Mutable Datastore query receiving filters and ordering.
   * @param recordQuery Legacy record query to translate.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a column value for the provider.
   * @param exactPage Whether the requested keyset page is fully pushed down.
   */
  translate<I>(
      query: ReturnType<Datastore["createQuery"]>,
      recordQuery: RecordQuery<I>,
      keyFor: (id: I) => ReturnType<Datastore["key"]>,
      columnProperty: (column: string) => string,
      columnValue: (column: string, value: unknown) => unknown,
      exactPage: boolean,
    ): void {
      this.translateFilters(query, recordQuery, keyFor, columnProperty, columnValue);
      for (const order of recordQuery.sort ?? []) {
        query.order(order.field === "id" ? "__key__" : columnProperty(order.field), {
          descending: order.direction === "desc",
        });
      }
      if (!(recordQuery.sort ?? []).some((order) => order.field === "id")) query.order("__key__");
      if (recordQuery.after !== undefined && exactPage) {
        const fields = (recordQuery.sort ?? []).map((item) => ({
          property: item.field === "id" ? "__key__" : columnProperty(item.field),
          direction: item.direction ?? "asc",
        }));
        const values = recordQuery.after.values.map((item) =>
          item.field === "id" ? keyFor(item.value as I) : columnValue(item.field, item.value),
        );
        const cursor = { values, key: keyFor(recordQuery.after.id) };
        if (fields.length === 1 && fields[0]?.property === "__key__") {
          query.filter(new PropertyFilter("__key__", ">", cursor.key));
        } else {
          query.filter(keysetFilter(fields, cursor, "asc"));
        }
      }
    }

  /**
   * Applies legacy ID and column filters to one native query.
   * @typeParam I Record identifier type.
   * @param query Mutable Datastore query.
   * @param recordQuery Legacy record query.
   * @param keyFor Converts a record ID to a Datastore key.
   * @param columnProperty Resolves a declared column to a property name.
   * @param columnValue Converts a column value for the provider.
   */
  private translateFilters<I>(
    query: ReturnType<Datastore["createQuery"]>,
    recordQuery: RecordQuery<I>,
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
    for (const filter of recordQuery.filters ?? []) {
      const values = Array.isArray(filter.value) ? filter.value : [filter.value];
      const providerValues =
        filter.column === "id"
          ? values.map((value) => keyFor(value as I))
          : values.map((value) => columnValue(filter.column, value));
      query.filter(
        new PropertyFilter(
          filter.column === "id" ? "__key__" : columnProperty(filter.column),
          values.length === 1 ? "=" : "IN",
          values.length === 1 ? providerValues[0] : providerValues,
        ),
      );
    }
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
      if ((plan.order?.length ?? 0) > 0) query.order("__key__");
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
        if (idCount > 30) return undefined;
        continue;
      }
      if (leaf.operator !== "equal") {
        inequalityColumns.add(leaf.column);
      }
    }
    if (inequalityColumns.size > 1) return undefined;
    const inequalityColumn = inequalityColumns.values().next().value;
    if (inequalityColumn !== undefined && plan.order?.[0]?.column !== inequalityColumn) {
      return undefined;
    }
    return predicate;
  }

  /**
   * Finds a mandatory ID set too wide for one Datastore IN filter.
   *
   * @typeParam I Identifier type in the predicate.
   * @param predicate Predicate checked for a mandatory large ID set.
   * @param order Ordering checked against any inequality comparison.
   * @returns A required large ID set, or undefined for other shapes.
   */
  largeIdSet<I>(
    predicate: NormalizedQueryPredicate<I>,
    order: NormalizedQueryPlan<I>["order"],
  ): readonly I[] | undefined {
    const leaves = predicate.kind === "all" ? predicate.predicates : [predicate];
    if (leaves.some((leaf) => leaf.kind !== "ids" && leaf.kind !== "comparison")) return undefined;
    const large = leaves.find((leaf) => leaf.kind === "ids" && leaf.ids.length > 30);
    if (large?.kind !== "ids") return undefined;
    const narrowed = leaves.map((leaf) =>
      leaf.kind === "ids" && leaf.ids.length > 30 ? { ...leaf, ids: leaf.ids.slice(0, 1) } : leaf,
    );
    const representative: NormalizedQueryPredicate<I> =
      predicate.kind === "all"
        ? { kind: "all", predicates: narrowed }
        : { kind: "ids", ids: large.ids.slice(0, 1) };
    const legal = this.legal({
      predicate: representative,
      ...(order === undefined ? {} : { order }),
    });
    return legal === undefined ? undefined : large.ids;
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
 * Selects safe provider bounds for direct legacy record queries.
 */
class DatastoreRecordQueryMethods {
  // prettier-ignore

  /**
   * Returns a caller limit only when it cannot change local query semantics.
   *
   * @typeParam I Record identifier type in the legacy query.
   * @param query Supplies the requested record query.
   * @param scanLimit Supplies the configured materialization limit.
   * @param indexes Declared native-compatible equality indexes.
   * @returns The finite provider row bound.
   */
  limit<I>(query: RecordQuery<I>, scanLimit: number, indexes: readonly RecordIndex[]): number {
      const requestedLimit = query.limit;
      if (requestedLimit !== undefined && this.isKeysetPage(query, indexes)) return requestedLimit;
      if (
        query.limit !== undefined &&
        query.ids === undefined &&
        query.filters === undefined &&
        query.sort === undefined &&
        query.after === undefined &&
        query.offset === undefined
      )
        return query.limit;
      return scanLimit;
    }

  /**
   * Returns whether a legacy query is exactly an ascending identifier keyset page.
   *
   * @typeParam I Record identifier type in the legacy query.
   * @param query The record query to classify.
   * @param indexes Declared native-compatible equality indexes.
   * @returns `true` when Datastore can apply its limit and continuation completely.
   */
  isKeysetPage<I>(query: RecordQuery<I>, indexes: readonly RecordIndex[]): boolean {
    const order = query.sort;
    const continuation = query.after;
    const continuationValue = continuation?.values[0];
    return (
      query.limit !== undefined &&
      query.ids === undefined &&
      (query.filters === undefined ||
        (query.filters.length === 1 &&
          query.filters[0] !== undefined &&
          query.filters[0].column !== "id" &&
          !Array.isArray(query.filters[0].value) &&
          DatastoreRecordIndexes.hasEquality(indexes, query.filters[0].column))) &&
      query.offset === undefined &&
      order?.length === 1 &&
      order[0]?.field === "id" &&
      order[0].direction !== "desc" &&
      (continuation === undefined ||
        (continuation.values.length === 1 &&
          continuationValue?.field === "id" &&
          RecordValues.equal(continuationValue.value, continuation.id)))
    );
  }
}

/**
 * Provides the bounded legacy record-query checks used by this adapter.
 */
const DatastoreRecordQuery = Object.freeze(new DatastoreRecordQueryMethods());

/**
 * Applies record-query filtering, ordering, continuation, and paging locally.
 */

class LocalQueryResultsHelper {
  // prettier-ignore

  /**
   * Applies one legacy record query to materialized candidate entries.
   *
   * @typeParam I Record identifier type in the candidates.
   * @typeParam R Generated record message type in the candidates.
   * @param entries Materialized candidates with declared column values.
   * @param query Legacy filter, ordering, continuation, and paging request.
   * @returns Selected record entries after local query evaluation.
   */
  apply<I, R extends Message>(
      entries: readonly QueriedEntry<I, R>[],
      query: RecordQuery<I>,
    ): readonly RecordEntry<I, R>[] {
      const matching = entries.filter((entry) => this.matches(entry, query));
      const orders = query.sort ?? [];
      const sorted = [...matching].sort((left, right) => this.order(left, right, orders));
      const continuation = query.after;
      const continued =
        continuation === undefined
          ? sorted
          : sorted.filter((entry) => this.continuation(entry, orders, continuation) > 0);
      const start = query.offset ?? 0;
      const end = query.limit === undefined ? undefined : start + query.limit;

      return continued.slice(start, end).map(({ id, record }) => ({ id, record }));
    }

  /**
   * Tests whether a candidate satisfies the ID and equality filters.
   *
   * @typeParam I Record identifier type in the candidate.
   * @typeParam R Generated record message type in the candidate.
   * @param entry Candidate record with materialized columns.
   * @param query Legacy ID and column filters.
   * @returns True when the candidate satisfies every requested filter.
   */
  matches<I, R extends Message>(entry: QueriedEntry<I, R>, query: RecordQuery<I>): boolean {
    return (
      (query.ids === undefined ||
        query.ids.length === 0 ||
        query.ids.some((id) => RecordValues.equal(id, entry.id))) &&
      (query.filters ?? []).every((filter) => {
        const actual = filter.column === "id" ? entry.id : entry.columns.get(filter.column);
        const expected = Array.isArray(filter.value) ? filter.value : [filter.value];
        return expected.some((value) => RecordValues.equal(value, actual));
      })
    );
  }

  /**
   * Compares candidates by requested sort fields and canonical ID tie-breaker.
   *
   * @typeParam I Record identifier type in the candidates.
   * @typeParam R Generated record message type in the candidates.
   * @param left First candidate entry.
   * @param right Second candidate entry.
   * @param orders Requested field order in priority order.
   * @returns Signed sort comparison with ID as final tie-breaker.
   */
  order<I, R extends Message>(
    left: QueriedEntry<I, R>,
    right: QueriedEntry<I, R>,
    orders: readonly NonNullable<RecordQuery<I>["sort"]>[number][],
  ): number {
    for (const order of orders) {
      const comparison = RecordValues.compare(
        this.value(left, order.field),
        this.value(right, order.field),
      );
      if (comparison !== 0) return order.direction === "desc" ? comparison * -1 : comparison;
    }
    return RecordValues.compare(left.id, right.id);
  }

  /**
   * Compares a candidate with a normalized continuation cursor.
   *
   * @typeParam I Record identifier type in the candidate and cursor.
   * @typeParam R Generated record message type in the candidate.
   * @param entry Candidate record with materialized columns.
   * @param orders Requested field order used by the cursor.
   * @param after Continuation cursor from the preceding page.
   * @returns Signed comparison after applying order directions and ID tie-breaker.
   */
  continuation<I, R extends Message>(
    entry: QueriedEntry<I, R>,
    orders: readonly NonNullable<RecordQuery<I>["sort"]>[number][],
    after: NonNullable<RecordQuery<I>["after"]>,
  ): number {
    for (let index = 0; index < orders.length; index += 1) {
      const order = orders[index];
      if (order === undefined) throw new Error("Record query continuation sort order is invalid.");
      const comparison = RecordValues.compare(
        this.value(entry, order.field),
        after.values[index]?.value,
      );
      if (comparison !== 0) return order.direction === "desc" ? comparison * -1 : comparison;
    }
    return RecordValues.compare(entry.id, after.id);
  }

  /**
   * Reads an ID or indexed column value from a candidate.
   *
   * @typeParam I Record identifier type in the candidate.
   * @typeParam R Generated record message type in the candidate.
   * @param entry Candidate record with materialized columns.
   * @param field ID or declared column name.
   * @returns Candidate ID or stored column value.
   */
  value<I, R extends Message>(entry: QueriedEntry<I, R>, field: string): unknown {
    return field === "id" ? entry.id : entry.columns.get(field);
  }
}

/**
 * Frozen local record-query reconciliation operations.
 */
const LocalQueryResults = Object.freeze(new LocalQueryResultsHelper());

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
const DatastoreTransactions = Object.freeze(new DatastoreTransactionsHelper());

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
