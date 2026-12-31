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
import { EventSchema, type Event } from "@spine-event-engine/proto";
import type { AgentHistoryEntry } from "@spine-event-engine/proto/agent";
import { EntityRecordSchema } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
// prettier-ignore
import type {
  ActiveAgentRecord,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";

import type { EntityRecord } from "../entity/entity-record.js";
import type { StorageContext } from "../storage/storage.js";
import type { EntityStorageInput } from "./entity-history.js";
import type { StorageFactory } from "../storage/storage-factory.js";
import { TenantBoundary } from "./tenancy.js";

/**
 * Describes one prepared provider mutation for an Entity commit.
 *
 * This provider-only ordinary `commit()` input combines current state and retained
 * histories. Providers write current state, state history, then Entity event history.
 * A failed commit can leave
 * a completed prefix on every provider. Single-record conditional operations
 * remain atomic per storage slot; this port does not coordinate multiple records.
 *
 * @typeParam I Entity identifier type.
 * @typeParam S Entity state message type.
 */
export interface EntityCommitInput<I, S extends Message> {
  // prettier-ignore

  /**
   * Identifies the storage scope for this commit.
   */
  readonly context: StorageContext;

  /**
   * Defines the Entity storage layout mutated by this commit.
   */
  readonly entity: EntityStorageInput<I, S>;

  /**
   * Identifies the Entity record being changed.
   */
  readonly entityId: I;

  /**
   * Stores the next current record.
   */
  readonly next: EntityRecord;

  /**
   * Adds retained Entity state-history rows.
   */
  readonly states?: readonly EntityRecord[];

  /**
   * Adds retained diagnostic Entity-event rows.
   */
  readonly diagnostics?: readonly Event[];
}

/**
 * One paired read of current state and active Agent attributes.
 */
export interface AgentCurrentData {
  /**
   * Saved domain Entity record, when one exists.
   */
  readonly current: EntityRecord | undefined;

  /**
   * Saved framework attributes, when one exists.
   */
  readonly attributes: ActiveAgentRecord | undefined;
}

/**
 * Captures prepared Entity records before provider I/O or a bounded retry.
 *
 * Every retry reuses the same Entity ID, versions, and Event IDs; providers
 * never invoke the application handler to prepare a second mutation.
 */
export const EntityCommitSnapshots: Readonly<{
  /**
   * Captures one prepared mutation before provider I/O.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Supplies the prepared mutation.
   * @returns An independent mutation snapshot.
   */
  capture<I, S extends Message>(input: EntityCommitInput<I, S>): EntityCommitInput<I, S>;
}> = Object.freeze({
  // prettier-ignore

  /**
   * Copies one mutation and its tenant boundary before the first await.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state type.
   * @param input Supplies the prepared mutation.
   * @returns Independent records for every provider attempt.
   */
  capture<I, S extends Message>(input: EntityCommitInput<I, S>): EntityCommitInput<I, S> {
    const boundary = TenantBoundary.of(input.context);
    const context: StorageContext = boundary.tenantId === undefined
      ? { name: input.context.name, multitenant: false }
      : { name: input.context.name, multitenant: true, tenantId: boundary.tenantId };
    const next = clone(EntityRecordSchema, input.next);
    return {
      ...input,
      context,
      entity: { ...input.entity, context },
      entityId: input.entity.id.clone(input.entityId),
      next,
      ...(input.states === undefined
        ? {}
        : {
            states: input.states.map((record) =>
              record === input.next ? next : clone(EntityRecordSchema, record),
            ),
          }),
      ...(input.diagnostics === undefined
        ? {}
        : { diagnostics: input.diagnostics.map((event) => clone(EventSchema, event)) }),
    };
  },
});

/**
 * A provider handle for one bounded Entity scope.
 *
 * An ordinary `commit()` may retain a completed prefix when a later record fails. Retrying
 * the same captured input reuses versions and Event IDs. An Event's presence
 * alone does not establish that current state was saved.
 * Agent attributes and history use separate writes.
 */
export interface EntityCommitStorage {
  // prettier-ignore

  /**
   * Applies one Entity mutation across its current and history records.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Defines the current record and retained history work.
   * @returns Resolves when the Entity mutation completes.
   */
  commit<I, S extends Message>(input: EntityCommitInput<I, S>): Promise<void>;

  /**
   * Reads current domain state and complete Agent attributes together.
   *
   * @param entityId Original typed Agent identifier.
   * @returns Independent current-state and attributes images, including absence.
   */
  readAgentCurrent(entityId: unknown): Promise<AgentCurrentData>;

  /**
   * Replaces the complete active Agent record by its typed Entity ID.
   * @param entityId Typed Agent identifier.
   * @param attributes Complete active Agent record.
   * @returns Completion after the active record is stored.
   */
  writeAgentAttributes(entityId: unknown, attributes: ActiveAgentRecord): Promise<void>;

  /**
   * Writes an Agent history group atomically within its one history family.
   * @param entityId Typed Agent identifier.
   * @param entries Agent audit entries in their append order.
   * @returns Completion after the history group is stored.
   */
  appendAgentHistory(entityId: unknown, entries: readonly AgentHistoryEntry[]): Promise<void>;

  /**
   * Closes retained resources after admitted work settles.
   *
   * @returns The repeatable close outcome, including cleanup failures.
   */
  close(): Promise<void>;

  /**
   * Closes an idle commit handle during synchronous assembly rollback.
   */
  closeIdle(): void;
}

/**
 * Defines the provider-only storage-factory capability required by repositories.
 */
export interface EntityCommitStorageFactory {
  // prettier-ignore

  /**
   * Creates a handle that persists one Entity's prepared records.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param input Identifies the Entity storage layout the handle may commit.
   * @returns The independently closeable provider commit handle.
   */
  createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage;
}

/**
 * The framework-only access point for provider commit factories.
 */
interface EntityCommitFactoryAccess {
  // prettier-ignore

  /**
   * Registers the Entity commit capability of one storage factory.
   *
   * @param factory Identifies the storage factory that provides the capability.
   * @param creator Creates commit handles for that provider.
   */
  register(factory: StorageFactory, creator: EntityCommitStorageFactory): void;

  /**
   * Creates a commit handle registered by a storage provider.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param factory Identifies the provider storage factory.
   * @param input Defines the Entity storage layout to commit.
   * @returns The provider commit handle.
   */
  create<I, S extends Message>(
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage;
}

/**
 * Provides the typed internal lookup for provider-managed Entity commit handles.
 *
 * Provider adapters register their creator while constructing their factory;
 * the end-user storage root deliberately exposes no commit-construction method.
 */
export const EntityCommitStorageFactories: EntityCommitFactoryAccess = Object.freeze({
  register(factory: StorageFactory, creator: EntityCommitStorageFactory): void {
    creators.set(factory, creator);
  },

  /**
   * Creates the registered provider's Entity commit handle.
   *
   * @typeParam I Entity identifier type.
   * @typeParam S Entity state message type.
   * @param factory Identifies the registered provider.
   * @param input Defines the Entity scope.
   * @returns The provider commit handle.
   */
  create<I, S extends Message>(
    factory: StorageFactory,
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const creator = creators.get(factory);
    if (creator === undefined)
      throw new Error("StorageFactory does not provide the required Entity commit storage.");
    return creator.createEntityCommitStorage(input);
  },
});

const creators = new WeakMap<StorageFactory, EntityCommitStorageFactory>();
