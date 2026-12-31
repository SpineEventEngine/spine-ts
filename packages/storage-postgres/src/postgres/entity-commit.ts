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

import type { Message } from "@bufbuild/protobuf";
import type { Event, EventId } from "@spine-event-engine/proto";
import { type AgentHistoryEntry } from "@spine-event-engine/proto/agent";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import type { EntityStateKey } from "@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js";
import { type RecordSpec, type StorageGroup } from "@spine-event-engine/storage";
import {
  TenantBoundary,
  AgentHistoryRecords,
  AgentAttributes,
  type ActiveAgentRecord,
  EntityCommitSnapshots,
  eventHistorySpec,
  stateHistorySpec,
  type AgentCurrentData,
  type EntityCommitInput,
  type EntityCommitStorage,
  type EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { AgentHistoryHash } from "./agent-history.js";
import { PostgresStorageErrors, PostgresStorageOperationError } from "./errors.js";
import { PostgresRecordStorage } from "./record-storage.js";

/**
 * Acquires one PostgreSQL record family used by an Entity commit.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf record type.
 */
type OpenRecords = <I, R extends Message>(
  spec: RecordSpec<I, R>,
  group?: StorageGroup,
) => PostgresRecordStorage<I, R>;

/**
 * Stores current and optional record families across commits on one handle.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
class PostgresCommitRecords<I, S extends Message> {
  readonly current: PostgresRecordStorage<I, EntityRecord>;

  states: PostgresRecordStorage<EntityStateKey, EntityRecord> | undefined;

  diagnostics: PostgresRecordStorage<EventId, Event> | undefined;

  history: PostgresRecordStorage<Uint8Array, AgentHistoryEntry> | undefined;

  attributes: PostgresRecordStorage<string, ActiveAgentRecord> | undefined;

  readonly #handles: PostgresRecordStorage<unknown, Message>[];

  /**
   * Whether this record family is closed.
   */
  #closed = false;

  /**
   * Acquires the current record family for one Entity scope.
   *
   * @param open Opens one record family.
   * @param entity The Entity persistence contract.
   */
  constructor(
    private readonly entity: EntityStorageInput<I, S>,
    open: OpenRecords,
  ) {
    this.current = open(entity.recordSpec);
    this.#handles = [this.current as never];
  }

  /**
   * Acquires only missing requested families, rolling back a failed new group.
   *
   * @param input The captured Entity persistence input.
   * @param open Opens a generated record family.
   */
  ensure(input: EntityCommitInput<I, S>, open: OpenRecords): void {
    const acquired: PostgresRecordStorage<unknown, Message>[] = [];
    try {
      const states = input.states?.length
        ? (this.states ?? this.openState(input, open, acquired))
        : undefined;
      const diagnostics = input.diagnostics?.length
        ? (this.diagnostics ?? this.openDiagnostic(input, open, acquired))
        : undefined;
      this.states = states ?? this.states;
      this.diagnostics = diagnostics ?? this.diagnostics;
      this.#handles.push(...acquired);
    } catch (error) {
      const failures = this.closeGroup(acquired);
      if (failures.length)
        throw new AggregateError([error, ...failures], "PostgreSQL family acquisition failed.");
      throw error;
    }
  }

  /**
   * Acquires active Agent records without opening unrelated history.
   * @param open Opens the active record family.
   */
  ensureAttributes(open: OpenRecords): void {
    if (this.attributes !== undefined) return;
    const attributes = open(
      AgentAttributes.spec((value) => AgentHistoryHash.value(value)),
      AgentAttributes.group,
    );
    this.attributes = attributes;
    this.#handles.push(attributes as never);
  }

  /**
   * Acquires only the Agent history table.
   * @param openHistory Opens the Agent history family.
   */
  ensureHistory(openHistory: () => PostgresRecordStorage<Uint8Array, AgentHistoryEntry>): void {
    if (this.history !== undefined) return;
    const history = openHistory();
    this.history = history;
    this.#handles.push(history as never);
  }

  /**
   * Prepares only the record families requested by this Entity write.
   * @param input Selects current state and enabled histories.
   * @returns Completion after the requested tables are ready.
   */
  async prepare(input: EntityCommitInput<I, S>): Promise<void> {
    await this.current.prepare();
    if (input.states?.length) await this.states?.prepare();
    if (input.diagnostics?.length) await this.diagnostics?.prepare();
  }

  /**
   * Closes every retained record-family handle.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const failures = this.closeGroup(this.#handles);
    if (failures.length === 1) throw failures[0] as Error;
    if (failures.length)
      throw new AggregateError(failures, "PostgreSQL commit records close failed.");
  }

  /**
   * Closes every newly acquired handle and collects cleanup failures.
   *
   * @param handles The acquired record handles.
   * @returns Cleanup failures from acquired handles.
   */
  private closeGroup(handles: readonly PostgresRecordStorage<unknown, Message>[]): unknown[] {
    const failures: unknown[] = [];
    for (const handle of handles) {
      try {
        handle.close();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  /**
   * Acquires the Entity state-history record family.
   *
   * @param input Describes the Entity state schema.
   * @param open Opens one record family.
   * @param handles Collects handles that must close after the commit.
   * @returns The state-history record storage.
   */
  private openState(
    input: EntityCommitInput<I, S>,
    open: OpenRecords,
    handles: PostgresRecordStorage<unknown, Message>[],
  ): PostgresRecordStorage<EntityStateKey, EntityRecord> {
    const layout = stateHistorySpec(input.entity.stateSchema);
    const handle = open(layout.spec, layout.group);
    handles.push(handle as never);
    return handle;
  }

  /**
   * Acquires the Entity diagnostic-event history record family.
   *
   * @param input Describes the Entity state schema.
   * @param open Opens one record family.
   * @param handles Collects handles that must close after the commit.
   * @returns The diagnostic-history record storage.
   */
  private openDiagnostic(
    input: EntityCommitInput<I, S>,
    open: OpenRecords,
    handles: PostgresRecordStorage<unknown, Message>[],
  ): PostgresRecordStorage<EventId, Event> {
    const layout = eventHistorySpec(input.entity.stateSchema);
    const handle = open(layout.spec, layout.group);
    handles.push(handle as never);
    return handle;
  }
}

/**
 * Represents a factory-tracked PostgreSQL Entity commit handle.
 *
 * @typeParam I Entity identifier type captured by this handle.
 * @typeParam S Entity state message type captured by this handle.
 */
export class PostgresEntityCommitStorage<I, S extends Message> implements EntityCommitStorage {
  #open = true;

  #records: PostgresCommitRecords<I, S> | undefined;

  /**
   * Synchronous idle-close result, including any cleanup failure.
   */
  #idleOutcome: { error?: Error } | undefined;

  readonly #active = new Set<Promise<unknown>>();

  #closing: Promise<void> | undefined;

  /**
   * Creates a PostgreSQL Entity commit handle for one Entity storage boundary.
   *
   * @param entity Defines the captured Entity source, state, and tenant scope.
   * @param open Opens current and optional history record-family handles.
   * @param openHistory Opens the explicit native Agent history layout.
   * @param onClose Removes this handle from the factory's live-handle set.
   * @param prepareHistory Uses factory readiness for the per-type Agent table.
   */
  constructor(
    private readonly entity: EntityStorageInput<I, S>,
    private readonly open: OpenRecords,
    private readonly openHistory: () => PostgresRecordStorage<Uint8Array, AgentHistoryEntry>,
    private readonly onClose: () => void,
    private readonly prepareHistory: () => Promise<void>,
  ) {}

  /**
   * Commits one current Entity record and its optional immutable records.
   *
   * @typeParam Id Entity identifier type supplied by the commit.
   * @typeParam State Entity state message type supplied by the commit.
   * @param input Defines the next current record plus histories.
   * @returns Completion after every requested record write.
   */
  commit<Id, State extends Message>(input: EntityCommitInput<Id, State>): Promise<void> {
    if (!this.#open)
      return Promise.reject(new PostgresStorageOperationError("Entity commit storage is closed."));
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
   * Reads one detached preference image through the retained private family.
   * @param entityId Typed Agent identifier.
   * @returns Current complete image or absence.
   */
  readAgentCurrent(entityId: unknown): Promise<AgentCurrentData> {
    if (!this.#open)
      return Promise.reject(new PostgresStorageOperationError("Entity commit storage is closed."));
    return this.track(async () => {
      const key = AgentAttributes.id(this.entity, entityId as I);
      const records = this.agentRecords("attributes");
      const slot = `v1:${AgentHistoryHash.value(AgentAttributes.text(key))}`;
      const storage = records.attributes;
      if (storage === undefined) throw new Error("Agent attributes storage is unavailable.");
      const found = await records.current.readPair(entityId as I, storage, slot);
      if (found.second !== undefined) AgentAttributes.requireIdentity(found.second, key);
      return {
        current: found.first,
        attributes: found.second === undefined ? undefined : AgentAttributes.copy(found.second),
      };
    });
  }

  /**
   * Replaces the complete active Agent record independently.
   * @param entityId Typed Agent identifier.
   * @param attributes Complete active Agent record.
   * @returns Completion after the active record is written.
   */
  writeAgentAttributes(entityId: unknown, attributes: ActiveAgentRecord): Promise<void> {
    if (!this.#open)
      return Promise.reject(new PostgresStorageOperationError("Entity commit storage is closed."));
    return this.track(async () => {
      const key = AgentAttributes.id(this.entity, entityId as I);
      const next = AgentAttributes.copy(attributes);
      AgentAttributes.requireIdentity(next, key);
      const records = this.agentRecords("attributes");
      const storage = records.attributes;
      if (storage === undefined) throw new Error("Agent attributes storage is unavailable.");
      await storage.prepare();
      await storage.write(next);
    });
  }

  /**
   * Writes an Agent history group in its one SQL table transaction.
   * @param entityId Typed Agent identifier.
   * @param entries Audit entries to append.
   * @returns Completion after the group commits.
   */
  appendAgentHistory(entityId: unknown, entries: readonly AgentHistoryEntry[]): Promise<void> {
    if (!this.#open)
      return Promise.reject(new PostgresStorageOperationError("Entity commit storage is closed."));
    return this.track(async () => {
      if (entries.length === 0) return;
      const key = AgentAttributes.id(this.entity, entityId as I);
      const records = this.agentRecords("history");
      const storage = records.history;
      if (storage === undefined) throw new Error("Agent history storage is unavailable.");
      const rows = entries.map((entry) =>
        storage.recordSpec.materialize(AgentHistoryRecords.capture(key, entry)),
      );
      await this.prepareHistory();
      await storage.historyExecutor().transaction(async (client) => {
        for (const row of rows) await storage.appendImmutableRow(client, row);
      });
    });
  }

  /**
   * Acquires only the requested Agent record family.
   * @param family Selects active attributes or audit history.
   * @returns Retained record handles.
   */
  private agentRecords(family: "attributes" | "history"): PostgresCommitRecords<I, S> {
    const records = this.#records ?? new PostgresCommitRecords(this.entity, this.open);
    try {
      if (family === "attributes") records.ensureAttributes(this.open);
      else records.ensureHistory(this.openHistory);
      this.#records ??= records;
      return records;
    } catch (error) {
      if (this.#records === undefined) records.close();
      throw error;
    }
  }

  /**
   * Persists an admitted captured mutation without replaying a completed prefix.
   *
   * @param prepared The immutable prepared mutation.
   * @returns Completion after the captured mutation is persisted.
   * @typeParam Id Entity identifier or record type.
   * @typeParam State Generated Entity state message type.
   */
  private async persist<Id, State extends Message>(
    prepared: EntityCommitInput<Id, State>,
  ): Promise<void> {
    let records = this.#records as unknown as PostgresCommitRecords<Id, State> | undefined;
    let fresh = false;
    try {
      if (records === undefined) {
        records = new PostgresCommitRecords(
          this.entity,
          this.open,
        ) as unknown as PostgresCommitRecords<Id, State>;
        fresh = true;
      }
      records.ensure(prepared, this.open);
      this.#records ??= records as unknown as PostgresCommitRecords<I, S>;
      await records.prepare(prepared);
      await this.apply(prepared, records);
    } catch (error) {
      if (fresh && this.#records === undefined) {
        try {
          records?.close();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "PostgreSQL commit acquisition failed.");
        }
      }
      throw PostgresStorageErrors.operation(error);
    }
  }

  /**
   * Closes this handle to new commits while allowing started work to settle.
   *
   * @returns Completion after admitted work and retained records close.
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
    if (this.#active.size) throw new Error("Entity commit cannot close idle while work is active.");
    if (this.#idleOutcome !== undefined) {
      if (this.#idleOutcome.error !== undefined) throw this.#idleOutcome.error;
      return;
    }
    if (this.#closing !== undefined) throw new Error("Entity commit close is in progress.");
    this.#open = false;
    const errors: unknown[] = [];
    try {
      this.#records?.close();
    } catch (error) {
      errors.push(error);
    }
    this.#records = undefined;
    try {
      this.onClose();
    } catch (error) {
      errors.push(error);
    }
    const failure =
      errors.length > 1 ? new AggregateError(errors) : (errors[0] as Error | undefined);
    this.#idleOutcome = failure === undefined ? {} : { error: failure };
    if (failure !== undefined) throw failure;
  }

  /**
   * Waits for admitted commits before releasing factory tracking.
   *
   * @returns Completion after admitted work and cleanup settle.
   */
  private async drain(): Promise<void> {
    await Promise.allSettled([...this.#active]);
    const errors: unknown[] = [];
    try {
      this.#records?.close();
    } catch (error) {
      errors.push(error);
    }
    this.#records = undefined;
    try {
      this.onClose();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0] as Error;
    if (errors.length) throw new AggregateError(errors, "PostgreSQL commit close failed.");
  }

  /**
   * Applies one validated Entity commit as ordered independent writes.
   *
   * @typeParam Id Entity identifier type supplied by the commit.
   * @typeParam State Entity state message type supplied by the commit.
   * @param input Defines the Entity records to commit.
   * @param records Provides the prepared record families.
   * @returns Completion after records are committed.
   */
  private async apply<Id, State extends Message>(
    input: EntityCommitInput<Id, State>,
    records: PostgresCommitRecords<Id, State>,
  ): Promise<void> {
    await records.current.write(input.next);
    for (const record of input.states ?? []) await records.states?.writeImmutable(record);
    for (const record of input.diagnostics ?? []) await records.diagnostics?.writeImmutable(record);
  }

  /**
   * Validates the commit against the Entity boundary captured by this handle.
   *
   * @typeParam Id Entity identifier type supplied by the commit.
   * @typeParam State Entity state message type supplied by the commit.
   * @param input Defines the Entity records to validate.
   */
  private validate<Id, State extends Message>(input: EntityCommitInput<Id, State>): void {
    if (input.entity.sourceType.typeName !== this.entity.sourceType.typeName)
      throw new PostgresStorageOperationError("Entity commit source type is incompatible.");
    if (input.entity.stateSchema.typeName !== this.entity.stateSchema.typeName)
      throw new PostgresStorageOperationError("Entity commit state schema is incompatible.");
    if (
      !PostgresCommitValues.sameBoundary(input.context, this.entity.context) ||
      !PostgresCommitValues.sameBoundary(input.entity.context, this.entity.context)
    )
      throw new PostgresStorageOperationError("Entity commit context is incompatible.");
    if (input.states?.length && !this.entity.stateHistory)
      throw new PostgresStorageOperationError("Entity state history is disabled.");
    if (input.diagnostics?.length && !this.entity.eventHistory)
      throw new PostgresStorageOperationError("Entity event history is disabled.");
    this.validateRows(input);
  }

  /**
   * Validates record identifiers inside one Entity commit.
   *
   * @typeParam Id Entity identifier type supplied by the commit.
   * @typeParam State Entity state message type supplied by the commit.
   * @param input Defines current and historical records to validate.
   */
  private validateRows<Id, State extends Message>(input: EntityCommitInput<Id, State>): void {
    for (const record of [input.next, ...(input.states ?? [])]) {
      const decoded = this.entity.id.unpack(record.entityId ?? ({} as never));
      if (
        decoded === undefined ||
        this.entity.id.key(decoded) !== this.entity.id.key(input.entityId as never)
      )
        throw new PostgresStorageOperationError(
          "Entity commit record does not identify the requested Entity.",
        );
    }
    this.validateEventIds(input.diagnostics, "diagnostic");
  }

  /**
   * Validates event identifiers for one immutable event family.
   *
   * @param events Events to validate when the family is enabled.
   * @param family Names the event family in validation errors.
   */
  private validateEventIds(events: readonly Event[] | undefined, family: string): void {
    const ids = events?.map((event) => event.id?.value) ?? [];
    if (ids.some((id) => id === undefined))
      throw new PostgresStorageOperationError(`Entity commit requires ${family} event IDs.`);
    if (ids.some((id) => id?.trim() === ""))
      throw new PostgresStorageOperationError(`Entity commit rejects blank ${family} event IDs.`);
    if (new Set(ids).size !== ids.length)
      throw new PostgresStorageOperationError(
        `Entity commit rejects duplicate ${family} event IDs.`,
      );
  }
}

const PostgresCommitValues = Object.freeze({
  /**
   * Compares two complete storage tenant boundaries.
   *
   * @param left First storage context.
   * @param right Second storage context.
   * @returns Whether both contexts select the same tenant boundary.
   */
  sameBoundary(left: object, right: object): boolean {
    return TenantBoundary.of(left as never).key === TenantBoundary.of(right as never).key;
  },
});
