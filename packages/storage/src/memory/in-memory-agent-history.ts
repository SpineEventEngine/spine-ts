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

import type { AgentHistoryEntry } from "@spine-event-engine/proto/agent";

import type {
  AgentHistoryPage,
  AgentHistoryRead,
  AgentHistoryStorage,
  AgentHistoryStorageInput,
} from "../entity/agent-history.js";
import { TenantBoundary } from "../internal/tenancy.js";
import { AgentHistoryRecords } from "../entity/agent-history-record-spec.js";
import { AgentHistoryIndex } from "./agent-history-index.js";
import { AgentHistoryMutationQueue } from "./agent-history-mutation-queue.js";
import { InMemoryStorageBackend } from "./in-memory-storage-backend.js";
import type { KeyedSerialQueue } from "./in-memory-entity-history.js";

/**
 * Opens scoped in-memory Agent history handles.
 */
export interface MemoryAgentHistoryAccess {
  /**
   * Opens an indexed in-memory history handle.
   *
   * @typeParam Id Typed Agent identifier.
   * @param backend Shared in-memory backend.
   * @param input Bounded Context, state type, and typed ID scope.
   * @returns Independently closeable history handle.
   */
  open<Id>(
    backend: InMemoryStorageBackend,
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id>;
}

/**
 * Opens indexed Agent history against one in-memory backend.
 */
export const MemoryAgentHistory: MemoryAgentHistoryAccess = Object.freeze({
  /**
   * Opens an independent handle for the Agent state type and tenant boundary.
   *
   * @typeParam Id Typed Agent identifier.
   * @param backend Shared in-memory backend.
   * @param input State type, tenant, and ID codec.
   * @returns Independently closeable indexed history handle.
   */
  open<Id>(
    backend: InMemoryStorageBackend,
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id> {
    const records = InMemoryStorageBackend.bind(
      backend,
      "entity",
      TenantBoundary.of(input.context),
      `agent-history:${input.stateTypeUrl}`,
      () => new Map<string, AgentHistoryIndex>(),
    );
    return new MemoryAgentHistoryHandle(
      input.agent,
      input.stateTypeUrl,
      input.idText,
      records,
      AgentHistoryMutationQueue.bind(backend, TenantBoundary.of(input.context)),
    );
  },
});

/**
 * Provides indexed append-only history for one memory repository scope.
 *
 * @typeParam Id Typed Agent identifier.
 */
class MemoryAgentHistoryHandle<Id> implements AgentHistoryStorage<Id> {
  readonly capacity = Object.freeze({});

  readonly #agent: AgentHistoryStorageInput<Id>["agent"];

  readonly #records: Map<string, AgentHistoryIndex>;

  readonly #stateTypeUrl: string;

  readonly #idText: AgentHistoryStorageInput<Id>["idText"];

  readonly #queue: KeyedSerialQueue;

  #open = true;

  /**
   * Binds one typed ID codec to the retained per-Agent indexes.
   *
   * @param agent Constructs the complete typed Agent identity.
   * @param stateTypeUrl Registered state type for this handle.
   * @param idText Converts typed IDs to configured instance keys.
   * @param records Retained indexes in the provider backend.
   * @param queue Serializes standalone append with fenced execution writes.
   */
  constructor(
    agent: AgentHistoryStorageInput<Id>["agent"],
    stateTypeUrl: string,
    idText: AgentHistoryStorageInput<Id>["idText"],
    records: Map<string, AgentHistoryIndex>,
    queue: KeyedSerialQueue,
  ) {
    this.#agent = agent;
    this.#stateTypeUrl = stateTypeUrl;
    this.#idText = idText;
    this.#records = records;
    this.#queue = queue;
  }

  /**
   * Adds an immutable entry to the typed Agent's indexes.
   *
   * @param entityId Typed Agent identifier.
   * @param entry Complete Proto history entry.
   * @returns Resolves after the entry is indexed.
   */
  append(entityId: Id, entry: AgentHistoryEntry): Promise<void> {
    return this.appendAll(entityId, [entry]);
  }

  /**
   * Writes atomically adds an immutable group after validating all rows and indexes.
   *
   * @param entityId Typed Entity identifier.
   * @param entries Complete immutable history group.
   * @returns Completion after the immutable audit group commits atomically.
   */
  async appendAll(entityId: Id, entries: readonly AgentHistoryEntry[]): Promise<void> {
    this.#requireOpen();
    const agent = this.#verifiedAgent(entityId);
    const key = this.#key(entityId);
    const captured = entries.map((entry) => AgentHistoryRecords.capture(agent, entry));
    if (captured.length === 0) return;
    await this.#queue.run(key, () => {
      const existing = this.#records.get(key);
      const index = existing ?? new AgentHistoryIndex();
      index.withEntries(captured).apply();
      if (existing === undefined) this.#records.set(key, index);
    });
  }

  /**
   * Reads one bounded indexed view of a typed Agent.
   *
   * @param request Entity ID, view, complete boundary, and response bounds.
   * @returns Independent Proto entries and continuation status.
   */
  read(request: AgentHistoryRead<Id>): Promise<AgentHistoryPage> {
    return Promise.resolve().then(() => {
      this.#requireOpen();
      this.#validateRead(request);
      this.#verifiedAgent(request.entityId);
      const index = this.#records.get(this.#key(request.entityId)) ?? new AgentHistoryIndex();
      return index.read(request.view, request.after, request.count, request.maxBytes);
    });
  }

  /**
   * Reads one prepared model request by its immutable identity.
   *
   * @param entityId Typed Agent identifier.
   * @param callId Logical model call ID.
   * @returns Independent original request entry, when present.
   */
  readModelRequest(entityId: Id, callId: string): Promise<AgentHistoryEntry | undefined> {
    return Promise.resolve().then(() => {
      this.#requireOpen();
      if (!callId) throw new TypeError("Model call ID is required.");
      this.#verifiedAgent(entityId);
      return this.#records.get(this.#key(entityId))?.modelRequest(callId);
    });
  }

  /**
   * Closes this handle while retaining backend history for a later handle.
   */
  close(): void {
    this.#open = false;
  }

  /**
   * Validates positive finite page bounds and a category-compatible boundary.
   *
   * @param request History read bounds and view.
   */
  #validateRead(request: AgentHistoryRead<Id>): void {
    if (!Number.isSafeInteger(request.count) || request.count <= 0)
      throw new RangeError("Agent history count must be a positive safe integer.");
    if (
      request.maxBytes !== undefined &&
      (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)
    )
      throw new RangeError("Agent history maxBytes must be a positive safe integer.");
    const category = request.view.kind;
    if (request.after !== undefined && category !== "full" && request.after.category !== category)
      throw new TypeError("Agent history boundary category does not match the view.");
  }

  /**
   * Maps a typed Agent ID to its canonical storage key.
   *
   * @param entityId Typed Agent identifier.
   * @returns Canonical storage key.
   */
  #key(entityId: Id): string {
    return this.#idText(entityId);
  }

  /**
   * Checks that the ID codec produces the registered Agent state type.
   *
   * @param entityId Typed Agent identifier.
   * @returns Complete typed Agent identity.
   */
  #verifiedAgent(entityId: Id): ReturnType<AgentHistoryStorageInput<Id>["agent"]> {
    const agent = this.#agent(entityId);
    if (agent.stateTypeUrl !== this.#stateTypeUrl)
      throw new TypeError("Agent history state type differs from registration.");
    return agent;
  }

  /**
   * Rejects use after this independent handle closes.
   */
  #requireOpen(): void {
    if (!this.#open) throw new Error("Agent history storage handle is closed.");
  }
}
