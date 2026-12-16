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
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  PlaceViewSchema,
  type PlaceView,
} from "@spine-event-engine/example-fieldnotes-model/generated/spine/examples/fieldnotes/entities_pb.js";
import {
  CoordinatesSchema,
  PlaceIdSchema,
} from "@spine-event-engine/example-fieldnotes-model/generated/spine/examples/fieldnotes/types_pb.js";
import { UserIdSchema } from "@spine-event-engine/proto/generated/spine/core/user_id_pb.js";
import { expect, it } from "vitest";
import { FieldnotesPlaceCollection } from "../src/place-collection";

function place(id: string, revision = 1, removed = false, seconds = 1n, nanos = 0): PlaceView {
  return create(PlaceViewSchema, {
    id: create(PlaceIdSchema, { value: id }),
    author: create(UserIdSchema, { value: "author" }),
    name: removed ? "" : id,
    coordinates: removed
      ? undefined
      : create(CoordinatesSchema, { latitude: 38.7, longitude: -9.1 }),
    whenCreated: removed ? undefined : create(TimestampSchema, { seconds, nanos }),
    revision,
    removed,
  });
}

it("shows scanned and live places newest first using full creation-time precision", async () => {
  let firstPage = true;
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => {
      if (!firstPage) return Promise.resolve([]);
      firstPage = false;
      return Promise.resolve([place("older", 1, false, 10n, 1)]);
    },
    () => undefined,
  );
  await collection.scan();
  collection.receive(place("newer-nanos", 1, false, 10n, 2));
  collection.receive(place("newest-seconds", 1, false, 11n, 0));
  expect(collection.places().map((view) => view.id?.value)).toEqual([
    "newest-seconds",
    "newer-nanos",
    "older",
  ]);
});

it("reads more than 1000 places in one ordered response", async () => {
  const first = Array.from({ length: 1_001 }, (_, i) =>
    place(`a-${String(i).padStart(5, "0")}`, 1, false, 100n, 1_001 - i),
  );
  const second = [place("á-place", 1, false, 99n, 2), place("東京-place", 1, false, 99n, 1)];
  let reads = 0;
  const collection = new FieldnotesPlaceCollection(
    "author",
    async () => {
      await Promise.resolve();
      reads++;
      return [...first, ...second];
    },
    () => undefined,
  );
  await collection.scan();
  expect(collection.places()).toHaveLength(1_003);
  expect(reads).toBe(1);
});

it("keeps a live insertion and a terminal deletion across a full scan", async () => {
  let next!: (value: PlaceView[]) => void;
  const pending = new Promise<PlaceView[]>((resolve) => {
    next = resolve;
  });
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => pending,
    () => undefined,
  );
  const scanning = collection.scan();
  await Promise.resolve();
  collection.receive(place("earlier", 2));
  collection.receive(place("later", 3, true));
  next([place("later")]);
  await scanning;
  expect(collection.places().map((view) => view.id?.value)).toEqual(["earlier"]);
  collection.receive(place("later", 2));
  expect(collection.places().map((view) => view.id?.value)).toEqual(["earlier"]);
});

it("preserves prior visible data when a later read fails and rejects a missing creation time", async () => {
  let fail = false;
  const collection = new FieldnotesPlaceCollection(
    "author",
    async () => {
      await Promise.resolve();
      if (fail) throw new Error("read failed");
      return [place("initial")];
    },
    () => undefined,
  );
  await collection.scan();
  fail = true;
  await expect(collection.scan()).rejects.toThrow("read failed");
  expect(collection.places().map((view) => view.id?.value)).toEqual(["initial"]);
  const invalid = place("bad");
  invalid.whenCreated = undefined;
  expect(() => {
    collection.receive(invalid);
  }).toThrow("creation time");
});

it("rejects a stale removal and a foreign principal without exposing either record", () => {
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve([]),
    () => undefined,
  );
  collection.receive(place("kept", 4));
  collection.receive(place("kept", 2));
  expect(collection.places()[0]?.revision).toBe(4);
  collection.receive(place("kept", 3, true));
  expect(collection.places().map((view) => view.id?.value)).toEqual(["kept"]);
  const foreign = place("foreign");
  foreign.author = create(UserIdSchema, { value: "someone-else" });
  expect(() => {
    collection.receive(foreign);
  }).toThrow("invalid author");
  expect(() => {
    collection.receive(place(""));
  }).toThrow("invalid author");
  expect(() => {
    collection.receive(place("invalid-revision", 0));
  }).toThrow("invalid author");
  expect(collection.places().map((view) => view.id?.value)).toEqual(["kept"]);
});

it("waits for the resulting view revision and cancels outstanding waits on close", async () => {
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve([]),
    () => undefined,
  );
  let completed = false;
  const waiting = collection.waitFor("draft", 3, false).then(() => {
    completed = true;
  });
  collection.receive(place("draft", 2));
  await Promise.resolve();
  expect(completed).toBe(false);
  collection.receive(place("draft", 3));
  await waiting;
  expect(completed).toBe(true);
  const deleted = collection.waitFor("draft", 4, true);
  collection.remove("draft");
  await expect(deleted).resolves.toBeUndefined();
  const abandoned = collection.waitFor("another", 1, false);
  collection.close();
  await expect(abandoned).rejects.toThrow("closed");
  collection.receive(place("late", 1));
  expect(collection.places()).toEqual([]);
});

it("rejects malformed page boundaries before replacing a complete collection", async () => {
  const foreign = place("foreign");
  foreign.author = create(UserIdSchema, { value: "other" });
  const cases: [readonly PlaceView[], string][] = [
    [[place("a"), place("a")], "repeats a typed ID"],
    [[place("z", 1, false, 1n), place("a", 1, false, 2n)], "not newest first"],
    [[place("removed", 2, true)], "removed state"],
    [[foreign], "invalid author"],
  ];
  for (const [page, reason] of cases) {
    const collection = new FieldnotesPlaceCollection(
      "author",
      () => Promise.resolve(page),
      () => undefined,
    );
    await expect(collection.scan()).rejects.toThrow(reason);
    expect(collection.places()).toEqual([]);
    collection.close();
  }
});

it("cancels a pending observation without accepting a later matching state", async () => {
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve([]),
    () => undefined,
  );
  expect(() => {
    collection.remove("");
  }).toThrow("no typed ID");
  collection.receive(place("already-removed", 1, true));
  await expect(collection.waitFor("already-removed", 1, true)).resolves.toBeUndefined();
  const abort = new AbortController();
  const waiting = collection.waitFor("pending", 2, false, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toThrow("cancelled");
  collection.receive(place("pending", 2));
  await expect(collection.waitFor("pending", 2, false)).resolves.toBeUndefined();
  await expect(collection.waitFor("pending", 3, false, abort.signal)).rejects.toThrow("cancelled");
  collection.close();
  await expect(collection.scan()).rejects.toThrow("closed");
  await expect(collection.waitFor("pending", 3, false)).rejects.toThrow("closed");
});

it("retains a newer live revision across an older rescan page but honors authoritative absence", async () => {
  let round = 0;
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => {
      round++;
      return Promise.resolve(
        round === 1 ? [place("absent", 1), place("kept", 1)] : [place("kept", 2)],
      );
    },
    () => undefined,
  );
  await collection.scan();
  collection.receive(place("kept", 3));
  await collection.scan();
  expect(collection.places().map((view) => [view.id?.value, view.revision])).toEqual([["kept", 3]]);
  collection.remove("kept");
  await collection.scan();
  expect(collection.places()).toEqual([]);
  collection.receive(place("kept", 4));
  expect(collection.places()).toEqual([]);
  collection.close();
});

it("keeps a newer live revision and a terminal removal across recovery", () => {
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve([]),
    () => undefined,
  );
  collection.receive(place("kept", 3));
  collection.remove("removed");

  collection.recover([place("kept", 2)], collection.recoveryBaseline());

  expect(collection.places().map((view) => [view.id?.value, view.revision])).toEqual([["kept", 3]]);
  collection.close();
});

it("does not reuse a completed scan overlay when a later recovery omits that place", async () => {
  let resolve!: (views: PlaceView[]) => void;
  const pending = new Promise<PlaceView[]>((done) => {
    resolve = done;
  });
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => pending,
    () => undefined,
  );
  const scanning = collection.scan();
  collection.receive(place("transient", 2));
  resolve([]);
  await scanning;
  expect(collection.places()).toHaveLength(1);

  collection.recover([], collection.recoveryBaseline());

  expect(collection.places()).toEqual([]);
  collection.close();
});

it("completes a pending deletion when recovery omits a previously visible place", async () => {
  let resolve!: (views: PlaceView[]) => void;
  const pending = new Promise<PlaceView[]>((done) => {
    resolve = done;
  });
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => pending,
    () => undefined,
  );
  const scanning = collection.scan();
  collection.receive(place("offline-deleted", 2));
  const deleted = collection.waitFor("offline-deleted", 3, true);

  collection.recover([], collection.recoveryBaseline());
  resolve([place("offline-deleted", 2)]);
  await scanning;

  await expect(deleted).resolves.toBeUndefined();
  collection.receive(place("offline-deleted", 2));
  expect(collection.places()).toEqual([]);
  collection.close();
});

it("keeps an omitted deletion waiter across a separate empty gap scan", async () => {
  let reading = 0;
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve(reading++ === 0 ? [place("deleted", 1)] : []),
    () => undefined,
  );
  await collection.scan();
  const deleted = collection.waitFor("deleted", 2, true);
  const baseline = collection.recoveryBaseline();
  await collection.scan();
  expect(collection.places()).toEqual([]);

  collection.recover([], baseline);

  await expect(deleted).resolves.toBeUndefined();
  collection.receive(place("deleted", 1));
  expect(collection.places()).toEqual([]);
  collection.close();
});

it("keeps a place first observed after the recovery query started", async () => {
  let next = Promise.resolve<readonly PlaceView[]>([]);
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => next,
    () => undefined,
  );
  await collection.scan();
  const baseline = collection.recoveryBaseline();
  next = Promise.resolve([place("newer", 1)]);
  await collection.scan();
  expect(collection.places().map((view) => view.id?.value)).toEqual(["newer"]);

  collection.recover([], baseline);
  expect(collection.places().map((view) => view.id?.value)).toEqual(["newer"]);
  collection.receive(place("newer", 2));

  expect(collection.places().map((view) => [view.id?.value, view.revision])).toEqual([
    ["newer", 2],
  ]);
  collection.close();
});

it("leaves the visible collection unchanged after an invalid recovery response", () => {
  const collection = new FieldnotesPlaceCollection(
    "author",
    () => Promise.resolve([]),
    () => undefined,
  );
  collection.receive(place("current", 2));
  const foreign = place("foreign");
  foreign.author = create(UserIdSchema, { value: "other" });

  expect(() => {
    collection.recover([place("removed", 2), foreign], collection.recoveryBaseline());
  }).toThrow("invalid author");
  expect(collection.places().map((view) => view.id?.value)).toEqual(["current"]);
  collection.receive(place("removed", 3));
  expect(collection.places().map((view) => view.id?.value)).toEqual(["current", "removed"]);
  collection.close();
});
