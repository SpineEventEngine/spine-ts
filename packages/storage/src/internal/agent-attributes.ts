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

import { clone, create, type Message } from "@bufbuild/protobuf";
import { Validate } from "@spine-event-engine/validation";
import {
  AiModelKind,
  type AgentId,
  type ModelCall,
  type ModelPreference,
} from "@spine-event-engine/proto/agent";
import {
  ActiveAgentRecordSchema,
  type ActiveAgentRecord as ProtoActiveAgentRecord,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";

import type { EntityStorageInput } from "./entity-history.js";
import { AgentIdentity } from "./agent-identity.js";
import { RecordSpec } from "../record/record-spec.js";
import { StorageGroup } from "../record/storage-group.js";

/**
 * Complete provider image of one Agent's framework attributes.
 */
export type ActiveAgentRecord = ProtoActiveAgentRecord;

/**
 * Complete Agent attributes and typed identity operations for providers.
 */
interface AgentAttributesAccess {
  readonly group: StorageGroup;

  /**
   * Creates the physical attributes record definition.
   * @param digest Provider SHA-256 encoder.
   * @returns The record definition.
   */
  spec(digest: (value: string) => string): RecordSpec<string, ActiveAgentRecord>;

  /**
   * Captures the complete typed Agent identity.
   * @typeParam I Typed Agent identifier.
   * @typeParam S Agent state message.
   * @param entity Bound Entity layout.
   * @param entityId Typed Agent identifier.
   * @returns Detached Agent identity.
   */
  id<I, S extends Message>(entity: EntityStorageInput<I, S>, entityId: I): AgentId;

  /**
   * Encodes the exact typed identity tuple.
   * @param agent Complete Agent identity.
   * @returns Stable tuple text for a bounded slot.
   */
  text(agent: AgentId): string;

  /**
   * Checks a record received from storage without copying it.
   *
   * @param record An independently decoded record.
   * @returns The same record after successful validation.
   */
  checked(record: ActiveAgentRecord): ActiveAgentRecord;

  /**
   * Captures a validated record before asynchronous storage access.
   *
   * @param record Validated Agent attributes.
   * @returns An independent copy.
   */
  snapshot(record: ActiveAgentRecord): ActiveAgentRecord;

  /**
   * Validates and detaches a complete attributes image.
   * @param record Complete stored or prepared image.
   * @returns Independent validated attributes.
   */
  copy(record: ActiveAgentRecord): ActiveAgentRecord;

  /**
   * Creates a complete attributes image.
   * @param agent Complete typed Agent identity.
   * @param preferences Complete model selections.
   * @param pending Complete pending model calls.
   * @returns Detached attributes record.
   */
  record(
    agent: AgentId,
    preferences: readonly ModelPreference[],
    pending: readonly ModelCall[],
  ): ActiveAgentRecord;

  /**
   * Verifies the body identity against its bounded physical slot.
   * @param record Persisted attributes record.
   * @param agent Expected complete identity.
   */
  requireIdentity(record: ActiveAgentRecord, agent: AgentId): void;
}

/**
 * Captures and compares complete framework-maintained Agent attributes.
 */
export const AgentAttributes: AgentAttributesAccess = Object.freeze({
  group: new StorageGroup("spine_agent_attributes"),

  /**
   * Creates one bounded physical attributes family.
   * @param digest Provider SHA-256 hex encoder.
   * @returns Generated record layout with complete identity evidence.
   */
  spec(digest: (value: string) => string): RecordSpec<string, ActiveAgentRecord> {
    return new RecordSpec<string, ActiveAgentRecord>({
      idKind: "string",
      recordType: ActiveAgentRecordSchema,
      extractId: (record) => {
        if (record.agent === undefined) throw new TypeError("Agent attributes require identity.");
        return "v1:" + digest(this.text(record.agent));
      },
    });
  },

  /**
   * Captures the exact state type name and packed typed Agent identifier.
   * @typeParam I Typed Agent identifier.
   * @typeParam S Agent state message.
   * @param entity Bound Entity layout and ID codec.
   * @param entityId Typed Agent identifier.
   * @returns Complete generated Agent identity.
   */
  id<I, S extends Message>(entity: EntityStorageInput<I, S>, entityId: I): AgentId {
    return AgentIdentity.id(entity, entityId);
  },

  /**
   * Encodes exact typed identity fields for a bounded provider slot.
   * @param agent Complete Agent identity.
   * @returns Stable versioned tuple text.
   */
  text(agent: AgentId): string {
    return AgentIdentity.text(agent);
  },

  /**
   * Checks complete attributes, duplicate selections, and duplicate pending calls.
   * @param record Current or proposed attributes.
   * @returns The validated record.
   */
  checked(record: ActiveAgentRecord): ActiveAgentRecord {
    Validate.check(ActiveAgentRecordSchema, record);
    const agent = record.agent;
    if (agent === undefined) throw new TypeError("Agent attributes require identity.");
    const seenKinds = new Set<AiModelKind>();
    for (const preference of record.modelPreferences) {
      if (
        (preference.kind !== AiModelKind.GENERATION && preference.kind !== AiModelKind.DECISION) ||
        seenKinds.has(preference.kind)
      )
        throw new TypeError("Agent model preferences require unique supported kinds.");
      seenKinds.add(preference.kind);
    }
    const seenCalls = new Set<string>();
    for (const call of record.pendingModelCalls) {
      const id = call.id?.value;
      if (!id || seenCalls.has(id))
        throw new TypeError("Agent pending model call ID must be unique.");
      if (call.agent === undefined || this.text(call.agent) !== this.text(agent))
        throw new TypeError("Agent pending model call has a different Agent identity.");
      seenCalls.add(id);
    }
    return record;
  },

  /**
   * Captures a validated record before asynchronous storage access.
   *
   * @param record Validated Agent attributes.
   * @returns An independent copy.
   */
  snapshot(record: ActiveAgentRecord): ActiveAgentRecord {
    return clone(ActiveAgentRecordSchema, record);
  },

  /**
   * Checks and copies a record when reading shared in-memory data.
   *
   * @param record Stored or prepared record.
   * @returns An independent validated copy.
   */
  copy(record: ActiveAgentRecord): ActiveAgentRecord {
    return this.snapshot(this.checked(record));
  },

  /**
   * Creates a validated complete attributes image.
   * @param agent Typed Agent identity.
   * @param preferences Complete next model selections.
   * @param pending Complete next pending calls.
   * @returns Detached record.
   */
  record(
    agent: AgentId,
    preferences: readonly ModelPreference[],
    pending: readonly ModelCall[],
  ): ActiveAgentRecord {
    return this.copy(
      create(ActiveAgentRecordSchema, {
        agent,
        modelPreferences: [...preferences],
        pendingModelCalls: [...pending],
      }),
    );
  },

  /**
   * Verifies a stored record's complete typed identity.
   * @param record Stored attributes.
   * @param agent Expected Agent identity.
   */
  requireIdentity(record: ActiveAgentRecord, agent: AgentId): void {
    if (record.agent === undefined || this.text(record.agent) !== this.text(agent))
      throw new Error("Agent attributes identity conflict.");
  },
});
