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

import { Time } from "@spine-event-engine/core/time";
import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { Ordering } from "@spine-event-engine/core";
import { TenantIdSchema } from "@spine-event-engine/proto";
import type {
  InboxMessage as WireInboxMessage,
  InboxMessageId as WireInboxMessageId,
} from "@spine-event-engine/proto/delivery";
import { InboxMessageIdSchema } from "@spine-event-engine/proto/delivery";
import {
  InboxRecordStorageCapabilities,
  type InboxRecordEntry,
  type RecordQuery,
  type RecordStorage,
  type StorageContext,
  type StorageFactory,
} from "@spine-event-engine/storage";

import {
  InboxMessageError,
  type DeliveryStatus,
  type InboxMessage,
  type InboxMessageId,
  type InboxReadOptions,
} from "./inbox.js";
import { InboxRecords, inboxRecordSpec } from "./inbox-records.js";
import { InboxPage } from "./inbox-page.js";
import { InboxRetention } from "./inbox-retention.js";
import { ShardIndex } from "./shard-index.js";

const storageClocks = new WeakMap<InboxStorage, () => Date>();

/**
 * Internal clock access for concrete local inbox delivery.
 * @internal
 */
export const InboxStorageClock: Readonly<{ read(storage: InboxStorage): Date }> = Object.freeze({
  /**
   * Reads the configured storage clock.
   * @param storage Supplies the concrete local storage.
   * @returns Its current retention time.
   */
  read(storage: InboxStorage): Date {
    const clock = storageClocks.get(storage);
    return clock === undefined ? new Date(Time.currentTimeMillis()) : new Date(Values.now(clock));
  },
});

/**
 * Stores direct generated inbox records in the configured durable family.
 */
export class InboxStorage {
  readonly #context: StorageContext;

  readonly #storageFactory: StorageFactory;

  readonly #now: () => Date;

  #retained: RecordStorage<WireInboxMessageId, WireInboxMessage> | undefined;

  readonly #mutationTokens = new WeakMap<InboxMessage, unknown>();

  #active = 0;

  #closing = false;

  #drained: (() => void) | undefined;

  #closeAttempt: Promise<void> | undefined;

  /**
   * Opens direct inbox storage.
   *
   * @param options Configures the storage context, factory, and optional clock.
   */
  constructor(options: InboxStorageOptions) {
    if (options.context.multitenant)
      throw new TypeError("Inbox storage requires a single-tenant Delivery context.");
    this.#context = Values.snapshotContext(options.context);
    this.#storageFactory = options.storageFactory;
    this.#now = options.now ?? (() => new Date(Time.currentTimeMillis()));
    storageClocks.set(this, this.#now);
    Object.freeze(this);
  }

  /**
   * Reads ordered direct inbox rows from one shard.
   *
   * @param shard Identifies the shard to query.
   * @param options Filters and bounds the returned page.
   * @returns The matching durable inbox messages.
   */
  async read(shard: ShardIndex, options: InboxReadOptions = {}): Promise<readonly InboxMessage[]> {
    const requested = Values.shard(shard);
    const limit = options.limit === undefined ? undefined : Values.limit(options.limit);
    const sinceWhen = Values.sinceWhen(options.sinceWhen);
    const storage = this.#storage();
    try {
      const columns = inboxRecordSpec.columns;
      const query = inboxRecordSpec
        .queryBuilder()
        .where(columns.shardIndex)
        .isEqualTo(requested.index)
        .where(columns.shardTotal)
        .isEqualTo(requested.ofTotal)
        .orderBy(columns.whenReceivedSeconds, Ordering.ascending)
        .orderBy(columns.whenReceivedNanos, Ordering.ascending)
        .orderBy(columns.version, Ordering.ascending);
      if (options.statuses !== undefined)
        query.where(columns.status).isIn(options.statuses.map(Values.status));
      if (sinceWhen !== undefined) this.#receivedAfter(query, sinceWhen);
      if (limit !== undefined) query.limit(limit);
      const rows = await this.#queryEntries(storage, query.build());
      return Object.freeze(rows.map((row) => this.#decodeEntry(row)));
    } finally {
      this.#finish();
    }
  }

  /**
   * Selects messages received strictly after the previous page.
   *
   * @param query Selection for one shard.
   * @param sinceWhen Last receive time, with its original nanoseconds.
   */
  #receivedAfter(
    query: ReturnType<typeof inboxRecordSpec.queryBuilder>,
    sinceWhen: Timestamp,
  ): void {
    const columns = inboxRecordSpec.columns;
    query.anyOf(
      (q) => q.where(columns.whenReceivedSeconds).isGreaterThan(sinceWhen.seconds),
      (q) =>
        q
          .where(columns.whenReceivedSeconds)
          .isEqualTo(sinceWhen.seconds)
          .where(columns.whenReceivedNanos)
          .isGreaterThan(sinceWhen.nanos),
    );
  }

  /**
   * Reads the first page of one shard and prepares receive-time navigation.
   * @param shard Selects the shard.
   * @param pageSize Maximum messages per page.
   * @returns The first page, including an empty page when the shard has no rows.
   */
  async readAll(shard: ShardIndex, pageSize: number): Promise<InboxPage> {
    const limit = Values.limit(pageSize);
    const lookup = (sinceWhen?: Timestamp) =>
      this.read(shard, { limit, ...(sinceWhen === undefined ? {} : { sinceWhen }) });
    return new InboxPage(await this.read(shard, { limit }), lookup);
  }

  /**
   * Reads the last pending row by receive time.
   *
   * @param shard Selects the shard to inspect.
   * @returns The newest durable pending row, when present.
   */
  async newestPending(shard: ShardIndex): Promise<InboxMessage | undefined> {
    const requested = Values.shard(shard);
    const storage = this.#storage();
    try {
      const columns = inboxRecordSpec.columns;
      const query = inboxRecordSpec
        .queryBuilder()
        .where(columns.shardIndex)
        .isEqualTo(requested.index)
        .where(columns.shardTotal)
        .isEqualTo(requested.ofTotal)
        .where(columns.status)
        .isEqualTo(Values.status("TO_DELIVER"))
        .orderBy(columns.whenReceivedSeconds, Ordering.descending)
        .orderBy(columns.whenReceivedNanos, Ordering.descending)
        .limit(1);
      const rows = await this.#queryEntries(storage, query.build());
      const row = rows[0];
      return row === undefined ? undefined : this.#decodeEntry(row);
    } finally {
      this.#finish();
    }
  }

  /**
   * Reads one exact direct inbox row.
   *
   * @param id Identifies the message and shard.
   * @returns The durable message, or `undefined` when it is absent.
   */
  async readMessage(id: InboxMessageId): Promise<InboxMessage | undefined> {
    const wireId = Values.id(id);
    const storage = this.#storage();
    try {
      const record = await storage.read(wireId);
      return record === undefined ? undefined : InboxRecords.read(record, wireId);
    } finally {
      this.#finish();
    }
  }

  /**
   * Writes one direct inbox row, replacing a row with the same message ID.
   *
   * @param message Supplies the message to persist.
   * @returns The stored message.
   */
  async write(message: InboxMessage): Promise<InboxMessage> {
    const record = InboxRecords.write(message);
    const id = Values.wireId(record);
    const storage = this.#storage();
    try {
      await storage.write(record);
      return InboxRecords.read(record, id);
    } finally {
      this.#finish();
    }
  }

  /**
   * Marks the current inbox message at its complete ID delivered.
   *
   * @param message Supplies the ID and page result returned to the worker.
   * @returns The local work result when a pending message was changed.
   */
  async markDelivered(message: InboxMessage): Promise<InboxMessage | undefined> {
    const id = Values.id(message.id);
    const deadline = InboxRetention.deadline(Values.now(this.#now));
    const storage = this.#storage();
    try {
      if (!InboxRecordStorageCapabilities.hasMutations(storage))
        throw new InboxMessageError("Inbox storage does not support ID-based acknowledgement.");
      const first = await storage.markInboxDelivered(
        id,
        Values.timestamp(deadline.getTime()),
        this.#mutationTokens.get(message),
      );
      return first === undefined
        ? undefined
        : {
            ...message,
            status: "DELIVERED",
            keepUntil: new Date(
              Number(first.seconds) * 1_000 + Math.floor(first.nanos / 1_000_000),
            ),
          };
    } finally {
      this.#finish();
    }
  }

  /**
   * Deletes expired delivered inbox messages for one shard in one storage call.
   *
   * @param shard Selects the shard to clean.
   * @returns Whether the provider supports the required predicate mutation.
   */
  async removeExpiredDelivered(shard: ShardIndex): Promise<boolean> {
    const storage = this.#storage();
    try {
      if (
        !InboxRecordStorageCapabilities.hasMutations(storage) ||
        storage.removeExpiredInbox === undefined
      )
        return false;
      return await storage.removeExpiredInbox(shard, Values.timestamp(Values.now(this.#now)));
    } finally {
      this.#finish();
    }
  }

  /**
   * Removes one pending duplicate by ID before cancellation or deadline.
   *
   * @param message Supplies the pending duplicate ID.
   * @param options Propagates cancellation and a delivery deadline.
   * @returns Whether the pending ID was removed or is already absent.
   */
  async removeDuplicate(
    message: InboxMessage,
    options?: import("./delivery-ports.js").DeliveryOperationOptions,
  ): Promise<boolean> {
    if (message.status !== "TO_DELIVER") return false;
    return this.#removePending(message, options);
  }

  async #removePending(
    message: InboxMessage,
    options?: import("./delivery-ports.js").DeliveryOperationOptions,
  ): Promise<boolean> {
    const isActive = this.#activeOperation(options);
    if (isActive?.() !== true) return false;
    const storage = this.#storage();
    try {
      if (!isActive()) return false;
      if (!InboxRecordStorageCapabilities.hasMutations(storage))
        throw new InboxMessageError("Inbox storage does not support pending-only deletion.");
      return await storage.removePendingInbox(
        Values.id(message.id),
        this.#mutationTokens.get(message),
      );
    } finally {
      this.#finish();
    }
  }

  #activeOperation(
    options: import("./delivery-ports.js").DeliveryOperationOptions | undefined,
  ): (() => boolean) | undefined {
    if (
      options?.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 0)
    )
      return undefined;
    const deadline =
      options?.timeoutMs === undefined ? undefined : Values.now(this.#now) + options.timeoutMs;
    return () =>
      !options?.signal?.aborted && (deadline === undefined || Values.now(this.#now) < deadline);
  }

  /**
   * Reads the provider's ordinary page with private mutation metadata when available.
   *
   * @param storage Retained inbox record handle.
   * @param query Ordered page request.
   * @returns Ordered records with optional provider tokens.
   */
  #queryEntries(
    storage: RecordStorage<WireInboxMessageId, WireInboxMessage>,
    query: RecordQuery<WireInboxMessageId>,
  ): Promise<readonly InboxRecordEntry<WireInboxMessageId, WireInboxMessage>[]> {
    return InboxRecordStorageCapabilities.hasMutations(storage) &&
      storage.queryInboxEntries !== undefined
      ? storage.queryInboxEntries(query)
      : storage.queryEntries(query);
  }

  /**
   * Converts one provider entry and associates its private mutation token.
   *
   * @param entry Provider page entry.
   * @returns The decoded inbox message.
   */
  #decodeEntry(entry: InboxRecordEntry<WireInboxMessageId, WireInboxMessage>): InboxMessage {
    const message = InboxRecords.read(entry.record, entry.id);
    if (entry.mutationToken !== undefined) this.#mutationTokens.set(message, entry.mutationToken);
    return message;
  }

  #storage(): RecordStorage<WireInboxMessageId, WireInboxMessage> {
    if (this.#closing) throw new Error("Inbox storage is closed.");
    this.#active++;
    try {
      return (this.#retained ??= this.#storageFactory.createRecordStorage(
        Values.context(this.#context),
        inboxRecordSpec,
      ));
    } catch (error) {
      this.#finish();
      throw error;
    }
  }

  #finish(): void {
    this.#active--;
    if (this.#active === 0) this.#drained?.();
  }

  /**
   * Closes the retained physical record handle after admitted work drains.
   *
   * @returns The shared close completion.
   */
  close(): Promise<void> {
    if (this.#closeAttempt !== undefined) return this.#closeAttempt;
    this.#closing = true;
    const drained =
      this.#active === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            this.#drained = resolve;
          });
    return (this.#closeAttempt = drained.then(() => this.#retained?.close()));
  }
}

/**
 * Configures direct durable inbox storage.
 */
export interface InboxStorageOptions {
  // prettier-ignore

  /**
   * Storage context that owns this inbox family.
   */
  readonly context: StorageContext;

  /**
   * Factory that opens the direct inbox record storage.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Returns the current time used when evaluating delivered-row retention.
   *
   * @returns The current time.
   */
  readonly now?: () => Date;
}

const Values = Object.freeze({
  /**
   * Copies the storage context and its tenant ID.
   *
   * @param context Supplies the context to copy.
   * @returns A detached context snapshot.
   */
  snapshotContext(context: StorageContext): StorageContext {
    return context.multitenant
      ? {
          name: context.name,
          multitenant: true,
          tenantId: clone(TenantIdSchema, context.tenantId),
        }
      : { name: context.name, multitenant: false };
  },

  /**
   * Converts an inbox status to its stored numeric value.
   *
   * @param value Supplies the inbox status.
   * @returns The stored status value.
   */
  status(value: DeliveryStatus): number {
    switch (value) {
      case "TO_DELIVER":
        return 1;
      case "SCHEDULED":
        return 2;
      case "DELIVERED":
        return 3;
      case "TO_CATCH_UP":
        return 4;
      default:
        throw new InboxMessageError("Inbox read status is invalid.");
    }
  },

  /**
   * Builds the Protobuf inbox message ID from its value and shard.
   *
   * @param value Supplies the inbox message ID.
   * @returns The wire-format message ID.
   */
  id(value: InboxMessageId): WireInboxMessageId {
    return create(InboxMessageIdSchema, {
      uuid: value.value,
      index: { index: value.shard.index, ofTotal: value.shard.ofTotal },
    });
  },

  /**
   * Reads the required ID from a wire inbox message.
   *
   * @param value Supplies the wire inbox message.
   * @returns Its message ID.
   */
  wireId(value: WireInboxMessage): WireInboxMessageId {
    if (value.id === undefined) throw new InboxMessageError("Inbox message ID is invalid.");
    return value.id;
  },

  /**
   * Checks and returns a shard index.
   *
   * @param value Supplies the value to check.
   * @returns The valid shard index.
   */
  shard(value: unknown): ShardIndex {
    if (!(value instanceof ShardIndex)) throw new InboxMessageError("Inbox shard is invalid.");
    return value;
  },

  /**
   * Checks an inbox page limit.
   *
   * @param value Supplies the requested limit.
   * @returns The valid page limit.
   */
  limit(value: unknown): number {
    if (!Number.isSafeInteger(value) || typeof value !== "number" || value <= 0) {
      throw new InboxMessageError("Inbox read limit must be a positive safe integer.");
    }
    return value;
  },

  /**
   * Checks the exclusive receive-time continuation.
   * @param value Supplies the continuation, when present.
   * @returns The validated timestamp.
   */
  sinceWhen(value: InboxReadOptions["sinceWhen"]): Timestamp | undefined {
    if (value === undefined) return undefined;
    if (!Values.validReceiveTime(value))
      throw new InboxMessageError("Inbox receive-time continuation is invalid.");
    return Values.receiveTime(value);
  },

  /**
   * Converts milliseconds to a Protobuf timestamp.
   *
   * @param ms Supplies the time in milliseconds.
   * @returns The equivalent Protobuf timestamp.
   */
  timestamp(ms: number) {
    const seconds = Math.floor(ms / 1_000);
    return create(TimestampSchema, {
      seconds: BigInt(seconds),
      nanos: (ms - seconds * 1_000) * 1_000_000,
    });
  },

  /**
   * Copies a precise inbox receive timestamp.
   * @param value The receive instant supplied by a caller.
   * @returns A detached Protobuf timestamp.
   */
  receiveTime(value: Timestamp): Timestamp {
    return clone(TimestampSchema, value);
  },

  /**
   * Validates the Protobuf timestamp range for an inbox receive time.
   * @param value The receive instant to inspect.
   * @returns Whether the instant can be persisted without loss.
   */
  validReceiveTime(value: Timestamp): boolean {
    return (
      (value as unknown as { $typeName?: string } | null)?.$typeName === TimestampSchema.typeName &&
      value.seconds >= -62_135_596_800n &&
      value.seconds <= 253_402_300_799n &&
      Number.isInteger(value.nanos) &&
      value.nanos >= 0 &&
      value.nanos < 1_000_000_000
    );
  },

  /**
   * Checks for atomic compare-and-set support in inbox record storage.
   *
   * @param storage Supplies the inbox record storage.
   */
  atomic(storage: RecordStorage<WireInboxMessageId, WireInboxMessage>): void {
    if (!storage.atomicCompareAndSet)
      throw new InboxMessageError("Inbox storage requires atomic compare-and-set.");
  },

  /**
   * Reads and validates the configured clock.
   *
   * @param clock Supplies the time source.
   * @returns The current time in milliseconds.
   */
  now(clock: () => Date): number {
    const value = clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
      throw new InboxMessageError("Inbox storage clock returned an invalid time.");
    return value.getTime();
  },

  /**
   * Creates the storage context used for inbox records.
   *
   * @param context Supplies the caller's storage context.
   * @returns The context reserved for delivery inbox storage.
   */
  context(context: StorageContext): StorageContext {
    return context.multitenant
      ? {
          name: `${context.name}.delivery.inbox`,
          multitenant: true,
          tenantId: clone(TenantIdSchema, context.tenantId),
        }
      : { name: `${context.name}.delivery.inbox`, multitenant: false };
  },
});
