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

import { Datastore, DatastoreClient } from "@google-cloud/datastore";
import { InboxMessageStatus } from "@spine-event-engine/proto/delivery";
import { afterEach, expect, it, vi } from "vitest";
import { DatastoreInboxMutations } from "../src/datastore/inbox-mutations.js";

afterEach(() => vi.restoreAllMocks());

it("checks a complete inbox row before a masked update with a revision-only token", async () => {
  const client = new Datastore({ projectId: "inbox-page-contract" });
  const lookup = vi.spyOn(DatastoreClient.prototype, "lookup");
  const commit = vi.spyOn(DatastoreClient.prototype, "commit");
  const key = client.key(["inbox", "message"]);
  lookup.mockResolvedValueOnce([
    {
      found: [
        {
          version: "2",
          entity: {
            properties: {
              bytes: { blobValue: Buffer.alloc(100) },
              status: { integerValue: InboxMessageStatus.TO_DELIVER },
              when_keep_until: { nullValue: 0 },
            },
          },
        },
      ],
    },
  ] as never);
  const mutations = new DatastoreInboxMutations(client, (operation) => operation(), 100);
  try {
    await expect(
      mutations.markDelivered(key, { seconds: 1n, nanos: 0 } as never, "2"),
    ).rejects.toThrow(/size limit/);
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0]?.[0]).not.toHaveProperty("propertyMask");
    expect(commit).not.toHaveBeenCalled();
  } finally {
    await mutations.close();
  }
});

it("keeps the revision-only update fast path when the local limit is disabled", async () => {
  const client = new Datastore({ projectId: "inbox-page-contract" });
  const lookup = vi.spyOn(DatastoreClient.prototype, "lookup");
  const commit = vi.spyOn(DatastoreClient.prototype, "commit");
  commit.mockResolvedValueOnce([{ mutationResults: [{}] }] as never);
  const mutations = new DatastoreInboxMutations(client, (operation) => operation(), false);
  try {
    await expect(
      mutations.markDelivered(
        client.key(["inbox", "message"]),
        { seconds: 1n, nanos: 0 } as never,
        "2",
      ),
    ).resolves.toBeDefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  } finally {
    await mutations.close();
  }
});

it("refreshes a stale oversized page estimate before updating a smaller inbox row", async () => {
  const client = new Datastore({ projectId: "inbox-page-contract" });
  const lookup = vi.spyOn(DatastoreClient.prototype, "lookup");
  const commit = vi.spyOn(DatastoreClient.prototype, "commit");
  lookup.mockResolvedValueOnce([
    {
      found: [
        {
          version: "3",
          entity: {
            properties: {
              bytes: { blobValue: Buffer.alloc(1) },
              status: { integerValue: InboxMessageStatus.TO_DELIVER },
              when_keep_until: { nullValue: 0 },
            },
          },
        },
      ],
    },
  ] as never);
  commit.mockResolvedValueOnce([{ mutationResults: [{}] }] as never);
  const mutations = new DatastoreInboxMutations(client, (operation) => operation(), 160);
  try {
    await expect(
      mutations.markDelivered(
        client.key(["inbox", "message"]),
        { seconds: 1n, nanos: 0 } as never,
        { version: "2", size: 200 },
      ),
    ).resolves.toBeDefined();
    expect(lookup).toHaveBeenCalledOnce();
    expect(commit.mock.calls[0]?.[0]).toMatchObject({ mutations: [{ baseVersion: "3" }] });
  } finally {
    await mutations.close();
  }
});
