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

import { Datastore } from "@google-cloud/datastore";
import { StoragePreparations } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";

import { entityInput } from "../../storage/test/entity/agent-live-fixtures.js";
import { DatastoreStorageFactory } from "../src/index.js";
import { DatastoreEntityCommitStorage } from "../src/datastore/entity-history.js";

describe("Datastore Agent preparation without an emulator", () => {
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
    const layout = entityInput();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(new Datastore({ projectId: "spine-env-lifecycle-datastore" }))
      .useEntityStorage(layout.stateSchema, () => {
        throw new Error("custom creator invoked");
      })
      .build();
    try {
      await expect(
        StoragePreparations.for(factory).prepareAgentCommit(layout, "create"),
      ).rejects.toThrow(/does not support native Agent transactions/i);
    } finally {
      await factory.close();
    }
  });
});
