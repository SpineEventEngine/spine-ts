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

import { create } from "@bufbuild/protobuf";
import { EmptySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { ModelPreferenceSchema, AiModelKind } from "@spine-event-engine/proto/agent";
import { VersionSchema } from "@spine-event-engine/proto";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import { describe, expect, it } from "vitest";

import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
  type SupportReplyAgentId,
  type SupportReplyDraft,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { EntityCommitStorageFactories } from "../../src/internal/entity-commit.js";
import { AgentHistoryStorageFactories } from "../../src/internal/agent-history.js";
import { AgentAttributes } from "../../src/internal/agent-attributes.js";
import { InMemoryStorageFactory } from "../../src/memory/in-memory-storage-factory.js";
import { RecordSpec } from "../../src/record/record-spec.js";
import type { EntityStorageInput } from "../../src/internal/entity-history.js";
import { agentAttributes } from "./agent-live-fixtures.js";
import { conversation } from "./agent-history-fixtures.js";

describe("independent Agent persistence", () => {
  it("rejects invalid attributes passed directly to the storage adapter", async () => {
    const factory = new InMemoryStorageFactory();
    const layout = sourceEntityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = createAgentId();
    const attributes = agentAttributes(id);
    const preference = create(ModelPreferenceSchema, {
      kind: AiModelKind.GENERATION,
      selection: { case: "inheritRepositoryDefault", value: create(EmptySchema) },
    });
    attributes.modelPreferences.push(preference, preference);
    try {
      await expect(commits.writeAgentAttributes(id, attributes)).rejects.toThrow(
        "unique supported kinds",
      );
      expect((await commits.readAgentCurrent(id)).attributes).toBeUndefined();
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("captures active attributes before asynchronous storage work", async () => {
    const factory = new InMemoryStorageFactory();
    const layout = sourceEntityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = createAgentId();
    const attributes = agentAttributes(id);
    try {
      const write = commits.writeAgentAttributes(id, attributes);
      attributes.modelPreferences.push(
        create(ModelPreferenceSchema, {
          kind: AiModelKind.GENERATION,
          selection: { case: "inheritRepositoryDefault", value: create(EmptySchema) },
        }),
      );
      await write;
      expect((await commits.readAgentCurrent(id)).attributes?.modelPreferences).toEqual([]);
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("replaces active data without an initial-image condition", async () => {
    const factory = new InMemoryStorageFactory();
    const layout = sourceEntityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = createAgentId();
    const first = agentAttributes(id);
    const preference = create(ModelPreferenceSchema, {
      kind: AiModelKind.GENERATION,
      selection: { case: "inheritRepositoryDefault", value: create(EmptySchema) },
    });
    const second = agentAttributes(id, [preference]);
    try {
      await commits.writeAgentAttributes(id, first);
      await commits.writeAgentAttributes(id, second);
      expect((await commits.readAgentCurrent(id)).attributes).toEqual(second);
      expect((await commits.readAgentCurrent(id)).current).toBeUndefined();
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("stores current state separately from active data and history", async () => {
    const factory = new InMemoryStorageFactory();
    const layout = { ...sourceEntityInput(), stateHistory: true };
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = createAgentId();
    const next = create(EntityRecordSchema, {
      entityId: layout.id.pack(id),
      state: AnyPacker.pack(SupportReplyDraftSchema, create(SupportReplyDraftSchema, { id })),
      version: create(VersionSchema, { number: 1 }),
    });
    const entry = conversation("independent", "reply", create(TimestampSchema, { seconds: 1n }));
    const history = AgentHistoryStorageFactories.create(factory, {
      context: layout.context,
      stateTypeName: layout.stateSchema.typeName,
      idText: layout.id.key,
      agent: (value: SupportReplyAgentId) => AgentAttributes.id(layout, value),
    });
    try {
      await commits.commit({ context: layout.context, entity: layout, entityId: id, next });
      expect(await commits.readAgentCurrent(id)).toEqual({ current: next, attributes: undefined });
      await history.appendAll(id, [entry]);
      expect(
        (await history.read({ entityId: id, view: { kind: "full" }, count: 10 })).entries.map(
          (value) => value.item,
        ),
      ).toEqual([entry.item]);
      expect((await commits.readAgentCurrent(id)).attributes).toBeUndefined();
      await commits.writeAgentAttributes(id, agentAttributes(id));
      expect((await commits.readAgentCurrent(id)).current).toEqual(next);
    } finally {
      history.close();
      await commits.close();
      await factory.close();
    }
  });

  it("replaces an existing entry and adds the rest of the group", async () => {
    const factory = new InMemoryStorageFactory();
    const layout = sourceEntityInput();
    const id = createAgentId();
    const first = conversation("same", "first", create(TimestampSchema, { seconds: 1n }));
    const replacement = conversation("same", "different", create(TimestampSchema, { seconds: 1n }));
    const extra = conversation("extra", "second", create(TimestampSchema, { seconds: 2n }));
    const history = AgentHistoryStorageFactories.create(factory, {
      context: layout.context,
      stateTypeName: layout.stateSchema.typeName,
      idText: layout.id.key,
      agent: (value: SupportReplyAgentId) => AgentAttributes.id(layout, value),
    });
    try {
      await history.appendAll(id, [first]);
      await history.appendAll(id, [extra, replacement]);
      expect(
        (await history.read({ entityId: id, view: { kind: "full" }, count: 10 })).entries.map(
          (value) => value.item,
        ),
      ).toEqual([extra.item, replacement.item]);
    } finally {
      history.close();
      await factory.close();
    }
  });
});

function createAgentId() {
  return create(SupportReplyAgentIdSchema, { ticketNumber: "T-live-commit" });
}

/**
 * Builds the source-package layout used by internal memory storage tests.
 *
 * @returns Typed Support Agent Entity layout.
 */
function sourceEntityInput(): EntityStorageInput<SupportReplyAgentId, SupportReplyDraft> {
  return {
    context: { name: "Support", multitenant: false },
    id: {
      clone: (id) => create(SupportReplyAgentIdSchema, { ticketNumber: id.ticketNumber }),
      key: (id) => id.ticketNumber,
      pack: (id) => AnyPacker.pack(SupportReplyAgentIdSchema, id),
      unpack: (value) => AnyPacker.tryUnpack(value, SupportReplyAgentIdSchema),
    },
    columns: [],
    recordSpec: new RecordSpec<SupportReplyAgentId, EntityRecord>({
      sourceType: SupportReplyDraftSchema,
      recordType: EntityRecordSchema,
      idSchema: SupportReplyAgentIdSchema,
      extractId: (record) => {
        if (
          record.entityId === undefined ||
          AnyPacker.typeName(record.entityId) !== SupportReplyAgentIdSchema.typeName
        )
          throw new TypeError("Support Agent current record requires its typed ID.");
        return AnyPacker.unpack(record.entityId, SupportReplyAgentIdSchema);
      },
    }),
    sourceType: SupportReplyDraftSchema,
    stateSchema: SupportReplyDraftSchema,
  };
}
