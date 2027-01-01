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

import { create, toBinary } from "@bufbuild/protobuf";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/base";
import { VersionSchema } from "@spine-event-engine/proto";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
// prettier-ignore
import {
  ActiveAgentRecordSchema,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";
import { EntityCommitStorageFactories } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
} from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { agentAttributes, entityInput } from "../../storage/test/entity/agent-live-fixtures.js";

import { DatastoreStorageFactory } from "../src/index.js";
import { HistoryDatastoreBackend } from "./datastore/entity-history-fixture.js";

describe("Datastore Agent current data offline", () => {
  it("loads each presence combination with one batch read and no transaction", async () => {
    const backend = new HistoryDatastoreBackend();
    const client = backend.client();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setStringifierRegistry(new StringifierRegistry())
      .build();
    const layout = entityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const current = factory.createRecordStorage(layout.context, layout.recordSpec);
    const id = (ticketNumber: string) => create(SupportReplyAgentIdSchema, { ticketNumber });
    const state = (ticketNumber: string): EntityRecord => {
      const entityId = id(ticketNumber);
      return create(EntityRecordSchema, {
        entityId: layout.id.pack(entityId),
        state: AnyPacker.pack(
          SupportReplyDraftSchema,
          create(SupportReplyDraftSchema, { id: entityId }),
        ),
        version: create(VersionSchema, { number: 1 }),
      });
    };
    try {
      const currentOnly = state("current-only");
      const both = state("both");
      const attributesOnly = agentAttributes(id("attributes-only"));
      const bothAttributes = agentAttributes(id("both"));
      await current.write(currentOnly);
      await current.write(both);
      await commits.writeAgentAttributes(id("attributes-only"), attributesOnly);
      await commits.writeAgentAttributes(id("both"), bothAttributes);
      const get = vi.spyOn(client, "get");

      for (const [ticketNumber, expectedCurrent, expectedAttributes] of [
        ["absent", undefined, undefined],
        ["current-only", currentOnly, undefined],
        ["attributes-only", undefined, attributesOnly],
        ["both", both, bothAttributes],
      ] as const) {
        const readsBefore = client.getCalls;
        const result = await commits.readAgentCurrent(id(ticketNumber));
        expect(client.getCalls - readsBefore).toBe(1);
        expect(
          result.current === undefined ? undefined : toBinary(EntityRecordSchema, result.current),
        ).toEqual(
          expectedCurrent === undefined ? undefined : toBinary(EntityRecordSchema, expectedCurrent),
        );
        expect(
          result.attributes === undefined
            ? undefined
            : toBinary(ActiveAgentRecordSchema, result.attributes),
        ).toEqual(
          expectedAttributes === undefined
            ? undefined
            : toBinary(ActiveAgentRecordSchema, expectedAttributes),
        );
      }
      expect(client.transactionCalls).toBe(0);
      expect(get).toHaveBeenCalledTimes(4);
      expect(get.mock.calls.every(([keys]) => Array.isArray(keys) && keys.length === 2)).toBe(true);
    } finally {
      current.close();
      await commits.close();
      await factory.close();
    }
  });

  it("matches both batch members by key when Datastore returns them in reverse order", async () => {
    const backend = new HistoryDatastoreBackend();
    const client = backend.client();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setStringifierRegistry(new StringifierRegistry())
      .build();
    const layout = entityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "reverse" });
    const next = create(EntityRecordSchema, {
      entityId: layout.id.pack(id),
      state: AnyPacker.pack(SupportReplyDraftSchema, create(SupportReplyDraftSchema, { id })),
      version: create(VersionSchema, { number: 2 }),
    });
    const attributes = agentAttributes(id);
    try {
      await commits.commit({ context: layout.context, entity: layout, entityId: id, next });
      await commits.writeAgentAttributes(id, attributes);
      const originalGet = client.get.bind(client);
      vi.spyOn(client, "get").mockImplementation(async (keys) => {
        const [rows] = await originalGet(keys);
        return [Array.isArray(rows) ? rows.reverse() : rows];
      });
      const result = await commits.readAgentCurrent(id);
      expect(result.current?.version?.number).toBe(2);
      expect(result.attributes?.agent).toEqual(attributes.agent);
      expect(client.getCalls).toBe(1);
      expect(client.transactionCalls).toBe(0);
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("rejects a batch member from another Agent instead of pairing unrelated data", async () => {
    const backend = new HistoryDatastoreBackend();
    const client = backend.client();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setStringifierRegistry(new StringifierRegistry())
      .build();
    const layout = entityInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const requested = create(SupportReplyAgentIdSchema, { ticketNumber: "requested" });
    const different = create(SupportReplyAgentIdSchema, { ticketNumber: "different" });
    try {
      await commits.writeAgentAttributes(different, agentAttributes(different));
      const originalGet = client.get.bind(client);
      vi.spyOn(client, "get").mockImplementation(async (keys) => {
        if (!Array.isArray(keys)) throw new Error("Expected a paired Agent lookup.");
        const [rows] = await originalGet(keys);
        const differentKey = [...backend.entities.keys()]
          .map((key) => JSON.parse(key) as [string | undefined, string[]])
          .find(([, path]) => path.includes("spine_agent_attributes"));
        if (differentKey === undefined) throw new Error("Expected an active Agent row.");
        const other = client.entity(
          client.key({
            ...(differentKey[0] === undefined ? {} : { namespace: differentKey[0] }),
            path: differentKey[1],
          }),
        );
        if (other === undefined) throw new Error("Expected the other Agent row.");
        return [[...(rows as object[]), other]] as never;
      });
      await expect(commits.readAgentCurrent(requested)).rejects.toThrow(
        "Datastore Agent batch returned an unexpected record identity.",
      );
      expect(client.getCalls).toBe(1);
      expect(client.transactionCalls).toBe(0);
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("rejects an Agent batch whose result is not an entity array", async () => {
    const backend = new HistoryDatastoreBackend();
    const client = backend.client();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setStringifierRegistry(new StringifierRegistry())
      .build();
    const commits = EntityCommitStorageFactories.create(factory, entityInput());
    const get = vi.spyOn(client, "get").mockResolvedValue([undefined] as never);
    try {
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "malformed" });
      await expect(commits.readAgentCurrent(id)).rejects.toThrow(
        "Datastore Agent batch did not return an array.",
      );
      expect(get).toHaveBeenCalledOnce();
    } finally {
      await commits.close();
      await factory.close();
    }
  });
});
