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

import { clone, type Message } from "@bufbuild/protobuf";
import type { AgentHistoryEntry } from "@spine-event-engine/proto/agent";
import { EntityRecordSchema } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import { eventHistorySpec, stateHistorySpec } from "../entity/entity-history-record-spec.js";
import { AgentHistoryRecords } from "../entity/agent-history-record-spec.js";
import {
  EntityCommitSnapshots,
  type AgentCurrentData,
  type EntityCommitInput,
  type EntityCommitStorage,
} from "../internal/entity-commit.js";
import { AgentAttributes, type ActiveAgentRecord } from "../internal/agent-attributes.js";
import { TenantBoundary } from "../internal/tenancy.js";
import type { EntityRecord } from "../entity/entity-record.js";
import type { RecordSpec } from "../record/record-spec.js";
import type { StorageGroup } from "../record/storage-group.js";
import type { StorageContext } from "../storage/storage.js";
import {
  MemoryEntityStorageFactory,
  ENTITY_SCOPE_MUTATION_KEY,
  InMemoryEntityHistory,
  MemoryEntityEventHistory,
  type EntityStorageInput,
  type InMemoryEntityStorage,
} from "./in-memory-entity-history.js";
import { InMemoryRecordStorage } from "./in-memory-record-storage.js";
import { TenantRecords } from "./tenant-records.js";
import { AgentHistoryIndex } from "./agent-history-index.js";
import { AgentHistoryMutationQueue } from "./agent-history-mutation-queue.js";
import { InMemoryStorageBackend } from "./in-memory-storage-backend.js";
import { KeyedSerialQueue } from "./in-memory-entity-history.js";

/**
 * Acquires one tenant slice for a generated record family.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored message type.
 */
type OpenRecords = <I, R extends Message>(
  context: StorageContext,
  spec: RecordSpec<I, R>,
  group?: StorageGroup,
) => TenantRecords<I, R>;

/**
 * Retained current, state-history, and Entity event-history handles for a commit.
 */
type CommitHandles = readonly [
  InMemoryEntityStorage<unknown, Message>,
  InMemoryEntityHistory<unknown, Message> | undefined,
  MemoryEntityEventHistory<unknown> | undefined,
];

interface AgentFamilies {
  attributes: Map<string, ActiveAgentRecord>;
  history: Map<string, AgentHistoryIndex>;
  queue: KeyedSerialQueue;
}

/**
 * Writes in-memory Entity records in order and retains a completed prefix.
 */
export class MemoryEntityCommitStorage implements EntityCommitStorage {
  /**
   * Tenant boundary selected by this handle.
   */
  readonly #tenantKey: TenantBoundary["key"];

  /**
   * Whether this handle uses multitenant storage.
   */
  readonly #multitenant: boolean;

  /**
   * Whether this handle accepts commits.
   */
  #open = true;

  readonly #active = new Set<Promise<unknown>>();

  #agent: AgentFamilies | undefined;

  /**
   * Repeatable asynchronous close completion.
   */
  #closing: Promise<void> | undefined;

  #idleOutcome: { error?: Error } | undefined;

  #entity: InMemoryEntityStorage<unknown, Message> | undefined;

  /**
   * Retained state-history records.
   */
  #states: InMemoryEntityHistory<unknown, Message> | undefined;

  #diagnostics: MemoryEntityEventHistory<unknown> | undefined;

  /**
   * Creates one source- and tenant-bound commit handle.
   *
   * @param entities Opens current Entity storage.
   * @param openRecords Opens generated history and Event record slices.
   * @param input Captures the Entity source and tenant boundary.
   * @param backend Shared tenant memory families for attributes and audit.
   * @param onClose Releases factory tracking after terminal cleanup.
   */
  constructor(
    private readonly entities: MemoryEntityStorageFactory,
    private readonly openRecords: OpenRecords,
    private readonly input: EntityStorageInput<unknown, Message>,
    private readonly backend: InMemoryStorageBackend,
    private readonly onClose: () => void = () => undefined,
  ) {
    this.#tenantKey = TenantBoundary.of(input.context).key;
    this.#multitenant = input.context.multitenant;
  }

  /**
   * Binds shared Agent families only when this handle performs Agent work.
   * @returns Cached preference, audit, and mutation-queue families.
   */
  private agentFamilies(): AgentFamilies {
    if (this.#agent !== undefined) return this.#agent;
    const tenant = TenantBoundary.of(this.input.context);
    this.#agent = {
      attributes: InMemoryStorageBackend.bind(
        this.backend,
        "entity",
        tenant,
        `agent-attributes:${this.input.stateSchema.typeName}`,
        () => new Map<string, ActiveAgentRecord>(),
      ),
      history: InMemoryStorageBackend.bind(
        this.backend,
        "entity",
        tenant,
        `agent-history:${AgentHistoryRecords.groupFor(this.input.stateSchema.typeName).name}`,
        () => new Map<string, AgentHistoryIndex>(),
      ),
      queue: AgentHistoryMutationQueue.bind(this.backend, tenant),
    };
    return this.#agent;
  }

  /**
   * Writes current state, state history, then Entity event history.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the proposed mutation.
   * @returns Completion after every record has been stored.
   */
  commit<I, S extends Message>(input: EntityCommitInput<I, S>): Promise<void> {
    this.requireOpen();
    this.requireCompatible(input);
    return this.track(() => {
      const snapshot = EntityCommitSnapshots.capture(input);
      return this.apply(snapshot);
    });
  }

  /**
   * Reads a detached current preference image from the retained tenant family.
   * @param entityId Typed Agent identifier.
   * @returns Complete selections or absent record.
   */
  readAgentCurrent(entityId: unknown): Promise<AgentCurrentData> {
    this.requireOpen();
    return this.track(async () => {
      const id = this.input.id.clone(entityId);
      const key = AgentAttributes.id(this.input, id);
      const slot = await this.attributesSlot(key);
      const agentKey = this.input.id.key(id);
      return this.agentFamilies().queue.run(agentKey, () =>
        this.entities.backend(this.input).mutationQueue.run(ENTITY_SCOPE_MUTATION_KEY, () => {
          const current = this.entities.backend(this.input).current.get(agentKey) as
            EntityRecord | undefined;
          const attributes = this.agentFamilies().attributes.get(slot);
          if (attributes !== undefined) AgentAttributes.requireIdentity(attributes, key);
          return {
            current: current === undefined ? undefined : clone(EntityRecordSchema, current),
            attributes: attributes === undefined ? undefined : AgentAttributes.copy(attributes),
          };
        }),
      );
    });
  }

  /**
   * Replaces one complete active Agent record independently of Entity history.
   * @param entityId Typed Agent identifier.
   * @param attributes Complete active Agent record.
   * @returns Completion after the active record is stored.
   */
  writeAgentAttributes(entityId: unknown, attributes: ActiveAgentRecord): Promise<void> {
    this.requireOpen();
    return this.track(async () => {
      const id = this.input.id.clone(entityId);
      const key = AgentAttributes.id(this.input, id);
      const next = AgentAttributes.copy(attributes);
      AgentAttributes.requireIdentity(next, key);
      const slot = await this.attributesSlot(key);
      const agentKey = this.input.id.key(id);
      await this.agentFamilies().queue.run(agentKey, () => {
        this.agentFamilies().attributes.set(slot, next);
      });
    });
  }

  /**
   * Writes an Agent history group in one memory mutation.
   * @param entityId Typed Agent identifier.
   * @param entries Audit entries to append.
   * @returns Completion after the group is stored.
   */
  appendAgentHistory(entityId: unknown, entries: readonly AgentHistoryEntry[]): Promise<void> {
    this.requireOpen();
    return this.track(async () => {
      if (entries.length === 0) return;
      const id = this.input.id.clone(entityId);
      const key = AgentAttributes.id(this.input, id);
      const historyKey = AgentHistoryRecords.scope(key);
      const captured = entries.map((entry) => AgentHistoryRecords.capture(key, entry));
      await this.agentFamilies().queue.run(this.input.id.key(id), () => {
        const index = this.agentFamilies().history.get(historyKey) ?? new AgentHistoryIndex();
        index.withEntries(captured).apply();
        this.agentFamilies().history.set(historyKey, index);
      });
    });
  }

  /**
   * Calculates a bounded v1 slot from complete preference identity evidence.
   * @param key Complete generated Agent identity.
   * @returns Fixed 67-character provider slot.
   */
  private async attributesSlot(key: NonNullable<ActiveAgentRecord["agent"]>): Promise<string> {
    const runtime = globalThis as unknown as {
      TextEncoder: new () => { encode(value: string): Uint8Array };
      crypto: { subtle: { digest(algorithm: string, value: Uint8Array): Promise<ArrayBuffer> } };
    };
    const bytes = new runtime.TextEncoder().encode(AgentAttributes.text(key));
    const hash = new Uint8Array(await runtime.crypto.subtle.digest("SHA-256", bytes));
    return `v1:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }

  /**
   * Closes retained resources after admitted work settles.
   *
   * @returns The repeatable close outcome.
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
   * Closes retained adapters only when no commit is admitted.
   */
  closeIdle(): void {
    if (this.#active.size) throw new Error("Entity commit cannot close idle while work is active.");
    if (this.#idleOutcome !== undefined) {
      if (this.#idleOutcome.error !== undefined) throw this.#idleOutcome.error;
      return;
    }
    if (this.#closing !== undefined) throw new Error("Entity commit close is in progress.");
    this.#open = false;
    const failure = this.closeRetained();
    this.#idleOutcome = failure === undefined ? {} : { error: failure };
    this.onClose();
    if (failure !== undefined) throw failure;
  }

  /**
   * Applies one captured mutation without cross-record compensation.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies immutable record snapshots.
   * @returns Completion after every requested record write.
   */
  private async apply<I, S extends Message>(input: EntityCommitInput<I, S>): Promise<void> {
    this.requireEnabledHistories(input);
    this.validateRows(input);
    const [entity, states, diagnostics] = this.openCommit(input);
    await entity.current.write(input.next);
    for (const state of input.states ?? []) await states?.append(state);
    for (const diagnostic of input.diagnostics ?? []) await diagnostics?.append(diagnostic);
  }

  /**
   * Acquires only missing record families and retains them for this handle.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies current state and requested histories.
   * @returns Retained Entity and requested family handles.
   */
  private openCommit<I, S extends Message>(input: EntityCommitInput<I, S>): CommitHandles {
    const acquired: { close(): void }[] = [];
    try {
      const entity = this.#entity ?? this.openCurrent(input, acquired);
      const states = input.states?.length
        ? (this.#states ?? this.openStates(input, acquired))
        : undefined;
      const diagnostics = input.diagnostics?.length
        ? (this.#diagnostics ?? this.openDiagnostics(input, acquired))
        : undefined;
      this.#entity = entity;
      if (states !== undefined) this.#states = states;
      if (diagnostics !== undefined) this.#diagnostics = diagnostics;
      return [entity, states, diagnostics];
    } catch (error) {
      const failures = this.closeGroup(acquired);
      if (failures.length)
        throw new AggregateError([error, ...failures], "Entity commit acquisition failed.");
      throw error;
    }
  }

  /**
   * Acquires the current Entity adapter once.
   *
   * @param acquired Newly acquired handles to close on failure.
   * @param input The captured Entity persistence input.
   * @returns The retained current Entity record handle.
   * @typeParam I Entity identifier or record type.
   * @typeParam S Generated Entity state message type.
   */
  private openCurrent<I, S extends Message>(
    input: EntityCommitInput<I, S>,
    acquired: { close(): void }[],
  ): InMemoryEntityStorage<unknown, Message> {
    const entityInput = { ...input.entity };
    delete entityInput.stateHistoryStorage;
    delete entityInput.eventHistoryStorage;
    const entity = this.entities.create(entityInput);
    acquired.push(entity);
    return entity as unknown as InMemoryEntityStorage<unknown, Message>;
  }

  /**
   * Acquires retained state-history storage and its adapter.
   *
   * @param acquired Newly acquired handles to close on failure.
   * @param input The captured Entity persistence input.
   * @returns The retained state-history record handle.
   * @typeParam I Entity identifier or record type.
   * @typeParam S Generated Entity state message type.
   */
  private openStates<I, S extends Message>(
    input: EntityCommitInput<I, S>,
    acquired: { close(): void }[],
  ): InMemoryEntityHistory<unknown, Message> {
    const states = input.states?.length ? stateHistorySpec(input.entity.stateSchema) : undefined;
    if (states === undefined) throw new Error("State history was not requested.");
    const records = new InMemoryRecordStorage(input.context, states.spec, () =>
      this.openRecords(input.context, states.spec, states.group),
    );
    acquired.push(records);
    const adapter = new InMemoryEntityHistory({
      id: input.entity.id,
      records,
      stateSchema: input.entity.stateSchema,
      queue: this.entities.backend(input.entity).mutationQueue,
    });
    return adapter as unknown as InMemoryEntityHistory<unknown, Message>;
  }

  /**
   * Acquires retained diagnostic history storage and its adapter.
   *
   * @param acquired Newly acquired handles to close on failure.
   * @param input The captured Entity persistence input.
   * @returns The retained diagnostic Event record handle.
   * @typeParam I Entity identifier or record type.
   * @typeParam S Generated Entity state message type.
   */
  private openDiagnostics<I, S extends Message>(
    input: EntityCommitInput<I, S>,
    acquired: { close(): void }[],
  ): MemoryEntityEventHistory<unknown> {
    const layout = eventHistorySpec(input.entity.stateSchema);
    const records = new InMemoryRecordStorage(input.context, layout.spec, () =>
      this.openRecords(input.context, layout.spec, layout.group),
    );
    acquired.push(records);
    return new MemoryEntityEventHistory({
      id: input.entity.id,
      records,
      queue: this.entities.backend(input.entity).mutationQueue,
    }) as MemoryEntityEventHistory<unknown>;
  }

  /**
   * Registers provider work before invoking the operation.
   *
   * @param action The admitted provider operation.
   * @returns The admitted provider operation completion.
   * @typeParam Value Result type of the admitted provider operation.
   */
  private track<Value>(action: () => Promise<Value>): Promise<Value> {
    let complete!: (value: Value) => void;
    let fail!: (error: unknown) => void;
    const work = new Promise<Value>((resolve, reject) => {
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
   * Waits for admitted commits and reports every retained close failure.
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
   * Closes retained adapters once after no commit remains active.
   *
   * @returns A cleanup failure, if any.
   */
  private closeRetained(): Error | undefined {
    const ports: { close(): void }[] = [];
    for (const port of [this.#diagnostics, this.#states, this.#entity]) {
      if (port !== undefined) ports.push(port);
    }
    this.#diagnostics = undefined;
    this.#states = undefined;
    this.#entity = undefined;
    const failures = this.closeGroup(ports);
    if (failures.length === 1) return failures[0] as Error;
    return failures.length
      ? new AggregateError(failures, "Entity commit close failed.")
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
   * Validates current Entity identity before writes.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the captured mutation.
   */
  private validateRows<I, S extends Message>(input: EntityCommitInput<I, S>): void {
    const nextId =
      input.next.entityId === undefined ? undefined : input.entity.id.unpack(input.next.entityId);
    if (nextId === undefined || input.entity.id.key(nextId) !== input.entity.id.key(input.entityId))
      throw new Error("Entity commit current record identifies another Entity.");
  }

  /**
   * Rejects disabled history families.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the proposed histories.
   */
  private requireEnabledHistories<I, S extends Message>(input: EntityCommitInput<I, S>): void {
    if ((input.states?.length ?? 0) > 0 && !input.entity.stateHistory)
      throw new Error("Entity commit cannot append state history when it is disabled.");
    if ((input.diagnostics?.length ?? 0) > 0 && !input.entity.eventHistory)
      throw new Error("Entity commit cannot append event history when it is disabled.");
  }

  /**
   * Checks the tenant and source captured by this handle.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the requested scope.
   */
  private requireCompatible<I, S extends Message>(input: EntityCommitInput<I, S>): void {
    if (
      input.context.multitenant !== this.#multitenant ||
      TenantBoundary.of(input.context).key !== this.#tenantKey ||
      TenantBoundary.of(input.entity.context).key !== this.#tenantKey ||
      input.entity.sourceType.typeName !== this.input.sourceType.typeName
    ) {
      throw new Error("Entity commit handle cannot commit another Entity storage scope.");
    }
  }

  /**
   * Rejects commits after this handle closes.
   */
  private requireOpen(): void {
    if (!this.#open) throw new Error("Entity commit storage is closed.");
  }
}
