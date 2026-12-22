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

import { create, toBinary } from "@bufbuild/protobuf";
import { EmptySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/core";
import {
  AgentHistoryEntrySchema,
  AiModelKind,
  ModelPreferenceSchema,
} from "@spine-event-engine/proto/agent";
import { VersionSchema } from "@spine-event-engine/proto";
import { EntityRecordSchema } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  AgentAttributes,
  AgentHistoryStorageFactories,
  AgentHistoryRecords,
  EntityCommitStorageFactories,
  StoragePreparations,
  type EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import { Datastore } from "@google-cloud/datastore";

import {
  SupportReplyAgentIdSchema,
  type SupportReplyAgentId,
  type SupportReplyAgentState,
  SupportReplyAgentStateSchema,
} from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  agentAttributes,
  checkAgentCurrentMatrix,
  entityInput,
} from "../../storage/test/entity/agent-live-fixtures.js";
import { conversation } from "../../storage/test/entity/agent-history-fixtures.js";
import { DatastoreStorageFactory } from "../src/index.js";
import { DatastoreEntityCommitStorage } from "../src/datastore/entity-history.js";

const url = process.env.DATASTORE_EMULATOR_HOST;

describe("Datastore Agent preparation without an emulator", () => {
  it("checks a prepared history entity once in atomic Agent commit", async () => {
    const entry = conversation("sized-audit", "thread", create(TimestampSchema, { seconds: 1n }));
    const prepared = {
      key: { path: ["agent_history", "audit"], namespace: "tenant" },
      data: { bytes: toBinary(AgentHistoryEntrySchema, entry) },
    };
    const transactionEntity = vi.fn(() => prepared);
    const get = vi.fn(() => Promise.resolve([undefined]));
    const storage = { transactionEntity };
    const commits = new DatastoreEntityCommitStorage(
      entityInput() as never,
      () => {
        throw new Error("unused");
      },
      () => undefined,
      1,
    );
    const internal = commits as unknown as {
      agentImmutable: (...args: unknown[]) => Promise<void>;
    };
    const staged: unknown[] = [];
    await expect(internal.agentImmutable({ get }, staged, storage, entry, 1)).rejects.toThrow(
      /entity.*size limit/i,
    );
    expect(transactionEntity).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(staged).toHaveLength(0);
  });

  it("propagates one native Agent transaction abort after rollback", async () => {
    const failure = Object.assign(new Error("native contention"), { code: 10 });
    const transaction = {
      run: vi.fn().mockResolvedValue(undefined),
      save: vi.fn(),
      commit: vi.fn().mockRejectedValue(failure),
      rollback: vi.fn().mockResolvedValue(undefined),
    };
    const attributes = { transaction: vi.fn(() => transaction) };
    const commits = new DatastoreEntityCommitStorage(entityInput() as never, () => {
      throw new Error("unused");
    });
    const internal = commits as unknown as {
      agentLocked: () => Promise<void>;
      agentTransaction: (...args: unknown[]) => Promise<void>;
    };
    vi.spyOn(internal, "agentLocked").mockResolvedValue(undefined);
    await expect(
      internal.agentTransaction({ attributes }, "agent", 0, undefined, {}, undefined, []),
    ).rejects.toBe(failure);
    expect(attributes.transaction).toHaveBeenCalledOnce();
    expect(transaction.rollback).toHaveBeenCalledOnce();
  });

  it("rejects custom storage without invoking its creator during Agent preparation", async () => {
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(new Datastore({ projectId: "spine-env-lifecycle-datastore" }))
      .useEntityStorage(SupportReplyAgentStateSchema, () => {
        throw new Error("custom creator invoked");
      })
      .build();
    const layout = entityInput();
    try {
      await expect(
        StoragePreparations.for(factory).prepareAgentCommit(layout, "create"),
      ).rejects.toThrow(/does not support native Agent transactions/i);
    } finally {
      await factory.close();
    }
  });
});

describe.skipIf(url === undefined)("Datastore live Agent conditional persistence", () => {
  it("reads every current-state and attributes presence combination", async () => {
    const registry = new StringifierRegistry();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(new Datastore({ projectId: `spine-agent-matrix-${String(Date.now())}` }))
      .setStringifierRegistry(registry)
      .build();
    try {
      await checkAgentCurrentMatrix(factory, `datastore-matrix-${String(Date.now())}`);
    } finally {
      await factory.close();
    }
  });

  it("drains an admitted Agent commit when close starts in the ID callback", async () => {
    const registry = new StringifierRegistry();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(new Datastore({ projectId: "spine-env-lifecycle-datastore" }))
      .setStringifierRegistry(registry)
      .build();
    const original = entityInput();
    let closing: Promise<void> | undefined;
    const layout = {
      ...original,
      id: {
        ...original.id,
        clone: (id: SupportReplyAgentId) => {
          closing ??= factory.close();
          return original.id.clone(id);
        },
      },
    } as unknown as EntityStorageInput<SupportReplyAgentId, SupportReplyAgentState>;
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const entityId = create(SupportReplyAgentIdSchema, {
      ticketNumber: `close-${String(Date.now())}-${String(process.pid)}`,
    });
    await commits.commitAgent({
      entityId,
      expectedVersion: 0,
      expectedAttributes: undefined,
      attributes: agentAttributes(entityId, []),
    });
    await closing;
    await expect(
      commits.readAgentCurrent(entityId).then((data) => data.attributes?.modelPreferences),
    ).rejects.toThrow(/closed/i);
  });

  it("reopens complete preferences, current state, and final audit without an execution head", async () => {
    const stringifiers = new StringifierRegistry();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(new Datastore({ projectId: "spine-env-lifecycle-datastore" }))
      .setStringifierRegistry(stringifiers)
      .build();
    const layout = { ...entityInput(), stateHistory: true } as unknown as EntityStorageInput<
      SupportReplyAgentId,
      SupportReplyAgentState
    >;
    const preparation = StoragePreparations.for(factory);
    await preparation.prepareAgentCommit(layout, "create");
    await preparation.prepareAgentCommit(layout, "check");
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const id = create(SupportReplyAgentIdSchema, {
      ticketNumber: `live-${String(Date.now())}-${String(process.pid)}`,
    });
    const preference = create(ModelPreferenceSchema, {
      kind: AiModelKind.GENERATION,
      selection: { case: "inheritRepositoryDefault", value: create(EmptySchema) },
    });
    const entry = conversation(
      "datastore-live-final",
      "draft-reply",
      create(TimestampSchema, { seconds: 101n }),
    );
    const next = create(EntityRecordSchema, {
      entityId: layout.id.pack(id),
      state: AnyPacker.pack(
        SupportReplyAgentStateSchema,
        create(SupportReplyAgentStateSchema, { id }),
      ),
      version: create(VersionSchema, { number: 1 }),
    });
    try {
      await expect(
        commits.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
      ).resolves.toBeUndefined();
      const requestedPreferences = [preference];
      const pendingCommit = commits.commitAgent({
        entityId: id,
        expectedVersion: 0,
        expectedAttributes: undefined,
        attributes: agentAttributes(id, requestedPreferences),
        entityCommit: {
          context: layout.context,
          entity: layout,
          entityId: id,
          next,
          states: [next],
        },
        historyEntries: [entry],
      });
      requestedPreferences.splice(0);
      await pendingCommit;
      await expect(
        commits.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
      ).resolves.toEqual([preference]);
      const history = AgentHistoryStorageFactories.create(factory, {
        context: layout.context,
        stateTypeName: layout.stateSchema.typeName,
        idText: layout.id.key,
        agent: (value: typeof id) => AgentAttributes.id(layout, value),
      });
      try {
        const page = await history.read({ entityId: id, view: { kind: "full" }, count: 10 });
        expect(page.entries.map((value) => toBinary(AgentHistoryEntrySchema, value))).toEqual([
          toBinary(
            AgentHistoryEntrySchema,
            AgentHistoryRecords.capture(AgentAttributes.id(layout, id), entry),
          ),
        ]);
      } finally {
        history.close();
      }
      await expect(
        commits.commitAgent({
          entityId: id,
          expectedVersion: 0,
          expectedAttributes: agentAttributes(id, [preference]),
          attributes: agentAttributes(id, []),
        }),
      ).rejects.toThrow(/Version/i);
      await expect(
        commits.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
      ).resolves.toEqual([preference]);
      await commits.commitAgent({
        entityId: id,
        expectedVersion: 1,
        expectedAttributes: agentAttributes(id, [preference]),
        attributes: agentAttributes(id, []),
      });
      await expect(
        commits.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
      ).resolves.toEqual([]);
      await expect(
        commits.commitAgent({
          entityId: id,
          expectedVersion: 1,
          expectedAttributes: agentAttributes(id, [preference]),
          attributes: agentAttributes(id, [preference]),
        }),
      ).rejects.toThrow(/attributes/i);
      const conflictedNext = create(EntityRecordSchema, {
        ...next,
        version: create(VersionSchema, { number: 2 }),
      });
      await expect(
        commits.commitAgent({
          entityId: id,
          expectedVersion: 1,
          expectedAttributes: agentAttributes(id, []),
          attributes: agentAttributes(id, [preference]),
          entityCommit: {
            context: layout.context,
            entity: layout,
            entityId: id,
            next: conflictedNext,
            states: [conflictedNext],
          },
          historyEntries: [
            conversation(
              "datastore-live-final",
              "different-final",
              create(TimestampSchema, { seconds: 103n }),
            ),
          ],
        }),
      ).rejects.toThrow();
      await expect(
        commits.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
      ).resolves.toEqual([]);
      const current = factory.createRecordStorage(layout.context, layout.recordSpec);
      try {
        await expect(current.read(id)).resolves.toEqual(next);
      } finally {
        current.close();
      }
      const contenderA = EntityCommitStorageFactories.create(factory, layout);
      const contenderB = EntityCommitStorageFactories.create(factory, layout);
      const raceId = create(SupportReplyAgentIdSchema, { ticketNumber: `${id.ticketNumber}-race` });
      try {
        const outcomes = await Promise.allSettled([
          contenderA.commitAgent({
            entityId: raceId,
            expectedVersion: 0,
            expectedAttributes: undefined,
            attributes: agentAttributes(raceId, [preference]),
          }),
          contenderB.commitAgent({
            entityId: raceId,
            expectedVersion: 0,
            expectedAttributes: undefined,
            attributes: agentAttributes(raceId, []),
          }),
        ]);
        const successful = outcomes.filter((result) => result.status === "fulfilled");
        expect(successful.length).toBeLessThanOrEqual(1);
        for (const outcome of outcomes) {
          if (outcome.status !== "rejected") continue;
          expect(outcome.reason).toBeInstanceOf(Error);
          const failure = outcome.reason as Error & { code?: number };
          expect(
            failure.code === 10 ||
              failure.message.includes("Agent attributes changed during the live turn."),
          ).toBe(true);
        }
        const persisted = await contenderA
          .readAgentCurrent(raceId)
          .then((data) => data.attributes?.modelPreferences);
        expect(persisted).toEqual(
          await contenderB
            .readAgentCurrent(raceId)
            .then((data) => data.attributes?.modelPreferences),
        );
        expect(persisted).toEqual(
          outcomes[0].status === "fulfilled"
            ? [preference]
            : outcomes[1].status === "fulfilled"
              ? []
              : undefined,
        );
        const nextPreferences = persisted?.length === 1 ? [] : [preference];
        await contenderA.commitAgent({
          entityId: raceId,
          expectedVersion: 0,
          expectedAttributes:
            persisted === undefined ? undefined : agentAttributes(raceId, persisted),
          attributes: agentAttributes(raceId, nextPreferences),
        });
        await expect(
          contenderB.readAgentCurrent(raceId).then((data) => data.attributes?.modelPreferences),
        ).resolves.toEqual(nextPreferences);
      } finally {
        await Promise.all([contenderA.close(), contenderB.close()]);
      }
      await commits.close();
      const reopened = EntityCommitStorageFactories.create(factory, layout);
      try {
        await expect(
          reopened.readAgentCurrent(id).then((data) => data.attributes?.modelPreferences),
        ).resolves.toEqual([]);
      } finally {
        await reopened.close();
      }
    } finally {
      await commits.close();
      await factory.close();
    }
  });
});
