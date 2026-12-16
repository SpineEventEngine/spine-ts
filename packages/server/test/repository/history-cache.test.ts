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

import { create } from "@bufbuild/protobuf";
import { StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";

import { RepositoryHistory } from "../../src/repository/repository.js";

const record = (version: bigint) =>
  Object.freeze({
    entityId: "task",
    state: create(StringValueSchema, { value: String(version) }),
    version,
    createdAt: create(TimestampSchema, { seconds: version }),
  });

describe("repository state-history cache", () => {
  it("prepends the full committed Event batch and falls back to storage on replay", async () => {
    const first = { version: 2n, id: "first" };
    const second = { version: 2n, id: "second" };
    const older = { version: 1n, id: "older" };
    let reads = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        reads++;
        return Promise.resolve([older]);
      },
      (event) => event.version,
      { cacheCompleteVersionGroups: true },
    );
    await cache.read(1);
    cache.append([]);
    cache.append([first, second]);
    expect(await cache.read(3)).toEqual([second, first, older]);
    expect(reads).toBe(1);
    cache.append([second]);
    expect(await cache.read(1)).toEqual([older]);
    cache.append([older, first]);
    expect(await cache.read(1)).toEqual([older]);
    expect(reads).toBe(3);
  });

  it("does not retain a shallow partial event-version group before a deeper read", async () => {
    const calls: { readonly depth: number; readonly startingFromVersion: bigint | undefined }[] =
      [];
    const first = Object.freeze({ id: "first", version: 5n });
    const second = Object.freeze({ id: "second", version: 5n });
    const older = Object.freeze({ id: "older", version: 4n });
    const cache = RepositoryHistory.createCache(
      (depth, startingFromVersion) => {
        calls.push({ depth, startingFromVersion });
        return Promise.resolve(
          startingFromVersion === undefined ? [first, second, older].slice(0, depth) : [older],
        );
      },
      (value) => value.version,
      { cacheCompleteVersionGroups: true },
    );

    await expect(cache.read(1)).resolves.toEqual([first]);
    await expect(cache.read(3)).resolves.toEqual([first, second, older]);
    expect(calls).toEqual([
      { depth: 2, startingFromVersion: undefined },
      { depth: 4, startingFromVersion: undefined },
    ]);
  });

  it("continues Event groups below the last complete version without repeating cached Events", async () => {
    const newest = Object.freeze({ id: "newest", version: 7n });
    const older = Object.freeze({ id: "older", version: 6n });
    const oldest = Object.freeze({ id: "oldest", version: 5n });
    const calls: (bigint | undefined)[] = [];
    const cache = RepositoryHistory.createCache(
      (depth, startingFromVersion) => {
        calls.push(startingFromVersion);
        return Promise.resolve(
          [newest, older, oldest]
            .filter(
              (entry) => startingFromVersion === undefined || entry.version < startingFromVersion,
            )
            .slice(0, depth),
        );
      },
      (entry) => entry.version,
      { cacheCompleteVersionGroups: true },
    );

    await expect(cache.read(1)).resolves.toEqual([newest]);
    await expect(cache.read(2)).resolves.toEqual([newest, older]);
    await expect(cache.read(3)).resolves.toEqual([newest, older, oldest]);
    expect(calls).toEqual([undefined, 7n, 6n]);
  });

  it("passes the oldest cached state as the exclusive boundary", async () => {
    const calls: (bigint | undefined)[] = [];
    const cache = RepositoryHistory.createCache(
      (depth, startingFromVersion) => {
        calls.push(startingFromVersion);
        const states = [record(5n), record(4n), record(3n)];
        return Promise.resolve(
          states
            .filter(
              (entry) => startingFromVersion === undefined || entry.version < startingFromVersion,
            )
            .slice(0, depth),
        );
      },
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await expect(cache.read(2)).resolves.toHaveLength(2);
    await expect(cache.read(3)).resolves.toHaveLength(3);
    expect(calls).toEqual([undefined, 4n]);
  });

  it("does not reread after a short provider result", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return Promise.resolve([record(5n)]);
      },
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await expect(cache.read(2)).resolves.toHaveLength(1);
    await expect(cache.read(4)).resolves.toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("continues ordered history across a legitimate version gap", async () => {
    const calls: (bigint | undefined)[] = [];
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) => {
        calls.push(startingFromVersion);
        return Promise.resolve(
          startingFromVersion === undefined ? [record(5n), record(4n)] : [record(2n)],
        );
      },
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await cache.read(2);
    await expect(cache.read(3)).resolves.toEqual([record(5n), record(4n), record(2n)]);
    expect(calls).toEqual([undefined, 4n]);
  });

  it("clears cached records when a continuation is not strictly older", async () => {
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) =>
        Promise.resolve(
          startingFromVersion === undefined ? [record(5n), record(4n)] : [record(4n)],
        ),
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await cache.read(2);
    await expect(cache.read(3)).resolves.toEqual([]);
  });

  it("rejects a duplicate or ascending version inside an initial page", async () => {
    const cache = RepositoryHistory.createCache(
      () => Promise.resolve([record(5n), record(5n), record(4n)]),
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await expect(cache.read(3)).resolves.toEqual([]);
  });

  it("rejects a duplicate or ascending version inside a continuation page", async () => {
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) =>
        Promise.resolve(
          startingFromVersion === undefined ? [record(5n), record(4n)] : [record(6n), record(6n)],
        ),
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await cache.read(2);
    await expect(cache.read(4)).resolves.toEqual([]);
  });

  it("does not let a stale deferred read repopulate an invalidated cache", async () => {
    let resolve: ((records: readonly ReturnType<typeof record>[]) => void) | undefined;
    const cache = RepositoryHistory.createCache(
      () =>
        new Promise<readonly ReturnType<typeof record>[]>((complete) => {
          resolve = complete;
        }),
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    const reading = cache.read(1);
    await Promise.resolve();
    await Promise.resolve();
    cache.clear();
    resolve?.([record(5n)]);
    await expect(reading).resolves.toEqual([]);
  });

  it("uses the default policy and caches an exhausted empty result", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return Promise.resolve([]);
      },
      () => undefined,
    );

    await expect(cache.read(3)).resolves.toEqual([]);
    await expect(cache.read(1)).resolves.toEqual([]);
    expect(calls).toBe(1);
  });

  it("serializes concurrent reads behind the first cache fill", async () => {
    let calls = 0;
    let resolve: ((records: readonly ReturnType<typeof record>[]) => void) | undefined;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return new Promise<readonly ReturnType<typeof record>[]>((complete) => {
          resolve = complete;
        });
      },
      (value) => value.version,
    );

    const first = cache.read(2);
    const second = cache.read(1);
    await Promise.resolve();
    await Promise.resolve();
    resolve?.([record(5n), record(4n)]);

    await expect(first).resolves.toHaveLength(2);
    await expect(second).resolves.toEqual([record(5n)]);
    expect(calls).toBe(1);
  });

  it("retries after a rejected provider read", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("history unavailable")) : Promise.resolve([]);
      },
      (value: ReturnType<typeof record>) => value.version,
    );

    await expect(cache.read(1)).rejects.toThrow("history unavailable");
    await expect(cache.read(1)).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  it("refreshes from the newest page when continuation observes a newer version", async () => {
    const calls: (bigint | undefined)[] = [];
    const cache = RepositoryHistory.createCache(
      (depth, startingFromVersion) => {
        calls.push(startingFromVersion);
        if (calls.length === 1) return Promise.resolve([record(5n), record(4n)]);
        if (startingFromVersion !== undefined) return Promise.resolve([record(6n)]);
        return Promise.resolve([record(6n), record(5n), record(4n)].slice(0, depth));
      },
      (value) => value.version,
    );

    await expect(cache.read(2)).resolves.toEqual([record(5n), record(4n)]);
    await expect(cache.read(3)).resolves.toEqual([record(6n), record(5n), record(4n)]);
    expect(calls).toEqual([undefined, 4n, undefined]);
  });

  it("rejects an unordered refreshed page after a newer continuation", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) => {
        calls += 1;
        if (calls === 1) return Promise.resolve([record(5n), record(4n)]);
        if (startingFromVersion !== undefined) return Promise.resolve([record(6n)]);
        return Promise.resolve([record(7n), record(7n), record(6n)]);
      },
      (value) => value.version,
      { requireDescendingVersions: true },
    );

    await expect(cache.read(2)).resolves.toEqual([record(5n), record(4n)]);
    await expect(cache.read(3)).resolves.toEqual([]);
  });

  it("does not retain a refreshed page invalidated while it is loading", async () => {
    let calls = 0;
    let resolveRefresh: ((records: readonly ReturnType<typeof record>[]) => void) | undefined;
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) => {
        calls += 1;
        if (calls === 1) return Promise.resolve([record(5n), record(4n)]);
        if (startingFromVersion !== undefined) return Promise.resolve([record(6n)]);
        return new Promise<readonly ReturnType<typeof record>[]>((complete) => {
          resolveRefresh = complete;
        });
      },
      (value) => value.version,
    );

    await cache.read(2);
    const refreshing = cache.read(3);
    while (resolveRefresh === undefined) await Promise.resolve();
    cache.clear();
    resolveRefresh([record(6n), record(5n), record(4n)]);

    await expect(refreshing).resolves.toEqual([]);
    expect(calls).toBe(3);
  });

  it("caches versionless complete-group results without inventing a continuation", async () => {
    const first = Object.freeze({ id: "first" });
    const second = Object.freeze({ id: "second" });
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return Promise.resolve([first, second]);
      },
      () => undefined,
      { cacheCompleteVersionGroups: true },
    );

    await expect(cache.read(1)).resolves.toEqual([first]);
    await expect(cache.read(2)).resolves.toEqual([first, second]);
    expect(calls).toBe(1);
  });

  it("excludes only the incomplete terminal version group from the cache", async () => {
    const calls: (bigint | undefined)[] = [];
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) => {
        calls.push(startingFromVersion);
        return Promise.resolve(
          startingFromVersion === undefined
            ? [record(5n), record(4n), record(4n)]
            : [record(4n), record(4n), record(3n)],
        );
      },
      (value) => value.version,
      { cacheCompleteVersionGroups: true },
    );

    await expect(cache.read(2)).resolves.toEqual([record(5n), record(4n)]);
    await expect(cache.read(3)).resolves.toEqual([record(5n), record(4n), record(4n)]);
    expect(calls).toEqual([undefined, 5n]);
  });

  it("serializes queued cache extensions without a redundant provider read", async () => {
    let calls = 0;
    let resolveFirst: ((records: readonly ReturnType<typeof record>[]) => void) | undefined;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        if (calls === 1)
          return new Promise<readonly ReturnType<typeof record>[]>((complete) => {
            resolveFirst = complete;
          });
        return Promise.resolve([record(4n)]);
      },
      (value) => value.version,
    );

    const first = cache.read(1);
    const second = cache.read(2);
    const sameDepth = cache.read(2);
    await Promise.resolve();
    await Promise.resolve();
    resolveFirst?.([record(5n)]);

    await expect(first).resolves.toEqual([record(5n)]);
    await expect(second).resolves.toEqual([record(5n), record(4n)]);
    await expect(sameDepth).resolves.toEqual([record(5n), record(4n)]);
    expect(calls).toBe(2);
  });

  it("drops a complete-group page invalidated while it is loading", async () => {
    let resolve: ((records: readonly ReturnType<typeof record>[]) => void) | undefined;
    const cache = RepositoryHistory.createCache(
      () =>
        new Promise<readonly ReturnType<typeof record>[]>((complete) => {
          resolve = complete;
        }),
      (value) => value.version,
      { cacheCompleteVersionGroups: true },
    );

    const reading = cache.read(1);
    await Promise.resolve();
    await Promise.resolve();
    cache.clear();
    resolve?.([record(5n), record(4n)]);

    await expect(reading).resolves.toEqual([]);
  });

  it("treats an empty complete-group page as exhausted history", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      () => {
        calls += 1;
        return Promise.resolve([]);
      },
      (value: ReturnType<typeof record>) => value.version,
      { cacheCompleteVersionGroups: true },
    );

    await expect(cache.read(2)).resolves.toEqual([]);
    await expect(cache.read(3)).resolves.toEqual([]);
    expect(calls).toBe(1);
  });

  it("accepts an empty newest-page refresh", async () => {
    let calls = 0;
    const cache = RepositoryHistory.createCache(
      (_depth, startingFromVersion) => {
        calls += 1;
        if (calls === 1) return Promise.resolve([record(5n), record(4n)]);
        if (startingFromVersion !== undefined) return Promise.resolve([record(6n)]);
        return Promise.resolve([]);
      },
      (value) => value.version,
    );

    await cache.read(2);
    await expect(cache.read(3)).resolves.toEqual([]);
    await expect(cache.read(1)).resolves.toEqual([]);
    expect(calls).toBe(3);
  });
});
