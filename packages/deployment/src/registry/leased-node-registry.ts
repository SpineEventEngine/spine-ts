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

import { create } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  RecordSpec,
  type RecordContinuation,
  type RecordEntry,
  type RecordStorage,
  type StorageFactory,
} from "@spine-event-engine/storage";
import {
  ApplicationNodeLeaseSchema,
  type ApplicationNodeLease,
} from "@spine-event-engine/proto/generated/spine/deployment/node_discovery_pb.js";
import {
  NodeIdSchema,
  type NodeId,
} from "@spine-event-engine/proto/generated/spine/server/server_environment_pb.js";

import { ApplicationNode } from "../discovery/application-node.js";

const defaultCleanupBatchSize = 32;
const maximumCleanupBatchSize = 256;
const maximumTimestampMilliseconds = 253_402_300_799_999;
const readPageSize = 256;

/**
 * Stores and reads live application-node leases in the configured storage namespace.
 */
export class LeasedNodeRegistry {
  readonly #storage: RecordStorage<NodeId, ApplicationNodeLease>;

  readonly #cleanupBatchSize: number;

  #closed = false;

  #closing: Promise<void> | undefined;

  readonly #operations = new Set<Promise<unknown>>();

  #cleanupAfter: RecordContinuation<NodeId> | undefined;

  /**
   * Creates a leased node registry over an explicit atomic record storage handle.
   *
   * @param options Supplies the operator-selected storage factory and namespace.
   */
  constructor(options: LeasedNodeRegistryOptions) {
    if (options.namespace.trim().length === 0)
      throw new Error("Lease storage namespace must be non-empty.");
    const cleanupBatchSize = options.cleanupBatchSize ?? defaultCleanupBatchSize;
    if (
      !Number.isSafeInteger(cleanupBatchSize) ||
      cleanupBatchSize < 1 ||
      cleanupBatchSize > maximumCleanupBatchSize
    ) {
      throw new RangeError(
        `Lease cleanup batch size must be between 1 and ${String(maximumCleanupBatchSize)}.`,
      );
    }
    this.#storage = options.factory.createRecordStorage(
      { name: options.namespace, multitenant: false },
      leaseRecordSpec,
    );
    if (!this.#storage.atomicCompareAndSet) {
      this.#storage.close();
      throw new Error("Leased node registry requires atomic compare-and-set storage.");
    }
    this.#cleanupBatchSize = cleanupBatchSize;
  }

  /**
   * Registers one previously absent node lease.
   *
   * @param lease Supplies the node, owning registration identity, and expiry time.
   * @param signal Cancels this cooperative storage mutation.
   * @returns Whether the registration was written.
   */
  register(lease: NodeLease, signal?: AbortSignal): Promise<boolean> {
    return this.start(async () => {
      signal?.throwIfAborted();
      const record = LeaseRecords.write(lease);
      const result = await this.#storage.compareAndSet(LeaseRecords.id(record), undefined, record);
      signal?.throwIfAborted();
      return result;
    });
  }

  /**
   * Updates a lease only when its registration identity still owns the node ID.
   *
   * @param nodeId Supplies the stable node identity.
   * @param registrationId Supplies the opaque owning process identity.
   * @param expiresAt Supplies the renewed expiry in epoch milliseconds.
   * @param signal Cancels this cooperative storage mutation.
   * @returns Whether the owner still held and renewed the lease.
   */
  renew(
    nodeId: string,
    registrationId: string,
    expiresAt: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.start(async () => {
      signal?.throwIfAborted();
      const id = LeaseRecords.nodeId(nodeId);
      const current = await this.#storage.read(id);
      signal?.throwIfAborted();
      if (current === undefined) return false;
      const lease = LeaseRecords.read(current, id);
      if (lease.registrationId !== registrationId) return false;
      const result = await this.#storage.compareAndSet(
        id,
        current,
        LeaseRecords.write({ ...lease, expiresAt }),
      );
      signal?.throwIfAborted();
      return result;
    });
  }

  /**
   * Deletes a lease only when its registration identity still owns the node ID.
   *
   * @param nodeId Supplies the stable node identity.
   * @param registrationId Supplies the opaque owning process identity.
   * @param signal Cancels this cooperative storage mutation.
   * @returns Whether the caller's lease was deleted.
   */
  remove(nodeId: string, registrationId: string, signal?: AbortSignal): Promise<boolean> {
    return this.start(async () => {
      signal?.throwIfAborted();
      const id = LeaseRecords.nodeId(nodeId);
      const current = await this.#storage.read(id);
      signal?.throwIfAborted();
      if (current === undefined || LeaseRecords.read(current, id).registrationId !== registrationId)
        return false;
      const result = await this.#storage.compareAndSet(id, current, undefined);
      signal?.throwIfAborted();
      return result;
    });
  }

  /**
   * Reads one complete validated snapshot of live nodes at a supplied clock time.
   *
   * @param now Supplies epoch milliseconds used for exact expiry filtering.
   * @param signal Cancels this cooperative complete-snapshot read.
   * @returns Every non-expired node after every stored row validates.
   */
  read(now: number, signal?: AbortSignal): Promise<readonly ApplicationNode[]> {
    return this.start(async () => {
      signal?.throwIfAborted();
      LeaseRecords.requireTime(now);
      const leases = (await this.readAll(signal)).map(({ id, record }) =>
        LeaseRecords.read(record, id),
      );
      signal?.throwIfAborted();
      return leases.filter((lease) => lease.expiresAt > now).map((lease) => lease.node);
    });
  }

  /**
   * Reads one validated live lease at its exact storage slot.
   *
   * @param nodeId Supplies the stable node identity.
   * @param now Supplies epoch milliseconds for expiry evaluation.
   * @param signal Cancels this cooperative ownership lookup.
   * @returns The live lease, or undefined when absent or expired.
   */
  lookup(nodeId: string, now: number, signal?: AbortSignal): Promise<NodeLease | undefined> {
    return this.start(async () => {
      signal?.throwIfAborted();
      LeaseRecords.requireTime(now);
      const id = LeaseRecords.nodeId(nodeId);
      const record = await this.#storage.read(id);
      signal?.throwIfAborted();
      if (record === undefined) return undefined;
      const lease = LeaseRecords.read(record, id);
      return lease.expiresAt > now ? lease : undefined;
    });
  }

  /**
   * Deletes one finite batch of expired leases conditionally.
   *
   * @param now Supplies epoch milliseconds used for exact expiry filtering.
   * @param signal Cancels this cooperative finite cleanup pass.
   * @returns The number of rows this pass removed.
   */
  cleanup(now: number, signal?: AbortSignal): Promise<number> {
    return this.start(async () => {
      signal?.throwIfAborted();
      LeaseRecords.requireTime(now);
      const records = await this.#storage.queryEntries({
        paged: true,
        ...(this.#cleanupAfter === undefined ? {} : { after: this.#cleanupAfter }),
        limit: this.#cleanupBatchSize,
      });
      signal?.throwIfAborted();
      this.#cleanupAfter =
        records.length === 0 ? undefined : LeasePages.continuation(records.at(-1));
      if (records.length < this.#cleanupBatchSize) this.#cleanupAfter = undefined;
      const removals = await Promise.all(
        records.map(async ({ id, record }) => {
          const lease = LeaseRecords.read(record, id);
          return (
            lease.expiresAt <= now && (await this.#storage.compareAndSet(id, record, undefined))
          );
        }),
      );
      return removals.filter(Boolean).length;
    });
  }

  /**
   * Joins started operations after fencing this handle once.
   *
   * @returns Completes after every active registry operation settles.
   */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#closing = Promise.allSettled([...this.#operations]).then(() => {
      this.#storage.close();
    });
    return this.#closing;
  }

  /**
   * Checks that new lease operations are still accepted.
   */
  private requireOpen(): void {
    if (this.#closed) throw new Error("Leased node registry is closed.");
  }

  /**
   * Starts a lease operation and tracks it until it settles.
   * @typeParam Result Value returned by the operation.
   * @param operation Lease work to start.
   * @returns Completion of the admitted operation.
   */
  private start<Result>(operation: () => Promise<Result>): Promise<Result> {
    try {
      this.requireOpen();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const pending = operation();
    this.#operations.add(pending);
    void pending.then(
      () => this.#operations.delete(pending),
      () => this.#operations.delete(pending),
    );
    return pending;
  }

  /**
   * Reads all lease pages in storage key order.
   * @param signal Optional cancellation between pages.
   * @returns The lease entries across all pages.
   */
  private async readAll(
    signal: AbortSignal | undefined,
  ): Promise<readonly RecordEntry<NodeId, ApplicationNodeLease>[]> {
    const records: RecordEntry<NodeId, ApplicationNodeLease>[] = [];
    let after: RecordContinuation<NodeId> | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const page = await this.#storage.queryEntries({
        paged: true,
        ...(after === undefined ? {} : { after }),
        limit: readPageSize,
      });
      signal?.throwIfAborted();
      records.push(...page);
      if (page.length < readPageSize) return records;
      const last = page.at(-1);
      if (last === undefined) throw new Error("Lease page has no continuation row.");
      after = { values: [], id: last.id };
    }
  }
}

/**
 * Supplies storage ownership and finite cleanup settings for one registry.
 */
export interface LeasedNodeRegistryOptions {
  // The caller controls storage ownership and namespace selection.

  /**
   * Selects the caller-owned storage factory.
   */
  readonly factory: StorageFactory;

  /**
   * Selects the caller-owned logical storage namespace.
   */
  readonly namespace: string;

  /**
   * Limits expired rows considered by one cleanup pass.
   */
  readonly cleanupBatchSize?: number;
}

/**
 * Supplies the durable data owned by one registration attempt.
 */
export interface NodeLease {
  // One durable registration attempt carries these lease values.

  /**
   * Identifies the stable reachable application node.
   */
  readonly node: ApplicationNode;

  /**
   * Identifies the opaque owning application process.
   */
  readonly registrationId: string;

  /**
   * Specifies the epoch-millisecond expiry of this lease.
   */
  readonly expiresAt: number;
}

/**
 * Declares the internal persisted lease record layout.
 *
 * @internal
 */
export const leaseRecordSpec: RecordSpec<NodeId, ApplicationNodeLease> = new RecordSpec<
  NodeId,
  ApplicationNodeLease
>({
  recordType: ApplicationNodeLeaseSchema,
  idSchema: NodeIdSchema,
  extractId: (record) => LeaseRecords.id(record),
});

const LeaseRecords = Object.freeze({
  /**
   * Returns the required node ID.
   * @param record Persisted application lease.
   * @returns The nonempty node ID.
   */
  id(record: ApplicationNodeLease): NodeId {
    if (!record.nodeId?.value.trim())
      throw new Error("Application node lease record has no node ID.");
    return record.nodeId;
  },

  /**
   * Creates a node identifier from a nonblank value.
   * @param value Application node name.
   * @returns The generated identifier.
   */
  nodeId(value: string): NodeId {
    if (!value.trim()) throw new Error("Application node lease record has no node ID.");
    return create(NodeIdSchema, { value });
  },

  /**
   * Reads and validates a persisted lease.
   * @param record Generated lease message.
   * @param expectedId Optional ID of the selected storage slot.
   * @returns The application node and lease details.
   */
  read(record: ApplicationNodeLease, expectedId?: NodeId): NodeLease {
    const id = this.id(record);
    const endpoint = record.endpoint?.origin;
    const expiresAt = this.milliseconds(record.whenExpires);
    const registrationId = record.registrationId?.value;
    if (expectedId !== undefined && id.value !== expectedId.value)
      throw new Error("Application node lease record is invalid.");
    try {
      if (endpoint === undefined || !Number.isSafeInteger(expiresAt)) throw Error();
      const node = new ApplicationNode({
        id: id.value,
        endpoint,
        ...(record.endpoint?.tlsServerName === undefined ||
        record.endpoint.tlsServerName.length === 0
          ? {}
          : { tlsServerName: record.endpoint.tlsServerName }),
      });
      this.requireTime(expiresAt);
      if (!registrationId?.trim()) throw Error();
      return Object.freeze({ node, registrationId, expiresAt });
    } catch {
      throw new Error("Application node lease record is invalid.");
    }
  },

  /**
   * Creates the persisted lease message.
   * @param lease Current application node registration.
   * @returns The complete record to store.
   */
  write(lease: NodeLease): ApplicationNodeLease {
    this.requireTime(lease.expiresAt);
    if (!lease.registrationId.trim())
      throw new Error("Lease registration identity must be non-empty.");
    const node = new ApplicationNode({
      id: lease.node.id,
      endpoint: lease.node.endpoint,
      ...(lease.node.tlsServerName === undefined
        ? {}
        : { tlsServerName: lease.node.tlsServerName }),
    });
    return create(ApplicationNodeLeaseSchema, {
      nodeId: { value: node.id },
      endpoint: {
        origin: node.endpoint,
        ...(node.tlsServerName === undefined ? {} : { tlsServerName: node.tlsServerName }),
      },
      whenExpires: this.timestamp(lease.expiresAt),
      registrationId: { value: lease.registrationId },
    });
  },

  /**
   * Converts an exact lease timestamp to epoch milliseconds.
   * @param timestamp Recorded expiration time.
   * @returns The expiry in whole milliseconds.
   */
  milliseconds(timestamp: Timestamp | undefined): number {
    if (
      timestamp === undefined ||
      timestamp.seconds < 0n ||
      timestamp.nanos < 0 ||
      timestamp.nanos >= 1_000_000_000 ||
      timestamp.nanos % 1_000_000 !== 0
    ) {
      throw new Error("Application node lease record is invalid.");
    }
    const milliseconds = timestamp.seconds * 1_000n + BigInt(timestamp.nanos / 1_000_000);
    if (milliseconds > BigInt(maximumTimestampMilliseconds))
      throw new Error("Application node lease record is invalid.");
    return Number(milliseconds);
  },

  /**
   * Converts epoch milliseconds to a timestamp.
   * @param milliseconds Validated lease expiry.
   * @returns The precise expiry timestamp.
   */
  timestamp(milliseconds: number): Timestamp {
    return create(TimestampSchema, {
      seconds: BigInt(Math.floor(milliseconds / 1_000)),
      nanos: (milliseconds % 1_000) * 1_000_000,
    });
  },

  /**
   * Checks the supported Protobuf range for lease expiry.
   * @param value Expiry in epoch milliseconds.
   */
  requireTime(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > maximumTimestampMilliseconds)
      throw new RangeError("Lease expiry must be within the supported Protobuf Timestamp range.");
  },
});

const LeasePages = Object.freeze({
  /**
   * Returns a key-only boundary for the next page.
   * @param entry Last lease on the previous page.
   * @returns An exclusive continuation after that storage key.
   */
  continuation(
    entry: RecordEntry<NodeId, ApplicationNodeLease> | undefined,
  ): RecordContinuation<NodeId> {
    if (entry === undefined) throw new Error("Lease page has no continuation row.");
    return { values: [], id: entry.id };
  },
});
