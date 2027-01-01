/*
 * Copyright 2027, CodeMatters. All rights reserved.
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

import { AnyPacker } from "@spine-event-engine/base";
import { clone, create, ScalarType } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Event, EventId, EventStreamQuery, TenantId } from "@spine-event-engine/proto";
import { EventIdSchema, EventSchema, TenantIdSchema } from "@spine-event-engine/proto";

import { RecordColumn } from "../record/record-column.js";
import { ColumnTypes } from "../record/column-type.js";
import { EventSelection } from "./event-selection.js";
import { RecordSpec } from "../record/record-spec.js";
import type { RecordStorage } from "../record/record-storage.js";
import { StorageGroup } from "../record/storage-group.js";
import type { StorageContext } from "../storage/storage.js";
import type { StorageFactory } from "../storage/storage-factory.js";
import { TenantBoundary } from "../internal/tenancy.js";

const idleClosers = new WeakMap<EventStore, () => void>();
const eventStoreSelections = new WeakMap<
  StorageGroup,
  { name: string; role: "domain" | "system" }
>();

/**
 * Stable physical Event record family for one logical context and store role.
 */
export const EventStoreGroups: Readonly<{
  forContext(contextName: string, role?: "domain" | "system"): StorageGroup;
  identity(group: StorageGroup): string | undefined;
}> = Object.freeze({
  /**
   * Selects the readable Bounded Context name and retains the Event Store role.
   *
   * @param contextName Framework-validated logical context name.
   * @param role Domain or paired System Event store.
   * @returns Stable physical Event family selector.
   */
  forContext(contextName: string, role: "domain" | "system" = "domain"): StorageGroup {
    const group = new StorageGroup(contextName);
    eventStoreSelections.set(group, { name: contextName, role });
    return group;
  },

  identity(group: StorageGroup): string | undefined {
    const selection = eventStoreSelections.get(group);
    return selection === undefined
      ? undefined
      : JSON.stringify(["EventStore", selection.role, selection.name]);
  },
});

/**
 * Framework event store backed by record storage.
 *
 * Appending an Event replaces any previous record with its ID. Direct writes
 * do not dispatch the Event. The EventBus appends before selecting recipients.
 */
export class EventStore {
  /**
   * Selected Event Store context.
   */
  readonly #context: EventStoreContext;

  /**
   * Opens Event record-family handles.
   */
  readonly #factory: StorageFactory;

  /**
   * Record family selected by the logical context and store role.
   */
  readonly #group: StorageGroup | undefined;

  /**
   * Retains one record storage per complete tenant boundary.
   */
  readonly #storages = new Map<string | symbol, RecordStorage<EventId, Event>>();

  /**
   * Tracks admitted physical storage groups until their complete operation settles.
   */
  readonly #active = new Set<Promise<unknown>>();

  /**
   * Reuses one asynchronous close result across repeated calls.
   */
  #closing: Promise<void> | undefined;

  /**
   * Retains the terminal result of synchronous assembly cleanup.
   */
  #idleOutcome: { error?: Error } | undefined;

  /**
   * Whether this Event Store accepts operations.
   */
  #open = true;

  /**
   * Creates an event store for one storage context.
   *
   * @param context Specifies the storage context.
   * @param factory Creates the backing record storage.
   * @param group Selects a separate Event record family when supplied.
   */
  constructor(context: EventStoreContext, factory: StorageFactory, group?: StorageGroup) {
    this.#context = EventContexts.base(context);
    this.#factory = factory;
    this.#group = group ?? EventStoreGroups.forContext(this.#context.name);
    idleClosers.set(this, () => {
      this.#closeIdle();
    });
  }

  /**
   * Returns whether this Event Store still accepts operations.
   *
   * @returns Returns true until this Event Store is closed.
   */
  isOpen(): boolean {
    return this.#open;
  }

  /**
   * Rejects new work, drains admitted storage groups, and closes retained handles.
   * Repeated calls return the same close result.
   *
   * @returns Completion after all admitted work and storage cleanup settle.
   */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    if (this.#idleOutcome !== undefined) {
      const error = this.#idleOutcome.error;
      return error === undefined ? Promise.resolve() : Promise.reject(error);
    }
    this.#open = false;
    this.#closing = this.drainAndClose();
    return this.#closing;
  }

  /**
   * Closes an idle store during synchronous assembly cleanup.
   * Active storage work is a misuse and leaves all handles open.
   *
   */
  #closeIdle(): void {
    if (this.#active.size > 0 || (this.#closing !== undefined && this.#idleOutcome === undefined))
      throw new Error("EventStore closeIdle requires no active storage work.");
    if (this.#idleOutcome !== undefined) {
      if (this.#idleOutcome.error !== undefined) throw this.#idleOutcome.error;
      return;
    }
    this.#open = false;
    try {
      this.closeStorages();
      this.#idleOutcome = {};
    } catch (error) {
      this.#idleOutcome = { error: error as Error };
      throw error;
    }
  }

  /**
   * Waits for admitted physical work and then closes every retained handle.
   *
   * @returns Completion after admitted work and cleanup settle.
   */
  private async drainAndClose(): Promise<void> {
    await Promise.allSettled([...this.#active]);
    try {
      this.closeStorages();
      this.#idleOutcome = {};
    } catch (error) {
      this.#idleOutcome = { error: error as Error };
      throw error;
    }
  }

  /**
   * Closes every retained handle and reports all cleanup failures.
   */
  private closeStorages(): void {
    const storages = [...this.#storages.values()];
    this.#storages.clear();
    const errors: unknown[] = [];
    for (const storage of storages) {
      try {
        storage.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "EventStore close failed.");
  }

  /**
   * Stores one Event in its tenant without dispatching it.
   *
   * @param event Event envelope to store.
   * @returns Completion of the write.
   */
  async append(event: Event): Promise<void> {
    await this.runStorage(EventContexts.snapshotForEvent(this.#context, event), (storage) =>
      storage.write(event),
    );
  }

  /**
   * Writes a batch of Events for a single tenant.
   *
   * @param events Event envelopes to store.
   * @returns Completion of the writes.
   */
  async appendAll(events: Iterable<Event>): Promise<void> {
    this.requireOpen();
    const records = Array.isArray(events) ? (events as Event[]) : [...events];
    if (records.length === 0) return;
    await this.runStorage(EventContexts.batch(this.#context, records), (storage) =>
      storage.writeAll(records),
    );
  }

  /**
   * Sends matching Events to the observer in chronological order.
   * A failed query or observer callback rejects the read without completing the stream.
   *
   * @param query Time bounds, alternative filters and optional limit.
   * @param observer Receives each Event and successful completion.
   * @returns Completion of the read.
   */
  async read(query: EventStreamQuery, observer: EventObserver): Promise<void> {
    const selection = new EventSelection(query);
    const records = selection.records(eventStoreRecordSpec);
    await this.runStorage(EventContexts.snapshot(this.#context), async (storage) => {
      for (const event of await storage.query(records)) {
        if (selection.matches(event)) observer.onNext(event);
      }
      observer.onCompleted();
    });
  }

  /**
   * Executes one complete physical storage operation through settlement.
   *
   * @typeParam T Operation result type.
   * @param context Captured tenant scope.
   * @param onStorage Work admitted against the retained handle.
   * @returns The operation result or its original failure.
   */
  private async runStorage<T>(
    context: StorageContext,
    onStorage: (storage: RecordStorage<EventId, Event>) => Promise<T>,
  ): Promise<T> {
    const storage = this.storageFor(context);
    const work = onStorage(storage);
    this.#active.add(work);
    try {
      return await work;
    } finally {
      this.#active.delete(work);
    }
  }

  /**
   * Returns retained record storage for the captured tenant boundary.
   *
   * @param context Complete tenant-scoped storage context.
   * @returns The retained record storage.
   */
  private storageFor(context: StorageContext): RecordStorage<EventId, Event> {
    this.requireOpen();
    const key = TenantBoundary.of(context).key;
    const existing = this.#storages.get(key);
    if (existing !== undefined) return existing;
    const storage = this.#factory.createRecordStorage(context, eventStoreRecordSpec, this.#group);
    this.#storages.set(key, storage);
    return storage;
  }

  /**
   * Rejects operations after this Event Store closes.
   */
  private requireOpen(): void {
    if (!this.#open) throw new Error("EventStore is closed.");
  }
}

/**
 * Gives server assembly access to synchronous idle cleanup through the provider entrypoint.
 * @internal
 */
export const eventStoreAccess = {
  /**
   * Closes an idle Event Store during synchronous assembly rollback.
   *
   * @param store Framework Event Store to close.
   */
  closeIdle(store: EventStore): void {
    const close = idleClosers.get(store);
    if (close === undefined) throw new TypeError("EventStore idle cleanup requires an EventStore.");
    close();
  },
};

/**
 * Selects Event Store tenancy before an event envelope supplies a tenant.
 *
 * Multitenant append operations may omit `tenantId` only because the complete
 * tenant is then required in every stored event envelope. Reads require an
 * explicitly selected tenant.
 */
export type EventStoreContext =
  | {
      // prettier-ignore

      /**
       * Diagnostic Bounded Context name.
       */
      readonly name: string;

      /**
       * Selects the one unpartitioned storage boundary.
       */
      readonly multitenant: false;
    }
  | {
      // prettier-ignore

      /**
       * Diagnostic Bounded Context name.
       */
      readonly name: string;

      /**
       * Requires tenant selection for every storage operation.
       */
      readonly multitenant: true;

      /**
       * Selects a default complete tenant when an event does not carry one.
       */
      readonly tenantId?: TenantId;
    };

/**
 * Receives Events selected by an Event Store query.
 */
export interface EventObserver {
  /**
   * Processes one matching Event.
   *
   * @param event Event envelope read from storage.
   */
  onNext(event: Event): void;

  /**
   * Marks the end of a successful read.
   */
  onCompleted(): void;
}

/**
 * Validates event IDs before record-store operations.
 */
const EventIds = {
  // prettier-ignore

  /**
   * Validates that an Event has a non-blank ID.
   *
   * @param event Supplies the Event envelope.
   * @returns Its validated ID.
   */
  require(event: Event): EventId {
    if (event.id === undefined) throw new Error("EventStore requires event.id.");
    if (event.id.value.trim().length === 0) {
      throw new Error("EventStore requires a non-empty event.id.value.");
    }
    return event.id;
  },
};

/**
 * Captures tenant-aware event-store contexts.
 */
const EventContexts = {
  // prettier-ignore

  /**
   * Captures one storage context.
   *
   * @param context Supplies context and optional default tenant.
   * @returns An immutable context snapshot.
   */
  base(context: EventStoreContext): EventStoreContext {
    return context.multitenant
      ? Object.freeze({
          name: context.name,
          multitenant: true,
          ...(context.tenantId === undefined
            ? {}
            : { tenantId: clone(TenantIdSchema, context.tenantId) }),
        })
      : Object.freeze({ name: context.name, multitenant: false });
  },

  /**
   * Returns a complete storage context for a read.
   *
   * @param context Supplies an explicit default tenant when required.
   * @returns A complete tenant-scoped storage context.
   */
  snapshot(context: EventStoreContext): StorageContext {
    if (!context.multitenant) return Object.freeze({ name: context.name, multitenant: false });
    if (context.tenantId === undefined)
      throw new Error("Multitenant EventStore reads require a complete tenant ID.");
    const boundary = TenantBoundary.from(context.tenantId);
    const tenantId = boundary.tenantId;
    return Object.freeze({
      name: context.name,
      multitenant: true,
      tenantId,
    });
  },

  /**
   * Captures one context using an event envelope tenant when present.
   *
   * @param context Supplies the Event Store default boundary.
   * @param event Supplies an optional envelope tenant.
   * @returns The Event's complete storage context.
   */
  snapshotForEvent(context: EventStoreContext, event: Event): StorageContext {
    if (!context.multitenant) return EventContexts.snapshot(context);
    const tenantId = EventContexts.readEventTenant(event) ?? context.tenantId;
    if (tenantId === undefined)
      throw new Error("Multitenant EventStore append requires an event tenant ID.");
    return EventContexts.snapshot({
      name: context.name,
      multitenant: true,
      tenantId,
    });
  },

  /**
   * Returns one tenant boundary for every Event in a batch.
   *
   * @param context Supplies the Event Store default boundary.
   * @param events Supplies the complete Event batch.
   * @returns Their shared storage context.
   */
  batch(context: EventStoreContext, events: readonly Event[]): StorageContext {
    const first = events[0];
    if (first === undefined) throw new Error("EventStore batch requires at least one event.");
    const selected = EventContexts.snapshotForEvent(context, first);
    const key = TenantBoundary.of(selected).key;
    for (let i = 1; i < events.length; i++) {
      const event = events[i];
      if (!event) throw new TypeError("An Event batch must contain only Events.");
      if (TenantBoundary.of(EventContexts.snapshotForEvent(context, event)).key !== key)
        throw new Error("One EventStore batch cannot contain events from different tenants.");
    }
    return selected;
  },

  /**
   * Reads an explicit tenant from an event envelope.
   *
   * @param event Supplies the envelope origin.
   * @returns Its tenant when present.
   */
  readEventTenant(event: Event): TenantId | undefined {
    switch (event.context?.origin.case) {
      case "importContext":
        return event.context.origin.value.tenantId;
      case "pastMessage":
        return event.context.origin.value.actorContext?.tenantId;
      default:
        return undefined;
    }
  },
};

/**
 * Provides the canonical event-store record layout to provider-only internals.
 *
 * @internal
 */
export const eventStoreRecordSpec: RecordSpec<EventId, Event, EventStoreColumns> = new RecordSpec<
  EventId,
  Event,
  EventStoreColumns
>({
  recordType: EventSchema,
  idSchema: EventIdSchema,
  extractId: (event) => EventIds.require(event),
  namedColumns: {
    created: new RecordColumn(
      "created",
      ColumnTypes.message(TimestampSchema),
      (event) => event.context?.timestamp ?? create(TimestampSchema),
    ),
    type: new RecordColumn("type", ColumnTypes.scalar(ScalarType.STRING), (event) =>
      AnyPacker.typeName(event.message),
    ),
  },
});

/**
 * Searchable metadata from the stored Event envelope.
 */
export interface EventStoreColumns {
  /**
   * Timestamp from the Event context.
   */
  readonly created: RecordColumn<Event, Timestamp>;

  /**
   * Full Protobuf name of the Event message.
   */
  readonly type: RecordColumn<Event, string | undefined>;
}
