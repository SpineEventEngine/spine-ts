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

import { clone, create, toBinary, type Message, type MessageShape } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { type MessageSchema, KnownTypes, TypeUrls } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  EventSchema,
  TenantIdSchema,
  VersionSchema,
  type TenantId,
  type ActorContext,
  type Event,
  type Version,
} from "@spine-event-engine/proto";
import {
  ColumnTypes,
  RecordColumn,
  RecordQuery,
  type NormalizedQueryPlan,
  type StorageContext,
  type StorageMode,
} from "@spine-event-engine/storage";
import { TenantBoundary } from "@spine-event-engine/storage/provider";
import type { StorageFactory } from "@spine-event-engine/storage";
import type { EntityRecordStorage, EntityStorageInput } from "@spine-event-engine/storage/provider";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  EntityIds,
  EntityRecords,
  standEntityStorageDescriptor,
} from "../entity/entity-storage-descriptor.js";
import { MessageAccess, type EntityMetadata } from "../entity/entity-metadata.js";
import { SubscriptionObservers, type StandObservedState } from "./subscription-observer.js";
import type { EventBus, EventSubscription } from "../bus/event-bus.js";
import type { Subscription, SubscriptionUpdate } from "@spine-event-engine/proto/client";
import { ReadSideFilterEngine } from "./read-side-filter-engine.js";
import { SubscriptionReadFilters } from "./subscription-read-filters.js";
import { ReadSideMessages } from "./read-side-message.js";
import {
  StandDirectDelivery,
  type StandObserver,
  type StandSourceUpdate,
} from "./stand-direct-delivery.js";
import type { ReadSideContext, ReadSideFilter, ReadSideOperation } from "./read-side-filter.js";
import type { BoundedContext } from "../context/bounded-context.js";
import {
  snapshotTrustedReader,
  type TrustedReaderContext,
} from "@spine-event-engine/core/spi/trusted-reader";

const HANDLE_CLOSE_ERROR_LIMIT = 16;

export { StandSubscriptionCapacityError } from "./stand-direct-delivery.js";
export type { StandObserver, StandUpdate } from "./stand-direct-delivery.js";

/**
 * Options for constructing a direct read-side Stand.
 */
export interface StandOptions {
  // prettier-ignore

  /**
   * Base storage context owned by the enclosing bounded context.
   */
  readonly context: StorageMode;

  /**
   * Storage factory used for read-side state records.
   */
  readonly storageFactory: StorageFactory;

  /**
   * Waiting update capacity selected by the enclosing Application environment.
   */
  readonly subscriptionQueueCapacity?: number;
}

/**
 * Options for registering an entity state schema with the Stand.
 */
export interface StandRegisterOptions {
  // prettier-ignore

  /**
   * Queryable columns materialized for this state type.
   */
  readonly columns?: readonly RecordColumn<Message>[];
}

/**
 * Tenant and version metadata accepted when recording an entity state update.
 */
export interface StandUpdateOptions {
  // prettier-ignore

  /**
   * Tenant slice for multitenant stands.
   */
  readonly tenantId?: TenantId;

  /**
   * Version persisted with the updated state.
   */
  readonly version?: Version;

  /**
   * Durable entity lifecycle. Internal repository callers supply this from the entity transaction.
   */
  readonly lifecycle?: { readonly archived: boolean; readonly deleted: boolean };
}

/**
 * Tenant metadata accepted when reading one entity state.
 */
export interface StandReadOptions {
  // prettier-ignore

  /**
   * Tenant slice for multitenant stands.
   */
  readonly tenantId?: TenantId;

  /**
   * Actor and tenant metadata supplied by a trusted in-process caller.
   */
  readonly actorContext?: ActorContext;

  /**
   * Verified reader and authority facts supplied by a trusted in-process caller.
   */
  readonly reader?: TrustedReaderContext;

  /**
   * Cancellation of this read.
   */
  readonly signal?: AbortSignal;
}

/**
 * Stand read options with the effective policy context captured at admission.
 */
interface CapturedStandRead extends StandReadOptions {
  readonly readSide?: ReadSideContext;
}

/**
 * Stored state plus metadata returned by versioned Stand reads.
 *
 * @typeParam Schema The decoded state message schema.
 */
export interface StandReadResult<Schema extends MessageSchema = MessageSchema> {
  // prettier-ignore

  /**
   * Latest entity state.
   */
  readonly state: MessageShape<Schema>;

  /**
   * Durable version supplied with the latest update.
   */
  readonly version?: Version;
}

/**
 * Tenant metadata accepted when subscribing to entity updates.
 */
export interface StandSubscribeOptions extends StandReadOptions {
  // prettier-ignore

  /**
   * Tenant slice for multitenant stands.
   */
  readonly tenantId?: TenantId;
}

/**
 * Explicit cleanup handle returned by direct Stand subscriptions.
 */
export interface StandSubscription {
  // prettier-ignore

  /**
   * Whether this subscription has closed by unsubscribe, cancellation, overflow,
   * policy or callback fault, or Stand close.
   */
  readonly closed: boolean;

  /**
   * Stops future deliveries. Safe to call more than once.
   */
  unsubscribe(): void;
}

/**
 * Error thrown when direct Stand access targets an unregistered state type.
 */
export class StandStateTypeError extends Error {
  // prettier-ignore

  /**
   * Rejected state type URL.
   */
  readonly typeUrl: string;

  /**
   * Stand operation that required a known state type.
   */
  readonly operation: string;

  /**
   * Creates an error for an operation targeting an unknown state type.
   *
   * @param typeUrl The rejected state type URL.
   * @param operation The operation requiring a registered state type.
   */
  constructor(typeUrl: string, operation: string) {
    super(`Stand cannot ${operation} unknown entity state type "${typeUrl}".`);
    this.name = "StandStateTypeError";
    this.typeUrl = typeUrl;
    this.operation = operation;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * A callback registered for one state schema and tenant.
 *
 * @typeParam Schema State schema.
 */
interface Subscriber<Schema extends MessageSchema = MessageSchema> {
  readonly tenantKey: string;
  readonly delivery: StandDirectDelivery<Schema>;
}

/**
 * Captures one prepared subscriber update before its persisted notification.
 * @typeParam Schema Registered state schema.
 */
interface PendingStandUpdate<Schema extends MessageSchema> {
  readonly id: unknown;
  readonly previousState: MessageShape<Schema> | undefined;
  readonly state: MessageShape<Schema>;
  readonly tenantId: TenantId | undefined;
  readonly version: Version | undefined;
}

/**
 * One state type registered with the Stand.
 *
 * @typeParam Schema State schema.
 */
interface Registration<Schema extends MessageSchema = MessageSchema> {
  readonly schema: Schema;
  readonly typeUrl: string;
  readonly idField: string;
  readonly columns: readonly RecordColumn<Message>[];
  readonly subscribers: Set<Subscriber<Schema>>;
}

/**
 * Direct read-side access point for storage-backed entity states and updates.
 *
 * Entity states are queried through the shared durable current-record seam.
 */
export class Stand {
  readonly #context: StorageMode;

  readonly #subscriptionQueueCapacity: number;

  readonly #storageFactory: StorageFactory;

  readonly #registrations = new Map<string, Registration>();

  readonly #entityHandles = new Map<
    string,
    {
      readonly current: EntityRecordStorage<unknown>;

      /**
       * Releases the provider's Entity-record handle.
       */
      close(): void;
    }
  >();

  readonly #handleCloseErrors: unknown[] = [];

  #omittedHandleCloseErrors = 0;

  readonly #inFlight = new Set<Promise<void>>();

  readonly #pendingUpdates = new Map<string, Promise<void>>();

  #closing = false;

  #closed = false;

  #closedPromise: Promise<void> | undefined;

  /**
   * Creates a direct read-side Stand.
   *
   * @param options The storage context and factory used for state records.
   */
  constructor(options: StandOptions) {
    this.#subscriptionQueueCapacity = options.subscriptionQueueCapacity ?? 100;
    this.#context = Stand.#cloneContext(options.context);
    this.#storageFactory = options.storageFactory;
    deferredUpdates.set(this, (schema, state, updateOptions, metadata) =>
      this.#deferUpdate(schema, state, updateOptions, metadata),
    );
    currentReads.set(this, (schema, id, readOptions) => this.#readCurrent(schema, id, readOptions));
    currentAdmissions.set(this, (schema, options) => this.#admitCurrent(schema, options));
    routedQueryPlans.set(this, (schema, plan, readOptions, readSide) =>
      this.#queryPlanVersioned(schema, plan, readOptions, readSide),
    );
  }

  /**
   * Registers one entity state schema. Re-registering the same schema is idempotent.
   *
   * @param schema The entity state schema to register.
   * @param options The materialized columns for the state type.
   */
  register(schema: MessageSchema, options: StandRegisterOptions = {}): void {
    this.#requireOpen();
    const typeUrl = TypeUrls.derive(schema);
    if (this.#registrations.has(typeUrl)) {
      return;
    }

    const idField = schema.fields[0]?.localName;
    if (idField === undefined || idField.trim().length === 0) {
      throw new Error(`Stand state "${schema.typeName}" requires an entity ID field.`);
    }

    this.#registrations.set(
      typeUrl,
      Object.freeze({
        schema,
        typeUrl,
        idField,
        columns:
          options.columns ??
          schema.fields.map(
            (field) =>
              new RecordColumn(
                field.localName,
                ColumnTypes.fromField(field),
                (state) => (state as Record<string, unknown>)[field.localName],
              ),
          ),
        subscribers: new Set<Subscriber>(),
      }),
    );
  }

  /**
   * Returns known state type URLs in registration order.
   *
   * @returns The registered state type URLs.
   */
  stateTypes(): readonly string[] {
    this.#requireOpen();
    return Object.freeze([...this.#registrations.keys()]);
  }

  /**
   * Finds state-observer metadata for one type URL.
   *
   * @param typeUrl Identifies the candidate entity state type.
   * @returns Returns observer metadata when the state is registered.
   * @internal
   */
  observedState(typeUrl: string): StandObservedState | undefined {
    const registration = this.#registrations.get(typeUrl);
    return registration === undefined
      ? undefined
      : Object.freeze({ schema: registration.schema, idField: registration.idField });
  }

  /**
   * Reads the latest state for one entity ID.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param id The entity ID to read.
   * @param options The tenant slice to read.
   * @returns The latest state, or undefined when no live record exists.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  async read<Schema extends MessageSchema>(
    schema: Schema,
    id: unknown,
    options: StandReadOptions = {},
  ): Promise<MessageShape<Schema> | undefined> {
    const result = await this.readVersioned(schema, id, options);

    return result?.state;
  }

  /**
   * Reads the latest state and its supplied version metadata for one entity ID.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param id The entity ID to read.
   * @param options The tenant slice to read.
   * @returns The current state and version, or undefined when no live record exists.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  async readVersioned<Schema extends MessageSchema>(
    schema: Schema,
    id: unknown,
    options: StandReadOptions = {},
  ): Promise<StandReadResult<Schema> | undefined> {
    const finish = this.#beginPublicOperation();
    try {
      const captured = Stand.#snapshotRead(options);
      const copiedId = ReadSideMessages.copy(id);
      const registration = this.#registration(schema, "read", true);
      const tenantId = await this.#checkedTenantId(captured.tenantId);
      const result = await this.#readStored(registration, copiedId, tenantId);
      return await this.#filteredResult(
        registration.schema,
        result,
        {
          ...captured,
          ...(tenantId === undefined ? {} : { tenantId }),
        },
        {
          kind: "direct",
          read: { typeUrl: registration.typeUrl, id: copiedId },
        },
      );
    } finally {
      finish();
    }
  }

  /**
   * Captures a current record and releases its provider lease before policy awaits.
   *
   * @typeParam Schema Registered state schema.
   * @param registration State metadata and storage descriptor.
   * @param id Detached Entity identifier.
   * @param tenantId Admitted tenant, if multitenant.
   * @returns Detached live state and version, or undefined.
   */
  async #readStored<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    id: unknown,
    tenantId: TenantId | undefined,
  ): Promise<StandReadResult<Schema> | undefined> {
    const storage = this.#leaseCurrent(registration, tenantId);
    try {
      const stored = await storage.current.read(id);
      if (stored === undefined || EntityRecords.unpack(registration.schema, stored).deleted)
        return undefined;
      return this.#currentResult(registration, stored);
    } finally {
      storage.release();
    }
  }

  /**
   * Reads all latest states and version metadata in storage query order.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param options The tenant slice to read.
   * @returns The current states and versions in query order.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  async readAllVersioned<Schema extends MessageSchema>(
    schema: Schema,
    options: StandReadOptions = {},
  ): Promise<readonly StandReadResult<Schema>[]> {
    return this.queryVersioned(schema, {}, options);
  }

  /**
   * Finds latest states and version metadata in storage query order.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param query The legacy record query to apply.
   * @param options The tenant slice to read.
   * @returns The matching current states and versions.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  async queryVersioned<Schema extends MessageSchema>(
    schema: Schema,
    query: RecordQuery<unknown> = {},
    options: StandReadOptions = {},
  ): Promise<readonly StandReadResult<Schema>[]> {
    const finish = this.#beginPublicOperation();
    try {
      const captured = Stand.#snapshotRead(options);
      const copiedQuery = ReadSideMessages.copy(query);
      const registration = this.#registration(schema, "read", true);
      const tenantId = await this.#checkedTenantId(captured.tenantId);
      const storage = this.#leaseCurrent(registration, tenantId);
      let results: StandReadResult<Schema>[];
      try {
        const stored = await storage.current.query(Stand.#legacyPlan(copiedQuery));
        results = stored
          .map((entry) => this.#entryResult(registration, entry.record))
          .filter((result): result is StandReadResult<Schema> => result !== undefined);
      } finally {
        storage.release();
      }
      return await this.#filteredResults(
        registration.schema,
        results,
        {
          ...captured,
          ...(tenantId === undefined ? {} : { tenantId }),
        },
        { kind: "direct", query: copiedQuery },
      );
    } finally {
      finish();
    }
  }

  /**
   * Finds latest states through a normalized plan and retains versions.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param plan The normalized storage query plan to apply.
   * @param options The tenant slice to read.
   * @returns The matching current states and versions.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  async queryPlanVersioned<Schema extends MessageSchema>(
    schema: Schema,
    plan: NormalizedQueryPlan<unknown>,
    options: StandReadOptions = {},
  ): Promise<readonly StandReadResult<Schema>[]> {
    return this.#queryPlanVersioned(schema, plan, options);
  }

  /**
   * Reads stored rows and applies the context's outward policy in one operation lifetime.
   * @typeParam Schema Registered state schema.
   * @param schema Registered Entity state schema.
   * @param plan Normalized storage query plan.
   * @param options Trusted read facts and tenant.
   * @param readSide Actual routed Query context, if supplied internally.
   * @returns Surviving versioned state records.
   */
  async #queryPlanVersioned<Schema extends MessageSchema>(
    schema: Schema,
    plan: NormalizedQueryPlan<unknown>,
    options: StandReadOptions,
    readSide?: ReadSideContext,
  ): Promise<readonly StandReadResult<Schema>[]> {
    const finish = this.#beginPublicOperation();
    try {
      const captured = Stand.#snapshotRead(options, readSide);
      const copiedPlan = ReadSideMessages.copy(plan);
      const registration = this.#registration(schema, "read", readSide === undefined);
      const tenantId = await this.#checkedTenantId(captured.tenantId);
      const results = await this.#queryCurrent(
        registration,
        copiedPlan,
        tenantId,
        captured.readSide?.signal,
      );
      return await this.#filteredResults(
        registration.schema,
        results,
        {
          ...captured,
          ...(tenantId === undefined ? {} : { tenantId }),
        },
        { kind: "direct", plan: copiedPlan },
      );
    } finally {
      finish();
    }
  }

  /**
   * Reads current records within one storage lease and decodes visible states.
   *
   * @typeParam Schema Registered state schema.
   * @param registration State registration.
   * @param plan Detached normalized query plan.
   * @param tenantId Effective tenant.
   * @param signal Current request cancellation.
   * @returns Decoded current state records.
   */
  async #queryCurrent<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    plan: NormalizedQueryPlan<unknown>,
    tenantId: TenantId | undefined,
    signal?: AbortSignal,
  ): Promise<StandReadResult<Schema>[]> {
    const storage = this.#leaseCurrent(registration, tenantId);
    try {
      signal?.throwIfAborted();
      const stored = await storage.current.query(plan, signal);
      signal?.throwIfAborted();
      return stored
        .map((entry) => this.#entryResult(registration, entry.record))
        .filter((result): result is StandReadResult<Schema> => result !== undefined);
    } finally {
      storage.release();
    }
  }

  /**
   * Detaches mutable caller facts before storage admission can await.
   *
   * @param options Direct or service read options.
   * @returns Stable tenant and invocation facts, retaining the live cancellation signal.
   */
  static #snapshotRead(options: StandReadOptions, side?: ReadSideContext): CapturedStandRead {
    const { signal, producingContext, effectiveTenant, parent, field, ...facts } = side ?? {};
    void producingContext;
    void effectiveTenant;
    void parent;
    void field;
    return {
      ...(options.tenantId === undefined
        ? {}
        : { tenantId: clone(TenantIdSchema, options.tenantId) }),
      readSide: {
        ...(side === undefined ? {} : ReadSideMessages.copy(facts)),
        ...(options.actorContext === undefined
          ? {}
          : { actorContext: clone(ActorContextSchema, options.actorContext) }),
        ...(options.reader === undefined ? {} : snapshotTrustedReader(options.reader)),
        ...((signal ?? options.signal) === undefined ? {} : { signal: signal ?? options.signal }),
      } as ReadSideContext,
    };
  }

  /**
   * Applies this context's outward read policy after storage has been released.
   *
   * @typeParam Schema Registered state schema.
   * @param schema State schema selected by the read.
   * @param result Captured state and durable version.
   * @param options Tenant and service read facts.
   * @param operation Actual direct operation when no service request is present.
   * @returns Detached visible state with its unchanged version, or no state.
   */
  async #filteredResult<Schema extends MessageSchema>(
    schema: Schema,
    result: StandReadResult<Schema> | undefined,
    options: CapturedStandRead,
    operation: ReadSideOperation,
  ): Promise<StandReadResult<Schema> | undefined> {
    options.readSide?.signal?.throwIfAborted();
    if (result === undefined) return undefined;
    const filters = standReadFilters.get(this);
    if (filters === undefined) return result;
    const producer = standProducingContexts.get(this);
    const context: ReadSideContext = {
      ...(options.readSide ?? {}),
      operation: options.readSide?.operation ?? operation,
      ...(producer === undefined ? {} : { producingContext: producer }),
      ...(options.tenantId === undefined ? {} : { effectiveTenant: options.tenantId }),
    };
    const state = await filters.apply(schema, result.state, context);
    options.readSide?.signal?.throwIfAborted();
    return state === null ? undefined : { ...result, state };
  }

  /**
   * Applies outward policy in stored query order without replenishing removed records.
   *
   * @typeParam Schema Registered state schema.
   * @param schema State schema selected by the read.
   * @param results Captured stored states and durable versions.
   * @param options Tenant and service read facts.
   * @param operation Actual direct query when no service request is present.
   * @returns Surviving visible records in their original order.
   */
  async #filteredResults<Schema extends MessageSchema>(
    schema: Schema,
    results: readonly StandReadResult<Schema>[],
    options: CapturedStandRead,
    operation: ReadSideOperation,
  ): Promise<readonly StandReadResult<Schema>[]> {
    options.readSide?.signal?.throwIfAborted();
    if (!standReadFilters.has(this)) return results;
    const visible: StandReadResult<Schema>[] = [];
    for (const result of results) {
      options.readSide?.signal?.throwIfAborted();
      const next = await this.#filteredResult(schema, result, options, operation);
      if (next !== undefined) visible.push(next);
    }
    options.readSide?.signal?.throwIfAborted();
    return visible;
  }

  /**
   * Clears all stored states and durable version metadata for one known state schema.
   *
   * The local `BoundedContext.catchUpReadSide()` reset/dispatch
   * helper uses this to reset one Projection state type for the selected tenant
   * slice.
   *
   * @param schema The registered entity state schema to clear.
   * @param options The tenant slice to clear.
   * @returns The number of state records marked deleted.
   */
  async clear(schema: MessageSchema, options: StandReadOptions = {}): Promise<number> {
    const finish = this.#beginOperation();

    try {
      const registration = this.#registration(schema, "clear");
      const tenantId = await this.#checkedTenantId(options.tenantId);
      const storage = this.#leaseCurrent(registration, tenantId);
      try {
        const entries = await storage.current.query({
          candidateLimit: 10_000,
        });
        const ids = entries.map((entry) => entry.id);
        for (const id of ids) {
          const stored = await storage.current.read(id);
          if (stored !== undefined) {
            const value = EntityRecords.unpack(registration.schema, stored);
            await storage.current.write(
              EntityRecords.pack(registration.schema, id, value.state, value.versionMessage, {
                archived: value.archived,
                deleted: true,
              }),
            );
          }
        }
        return ids.length;
      } finally {
        storage.release();
      }
    } finally {
      finish();
    }
  }

  /**
   * Records one latest entity state and delivers an update to matching subscribers.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param state The latest entity state to store.
   * @param options The tenant, version, and lifecycle metadata to store.
   * @returns A promise that resolves after the state update is stored.
   */
  async update<Schema extends MessageSchema>(
    schema: Schema,
    state: MessageShape<Schema>,
    options: StandUpdateOptions = {},
  ): Promise<void> {
    const prepared = await this.#prepareUpdate(schema, state, options);
    try {
      await prepared.write();
      prepared.notify();
    } catch (error) {
      prepared.cancel();
      throw error;
    }
  }

  /**
   * Prepares a repository update without notifying subscribers yet.
   *
   * @typeParam Schema The state message schema.
   * @param schema Registered state schema.
   * @param state State to persist.
   * @param options Tenant and version metadata.
   * @param metadata Repository-validated metadata for this schema, when available.
   * @returns Deferred write and notification actions.
   */
  async #deferUpdate<Schema extends MessageSchema>(
    schema: Schema,
    state: MessageShape<Schema>,
    options: StandUpdateOptions,
    metadata?: EntityMetadata,
  ): Promise<DeferredStandUpdate> {
    return await this.#prepareUpdate(schema, state, options, metadata);
  }

  /**
   * Reserves storage and captures subscribers for one state update.
   *
   * @typeParam Schema The state message schema.
   * @param schema Registered state schema.
   * @param state State to persist.
   * @param options Tenant and version metadata.
   * @param metadata Repository-validated metadata for this schema, when available.
   * @returns Prepared write with cleanup actions.
   */
  async #prepareUpdate<Schema extends MessageSchema>(
    schema: Schema,
    state: MessageShape<Schema>,
    options: StandUpdateOptions,
    metadata?: EntityMetadata,
  ): Promise<PreparedStandUpdate> {
    const onFinish = this.#beginOperation();
    let storage: CurrentStorageLease | undefined;
    let releaseUpdate: (() => void) | undefined;
    try {
      const registration = this.#registration(schema, "update");
      Stand.#requireUpdateMetadata(registration, metadata);
      const snapshot = Stand.#snapshotUpdateOptions(options);
      const stateCopy = clone(schema, state);
      const tenantId = await this.#checkedTenantId(options.tenantId);
      const id = Stand.#readStateId(stateCopy, registration);
      releaseUpdate = await this.#reserveUpdate(registration, tenantId, id, metadata);
      storage = this.#leaseCurrent(registration, tenantId);
      const previousState = await this.#previousUpdateState(registration, tenantId, id, storage);
      return this.#preparedUpdate(
        registration,
        { id, previousState, state: stateCopy, tenantId, version: snapshot.version },
        snapshot,
        metadata,
        storage,
        () => {
          Stand.#finishUpdate(releaseUpdate, onFinish);
        },
      );
    } catch (error) {
      storage?.release();
      Stand.#finishUpdate(releaseUpdate, onFinish);
      throw error;
    }
  }

  /**
   * Checks repository metadata before preparing the state update.
   *
   * @param registration Registered state metadata.
   * @param metadata Repository metadata, when supplied.
   */
  static #requireUpdateMetadata(registration: Registration, metadata?: EntityMetadata): void {
    if (metadata !== undefined && metadata.schema !== registration.schema)
      throw new Error("Repository metadata does not match the Entity state schema.");
  }

  /**
   * Releases the update reservation and completes its tracked Stand operation.
   *
   * @param onReleaseUpdate Per-Entity reservation release, when acquired.
   * @param onFinish Completes the tracked Stand operation.
   */
  static #finishUpdate(onReleaseUpdate: (() => void) | undefined, onFinish: () => void): void {
    onReleaseUpdate?.();
    onFinish();
  }

  /**
   * Keeps one Entity's previous-state read and commit in notification order.
   *
   * @param registration State metadata.
   * @param tenantId Tenant for the state.
   * @param id Entity identifier.
   * @param metadata Repository-validated identifier metadata, when available.
   * @returns A release action for notification or cancellation.
   */
  async #reserveUpdate(
    registration: Registration,
    tenantId: TenantId | undefined,
    id: unknown,
    metadata?: EntityMetadata,
  ): Promise<() => void> {
    const packed =
      metadata === undefined
        ? EntityIds.pack(registration.schema, id)
        : EntityIds.packField(metadata.idField.descriptor, id);
    const key = JSON.stringify([
      registration.typeUrl,
      this.#tenantKey(tenantId),
      Buffer.from(toBinary(AnySchema, packed)).toString("base64"),
    ]);
    const previous = this.#pendingUpdates.get(key);
    const settled = Promise.withResolvers<undefined>();
    this.#pendingUpdates.set(key, settled.promise);
    await previous;
    return () => {
      if (this.#pendingUpdates.get(key) === settled.promise) this.#pendingUpdates.delete(key);
      settled.resolve(undefined);
    };
  }

  /**
   * Copies mutable Version and lifecycle input before update preparation awaits.
   * @param options Update metadata supplied by the caller.
   * @returns Detached metadata for packing and notification.
   */
  static #snapshotUpdateOptions(options: StandUpdateOptions): StandUpdateOptions {
    return {
      ...(options.version === undefined ? {} : { version: clone(VersionSchema, options.version) }),
      ...(options.lifecycle === undefined ? {} : { lifecycle: { ...options.lifecycle } }),
    };
  }

  /**
   * Reads the previous state only when a subscriber in this tenant needs it.
   * @typeParam Schema Registered state schema.
   * @param registration Registered state metadata.
   * @param tenantId Tenant for this update.
   * @param id Entity identifier.
   * @param storage Leased current-record storage.
   * @returns Previous state when a matching subscriber exists.
   */
  async #previousUpdateState<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    tenantId: TenantId | undefined,
    id: unknown,
    storage: CurrentStorageLease,
  ): Promise<MessageShape<Schema> | undefined> {
    if (!this.#hasTenantSubscribers(registration, tenantId)) return undefined;
    const previous = await storage.current.read(id);
    return previous === undefined
      ? undefined
      : (EntityRecords.unpack(registration.schema, previous).state as MessageShape<Schema>);
  }

  /**
   * Captures the deferred write and subscriber notification actions.
   * @typeParam Schema Registered state schema.
   * @param registration Registered state metadata.
   * @param update Detached state update for subscribers.
   * @param options Version and lifecycle metadata to persist.
   * @param metadata Repository-validated metadata for this schema, when available.
   * @param storage Leased current-record storage.
   * @param onFinish Completes the Stand operation.
   * @returns Deferred actions for persistence and notification.
   */
  #preparedUpdate<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    update: PendingStandUpdate<Schema>,
    options: StandUpdateOptions,
    metadata: EntityMetadata | undefined,
    storage: CurrentStorageLease,
    onFinish: () => void,
  ): PreparedStandUpdate {
    const subscribers = [
      ...this.#tenantSubscribers(registration, this.#tenantKey(update.tenantId)),
    ];
    const record = EntityRecords.pack(
      registration.schema,
      update.id,
      update.state,
      options.version ?? 0n,
      options.lifecycle ?? { archived: false, deleted: false },
      metadata?.idField,
    );
    const settle = Stand.#settleUpdate(storage, onFinish);
    return Object.freeze({
      cancel: settle,
      record,
      write: () => storage.current.write(record),
      notify: () => {
        try {
          this.#notify(registration, update, subscribers);
        } finally {
          settle();
        }
      },
    });
  }

  /**
   * Closes a deferred update's lease and operation at most once.
   * @param storage Leased current-record storage.
   * @param onFinish Completes the Stand operation.
   * @returns Idempotent cleanup action.
   */
  static #settleUpdate(storage: CurrentStorageLease, onFinish: () => void): () => void {
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      storage.release();
      onFinish();
    };
  }

  /**
   * Repository-only full current-record read, including lifecycle metadata.
   *
   * @typeParam Schema The registered state schema.
   * @param schema Registered state schema.
   * @param id Entity ID to read.
   * @param options Tenant selection.
   * @returns Current stored state and lifecycle, if present.
   */
  async #readCurrent<Schema extends MessageSchema>(
    schema: Schema,
    id: unknown,
    options: StandReadOptions,
  ): Promise<StandCurrentRecord<Schema> | undefined> {
    const finish = this.#beginOperation();
    try {
      const registration = this.#registration(schema, "read");
      const tenantId = await this.#checkedTenantId(options.tenantId);
      const storage = this.#leaseCurrent(registration, tenantId);
      try {
        const stored = await storage.current.read(id);
        if (stored === undefined) return undefined;
        const value = EntityRecords.unpack(registration.schema, stored);
        return Object.freeze({
          state: clone(schema, value.state as MessageShape<Schema>),
          versionMessage: clone(VersionSchema, value.versionMessage),
          version: value.version,
          archived: value.archived,
          deleted: value.deleted,
        });
      } finally {
        storage.release();
      }
    } finally {
      finish();
    }
  }

  /**
   * Checks the same registration, tenant, and admission rules before a combined provider read.
   *
   * @param schema Registered state schema.
   * @param options Tenant selection.
   * @returns Completion after read admission without a data retrieval.
   */
  async #admitCurrent(schema: MessageSchema, options: StandReadOptions): Promise<void> {
    const finish = this.#beginOperation();
    try {
      this.#registration(schema, "read");
      await this.#checkedTenantId(options.tenantId);
    } finally {
      finish();
    }
  }

  /**
   * Subscribes to in-process updates for one registered state schema.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The registered entity state schema.
   * @param observer Receives serial visible updates and one terminal local fault.
   * @param options Tenant, trusted facts, and cancellation.
   * @returns A handle that invalidates pending and active delivery.
   * @throws If the registered Entity state is internal to its Bounded Context.
   */
  subscribe<Schema extends MessageSchema>(
    schema: Schema,
    observer: StandObserver<Schema>,
    options: StandSubscribeOptions = {},
  ): StandSubscription {
    this.#requireOpen();
    Stand.#requireObserver(observer);
    const registration = this.#registration(schema, "subscribe", true);
    const tenantKey = this.#tenantKey(options.tenantId);
    const delivery = this.#subscribeDelivery(schema, observer, options, registration, tenantKey);

    return Object.freeze({
      /**
       * Reports whether this subscription handle has stopped delivering.
       */
      get closed() {
        return delivery.closed;
      },

      /**
       * Detaches the subscriber and stops future local deliveries.
       */
      unsubscribe() {
        delivery.close();
      },
    });
  }

  /**
   * Rejects a raw callback or malformed JavaScript observer before registration.
   *
   * @param observer The runtime value supplied for direct delivery.
   */
  static #requireObserver(observer: unknown): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      !("next" in observer) ||
      typeof observer.next !== "function" ||
      !("error" in observer) ||
      typeof observer.error !== "function"
    )
      throw new TypeError("Stand.subscribe requires an observer with next and error callbacks.");
  }

  /**
   * Captures the subscriber's read facts and attaches its independent delivery queue.
   *
   * @typeParam Schema The registered state schema.
   * @param schema The state schema selected by the caller.
   * @param observer Receives visible updates or one terminal local fault.
   * @param options Trusted reader, tenant, and cancellation at subscribe time.
   * @param registration The Stand registration for this state schema.
   * @param tenantKey The normalized tenant slice for delivery.
   * @returns The subscriber's serial delivery queue.
   */
  #subscribeDelivery<Schema extends MessageSchema>(
    schema: Schema,
    observer: StandObserver<Schema>,
    options: StandSubscribeOptions,
    registration: Registration<Schema>,
    tenantKey: string,
  ): StandDirectDelivery<Schema> {
    const captured = Stand.#snapshotRead(options);
    const producingContext = standProducingContexts.get(this);
    const attachment: { subscriber?: Subscriber<Schema> } = {};
    const delivery = new StandDirectDelivery(
      schema,
      observer,
      standReadFilters.get(this),
      {
        ...captured.readSide,
        operation: { kind: "direct", subscription: { typeUrl: registration.typeUrl } },
        ...(captured.tenantId === undefined ? {} : { effectiveTenant: captured.tenantId }),
        ...(producingContext === undefined ? {} : { producingContext }),
      },
      this.#subscriptionQueueCapacity,
      () => {
        if (attachment.subscriber !== undefined)
          registration.subscribers.delete(attachment.subscriber);
      },
      options.signal,
    );
    attachment.subscriber = Object.freeze({ tenantKey, delivery });
    if (!delivery.closed) registration.subscribers.add(attachment.subscriber);
    return delivery;
  }

  /**
   * Closes direct subscriptions and rejects later Stand operations.
   *
   * Close is idempotent. New operations are rejected once close begins, and the
   * close promise waits for already accepted direct reads/updates to finish
   * before clearing subscriptions and version metadata.
   *
   * @returns A promise that settles after the stand closes.
   *
   */
  close(): Promise<void> {
    this.#closedPromise ??= this.#closeOnce();
    return this.#closedPromise;
  }

  /**
   * Drains accepted Stand work, closes subscriptions, and releases Entity handles.
   */
  async #closeOnce(): Promise<void> {
    this.#closing = true;
    await Promise.all([...this.#inFlight]);
    for (const registration of this.#registrations.values()) {
      for (const subscriber of registration.subscribers) subscriber.delivery.close();
      registration.subscribers.clear();
    }
    const errors: unknown[] = this.#handleCloseErrors.splice(0);
    let omittedErrors = this.#omittedHandleCloseErrors;
    this.#omittedHandleCloseErrors = 0;
    for (const handle of this.#entityHandles.values()) {
      try {
        handle.close();
      } catch (error) {
        if (errors.length < HANDLE_CLOSE_ERROR_LIMIT) errors.push(error);
        else omittedErrors++;
      }
    }
    this.#entityHandles.clear();
    this.#closed = true;
    if (omittedErrors > 0) {
      errors.push(new Error(`${String(omittedErrors)} additional entity handle close failures.`));
    }
    if (errors.length > 0) throw new AggregateError(errors, "Stand close failed.");
  }

  /**
   * Resolves a registered state type for a Stand operation.
   *
   * @typeParam Schema The requested state schema.
   * @param schema State schema to resolve.
   * @param operation Operation named in an unknown-type error.
   * @param publicAccess Whether the caller is using a public Stand operation.
   * @returns The matching registration.
   */
  #registration<Schema extends MessageSchema>(
    schema: Schema,
    operation: string,
    publicAccess = false,
  ): Registration<Schema> {
    this.#requireOpen();
    const typeUrl = TypeUrls.derive(schema);
    const registration = this.#registrations.get(typeUrl);
    if (registration === undefined) {
      throw new StandStateTypeError(typeUrl, operation);
    }

    if (publicAccess && MessageAccess.isInternal(registration.schema))
      throw new Error(
        `Stand cannot ${operation} internal Entity state "${registration.schema.typeName}" in "${this.#context.name}".`,
      );
    return registration as Registration<Schema>;
  }

  /**
   * Reuses single-tenant storage or opens a temporary multitenant Entity handle.
   */
  #leaseCurrent(registration: Registration, tenantId: TenantId | undefined): CurrentStorageLease {
    if (this.#context.multitenant) {
      return this.#lease(
        Stand.#openStorage(
          this.#storageFactory,
          standEntityStorageDescriptor(
            this.#storageContext(tenantId),
            registration.schema,
            registration.columns,
          ),
        ),
        true,
      );
    }
    const key = registration.typeUrl;
    const existing = this.#entityHandles.get(key);
    if (existing !== undefined) return this.#lease(existing, false);
    const handle = Stand.#openStorage(
      this.#storageFactory,
      standEntityStorageDescriptor(
        this.#storageContext(tenantId),
        registration.schema,
        registration.columns,
      ),
    );
    this.#entityHandles.set(key, handle);
    return this.#lease(handle, false);
  }

  /**
   * Returns a release callback for a current-state storage handle.
   */
  #lease(
    handle: {
      readonly current: EntityRecordStorage<unknown>;

      /**
       * Releases this provider storage handle when the read ends.
       */
      close(): void;
    },
    releaseAfterOperation: boolean,
  ): CurrentStorageLease {
    let released = false;
    return {
      current: handle.current,
      release: () => {
        if (released) return;
        released = true;
        if (releaseAfterOperation) {
          try {
            handle.close();
          } catch (error) {
            if (this.#handleCloseErrors.length < HANDLE_CLOSE_ERROR_LIMIT) {
              this.#handleCloseErrors.push(error);
            } else {
              this.#omittedHandleCloseErrors++;
            }
          }
        }
      },
    };
  }

  /**
   * Decodes a complete current state and its version.
   *
   * @typeParam Schema The decoded state schema.
   * @param registration State registration.
   * @param current Stored Entity record.
   * @returns Current state and version unless deleted.
   */
  #entryResult<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    current: EntityRecord,
  ): StandReadResult<Schema> | undefined {
    const value = EntityRecords.unpack(registration.schema, current);
    if (value.deleted) return undefined;
    const version =
      value.version === 0n && value.versionMessage.timestamp === undefined
        ? undefined
        : value.versionMessage;

    return Object.freeze({
      state: clone(registration.schema, value.state as MessageShape<Schema>),
      ...(version === undefined ? {} : { version: clone(VersionSchema, version) }),
    });
  }

  /**
   * Decodes a complete current record.
   *
   * @typeParam Schema The decoded state schema.
   * @param registration State registration.
   * @param current Stored Entity record.
   * @returns Current state and version unless deleted.
   */
  #currentResult<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    current: EntityRecord,
  ): StandReadResult<Schema> | undefined {
    return this.#entryResult(registration, current);
  }

  /**
   * Delivers one state update to the captured tenant subscribers.
   *
   * @typeParam Schema The updated state schema.
   * @param registration State registration.
   * @param input State and lifecycle details for the notification.
   * @param captured Subscribers captured before persistence, if available.
   */
  #notify<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    input: {
      readonly id: unknown;
      readonly previousState: MessageShape<Schema> | undefined;
      readonly state: MessageShape<Schema>;
      readonly tenantId: TenantId | undefined;
      readonly version: Version | undefined;
    },
    captured?: readonly Subscriber<Schema>[],
  ): void {
    const tenantKey = this.#tenantKey(input.tenantId);
    const subscribers = captured ?? this.#tenantSubscribers(registration, tenantKey);

    for (const subscriber of subscribers) {
      subscriber.delivery.admit(Stand.#createUpdate(registration, input));
    }
  }

  /**
   * Creates the subscription partition key for the selected tenant.
   */
  #tenantKey(tenantId: TenantId | undefined): string {
    const selected = this.#tenantId(tenantId);
    return selected === undefined ? "__single__" : String(TenantBoundary.from(selected).key);
  }

  /**
   * Checks whether a registered Entity state has subscribers in this tenant slice.
   */
  #hasTenantSubscribers(registration: Registration, tenantId: TenantId | undefined): boolean {
    const tenantKey = this.#tenantKey(tenantId);

    for (const subscriber of registration.subscribers) {
      if (subscriber.tenantKey === tenantKey) {
        return true;
      }
    }

    return false;
  }

  /**
   * Lists subscribers for the selected state type and tenant.
   *
   * @typeParam Schema The state schema.
   * @param registration State registration.
   * @param tenantKey Tenant key to match.
   * @returns Matching subscribers.
   */
  #tenantSubscribers<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    tenantKey: string,
  ): Subscriber<Schema>[] {
    return [...registration.subscribers].filter((subscriber) => subscriber.tenantKey === tenantKey);
  }

  /**
   * Validates and detaches the tenant ID required by this Stand's tenancy mode.
   */
  #tenantId(tenantId: TenantId | undefined): TenantId | undefined {
    if (!this.#context.multitenant) {
      if (tenantId !== undefined) {
        throw new Error(`Single-tenant Stand "${this.#context.name}" does not accept tenantId.`);
      }
      return undefined;
    }

    if (tenantId === undefined) {
      throw new Error(`Multitenant Stand "${this.#context.name}" requires tenantId.`);
    }

    return TenantBoundary.from(tenantId).tenantId;
  }

  /**
   * Validates shape and awaits live membership before leasing a storage handle.
   *
   * @param tenantId Selected tenant identity.
   * @returns Detached selected tenant identity, when applicable.
   */
  async #checkedTenantId(tenantId: TenantId | undefined): Promise<TenantId | undefined> {
    const selected = this.#tenantId(tenantId);
    await standAdmissions.get(this)?.(selected);
    return selected;
  }

  /**
   * Builds the provider storage scope for a validated tenant selection.
   */
  #storageContext(tenantId: TenantId | undefined): StorageContext {
    if (!this.#context.multitenant) {
      this.#tenantId(tenantId);
      return Object.freeze({ name: this.#context.name, multitenant: false });
    }
    if (tenantId === undefined) {
      throw new Error(`Multitenant Stand "${this.#context.name}" requires tenantId.`);
    }
    return Object.freeze({
      name: this.#context.name,
      multitenant: true,
      tenantId: TenantBoundary.from(tenantId).tenantId,
    });
  }

  /**
   * Rejects a new operation once Stand closing has begun.
   */
  #requireOpen(): void {
    if (this.#closing || this.#closed) {
      throw new Error("Stand is closed.");
    }
  }

  /**
   * Tracks an accepted operation and returns its completion callback.
   */
  #beginOperation(): () => void {
    this.#requireOpen();
    let finish: (() => void) | undefined;
    const operation = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#inFlight.add(operation);

    return () => {
      this.#inFlight.delete(operation);
      finish?.();
    };
  }

  /**
   * Admits an external read before repository operations can continue internally.
   * @returns Completion callback for the tracked read.
   */
  #beginPublicOperation(): () => void {
    this.#requireOpen();
    standPublicAdmissions.get(this)?.();
    return this.#beginOperation();
  }

  /**
   * Clones a state update before delivering it to subscribers.
   *
   * @typeParam Schema The updated state schema.
   * @param registration State registration.
   * @param input State and version values to clone.
   * @returns Immutable update snapshot.
   */
  static #createUpdate<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    input: {
      readonly id: unknown;
      readonly previousState: MessageShape<Schema> | undefined;
      readonly state: MessageShape<Schema>;
      readonly tenantId: TenantId | undefined;
      readonly version: Version | undefined;
    },
  ): StandSourceUpdate<Schema> {
    const version = input.version === undefined ? undefined : clone(VersionSchema, input.version);
    return Object.freeze({
      typeUrl: registration.typeUrl,
      id: Stand.#cloneValue(input.id),
      ...(input.previousState === undefined
        ? {}
        : { previousState: clone(registration.schema, input.previousState) }),
      state: clone(registration.schema, input.state),
      ...(version === undefined ? {} : { version }),
      ...(input.tenantId === undefined ? {} : { tenantId: clone(TenantIdSchema, input.tenantId) }),
    });
  }

  /**
   * Extracts the registered Entity ID field from a state update.
   */
  static #readStateId(
    state: Message,
    registration: Pick<Registration, "schema" | "typeUrl" | "idField">,
  ): unknown {
    const id = (state as Record<string, unknown>)[registration.idField];
    if (id === undefined || id === null) {
      throw new Error(`Stand state "${registration.schema.typeName}" requires ID field.`);
    }
    return id;
  }

  /**
   * Detaches a structured storage value before returning it to a caller.
   */
  static #cloneValue(value: unknown): unknown {
    return typeof value === "object" && value !== null ? globalThis.structuredClone(value) : value;
  }

  /**
   * Translates a supported RecordQuery into the normalized storage query plan.
   */
  static #legacyPlan(query: RecordQuery<unknown>): NormalizedQueryPlan<unknown> {
    RecordQuery.validate(query);
    if (query.after !== undefined) {
      throw new Error("Stand query continuations require the normalized entity query API.");
    }
    const predicates = [
      ...(query.ids === undefined ? [] : [{ kind: "ids" as const, ids: query.ids }]),
      ...(query.filters ?? []).map((filter) => ({
        kind: "comparison" as const,
        column: filter.column,
        operator: "equal" as const,
        value: filter.value,
      })),
    ];
    return {
      ...(predicates.length === 0
        ? {}
        : {
            predicate:
              predicates.length === 1 ? predicates[0] : { kind: "all" as const, predicates },
          }),
      ...(query.sort === undefined
        ? {}
        : {
            order: query.sort
              .map((sort) => ({ field: sort.field, direction: sort.direction ?? "asc" }))
              .map(({ field, direction }) => ({ column: field, direction })),
          }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      candidateLimit: 10_000,
    };
  }

  /**
   * Opens the storage provider's Entity-record seam.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param factory Provider factory.
   * @param input Entity storage descriptor.
   * @returns Current-record storage and close handle.
   */
  static #openStorage<I, S extends Message>(
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): {
    readonly current: EntityRecordStorage<I>;

    /**
     * Closes the provider's Entity-record storage handle.
     */
    close(): void;
  } {
    const candidate = factory as StorageFactory & Partial<EntityStorageFactory>;
    if (candidate.createEntityStorage === undefined) {
      throw new Error("StorageFactory does not provide the required entity-record storage seam.");
    }
    return candidate.createEntityStorage(input);
  }

  /**
   * Freezes a detached name and tenancy mode for storage configuration.
   */
  static #cloneContext(context: StorageMode): StorageMode {
    return Object.freeze({ name: context.name, multitenant: context.multitenant });
  }
}

/**
 * Provider seam for Entity record storage.
 */
interface EntityStorageFactory {
  /**
   * Opens current-record storage for one Entity state type.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Entity storage descriptor.
   * @returns Storage and a close handle.
   */
  createEntityStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): {
    readonly current: EntityRecordStorage<I>;

    /**
     * Closes the opened Entity storage handle.
     */
    close(): void;
  };
}

/**
 * Current-record storage with one idempotent release action.
 */
interface CurrentStorageLease {
  readonly current: EntityRecordStorage<unknown>;

  /**
   * Closes the storage handle after the operation.
   */
  release(): void;
}

/**
 * Deferred state update actions used by repository transactions.
 */
interface DeferredStandUpdate {
  /**
   * Validated, encoded state record captured before the repository commit.
   */
  readonly record: EntityRecord;

  /**
   * Delivers the persisted update to subscribers.
   */
  notify(): void;

  /**
   * Cancels the update without subscriber delivery.
   */
  cancel(): void;
}

/**
 * Deferred update that can first persist the current record.
 */
interface PreparedStandUpdate extends DeferredStandUpdate {
  /**
   * Persists the prepared state record.
   *
   * @returns Completion of persistence.
   */
  write(): Promise<void>;
}

/**
 * Repository-facing stored state and lifecycle.
 *
 * @typeParam Schema State schema.
 */
interface StandCurrentRecord<Schema extends MessageSchema> {
  readonly state: MessageShape<Schema>;

  /**
   * Complete persisted envelope used for storage compare-and-set.
   */
  readonly versionMessage: Version;
  readonly version: bigint;
  readonly archived: boolean;
  readonly deleted: boolean;
}

/**
 * Repository-only bridge to Stand operations.
 */
interface StandAccess {
  /**
   * Applies current-read registration and tenant checks before a combined Agent load.
   *
   * @param stand Producing Bounded Context Stand.
   * @param schema Registered Agent state schema.
   * @param options Tenant selection.
   * @returns Completion after read admission.
   */
  admitCurrent(stand: Stand, schema: MessageSchema, options: StandReadOptions): Promise<void>;

  /**
   * Reads a framework-routed Query with its actual operation metadata.
   * @typeParam Schema Registered state schema.
   * @param stand Producing context's Stand.
   * @param schema Registered state schema.
   * @param plan Normalized routed query plan.
   * @param options Admitted tenant and trusted facts.
   * @param readSide Actual service or handler Query context.
   * @returns Surviving versioned states.
   */
  queryPlanVersioned<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    plan: NormalizedQueryPlan<unknown>,
    options: StandReadOptions,
    readSide: ReadSideContext,
  ): Promise<readonly StandReadResult<Schema>[]>;

  /**
   * Binds the Bounded Context that built this outward Stand.
   *
   * @param stand Outward read facade.
   * @param context Actual producing Bounded Context.
   */
  bindProducingContext(stand: Stand, context: BoundedContext): void;

  /**
   * Applies this context's outward policy to a retained domain state.
   *
   * @typeParam Schema Declared domain state schema.
   * @param stand Context whose policies apply.
   * @param schema Registered state schema.
   * @param state Detached state returned by history storage.
   * @param context Actual history request and trusted invocation facts.
   * @returns Visible state or null when removed.
   */
  filterState<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    state: MessageShape<Schema>,
    context: ReadSideContext,
  ): Promise<MessageShape<Schema> | null>;

  /**
   * Applies this context's outward policy to a retained Event's domain payload.
   *
   * @param stand Context whose policies apply.
   * @param event Retained framework envelope.
   * @param context Actual history request and trusted invocation facts.
   * @returns Envelope with visible payload, or null when removed.
   */
  filterEvent(stand: Stand, event: Event, context: ReadSideContext): Promise<Event | null>;

  /**
   * Processes one already-matched native delivery using this Stand's BC policies.
   *
   * @param stand Producing context's Stand.
   * @param update Original matched delivery update.
   * @param context Verified current subscription context.
   * @returns Visible update, or null when all domain data was removed.
   */
  filterSubscription(
    stand: Stand,
    update: SubscriptionUpdate,
    context: ReadSideContext,
  ): Promise<SubscriptionUpdate | null>;

  /**
   * Attaches this context's ordered read policies before public reads begin.
   *
   * @param stand Context read facade.
   * @param filters Application policies selected by its builder.
   */
  installReadFilters(stand: Stand, filters: readonly ReadSideFilter<MessageSchema>[]): void;

  /**
   * Sets the immediate external read admission check.
   *
   * @param stand Context Stand.
   * @param onAdmit Synchronous external admission check.
   */
  setPublicAdmission(stand: Stand, onAdmit: () => void): void;

  /**
   * Sets receiving-context admission before Entity record work.
   *
   * @param stand Context Stand.
   * @param onAdmit Checks current membership.
   */
  setAdmission(stand: Stand, onAdmit: (tenantId: TenantId | undefined) => Promise<void>): void;

  /**
   * Finds observer metadata for a registered type URL.
   *
   * @param stand Stand to inspect.
   * @param typeUrl State type URL, when present.
   * @returns Observer metadata, if registered.
   */
  observedState(stand: Stand, typeUrl: string | undefined): StandObservedState | undefined;

  /**
   * Registers an in-process state observer for a subscription.
   *
   * @param stand Stand supplying the state type.
   * @param subscription Subscription definition.
   * @param state Registered state metadata.
   * @param systemEventBus Bus receiving observer output.
   * @param targetIndex Index of the observed Topic target.
   * @param onUpdate Callback for subscription updates.
   * @returns The subscription handle, if installed.
   */
  observeState(
    stand: Stand,
    subscription: Subscription,
    state: StandObservedState,
    systemEventBus: EventBus,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex: number,
  ): EventSubscription | undefined;

  /**
   * Reads a complete current state record for repository restoration.
   *
   * @typeParam Schema The registered state schema.
   * @param stand Stand to read.
   * @param schema Registered state schema.
   * @param id Entity ID to read.
   * @param options Tenant selection.
   * @returns Stored state and lifecycle, if present.
   */
  readCurrent<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    id: unknown,
    options: StandReadOptions,
  ): Promise<StandCurrentRecord<Schema> | undefined>;

  /**
   * Prepares a repository update for deferred notification.
   *
   * @typeParam Schema The registered state schema.
   * @param stand Stand to update.
   * @param schema Registered state schema.
   * @param state New state value.
   * @param options Tenant and version metadata.
   * @param metadata Repository-validated metadata for this schema, when available.
   * @returns Deferred update actions.
   */
  deferUpdate<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    state: MessageShape<Schema>,
    options: StandUpdateOptions,
    metadata?: EntityMetadata,
  ): Promise<DeferredStandUpdate>;
}

/**
 * Defines the repository-only persistence seam that defers subscriber delivery.
 *
 * @internal
 */
export const standAccess: StandAccess = Object.freeze({
  /**
   * Applies current-read admission without retrieving a second data record.
   *
   * @param stand Producing Bounded Context Stand.
   * @param schema Registered Agent state schema.
   * @param options Tenant selection.
   * @returns Completion after admission.
   */
  admitCurrent(stand: Stand, schema: MessageSchema, options: StandReadOptions): Promise<void> {
    const admit = currentAdmissions.get(stand);
    if (admit === undefined)
      throw new TypeError("Stand current admission requires a Stand instance.");
    return admit(schema, options);
  },

  /**
   * Forwards trusted routed Query context to the private Stand read path.
   * @typeParam Schema Registered state schema.
   * @param stand Producing context's Stand.
   * @param schema Registered state schema.
   * @param plan Normalized routed query plan.
   * @param options Admitted tenant and trusted facts.
   * @param readSide Actual service or handler Query context.
   * @returns Surviving versioned states.
   */
  queryPlanVersioned<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    plan: NormalizedQueryPlan<unknown>,
    options: StandReadOptions,
    readSide: ReadSideContext,
  ): Promise<readonly StandReadResult<Schema>[]> {
    const read = routedQueryPlans.get(stand);
    if (read === undefined) throw new Error("Stand routed read is unavailable.");
    return read(schema, plan, options, readSide);
  },

  /**
   * Associates actual context identity with direct and historical outward reads.
   *
   * @param stand Context Stand.
   * @param context Built Bounded Context.
   */
  bindProducingContext(stand: Stand, context: BoundedContext): void {
    standProducingContexts.set(stand, context);
  },

  /**
   * Applies a history state policy after the physical history read.
   *
   * @typeParam Schema Registered domain schema.
   * @param stand Context read facade.
   * @param schema Historical state schema.
   * @param state Captured state.
   * @param context Actual history call.
   * @returns Filtered state or null.
   */
  filterState<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    state: MessageShape<Schema>,
    context: ReadSideContext,
  ): Promise<MessageShape<Schema> | null> {
    const filters = standReadFilters.get(stand);
    const producer = standProducingContexts.get(stand);
    return filters === undefined
      ? Promise.resolve(state)
      : filters.apply(schema, state, {
          ...context,
          ...(producer === undefined ? {} : { producingContext: producer }),
        });
  },

  /**
   * Filters a retained Event payload while retaining envelope identity and metadata.
   *
   * @param stand Context read facade.
   * @param event Retained Event envelope.
   * @param context Actual history call.
   * @returns Event with filtered payload, or null when removed.
   */
  async filterEvent(stand: Stand, event: Event, context: ReadSideContext): Promise<Event | null> {
    const filters = standReadFilters.get(stand);
    if (filters === undefined) return event;
    if (event.message === undefined) throw new TypeError("Retained Event payload is missing.");
    const producer = standProducingContexts.get(stand);
    const message = await filters.applyPacked(event.message, {
      ...context,
      ...(producer === undefined ? {} : { producingContext: producer }),
    });
    return message === null ? null : create(EventSchema, { ...clone(EventSchema, event), message });
  },

  /**
   * Applies Bounded Context policy to one subscription update before delivery.
   *
   * @param stand Context read facade.
   * @param update Subscription update awaiting delivery.
   * @param context Actual subscription read facts.
   * @returns Visible update, or null when policy removes it.
   */
  filterSubscription(
    stand: Stand,
    update: SubscriptionUpdate,
    context: ReadSideContext,
  ): Promise<SubscriptionUpdate | null> {
    const producer = standProducingContexts.get(stand);
    return SubscriptionReadFilters.apply(update, standReadFilters.get(stand), {
      ...context,
      ...(producer === undefined ? {} : { producingContext: producer }),
    });
  },

  /**
   * Attaches registered policies to this Stand without changing persistence reads.
   *
   * @param stand Context read facade.
   * @param filters Policies in registration order.
   */
  installReadFilters(stand: Stand, filters: readonly ReadSideFilter<MessageSchema>[]): void {
    if (!(stand instanceof Stand)) throw new TypeError("Read filters require a Stand instance.");
    if (standReadFilters.has(stand))
      throw new TypeError("Stand read filters are already installed.");
    standReadFilters.set(stand, new ReadSideFilterEngine(filters, KnownTypes.instance()));
  },

  /**
   * Sets the immediate external read admission check.
   *
   * @param stand Context Stand.
   * @param onAdmit Synchronous external admission check.
   */
  setPublicAdmission(stand: Stand, onAdmit: () => void): void {
    if (!(stand instanceof Stand))
      throw new TypeError("Stand admission requires a Stand instance.");
    standPublicAdmissions.set(stand, onAdmit);
  },

  /**
   * Installs an internal receiving-context membership check.
   *
   * @param stand Context Stand.
   * @param onAdmit Checks current membership.
   */
  setAdmission(stand: Stand, onAdmit: (tenantId: TenantId | undefined) => Promise<void>): void {
    if (!(stand instanceof Stand))
      throw new TypeError("Stand admission requires a Stand instance.");
    standAdmissions.set(stand, onAdmit);
  },

  /**
   * Finds observer metadata on the supplied Stand.
   *
   * @param stand Stand to inspect.
   * @param typeUrl Candidate state type URL.
   * @returns Observer metadata, if registered.
   */
  observedState(stand: Stand, typeUrl: string | undefined): StandObservedState | undefined {
    if (!(stand instanceof Stand))
      throw new TypeError("State observation requires a Stand instance.");
    if (typeUrl === undefined) return undefined;
    return stand.observedState(typeUrl);
  },

  /**
   * Attaches a subscription observer to a registered state type.
   *
   * @param stand Stand supplying state metadata.
   * @param subscription Subscription definition.
   * @param state Registered state metadata.
   * @param systemEventBus Event bus for notifications.
   * @param targetIndex Index of the observed Topic target.
   * @param onUpdate Callback for delivered updates.
   * @returns Subscription handle, if installed.
   */
  observeState(
    stand: Stand,
    subscription: Subscription,
    state: StandObservedState,
    systemEventBus: EventBus,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex: number,
  ): EventSubscription | undefined {
    if (!(stand instanceof Stand))
      throw new TypeError("State observation requires a Stand instance.");
    return SubscriptionObservers.observeState(
      subscription,
      state,
      systemEventBus,
      onUpdate,
      targetIndex,
    );
  },

  /**
   * Reads complete current state for repository restoration.
   *
   * @typeParam Schema The registered state schema.
   * @param stand Stand to read.
   * @param schema Registered state schema.
   * @param id Entity ID to read.
   * @param options Tenant selection.
   * @returns Current state and lifecycle, if present.
   */
  readCurrent<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    id: unknown,
    options: StandReadOptions,
  ): Promise<StandCurrentRecord<Schema> | undefined> {
    const read = currentReads.get(stand);
    if (read === undefined) throw new TypeError("Stand current read requires a Stand instance.");
    return read(schema, id, options);
  },

  /**
   * Prepares a state update that notifies subscribers after persistence.
   *
   * @typeParam Schema The registered state schema.
   * @param stand Stand to update.
   * @param schema Registered state schema.
   * @param state New state value.
   * @param options Tenant and version metadata.
   * @param metadata Repository-validated metadata for this schema, when available.
   * @returns Deferred update actions.
   */
  deferUpdate<Schema extends MessageSchema>(
    stand: Stand,
    schema: Schema,
    state: MessageShape<Schema>,
    options: StandUpdateOptions,
    metadata?: EntityMetadata,
  ): Promise<DeferredStandUpdate> {
    const deferred = deferredUpdates.get(stand);
    if (deferred === undefined)
      throw new TypeError("Stand deferred update requires a Stand instance.");
    return deferred(schema, state, options, metadata);
  },
});

/**
 * Defers a state update for repository persistence.
 *
 * @typeParam Schema The state schema.
 * @param schema Registered state schema.
 * @param state New state value.
 * @param options Tenant and version metadata.
 * @param metadata Repository-validated metadata for this schema, when available.
 * @returns Prepared persistence actions.
 */
type DeferredUpdateCall = <Schema extends MessageSchema>(
  schema: Schema,
  state: MessageShape<Schema>,
  options: StandUpdateOptions,
  metadata?: EntityMetadata,
) => Promise<DeferredStandUpdate>;

/**
 * Reads a current Entity record for repository restoration.
 *
 * @typeParam Schema The state schema.
 * @param schema Registered state schema.
 * @param id Entity ID to read.
 * @param options Tenant selection.
 * @returns Stored state and lifecycle, if present.
 */
type CurrentReadCall = <Schema extends MessageSchema>(
  schema: Schema,
  id: unknown,
  options: StandReadOptions,
) => Promise<StandCurrentRecord<Schema> | undefined>;

/**
 * Invokes one internally attributed Query without accepting caller operation overrides.
 *
 * @typeParam Schema Registered state schema.
 */
type RoutedQueryPlanCall = <Schema extends MessageSchema>(
  schema: Schema,
  plan: NormalizedQueryPlan<unknown>,
  options: StandReadOptions,
  readSide: ReadSideContext,
) => Promise<readonly StandReadResult<Schema>[]>;

const deferredUpdates = new WeakMap<Stand, DeferredUpdateCall>();

const standAdmissions = new WeakMap<Stand, (tenantId: TenantId | undefined) => Promise<void>>();
const standPublicAdmissions = new WeakMap<Stand, () => void>();
const standReadFilters = new WeakMap<Stand, ReadSideFilterEngine>();
const standProducingContexts = new WeakMap<Stand, BoundedContext>();

const currentReads = new WeakMap<Stand, CurrentReadCall>();
const currentAdmissions = new WeakMap<
  Stand,
  (schema: MessageSchema, options: StandReadOptions) => Promise<void>
>();
const routedQueryPlans = new WeakMap<Stand, RoutedQueryPlanCall>();
