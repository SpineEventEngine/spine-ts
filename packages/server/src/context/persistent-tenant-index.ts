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

import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { Time } from "@spine-event-engine/core/time";
import {
  TenantIdSchema,
  TenantSchema,
  type Tenant,
  type TenantId,
} from "@spine-event-engine/proto";
import {
  RecordSpec,
  type RecordEntry,
  type RecordStorage,
  type StorageContext,
  type StorageFactory,
  type StorageGroup,
} from "@spine-event-engine/storage";
import {
  StoragePreparations,
  TenantBoundary,
  TenantCatalogReads,
} from "@spine-event-engine/storage/provider";

import { TenantIndexCallbacks } from "./tenant-index.js";
import type {
  TenantIndex,
  TenantIndexAttachment,
  TenantIndexCallback,
  TenantIndexCursor,
  TenantIndexPage,
  TenantIndexRead,
} from "./tenant-index.js";

const failedCreations = new WeakMap<object, PersistentTenantIndex>();

/**
 * Retries cleanup retained after persistent index initialization fails.
 *
 * @internal
 */
export const persistentTenantIndexAccess: Readonly<{
  hasFailedCreation(error: unknown): boolean;
  retryFailedCreation(error: unknown): Promise<boolean>;
}> = Object.freeze({
  /**
   * Checks whether a failed creation still has a record handle to close.
   *
   * @param error Failure returned by index initialization.
   * @returns Whether cleanup is pending.
   */
  hasFailedCreation(error: unknown): boolean {
    return typeof error === "object" && error !== null && failedCreations.has(error);
  },

  /**
   * Retries a failed creation's record close, when the error carries one.
   *
   * @param error Failure returned by index initialization.
   * @returns Whether the error carried a retained record handle.
   */
  async retryFailedCreation(error: unknown): Promise<boolean> {
    if (typeof error !== "object" || error === null) return false;
    const index = failedCreations.get(error);
    if (index === undefined) return false;
    await index.close();
    failedCreations.delete(error);
    return true;
  },
});

/**
 * Storage-backed tenant registration directory independent of application storage routing.
 */
export class PersistentTenantIndex implements TenantIndex {
  readonly #storage: RecordStorage<TenantId, Tenant>;

  readonly #clock: () => Timestamp;

  readonly #identity = {};

  readonly #added = new TenantIndexCallbacks();

  readonly #removed = new TenantIndexCallbacks();

  #active = 0;

  #closed = false;

  #drained: (() => void) | undefined;

  #closeAttempt: Promise<void> | undefined;

  /**
   * Binds an independently closeable record handle and a trusted clock.
   *
   * @param storage Independently closeable registration handle.
   * @param clock Supplies trusted registration time.
   */
  private constructor(storage: RecordStorage<TenantId, Tenant>, clock: () => Timestamp) {
    this.#storage = storage;
    this.#clock = clock;
  }

  /**
   * Opens an independent record handle and prepares the selected family by default.
   *
   * @param options Supplies the factory, group, preparation policy and clock.
   * @returns A directory after default preparation, or an unprepared directory when skipped.
   */
  static async create(options: PersistentTenantIndexOptions): Promise<PersistentTenantIndex> {
    const storage = options.storageFactory.createRecordStorage(context, spec, options.group, {
      prepareOnAccess: false,
    });
    const index = new PersistentTenantIndex(storage, options.clock ?? Time.currentTime);
    try {
      if (!storage.atomicCompareAndSet)
        throw new Error("PersistentTenantIndex requires atomic compare-and-set storage.");
      if (options.createMissingStructures !== false)
        await StoragePreparations.for(options.storageFactory).prepareRecord(
          context,
          spec,
          options.group,
          "create",
        );
      return index;
    } catch (error) {
      try {
        await index.close();
      } catch (cleanup) {
        const failure = new AggregateError(
          [error, cleanup],
          "Persistent tenant index initialization and cleanup failed.",
        );
        failedCreations.set(failure, index);
        throw failure;
      }
      throw error;
    }
  }

  /**
   * Checks current registration by its complete primary key.
   *
   * @param tenantId Complete tenant identity.
   * @returns Whether the registration exists.
   */
  contains(tenantId: TenantId): Promise<boolean> {
    return this.#run(
      async () => (await this.#storage.read(TenantIds.copy(tenantId))) !== undefined,
    );
  }

  /**
   * Finds supplied IDs in one scan of current registration.
   *
   * @param ids Complete identities to inspect.
   * @returns Supplied identities that are currently registered.
   */
  registeredAmong(ids: readonly TenantId[]): Promise<readonly TenantId[]> {
    return this.#run(async () => {
      const requested = new Map(
        ids.map((id) => {
          const boundary = TenantBoundary.from(id);
          return [String(boundary.key), boundary.tenantId] as const;
        }),
      );
      if (requested.size === 0) return [];
      // One provider query avoids per-tenant reads and Datastore IN cardinality limits.
      const registered = await this.#storage.index();
      const present = new Set(registered.map((id) => String(TenantBoundary.from(id).key)));
      return [...requested].filter(([key]) => present.has(key)).map(([, id]) => id);
    });
  }

  /**
   * Registers a complete tenant identity once across compatible handles.
   *
   * @param tenantId Complete tenant identity.
   * @returns Completion when the registration is durable.
   */
  keep(tenantId: TenantId): Promise<void> {
    return this.#run(async () => {
      const id = TenantIds.copy(tenantId);
      const added = await this.#storage.compareAndSet(
        id,
        undefined,
        create(TenantSchema, {
          id,
          whenCreated: clone(TimestampSchema, this.#clock()),
        }),
      );
      if (added) this.#added.notify(id);
    });
  }

  /**
   * Removes the complete registration using an atomic conditional change.
   *
   * @param tenantId Complete identity to remove.
   * @returns Completion when removal settles.
   */
  remove(tenantId: TenantId): Promise<void> {
    return this.#run(async () => {
      const id = TenantIds.copy(tenantId);
      let current = await this.#storage.read(id);
      while (current !== undefined) {
        if (await this.#storage.compareAndSet(id, current, undefined)) {
          this.#removed.notify(id);
          return;
        }
        current = await this.#storage.read(id);
      }
    });
  }

  /**
   * Attaches an addition callback.
   *
   * @param callback Receives complete added IDs.
   * @returns Independent attachment.
   */
  onAdded(callback: TenantIndexCallback): TenantIndexAttachment {
    if (this.#closed) throw new Error("PersistentTenantIndex is closed.");
    return this.#added.attach(callback);
  }

  /**
   * Attaches a removal callback.
   *
   * @param callback Receives complete removed IDs.
   * @returns Independent attachment.
   */
  onRemoved(callback: TenantIndexCallback): TenantIndexAttachment {
    if (this.#closed) throw new Error("PersistentTenantIndex is closed.");
    return this.#removed.attach(callback);
  }

  /**
   * Reads a finite page by provider keyset continuation.
   *
   * @param request Finite count, cancellation and optional continuation.
   * @returns Detached identities and a continuation when more rows exist.
   */
  page(request: TenantIndexRead): Promise<TenantIndexPage> {
    return this.#run(() => this.#page(request));
  }

  /**
   * Returns every currently registered tenant in provider order.
   *
   * @returns Detached complete tenant identities.
   */
  all(): Promise<readonly TenantId[]> {
    return this.#run(() => this.#storage.index());
  }

  /**
   * Closes this handle after fencing new calls and draining admitted operations.
   *
   * @returns The repeatable close result.
   */
  close(): Promise<void> {
    if (this.#closeAttempt !== undefined) return this.#closeAttempt;
    this.#closed = true;
    this.#closeAttempt = (async () => {
      if (this.#active > 0)
        await new Promise<void>((resolve) => {
          this.#drained = resolve;
        });
      this.#storage.close();
      this.#added.clear();
      this.#removed.clear();
    })().catch((error: unknown) => {
      this.#closeAttempt = undefined;
      throw error;
    });
    return this.#closeAttempt;
  }

  /**
   * Reads one page and probes for a following row without materializing the directory.
   *
   * @param request Finite count and optional continuation.
   * @returns Detached IDs and a continuation when another row exists.
   */
  async #page(request: TenantIndexRead): Promise<TenantIndexPage> {
    TenantCatalogReads.require(request);
    const after = this.#continuation(request.after);
    const rows = await this.#storage.scan({ limit: request.count }, after);
    request.signal.throwIfAborted();
    const last = rows.at(-1);
    if (last === undefined) return { ids: [], hasMore: false };
    const next = this.#after(last);
    const more =
      rows.length === request.count && (await this.#storage.scan({ limit: 1 }, next)).length > 0;
    request.signal.throwIfAborted();
    return {
      ids: rows.map((row) => TenantIds.copy(TenantIds.required(row.record.id))),
      ...(more ? { after: new TenantCursor(this.#identity, next) } : {}),
      hasMore: more,
    };
  }

  /**
   * Accepts only a continuation issued by this index instance.
   *
   * @param cursor Opaque continuation to validate.
   * @returns Its detached provider key, if present.
   */
  #continuation(cursor: TenantIndexCursor | undefined): TenantId | undefined {
    if (cursor === undefined) return undefined;
    if (!(cursor instanceof TenantCursor))
      throw new TypeError("TenantIndex continuation is invalid.");
    return cursor.read(this.#identity);
  }

  /**
   * Captures a complete primary-key continuation.
   *
   * @param row Last row delivered to the caller.
   * @returns Complete provider key for the following page.
   */
  #after(row: RecordEntry<TenantId, Tenant>): TenantId {
    const id = TenantIds.copy(row.id);
    return id;
  }

  /**
   * Admits a call synchronously and releases it after completion.
   *
   * @param work Operation on the record handle.
   * @returns Its result after the call leaves the active set.
   * @typeParam T Result of the admitted operation.
   */
  #run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("PersistentTenantIndex is closed."));
    this.#active += 1;
    return Promise.resolve()
      .then(work)
      .finally(() => {
        this.#active -= 1;
        if (this.#active === 0) this.#drained?.();
      });
  }
}

/**
 * Settings for a storage-backed application tenant directory.
 */
export interface PersistentTenantIndexOptions {
  /**
   * Factory supplying one durable record family.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Physical group separating tenant registrations from other records.
   */
  readonly group: StorageGroup;

  /**
   * Creates and checks supported structures before return; defaults to true.
   */
  readonly createMissingStructures?: boolean;

  /**
   * Returns trusted registration time; defaults to the framework UTC clock.
   *
   * @returns UTC time of a new registration.
   */
  readonly clock?: () => Timestamp;
}

/**
 * Opaque keyset continuation accepted only by the issuing index instance.
 */
class TenantCursor implements TenantIndexCursor {
  readonly [Symbol.toStringTag] = "TenantCatalogCursor" as const;

  readonly #identity: object;

  readonly #after: TenantId;

  /**
   * Captures the issuing instance and provider key.
   *
   * @param identity Index identity for cursor admission.
   * @param after Last delivered provider key.
   */
  constructor(identity: object, after: TenantId) {
    this.#identity = identity;
    this.#after = after;
    Object.freeze(this);
  }

  /**
   * Returns the detached key after validating the issuing instance.
   *
   * @param identity Expected index identity.
   * @returns Complete key for the following page.
   */
  read(identity: object): TenantId {
    if (identity !== this.#identity) throw new TypeError("TenantIndex continuation is invalid.");
    const id = TenantIds.copy(this.#after);
    return id;
  }
}

/**
 * Validates and detaches tenant IDs stored in the registration directory.
 */
const TenantIds = Object.freeze({
  /**
   * Copies a complete identity after domain validation.
   *
   * @param id Candidate complete tenant identity.
   * @returns Detached valid identity.
   */
  copy(id: TenantId): TenantId {
    return clone(TenantIdSchema, TenantBoundary.from(id).tenantId);
  },

  /**
   * Returns the ID required in a stored registration.
   *
   * @param id Stored identity, if present.
   * @returns Its complete identity.
   */
  required(id: TenantId | undefined): TenantId {
    if (id === undefined) throw new Error("Stored tenant registration has no ID.");
    return id;
  },
});

const context: StorageContext = { name: "__SYSTEM_TENANTS__", multitenant: false };
const spec = new RecordSpec<TenantId, Tenant>({
  recordType: TenantSchema,
  idSchema: TenantIdSchema,
  extractId: (record) => TenantIds.required(record.id),
});
