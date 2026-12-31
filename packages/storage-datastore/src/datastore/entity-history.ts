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

import { clone, toBinary, type Message } from "@bufbuild/protobuf";
import { type AgentHistoryEntry } from "@spine-event-engine/proto/agent";
import {
  AgentHistoryKeys,
  AgentHistoryRecords,
  AgentAttributes,
  type ActiveAgentRecord,
  type AgentCurrentData,
} from "@spine-event-engine/storage/provider";
import { AnyPacker } from "@spine-event-engine/base";
import { type Timestamp } from "@bufbuild/protobuf/wkt";
import { EventSchema, type Event } from "@spine-event-engine/proto";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  disabledEventHistoryPort,
  disabledStateHistoryPort,
  eventHistorySpec,
  stateHistorySpec,
  EntityCommitSnapshots,
  EntityRecordStorage,
  type EntityCommitInput,
  type EntityCommitStorage,
  type EntityEventHistoryPort,
  type EntityStateHistoryPort,
  type EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import {
  RecordSpec,
  type NormalizedQueryPlan,
  type RecordStorage,
} from "@spine-event-engine/storage";
import { TenantBoundary } from "@spine-event-engine/storage/provider";

import { DatastoreRecordStorage, type DatastorePageCursor } from "./record-storage.js";
import { AgentHistoryHash } from "./agent-history.js";
import { NativeTransactions, type NativeRow } from "./transaction-rows.js";
import type { Datastore } from "@google-cloud/datastore";

/**
 * Acquires one generated record family with its resolved Datastore layout.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 * @param spec The generated record-family contract.
 * @param group The optional generated storage group.
 * @returns The opened record-storage handle.
 */
export type OpenEntityRecords = <I, R extends Message>(
  spec: RecordSpec<I, R>,
  group?: import("@spine-event-engine/storage").StorageGroup,
) => RecordStorage<I, R>;

type CommitStateRecords = RecordStorage<
  import("@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js").EntityStateKey,
  EntityRecord
>;
type CommitEventRecords = RecordStorage<import("@spine-event-engine/proto").EventId, Event>;

/**
 * Record families selected for one admitted Entity commit.
 *
 * @typeParam I Entity identifier type.
 */
type CommitFamilies<I> = [
  RecordStorage<I, EntityRecord>,
  CommitStateRecords | undefined,
  CommitEventRecords | undefined,
];

/**
 * Groups Entity current and optional history record families.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
export class DatastoreEntityStorage<I, S extends Message> {
  // prettier-ignore

  /**
   * Provides access to current Entity records.
   */
  readonly current: EntityRecordStorage<I>;

  /**
   * Provides access to retained Entity event history.
   */
  readonly events: EntityEventHistoryPort<I>;

  /**
   * Provides access to retained Entity state history.
   */
  readonly states: EntityStateHistoryPort<I, S>;

  readonly #records: readonly { close(): void }[];

  #open = true;

  /**
   * Creates storage handles for one Entity persistence contract.
   *
   * @param input The Entity persistence contract.
   * @param openRecords The function that opens each generated record family.
   */
  constructor(input: EntityStorageInput<I, S>, openRecords: OpenEntityRecords) {
    const current = openRecords(input.recordSpec);
    const states = input.stateHistory
      ? openRecords(
          stateHistorySpec(input.stateSchema).spec,
          stateHistorySpec(input.stateSchema).group,
        )
      : undefined;
    const events = input.eventHistory
      ? openRecords(
          eventHistorySpec(input.stateSchema).spec,
          eventHistorySpec(input.stateSchema).group,
        )
      : undefined;
    this.current = new CurrentStorage(input, current);
    this.states =
      states === undefined ? disabledStateHistoryPort() : new StateHistory(input, states);
    this.events =
      events === undefined ? disabledEventHistoryPort() : new EventHistory(input, events);
    this.#records = [current, states, events].filter((value) => value !== undefined);
  }

  /**
   * Closes all record-storage handles owned by this Entity storage.
   */
  close(): void {
    if (this.#open) {
      this.#open = false;
      const errors: unknown[] = [];
      for (const record of this.#records) {
        try {
          record.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "Datastore Entity records close failed.");
    }
  }

  /**
   * Returns whether this Entity storage remains open.
   *
   * @returns `true` when this storage accepts operations.
   */
  isOpen(): boolean {
    return this.#open;
  }
}

/**
 * Writes one Datastore Entity mutation in independent record order.
 */
export class DatastoreEntityCommitStorage implements EntityCommitStorage {
  #open = true;

  #current: RecordStorage<unknown, EntityRecord> | undefined;

  /**
   * Retained state-history records.
   */
  #states: CommitStateRecords | undefined;

  #diagnostics: CommitEventRecords | undefined;

  #history: DatastoreRecordStorage<string, AgentHistoryEntry> | undefined;

  #attributes: DatastoreRecordStorage<string, ActiveAgentRecord> | undefined;

  /**
   * Synchronous idle-close result, including any cleanup failure.
   */
  #idleOutcome: { error?: Error } | undefined;

  readonly #active = new Set<Promise<unknown>>();

  #closing: Promise<void> | undefined;

  /**
   * Creates commit storage for one Entity persistence contract.
   *
   * @param input Defines the Entity source and tenant boundary.
   * @param openRecords Opens each generated record family.
   * @param onClose Releases factory tracking after terminal cleanup.
   */
  constructor(
    private readonly input: EntityStorageInput<unknown, Message>,
    private readonly openRecords: OpenEntityRecords,
    private readonly onClose: () => void = () => undefined,
  ) {}

  /**
   * Writes current state before its retained state and Entity event histories.
   * A failed save may leave a completed prefix.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Supplies the prepared Entity mutation.
   * @returns Completion after every requested record write.
   */
  commit<I, S extends Message>(input: EntityCommitInput<I, S>): Promise<void> {
    if (!this.#open) return Promise.reject(new Error("Entity commit storage is closed."));
    return this.track(() => {
      this.validate(input);
      const prepared = EntityCommitSnapshots.capture(input);
      return this.persist(prepared);
    });
  }

  /**
   * Registers a commit before invoking provider construction callbacks.
   *
   * @param action The admitted provider operation.
   * @returns The admitted provider operation completion.
   * @typeParam T Result type of the admitted provider operation.
   */
  private track<T>(action: () => Promise<T>): Promise<T> {
    let complete!: (value: T) => void;
    let fail!: (error: unknown) => void;
    const work = new Promise<T>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    this.#active.add(work);
    void work.then(
      () => this.#active.delete(work),
      () => this.#active.delete(work),
    );
    try {
      action().then(complete, fail);
    } catch (error) {
      fail(error);
    }
    return work;
  }

  /**
   * Reads a detached current preference image from native storage.
   * @param entityId Typed Agent identifier.
   * @returns Complete selections or absent record.
   */
  readAgentCurrent(entityId: unknown): Promise<AgentCurrentData> {
    if (!this.#open) return Promise.reject(new Error("Entity commit storage is closed."));
    return this.track(async () => {
      const id = this.input.id.clone(entityId);
      const key = AgentAttributes.id(this.input, id);
      const rows = this.currentAgentRows();
      const slot = `v1:${AgentHistoryHash.value(AgentAttributes.text(key))}`;
      const currentKey = rows.current.transactionKey(id);
      const attributesKey = rows.attributes.transactionKey(slot);
      const returned: unknown = (
        await rows.current.client.get([currentKey, attributesKey], { wrapNumbers: true })
      )[0];
      if (!Array.isArray(returned))
        throw new Error("Datastore Agent batch did not return an array.");
      return this.decodeCurrentBatch(
        returned as Record<string | symbol, unknown>[],
        currentKey,
        attributesKey,
        key,
      );
    });
  }

  /**
   * Decodes both native batch members by their returned Datastore identities.
   *
   * @param entities Native rows, which may omit either family.
   * @param currentKey Expected current-state key.
   * @param attributesKey Expected attributes key.
   * @param agent Complete expected Agent identity.
   * @returns Detached paired provider image.
   */
  private decodeCurrentBatch(
    entities: Record<string | symbol, unknown>[],
    currentKey: ReturnType<Datastore["key"]>,
    attributesKey: ReturnType<Datastore["key"]>,
    agent: ReturnType<typeof AgentAttributes.id>,
  ): AgentCurrentData {
    const rows = this.currentAgentRows();
    const currentEntity = entities.find((entity) =>
      rows.current.matchesTransactionKey(entity, currentKey),
    );
    const attributesEntity = entities.find((entity) =>
      rows.attributes.matchesTransactionKey(entity, attributesKey),
    );
    if (
      entities.length !==
      Number(currentEntity !== undefined) + Number(attributesEntity !== undefined)
    )
      throw new Error("Datastore Agent batch returned an unexpected record identity.");
    const current =
      currentEntity === undefined ? undefined : rows.current.decodeTransactionEntity(currentEntity);
    const attributes =
      attributesEntity === undefined
        ? undefined
        : rows.attributes.decodeTransactionEntity(attributesEntity);
    if (attributes !== undefined) AgentAttributes.requireIdentity(attributes, agent);
    return {
      current,
      attributes: attributes === undefined ? undefined : AgentAttributes.copy(attributes),
    };
  }

  /**
   * Opens current state and active Agent data without acquiring history.
   * @returns Native record handles for paired reads.
   */
  private currentAgentRows(): {
    current: DatastoreRecordStorage<unknown, EntityRecord>;
    attributes: DatastoreRecordStorage<string, ActiveAgentRecord>;
  } {
    const current = this.native(this.#current ?? this.openRecords(this.input.recordSpec));
    let attributes: DatastoreRecordStorage<string, ActiveAgentRecord>;
    try {
      attributes =
        this.#attributes ??
        this.native(
          this.openRecords(
            AgentAttributes.spec((value) => AgentHistoryHash.value(value)),
            AgentAttributes.group,
          ),
        );
    } catch (error) {
      if (this.#current === undefined) current.close();
      throw error;
    }
    this.#current ??= current;
    this.#attributes ??= attributes;
    return { current, attributes };
  }

  /**
   * Opens only the active Agent record family for replacement.
   * @returns Native active Agent record storage.
   */
  private activeAgentRows(): DatastoreRecordStorage<string, ActiveAgentRecord> {
    if (this.#attributes !== undefined) return this.#attributes;
    const storage = this.native(
      this.openRecords(
        AgentAttributes.spec((value) => AgentHistoryHash.value(value)),
        AgentAttributes.group,
      ),
    );
    this.#attributes = storage;
    return storage;
  }

  /**
   * Opens only the Agent history record family.
   * @returns Native Agent history storage.
   */
  private historyRows(): DatastoreRecordStorage<string, AgentHistoryEntry> {
    if (this.#history !== undefined) return this.#history;
    const storage = this.native(
      this.openRecords(
        AgentHistoryRecords.spec((value) => AgentHistoryHash.value(value)),
        AgentHistoryRecords.groupFor(this.input.stateSchema.typeName),
      ),
    );
    this.#history = storage;
    return storage;
  }

  /**
   * Checks a record family's native transaction capability.
   * @param port Record family to check.
   * @returns Native record family.
   * @typeParam Id Typed record identifier.
   * @typeParam R Generated record.
   */
  private native<Id, R extends Message>(port: RecordStorage<Id, R>): DatastoreRecordStorage<Id, R> {
    if (!(port instanceof DatastoreRecordStorage))
      throw new Error("Agent storage requires native Datastore records.");
    return port as DatastoreRecordStorage<Id, R>;
  }

  /**
   * Replaces complete active Agent data independently.
   * @param entityId Typed Agent identifier.
   * @param attributes Complete active Agent record.
   * @returns Completion after replacement.
   */
  writeAgentAttributes(entityId: unknown, attributes: ActiveAgentRecord): Promise<void> {
    if (!this.#open) return Promise.reject(new Error("Entity commit storage is closed."));
    return this.track(async () => {
      const key = AgentAttributes.id(this.input, entityId);
      const next = AgentAttributes.copy(attributes);
      AgentAttributes.requireIdentity(next, key);
      await this.activeAgentRows().write(next);
    });
  }

  /**
   * Writes an Agent audit group in its one Datastore transaction.
   * @param entityId Typed Agent identifier.
   * @param entries Audit entries to append.
   * @returns Completion after the group commits.
   */
  appendAgentHistory(entityId: unknown, entries: readonly AgentHistoryEntry[]): Promise<void> {
    if (!this.#open) return Promise.reject(new Error("Entity commit storage is closed."));
    return this.track(async () => {
      if (entries.length === 0) return;
      const key = AgentAttributes.id(this.input, entityId);
      const storage = this.historyRows();
      const rows = new Map<string, NativeRow>();
      for (const entry of entries) {
        if (AgentHistoryKeys.indexValue(AgentHistoryKeys.fromEntry(entry)).length > 1500)
          throw new RangeError("Agent history order exceeds Datastore indexed-value capacity.");
        const record = AgentHistoryRecords.capture(key, entry);
        const slot = AgentHistoryRecords.slot(record);
        const row = storage.comparisonEntity(record);
        const prior = rows.get(slot);
        if (prior !== undefined && !NativeTransactions.matchesPayload(prior.data, row))
          throw new Error("Agent history record ID conflicts with immutable content.");
        rows.set(slot, row);
      }
      await this.writeAgentHistoryRows(storage, rows.values());
    });
  }

  /**
   * Checks and stores one Agent history group in a native transaction.
   * @param storage Agent history record family.
   * @param rows Captured records to append.
   * @returns Completion after the group commits.
   */
  private async writeAgentHistoryRows(
    storage: DatastoreRecordStorage<string, AgentHistoryEntry>,
    rows: Iterable<NativeRow>,
  ): Promise<void> {
    const tx = storage.transaction();
    try {
      await tx.run();
      for (const row of rows) {
        const raw = NativeTransactions.first(
          (await tx.get(row.key, { wrapNumbers: true })) as unknown,
        ) as Record<string | symbol, unknown> | undefined;
        if (raw === undefined) tx.save(storage.checkedTransactionEntity(row));
        else if (!NativeTransactions.matchesPayload(raw, row))
          throw new Error("Agent history record ID conflicts with immutable content.");
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Persists an admitted captured mutation without replaying a completed prefix.
   *
   * @param prepared The immutable prepared mutation.
   * @returns Completion after the captured mutation is persisted.
   * @typeParam I Entity identifier or record type.
   * @typeParam S Generated Entity state message type.
   */
  private async persist<I, S extends Message>(prepared: EntityCommitInput<I, S>): Promise<void> {
    const [current, states, diagnostics] = this.openCommit(prepared);
    await this.apply(prepared, current, states, diagnostics);
  }

  /**
   * Acquires only missing requested families and rolls back a failed group.
   *
   * @param input The captured Entity persistence input.
   * @returns The retained records required by this commit.
   * @typeParam I Entity identifier or record type.
   * @typeParam S Generated Entity state message type.
   */
  private openCommit<I, S extends Message>(input: EntityCommitInput<I, S>): CommitFamilies<I> {
    const acquired: { close(): void }[] = [];
    try {
      const current = this.#current ?? this.openRecords(this.input.recordSpec);
      if (this.#current === undefined) acquired.push(current);
      const stateLayout = stateHistorySpec(this.input.stateSchema);
      const diagnosticLayout = eventHistorySpec(this.input.stateSchema);
      const states = input.states?.length
        ? (this.#states ?? this.openRecords(stateLayout.spec, stateLayout.group))
        : undefined;
      if (states !== undefined && this.#states === undefined) acquired.push(states);
      const diagnostics = input.diagnostics?.length
        ? (this.#diagnostics ?? this.openRecords(diagnosticLayout.spec, diagnosticLayout.group))
        : undefined;
      if (diagnostics !== undefined && this.#diagnostics === undefined) acquired.push(diagnostics);
      this.#current = current;
      this.#states ??= states;
      this.#diagnostics ??= diagnostics;
      return [current as RecordStorage<I, EntityRecord>, states, diagnostics];
    } catch (error) {
      const failures = this.closeGroup(acquired);
      if (failures.length)
        throw new AggregateError([error, ...failures], "Datastore family acquisition failed.");
      throw error;
    }
  }

  /**
   * Writes independent record families in Entity commit order.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Supplies immutable prepared records.
   * @param current Stores current Entity state.
   * @param states Stores state history when requested.
   * @param diagnostics Stores diagnostic Events when requested.
   * @returns Completion after every requested record write.
   */
  private async apply<I, S extends Message>(
    input: EntityCommitInput<I, S>,
    current: RecordStorage<I, EntityRecord>,
    states:
      | RecordStorage<
          import("@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js").EntityStateKey,
          EntityRecord
        >
      | undefined,
    diagnostics: RecordStorage<import("@spine-event-engine/proto").EventId, Event> | undefined,
  ): Promise<void> {
    await current.write(input.next);
    if (states !== undefined)
      for (const record of input.states ?? []) await immutable(states, record);
    if (diagnostics !== undefined)
      for (const event of input.diagnostics ?? []) await immutable(diagnostics, event);
  }

  /**
   * Closes this commit storage to further commits.
   *
   * @returns Completion after admitted work and record cleanup settle.
   */
  close(): Promise<void> {
    this.#open = false;
    if (this.#idleOutcome !== undefined)
      return (this.#closing ??=
        this.#idleOutcome.error === undefined
          ? Promise.resolve()
          : Promise.reject(this.#idleOutcome.error));
    return (this.#closing ??= this.drain());
  }

  /**
   * Closes only when no commit remains admitted.
   */
  closeIdle(): void {
    this.assertIdle();
    if (this.#idleOutcome !== undefined) {
      if (this.#idleOutcome.error !== undefined) throw this.#idleOutcome.error;
      return;
    }
    this.#open = false;
    const failure = this.closeRetained();
    this.#idleOutcome = failure === undefined ? {} : { error: failure };
    this.onClose();
    if (failure !== undefined) throw failure;
  }

  /**
   * Rejects synchronous disposal while asynchronous work remains admitted.
   */
  assertIdle(): void {
    if (this.#active.size || (this.#closing !== undefined && this.#idleOutcome === undefined))
      throw new Error("Entity commit cannot close idle while work is active.");
  }

  /**
   * Waits for every admitted commit before completing close.
   *
   * @returns Completion after admitted work and cleanup settle.
   */
  private async drain(): Promise<void> {
    await Promise.allSettled([...this.#active]);
    const failure = this.closeRetained();
    this.onClose();
    if (failure !== undefined) throw failure;
  }

  /**
   * Closes every retained record once after admitted work settles.
   *
   * @returns A cleanup failure, if any.
   */
  private closeRetained(): Error | undefined {
    const ports = [
      this.#diagnostics,
      this.#states,
      this.#history,
      this.#attributes,
      this.#current,
    ].filter((port) => port !== undefined);
    this.#diagnostics = undefined;
    this.#states = undefined;
    this.#history = undefined;
    this.#attributes = undefined;
    this.#current = undefined;
    const failures = this.closeGroup(ports);
    if (failures.length === 1) return failures[0] as Error;
    return failures.length
      ? new AggregateError(failures, "Datastore commit close failed.")
      : undefined;
  }

  /**
   * Closes every newly acquired handle and collects cleanup failures.
   *
   * @param ports The acquired record handles.
   * @returns Cleanup failures from acquired handles.
   */
  private closeGroup(ports: readonly { close(): void }[]): unknown[] {
    const failures: unknown[] = [];
    for (const port of ports) {
      try {
        port.close();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  /**
   * Validates the Entity, tenant, history, and Event boundaries of a commit.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the proposed commit.
   */
  private validate<I, S extends Message>(input: EntityCommitInput<I, S>): void {
    if (
      input.entity.sourceType.typeName !== this.input.sourceType.typeName ||
      input.entity.stateSchema.typeName !== this.input.stateSchema.typeName ||
      TenantBoundary.of(input.context).key !== TenantBoundary.of(this.input.context).key ||
      TenantBoundary.of(input.entity.context).key !== TenantBoundary.of(this.input.context).key
    )
      throw new Error("Entity commit handle cannot commit another Entity source or tenant.");
    validateCommitEntityId(input);
    if ((input.states?.length ?? 0) > 0 && (!this.input.stateHistory || !input.entity.stateHistory))
      throw new Error("Entity commit cannot append state history when it is disabled.");
    if (
      (input.diagnostics?.length ?? 0) > 0 &&
      (!this.input.eventHistory || !input.entity.eventHistory)
    )
      throw new Error("Entity commit cannot append event history when it is disabled.");
  }
}

/**
 * Provides the current Entity records through one record-family handle.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
class CurrentStorage<I, S extends Message> extends EntityRecordStorage<I> {
  /**
   * Creates current-record access for one Entity storage contract.
   *
   * @param input Defines the Entity identity and columns.
   * @param records Provides current Entity record storage.
   */
  constructor(
    private readonly input: EntityStorageInput<I, S>,
    private readonly records: RecordStorage<I, EntityRecord>,
  ) {
    super();
  }

  /**
   * Reads one current Entity record.
   *
   * @param id Identifies the Entity.
   * @returns The current record, or undefined when none is stored.
   */
  read(id: I): Promise<EntityRecord | undefined> {
    return this.records.read(id);
  }

  /**
   * Stores the current record for its Entity.
   *
   * @param record Supplies the current Entity record.
   * @returns Completion after the record is stored.
   */
  async write(record: EntityRecord): Promise<void> {
    const id = record.entityId === undefined ? undefined : this.input.id.unpack(record.entityId);
    if (id === undefined)
      throw new Error("Entity current record ID does not match its Entity ID schema.");
    await this.records.write(record);
  }

  /**
   * Returns current Entity records and their configured columns.
   *
   * @param plan Specifies the normalized query.
   * @returns Matching Entity records and column values.
   */
  protected async executeQuery(plan: NormalizedQueryPlan<I>) {
    const selected = await this.records.queryPlanEntries(plan);
    return selected.map((entry) => ({
      ...entry,
      columns: new Map(
        this.input.columns.map((column) => [column.name, column.valueIn(entry.record)]),
      ),
    }));
  }
}

/**
 * Provides retained Entity state history through one record-family handle.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
class StateHistory<I, S extends Message> implements EntityStateHistoryPort<I, S> {
  /**
   * Creates state-history access for one Entity storage contract.
   *
   * @param input Defines the Entity identity and state schema.
   * @param records Provides retained state-history records.
   */
  constructor(
    private readonly input: EntityStorageInput<I, S>,
    private readonly records: RecordStorage<
      import("@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js").EntityStateKey,
      EntityRecord
    >,
  ) {}

  /**
   * Stores one immutable state-history record.
   *
   * @param record Supplies the state-history record.
   * @returns Completion after the record is retained.
   */
  append(record: EntityRecord): Promise<void> {
    this.requireOpen();
    return immutable(this.records, record);
  }

  /**
   * Reads recent state-history records in reverse order.
   *
   * @param id Identifies the Entity.
   * @param depth Sets the maximum number of records to read.
   * @param from Sets an exclusive upper version bound.
   * @returns Matching records from newest to oldest.
   */
  async backward(id: I, depth: number, from?: bigint): Promise<readonly EntityRecord[]> {
    this.requireOpen();
    requireDepth(depth);
    return this.pages(
      [
        entityFilter(this.input, id),
        ...(from === undefined ? [] : [numberFilter("version", "<", from)]),
      ],
      [
        { property: "version", direction: "desc" },
        { property: "created", direction: "desc" },
      ],
      depth,
    );
  }

  /**
   * Reads the Entity state recorded at or before a time.
   *
   * @param id Identifies the Entity.
   * @param time Sets the latest creation time to include.
   * @returns The matching state, or undefined when none exists.
   */
  async stateAt(id: I, time: Timestamp): Promise<S | undefined> {
    this.requireOpen();
    const page = await this.provider().queryProviderPage({
      filters: [entityFilter(this.input, id), timestampFilter("created", "<=", time)],
      order: [
        { property: "created", direction: "desc" },
        { property: "version", direction: "desc" },
      ],
      limit: 1,
    });
    const found = page.entries[0]?.record;
    return found?.state === undefined
      ? undefined
      : AnyPacker.unpack(found.state, this.input.stateSchema);
  }

  /**
   * Stores no more than the newest state-history records for an Entity.
   *
   * @param id Identifies the Entity.
   * @param keep Sets the number of newest records to retain.
   * @returns Completion after older records are removed.
   */
  async trim(id: I, keep: number): Promise<void> {
    this.requireOpen();
    requireKeep(keep);
    let retained = 0;
    let cursor: DatastorePageCursor | undefined;
    for (;;) {
      const page = await this.provider().queryProviderPage({
        filters: [entityFilter(this.input, id)],
        order: [
          { property: "version", direction: "desc" },
          { property: "created", direction: "desc" },
        ],
        limit: 128,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const retainHere = Math.min(page.entries.length, Math.max(0, keep - retained));
      retained += retainHere;
      const removable = page.entries.slice(retainHere);
      await this.provider().deleteProviderEntries(removable);
      if (!page.hasMore) break;
      cursor = page.cursor;
    }
  }

  /**
   * Removes state-history records created before a time.
   *
   * @param time Sets the exclusive creation-time boundary.
   * @returns Completion after matching records are removed.
   */
  async truncate(time: Timestamp): Promise<void> {
    this.requireOpen();
    for (;;) {
      const page = await this.provider().queryProviderPage({
        filters: [timestampFilter("created", "<", time)],
        order: [
          { property: "created", direction: "asc" },
          { property: "version", direction: "asc" },
        ],
        limit: 128,
      });
      await this.provider().deleteProviderEntries(page.entries);
      if (!page.hasMore) break;
    }
  }

  /**
   * Closes the state-history record handle.
   */
  close(): void {
    this.records.close();
  }

  /**
   * Returns the Datastore provider for state-history queries.
   *
   * @returns The typed Datastore record-storage handle.
   */
  private provider(): DatastoreRecordStorage<
    import("@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js").EntityStateKey,
    EntityRecord
  > {
    return this.records as DatastoreRecordStorage<
      import("@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js").EntityStateKey,
      EntityRecord
    >;
  }

  /**
   * Rejects operations after the record handle closes.
   */
  private requireOpen(): void {
    if (!this.records.isOpen()) throw new Error("Entity history storage is closed.");
  }

  /**
   * Reads a bounded sequence of matching state-history pages.
   *
   * @param filters Specifies the Datastore filters.
   * @param order Specifies the Datastore sort order.
   * @param depth Sets the maximum number of records to read.
   * @returns Matching records in page order.
   */
  private async pages(
    filters: readonly import("./record-storage.js").DatastoreRangeFilter[],
    order: readonly { readonly property: string; readonly direction: "asc" | "desc" }[],
    depth: number,
  ): Promise<readonly EntityRecord[]> {
    const result: EntityRecord[] = [];
    let cursor: DatastorePageCursor | undefined;
    for (;;) {
      const page = await this.provider().queryProviderPage({
        filters,
        order,
        ...(cursor === undefined ? {} : { cursor }),
        limit: Math.min(128, depth - result.length),
      });
      result.push(...page.entries.map((entry) => clone(EntityRecordSchema, entry.record)));
      cursor = page.cursor;
      if (!page.hasMore || result.length === depth) break;
    }
    return result;
  }
}

/**
 * Provides retained Entity Event history through one record-family handle.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
class EventHistory<I, S extends Message> implements EntityEventHistoryPort<I> {
  /**
   * Creates Event-history access for one Entity storage contract.
   *
   * @param input Defines the Entity identity and state schema.
   * @param records Provides retained Event-history records.
   */
  constructor(
    private readonly input: EntityStorageInput<I, S>,
    private readonly records: RecordStorage<import("@spine-event-engine/proto").EventId, Event>,
  ) {}

  /**
   * Stores one immutable Entity Event-history record.
   *
   * @param event Supplies the Event-history record.
   * @returns Completion after the Event is retained.
   */
  append(event: Event): Promise<void> {
    this.requireOpen();
    return immutable(this.records, event);
  }

  /**
   * Reads recent Entity Events in reverse order.
   *
   * @param id Identifies the Entity.
   * @param depth Sets the maximum number of Events to read.
   * @param from Sets an exclusive upper version bound.
   * @returns Matching Events from newest to oldest.
   */
  async backward(id: I, depth: number, from?: bigint): Promise<readonly Event[]> {
    this.requireOpen();
    requireDepth(depth);
    const result: Event[] = [];
    let cursor: DatastorePageCursor | undefined;
    for (;;) {
      const page = await this.provider().queryProviderPage({
        filters: [
          entityFilter(this.input, id),
          ...(from === undefined ? [] : [numberFilter("version", "<", from)]),
        ],
        order: [
          { property: "version", direction: "desc" },
          { property: "created", direction: "desc" },
        ],
        ...(cursor === undefined ? {} : { cursor }),
        limit: Math.min(128, depth - result.length),
      });
      result.push(...page.entries.map((entry) => clone(EventSchema, entry.record)));
      cursor = page.cursor;
      if (!page.hasMore || result.length === depth) break;
    }
    return result;
  }

  /**
   * Removes Entity Events created before a time.
   *
   * @param time Sets the exclusive creation-time boundary.
   * @returns Completion after matching Events are removed.
   */
  async truncate(time: Timestamp): Promise<void> {
    this.requireOpen();
    for (;;) {
      const page = await this.provider().queryProviderPage({
        filters: [timestampFilter("created", "<", time)],
        order: [
          { property: "created", direction: "asc" },
          { property: "version", direction: "asc" },
        ],
        limit: 128,
      });
      await this.provider().deleteProviderEntries(page.entries);
      if (!page.hasMore) break;
    }
  }

  /**
   * Closes the Event-history record handle.
   */
  close(): void {
    this.records.close();
  }

  /**
   * Returns the Datastore provider for Event-history queries.
   *
   * @returns The typed Datastore record-storage handle.
   */
  private provider(): DatastoreRecordStorage<import("@spine-event-engine/proto").EventId, Event> {
    return this.records as DatastoreRecordStorage<
      import("@spine-event-engine/proto").EventId,
      Event
    >;
  }

  /**
   * Rejects operations after the record handle closes.
   */
  private requireOpen(): void {
    if (!this.records.isOpen()) throw new Error("Entity history storage is closed.");
  }
}

/**
 * Stores a history record once and rejects divergent content for its ID.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 * @param records Provides immutable history record storage.
 * @param record Supplies the history record to retain.
 * @returns Completion after the record is present.
 */
async function immutable<I, R extends Message>(
  records: RecordStorage<I, R>,
  record: R,
): Promise<void> {
  const id = records.recordSpec.idValueIn(record);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await records.compareAndSet(id, undefined, record)) return;
    const existing = await records.read(id);
    if (existing === undefined) continue;
    if (
      !same(
        toBinary(records.recordSpec.recordType, existing),
        toBinary(records.recordSpec.recordType, record),
      )
    )
      throw new Error("Immutable history record has divergent content.");
    return;
  }
  throw new Error("Immutable history record was not retained.");
}

function same(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
function requireDepth(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error("History depth must be a positive safe integer.");
}
function requireKeep(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("History retention must be a non-negative safe integer.");
}

/**
 * Creates a Datastore filter for one Entity identifier.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 * @param input Defines the Entity ID schema.
 * @param id Identifies the Entity to match.
 * @returns The Datastore Entity ID filter.
 */
function entityFilter<I, S extends Message>(
  input: EntityStorageInput<I, S>,
  id: I,
): import("./record-storage.js").DatastoreRangeFilter {
  return { property: "entity_id", operator: "=", value: input.id.pack(id) };
}

function numberFilter(
  property: string,
  operator: "=" | "<" | "<=" | ">" | ">=",
  value: bigint,
): import("./record-storage.js").DatastoreRangeFilter {
  return { property, operator, value };
}

function timestampFilter(
  property: string,
  operator: "=" | "<" | "<=" | ">" | ">=",
  value: Timestamp,
): import("./record-storage.js").DatastoreRangeFilter {
  return { property, operator, value };
}

/**
 * Checks that current and history records identify the committed Entity.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 * @param input Supplies the Entity commit to check.
 */
function validateCommitEntityId<I, S extends Message>(input: EntityCommitInput<I, S>): void {
  const nextId =
    input.next.entityId === undefined ? undefined : input.entity.id.unpack(input.next.entityId);
  if (nextId === undefined || input.entity.id.key(nextId) !== input.entity.id.key(input.entityId))
    throw new Error("Entity commit current record ID does not match the committed Entity ID.");
  for (const record of input.states ?? []) {
    const stateId =
      record.entityId === undefined ? undefined : input.entity.id.unpack(record.entityId);
    if (
      stateId === undefined ||
      input.entity.id.key(stateId) !== input.entity.id.key(input.entityId)
    )
      throw new Error(
        "Entity commit state-history record ID does not match the committed Entity ID.",
      );
  }
  for (const event of input.diagnostics ?? []) {
    const producer = event.context?.producerId;
    const eventId = producer === undefined ? undefined : input.entity.id.unpack(producer);
    if (
      eventId === undefined ||
      input.entity.id.key(eventId) !== input.entity.id.key(input.entityId)
    )
      throw new Error("Entity commit diagnostic event ID does not match the committed Entity ID.");
  }
}
