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

import { clone, type MessageShape } from "@bufbuild/protobuf";
import { type MessageSchema, KnownTypes } from "@spine-event-engine/base";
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
  RecordQuery,
  type NormalizedQueryPlan,
  type StorageMode,
} from "@spine-event-engine/storage";
import { TenantBoundary, type ResolvedRecordQuery } from "@spine-event-engine/storage/provider";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import { EntityRecords } from "../entity/entity-storage-descriptor.js";
import { MessageAccess } from "../entity/entity-metadata.js";
import { repositoryAccess, type RepositoryView } from "../repository/repository.js";
import { SubscriptionObservers, type StandObservedState } from "./subscription-observer.js";
import { eventBusAccess, type EventBus, type EventSubscription } from "../bus/event-bus.js";
import type { Subscription, SubscriptionUpdate } from "@spine-event-engine/proto/client";
import { ReadSideFilterEngine } from "./read-side-filter-engine.js";
import { SubscriptionReadFilters } from "./subscription-read-filters.js";
import { ReadSideMessages } from "./read-side-message.js";
import { SchemaCompatibility } from "../shared/schema-compatibility.js";
import type { ReadSideContext, ReadSideFilter, ReadSideOperation } from "./read-side-filter.js";
import type { BoundedContext } from "../context/bounded-context.js";
import {
  snapshotTrustedReader,
  type TrustedReaderContext,
} from "@spine-event-engine/core/spi/trusted-reader";

/**
 * Options for constructing a direct read-side Stand.
 */
export interface StandOptions {
  // prettier-ignore

  /**
   * Name and tenancy mode of the enclosing Bounded Context.
   */
  readonly context: StorageMode;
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
 * Error thrown when direct Stand access targets an unregistered state type.
 */
export class StandStateTypeError extends Error {
  // prettier-ignore

  /**
   * Rejected state type name.
   */
  readonly typeName: string;

  /**
   * Stand operation that required a known state type.
   */
  readonly operation: string;

  /**
   * Creates an error for an operation targeting an unknown state type.
   *
   * @param typeName The rejected state type name.
   * @param operation The operation requiring a registered state type.
   */
  constructor(typeName: string, operation: string) {
    super(`Stand cannot ${operation} unknown entity state type "${typeName}".`);
    this.name = "StandStateTypeError";
    this.typeName = typeName;
    this.operation = operation;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * One state type registered with the Stand.
 *
 * @typeParam Schema State schema.
 */
interface Registration<Schema extends MessageSchema = MessageSchema> {
  readonly schema: Schema;
  readonly typeName: string;
  readonly idField: string;
  readonly repository: RepositoryView;
}

/**
 * Provides read-only access to Entity states through the registered repositories.
 */
export class Stand {
  readonly #context: StorageMode;

  readonly #registrations = new Map<string, Registration>();

  readonly #inFlight = new Set<Promise<void>>();

  #closing = false;

  #closed = false;

  #closedPromise: Promise<void> | undefined;

  /**
   * Creates a direct read-side Stand.
   *
   * @param options Name and tenancy mode for reads.
   */
  constructor(options: StandOptions) {
    this.#context = Stand.#cloneContext(options.context);
    routedQueryPlans.set(this, (schema, plan, readOptions, readSide) =>
      this.#queryPlanVersioned(schema, plan, readOptions, readSide),
    );
  }

  /**
   * Registers the repository that supplies records for one Entity state type.
   *
   * @param repository Registered repository in this Bounded Context.
   */
  registerTypeSupplier(repository: RepositoryView): void {
    const schema = repository.stateSchema;
    this.#requireOpen();
    const typeName = schema.typeName;
    const registered = this.#registrations.get(typeName);
    if (registered !== undefined) {
      SchemaCompatibility.requireCompatible(registered.schema, schema);
      return;
    }

    const idField = schema.fields[0]?.localName;
    if (idField === undefined || idField.trim().length === 0) {
      throw new Error(`Stand state "${schema.typeName}" requires an entity ID field.`);
    }

    this.#registrations.set(typeName, { schema, typeName, idField, repository });
  }

  /**
   * Returns known state type names in registration order.
   *
   * @returns The registered state type names.
   */
  stateTypes(): readonly string[] {
    this.#requireOpen();
    return Object.freeze([...this.#registrations.keys()]);
  }

  /**
   * Finds state-observer metadata for one type name.
   *
   * @param typeName Identifies the candidate entity state type.
   * @returns Returns observer metadata when the state is registered.
   * @internal
   */
  observedState(typeName: string): StandObservedState | undefined {
    const registration = this.#registrations.get(typeName);
    return registration === undefined
      ? undefined
      : Object.freeze({ schema: registration.schema, idField: registration.idField });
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
   * @param query Selection by ID, column predicates, order and limit.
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
      const copiedQuery = ReadSideMessages.copy(RecordQuery.resolve(query));
      const registration = this.#registration(schema, "read", true);
      const tenantId = await this.#checkedTenantId(captured.tenantId);
      const plan = Stand.#recordPlan(copiedQuery);
      if (!plan) return [];
      const results = await this.#queryCurrent(registration, plan, tenantId);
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
      const results = await this.#queryCurrent(registration, copiedPlan, tenantId);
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
   * @returns Decoded current state records.
   */
  async #queryCurrent<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    plan: NormalizedQueryPlan<unknown>,
    tenantId: TenantId | undefined,
  ): Promise<StandReadResult<Schema>[]> {
    const stored = await repositoryAccess.findRecords(registration.repository, plan, tenantId);
    return stored.map(({ record }) => this.#entryResult(registration, record));
  }

  /**
   * Detaches mutable caller facts before storage admission can await.
   *
   * @param options Direct or service read options.
   * @returns Stable tenant and invocation parameters, retaining the live cancellation signal.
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
    if (!standReadFilters.has(this)) return results;
    const visible: StandReadResult<Schema>[] = [];
    for (const result of results) {
      const next = await this.#filteredResult(schema, result, options, operation);
      if (next !== undefined) visible.push(next);
    }
    return visible;
  }

  /**
   * Stops accepting queries and waits for admitted reads.
   *
   * @returns Completion of all admitted queries.
   */
  close(): Promise<void> {
    this.#closedPromise ??= this.#closeOnce();
    return this.#closedPromise;
  }

  /**
   * Releases registration references after the final query.
   */
  async #closeOnce(): Promise<void> {
    this.#closing = true;
    await Promise.all([...this.#inFlight]);
    this.#registrations.clear();
    sources.delete(this);
    this.#closed = true;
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
    const typeName = schema.typeName;
    const registration = this.#registrations.get(typeName);
    if (registration === undefined) {
      throw new StandStateTypeError(typeName, operation);
    }

    if (publicAccess && MessageAccess.isInternal(registration.schema))
      throw new Error(
        `Stand cannot ${operation} internal Entity state "${registration.schema.typeName}" in "${this.#context.name}".`,
      );
    return registration as Registration<Schema>;
  }

  /**
   * Decodes a complete current state and its version.
   *
   * @typeParam Schema The decoded state schema.
   * @param registration State registration.
   * @param current Stored Entity record.
   * @returns Current state and version.
   */
  #entryResult<Schema extends MessageSchema>(
    registration: Registration<Schema>,
    current: EntityRecord,
  ): StandReadResult<Schema> {
    const value = EntityRecords.unpack(registration.schema, current);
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
   * Validates shape and awaits live membership before a query.
   *
   * @param tenantId Selected tenant identity.
   * @returns Detached selected tenant identity, when applicable.
   */
  async #checkedTenantId(
    tenantId: TenantId | undefined,
    independent = false,
  ): Promise<TenantId | undefined> {
    const selected = this.#tenantId(tenantId);
    await standAdmissions.get(this)?.(selected, independent);
    return selected;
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
   * Translates a supported RecordQuery into the normalized storage query plan.
   */
  static #recordPlan(
    query: ResolvedRecordQuery<unknown>,
  ): NormalizedQueryPlan<unknown> | undefined {
    return RecordQuery.isEmpty(query) ? undefined : RecordQuery.plan(query);
  }

  /**
   * Freezes a detached name and tenancy mode for storage configuration.
   */
  static #cloneContext(context: StorageMode): StorageMode {
    return Object.freeze({ name: context.name, multitenant: context.multitenant });
  }
}

/**
 * Associates a Stand with the EventBus of its Bounded Context.
 * A domain Stand also consults its paired System Stand for state changes.
 */
interface SubscriptionSources {
  readonly bus: EventBus;
  readonly system?: Stand;
}

const sources = new WeakMap<Stand, SubscriptionSources>();

/**
 * Internal query and subscription operations used by the server.
 */
interface StandAccess {
  /**
   * Connects the Stand to its EventBus during assembly.
   *
   * @param stand Stand being assembled.
   * @param bus EventBus of the Bounded Context.
   * @param system Stand of the associated System Context.
   */
  connect(stand: Stand, bus: EventBus, system?: Stand): void;

  /**
   * Attaches one target of an activated subscription to its source.
   *
   * @param stand Stand serving the subscription.
   * @param subscription Activated subscription.
   * @param index Position of the target in its Topic.
   * @param onUpdate Sends a matching update to the subscriber.
   * @returns A function that detaches this observation.
   */
  observe(
    stand: Stand,
    subscription: Subscription,
    index: number,
    onUpdate: (update: SubscriptionUpdate) => void,
  ): EventSubscription | undefined;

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
  setAdmission(
    stand: Stand,
    onAdmit: (tenantId: TenantId | undefined, independent: boolean) => Promise<void>,
  ): void;
}

/**
 * Supports server-side routing and read policies.
 *
 * @internal
 */
export const standAccess: StandAccess = Object.freeze({
  /**
   * Connects the Stand to the domain or System EventBus.
   */
  connect(stand: Stand, bus: EventBus, system?: Stand): void {
    sources.set(stand, { bus, ...(system ? { system } : {}) });
  },

  /**
   * Chooses the domain EventBus for domain Events and the System EventBus
   * for an Entity's state and lifecycle changes.
   */
  observe(
    stand: Stand,
    subscription: Subscription,
    index: number,
    onUpdate: (update: SubscriptionUpdate) => void,
  ): EventSubscription | undefined {
    const source = sources.get(stand);
    const typeName = subscription.topic?.target[index]?.type;
    if (!source || !typeName) return undefined;
    const state = stand.observedState(typeName);
    if (!state) {
      if (!eventBusAccess.schema(source.bus, typeName)) return undefined;
      return SubscriptionObservers.observeEvent(subscription, source.bus, onUpdate, index);
    }
    const system = source.system && sources.get(source.system);
    if (!system) return undefined;
    return SubscriptionObservers.observeState(subscription, state, system.bus, onUpdate, index);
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
    if (message === null) return null;
    const envelope = clone(EventSchema, { ...event, message: undefined });
    envelope.message = message;
    return envelope;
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
  setAdmission(
    stand: Stand,
    onAdmit: (tenantId: TenantId | undefined, independent: boolean) => Promise<void>,
  ): void {
    if (!(stand instanceof Stand))
      throw new TypeError("Stand admission requires a Stand instance.");
    standAdmissions.set(stand, onAdmit);
  },
});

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

const standAdmissions = new WeakMap<
  Stand,
  (tenantId: TenantId | undefined, independent: boolean) => Promise<void>
>();
const standPublicAdmissions = new WeakMap<Stand, () => void>();
const standReadFilters = new WeakMap<Stand, ReadSideFilterEngine>();
const standProducingContexts = new WeakMap<Stand, BoundedContext>();

const routedQueryPlans = new WeakMap<Stand, RoutedQueryPlanCall>();
