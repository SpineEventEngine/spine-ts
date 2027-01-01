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

import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import type { ILogLayer } from "loglayer";
import { create } from "@bufbuild/protobuf";
import { WorkerIdSchema } from "@spine-event-engine/proto/delivery";
import { describe, expect, it, vi } from "vitest";

import { Delivery } from "../../src/delivery/delivery.js";
import { Inbox } from "../../src/delivery/inbox.js";
import { InboxStorage } from "../../src/delivery/inbox-storage.js";
import { InboxRetention } from "../../src/delivery/inbox-retention.js";
import { ShardedWorkRegistry } from "../../src/delivery/sharded-work-registry.js";
import { DeliveryReadiness } from "../../src/context/local-inbox-handoff.js";
import { DeliveryMonitor } from "../../src/delivery/delivery-monitor.js";
import { ShardIndex } from "../../src/index.js";
import { createMessage } from "./inbox-message-fixture.js";

describe("Delivery fencing", () => {
  it("reports a detached run that resolves with a failed message", async () => {
    const row = createMessage("failed-message", "signal", 1n);
    const acknowledged = new Set<string>();
    const logs: string[] = [];
    const logger = { withMetadata: () => ({ error: (message: string) => logs.push(message) }) };
    const delivery = agentDelivery(
      [row],
      (message) => acknowledged.add(message.id.value),
      undefined,
      acknowledged,
      logger as unknown as ILogLayer,
    );
    delivery.setDispatcher(() => {
      throw new Error("recipient failed");
    });
    delivery.wake(row.shard);
    await delivery.whenIdle();
    expect(logs).toEqual(["Background Delivery failed."]);
    await delivery.close();
  });

  it("reports a failed selected row after its durable handoff was detached", async () => {
    const row = createMessage("selected-failure", "signal", 1n);
    const acknowledged = new Set<string>();
    const logs: string[] = [];
    const logger = { withMetadata: () => ({ error: (message: string) => logs.push(message) }) };
    const delivery = agentDelivery(
      [row],
      (message) => acknowledged.add(message.id.value),
      undefined,
      acknowledged,
      logger as unknown as ILogLayer,
    );
    const handoff = delivery.drainMessage(row, {
      onMessage: () => {
        throw new Error("selected recipient failed");
      },
    });
    await expect(handoff).resolves.toMatchObject({
      acknowledged: true,
      outcome: { kind: "acknowledged" },
    });
    await delivery.whenIdle();
    expect(logs).toEqual(["Background Delivery failed."]);
    await delivery.close();
  });

  it("reports one safe detached failure for a burst of wakes during shard pickup", async () => {
    const row = createMessage("burst-failure", "signal", 1n);
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const entered = Promise.withResolvers<undefined>();
    const logs: string[] = [];
    const metadata: Record<string, unknown>[] = [];
    const logger = {
      withMetadata: (facts: Record<string, unknown>) => {
        metadata.push(facts);
        return { error: (message: string) => logs.push(message) };
      },
    };
    const delivery = agentDelivery(
      [],
      () => undefined,
      undefined,
      new Set(),
      logger as unknown as ILogLayer,
    );
    let pickups = 0;
    delivery.shards.pickUp = () => {
      if (++pickups === 1) {
        entered.resolve(undefined);
        return pickup.promise;
      }
      return Promise.resolve(undefined);
    };
    const sensitive = { secret: "background read details" };
    delivery.inbox.read = vi.fn().mockRejectedValue(sensitive);
    delivery.setDispatcher(() => undefined);
    for (let count = 0; count < 4; count++) delivery.wake(row.shard);
    await entered.promise;
    pickup.resolve(session());
    await delivery.whenIdle().catch(() => undefined);
    expect(logs).toEqual(["Background Delivery failed."]);
    expect(metadata).toEqual([{ shardId: row.shard.key(), errorName: "UnknownError" }]);
    await delivery.close().catch(() => undefined);
  });

  it("reports a failed shard run after a direct handoff observes its rejection", async () => {
    const row = createMessage("mixed-failure", "signal", 1n);
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const entered = Promise.withResolvers<undefined>();
    const failure = new Error("background read failed");
    const logs: string[] = [];
    const logger = { withMetadata: () => ({ error: (message: string) => logs.push(message) }) };
    const delivery = agentDelivery(
      [],
      () => undefined,
      undefined,
      new Set(),
      logger as unknown as ILogLayer,
    );
    let pickups = 0;
    delivery.shards.pickUp = () => {
      if (++pickups === 1) {
        entered.resolve(undefined);
        return pickup.promise;
      }
      return Promise.resolve(undefined);
    };
    delivery.inbox.read = () => Promise.reject(failure);
    delivery.setDispatcher(() => undefined);
    delivery.wake(row.shard);
    await entered.promise;
    const handoff = delivery.drainMessage(row, { onMessage: () => undefined });
    pickup.resolve(session());
    await expect(handoff).resolves.toMatchObject({
      acknowledged: false,
      outcome: { kind: "failed", error: failure },
    });
    await delivery.whenIdle().catch(() => undefined);
    expect(logs).toEqual(["Background Delivery failed."]);
    await delivery.close().catch(() => undefined);
  });

  it("logs a later shard failure after the exact row was acknowledged", async () => {
    const row = createMessage("later-failure", "signal", 1n);
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const entered = Promise.withResolvers<undefined>();
    const acknowledged = new Set<string>();
    const logs: string[] = [];
    const logger = { withMetadata: () => ({ error: (message: string) => logs.push(message) }) };
    const delivery = agentDelivery(
      [row],
      (message) => acknowledged.add(message.id.value),
      undefined,
      acknowledged,
      logger as unknown as ILogLayer,
    );
    let pickups = 0;
    delivery.shards.pickUp = () => {
      if (++pickups === 1) {
        entered.resolve(undefined);
        return pickup.promise;
      }
      return Promise.resolve(undefined);
    };
    delivery.inbox.read = () =>
      acknowledged.has(row.id.value)
        ? Promise.reject(new Error("later inbox read failed"))
        : Promise.resolve([row]);
    delivery.setDispatcher(() => undefined);
    delivery.wake(row.shard);
    await entered.promise;
    const handoff = delivery.drainMessage(row, { onMessage: () => undefined });
    pickup.resolve(session());
    await expect(handoff).resolves.toMatchObject({ acknowledged: true });
    await delivery.whenIdle().catch(() => undefined);
    expect(logs).toEqual(["Background Delivery failed."]);
    await delivery.close().catch(() => undefined);
  });

  it("settles concurrent handoffs for the same row after one dispatch", async () => {
    const message = createMessage("same-row", "signal", 1n);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const acknowledged = new Set<string>();
    const delivery = agentDelivery(
      [message],
      (next) => acknowledged.add(next.id.value),
      undefined,
      acknowledged,
    );
    delivery.shards.pickUp = () => Promise.resolve(session());
    delivery.inbox.read = async () => {
      entered.resolve(undefined);
      await release.promise;
      return acknowledged.has(message.id.value) ? [] : [message];
    };
    let dispatched = 0;
    const first = delivery.drainMessage(message, {
      onMessage: () => {
        dispatched++;
      },
    });
    await entered.promise;
    const second = delivery.drainMessage(message, {
      onMessage: () => {
        dispatched++;
      },
    });
    release.resolve(undefined);
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.map((outcome) => outcome.acknowledged)).toEqual([true, true]);
    expect(dispatched).toBe(1);
    await delivery.close();
  });

  it.each(["supervisor-first", "direct-first"] as const)(
    "shares one retained shard run for %s admission",
    async (order) => {
      const message = createMessage(`shared-${order}`, "signal", 1n);
      const acknowledged = new Set<string>();
      const delivery = agentDelivery(
        [message],
        (next) => acknowledged.add(next.id.value),
        () => undefined,
        acknowledged,
      );
      delivery.setDispatcher(() => undefined);
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      let pickups = 0;
      delivery.shards.pickUp = () => Promise.resolve(++pickups === 1 ? session() : undefined);
      delivery.inbox.read = async () => {
        entered.resolve(undefined);
        await release.promise;
        return acknowledged.has(message.id.value) ? [] : [message];
      };
      const controlled = () =>
        delivery.runControlled({
          shard: message.shard,
          onMessage: () => undefined,
          signal: new AbortController().signal,
        });
      const first =
        order === "supervisor-first"
          ? controlled()
          : delivery.drainMessage(message, { onMessage: () => undefined });
      await entered.promise;
      const second =
        order === "supervisor-first"
          ? delivery.drainMessage(message, { onMessage: () => undefined })
          : controlled();
      release.resolve(undefined);
      const [earlier, later] = await Promise.all([first, second]);
      expect(earlier).toBeDefined();
      expect(later).toBeDefined();
      expect(pickups).toBe(1);
      expect(acknowledged.has(message.id.value)).toBe(true);
      await delivery.close();
    },
  );
  it("closes both retained physical stores after direct work without closing the factory", async () => {
    const factory = new InMemoryStorageFactory();
    const opened = vi.spyOn(factory, "createRecordStorage");
    const delivery = new Delivery({
      context: { name: "SharedPhysicalDelivery", multitenant: false },
      storageFactory: factory,
    });
    expect(delivery.inbox).toBeInstanceOf(Inbox);
    expect(delivery.shards).toBeInstanceOf(ShardedWorkRegistry);
    await (delivery.inbox as Inbox).storage.write(createMessage("retained", "signal", 1n));
    await delivery.shards.pickUp(ShardIndex.single(), delivery.worker);
    expect(opened).toHaveBeenCalledTimes(2);
    await delivery.close();
    await delivery.close();
    await expect((delivery.inbox as Inbox).storage.read(ShardIndex.single())).rejects.toThrow(
      "closed",
    );
    await expect(factory.checkConnection()).resolves.toBeUndefined();
  });

  it("restarts a finite scan when a durable wake lands at its terminal decision", async () => {
    const message = createMessage("terminal-wake", "signal", 1n);
    const rows: ReturnType<typeof createMessage>[] = [];
    const delivered = Promise.withResolvers<undefined>();
    const delivery = agentDelivery(rows, () => {
      delivered.resolve(undefined);
    });
    let reads = 0;
    delivery.inbox.read = () => {
      if (++reads === 1) {
        queueMicrotask(() => {
          queueMicrotask(() => {
            queueMicrotask(() => {
              rows.push(message);
              delivery.wake(message.shard);
            });
          });
        });
        return Promise.resolve([]);
      }
      return Promise.resolve(rows);
    };
    delivery.setDispatcher(() => undefined);
    delivery.wake(message.shard);
    await delivered.promise;
    await delivery.whenIdle();
    expect(reads).toBeGreaterThanOrEqual(2);
    await delivery.close();
  });

  it("waits for the successor when a second message arrives during shard release", async () => {
    const first = createMessage("first", "first-signal", 1n);
    const second = createMessage("second", "second-signal", 2n);
    const messages = [first];
    const delivered: string[] = [];
    let releases = 0;
    const delivery = agentDelivery(
      messages,
      (message) => delivered.push(message.id.value),
      () => {
        if (++releases === 1) {
          messages.push(second);
          delivery.wake(second.shard);
        }
      },
    );
    delivery.setDispatcher(() => undefined);
    try {
      delivery.wake(first.shard);
      await delivery.whenIdle();
      expect(delivered).toEqual([first.id.value, second.id.value]);
      expect(releases).toBe(2);
    } finally {
      await delivery.close();
    }
  });

  it("rechecks a direct deferred route without an onReady observer", async () => {
    const message = createMessage("direct-retry", "signal", 1n);
    const acknowledged = new Set<string>();
    const delivery = agentDelivery([message], (next) => {
      acknowledged.add(next.id.value);
    });
    const readiness = new DeliveryReadiness();
    let delivered = 0;
    readiness.configureDirect(() => {
      delivered++;
      return Promise.resolve();
    });
    readiness.route(delivery);
    readiness.notify({
      label: message.label,
      targetTypeName: message.inboxId.targetTypeName,
      shard: message.shard,
    });
    await delivery.whenIdle();
    expect(delivered).toBe(1);
    expect(acknowledged.has(message.id.value)).toBe(true);
    await readiness.close();
  });

  it("reports an admitted direct shard release failure during close", async () => {
    const message = createMessage("release-agent", "signal", 1n);
    const acknowledged = new Set<string>();
    const releaseWork = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const releaseFailure = new Error("shard release failed");
    const delivery = agentDelivery(
      [message],
      (next) => {
        acknowledged.add(next.id.value);
      },
      () => {
        throw releaseFailure;
      },
      acknowledged,
    );
    const readiness = new DeliveryReadiness();
    readiness.route(delivery);
    const run = delivery.drainMessage(message, {
      onMessage: async () => {
        entered.resolve(undefined);
        await releaseWork.promise;
      },
    });
    await entered.promise;
    const closing = readiness.close();
    releaseWork.resolve(undefined);
    await Promise.allSettled([run]);
    await expect(closing).rejects.toMatchObject({ errors: [releaseFailure] });
  });

  it("attempts both retained store closes and preserves an admitted release failure", async () => {
    const factory = new InMemoryStorageFactory();
    const delivery = new Delivery({
      context: { name: "FailedPhysicalDeliveryClose", multitenant: false },
      storageFactory: factory,
    });
    const message = createMessage("release-and-store-close", "signal", 1n);
    const accepted = Promise.withResolvers<undefined>();
    const releaseWork = Promise.withResolvers<undefined>();
    const storeCloseEntered = Promise.withResolvers<undefined>();
    const releaseStoreClose = Promise.withResolvers<undefined>();
    const releaseFailure = new Error("shard release failed");
    const storeFailure = new Error("inbox store close failed");
    const inboxClose = vi.spyOn(InboxStorage.prototype, "close").mockImplementation(async () => {
      storeCloseEntered.resolve(undefined);
      await releaseStoreClose.promise;
      throw storeFailure;
    });
    const shardClose = vi.spyOn(ShardedWorkRegistry.prototype, "close");
    vi.spyOn(ShardedWorkRegistry.prototype, "release").mockRejectedValue(releaseFailure);
    await (delivery.inbox as Inbox).storage.write(message);
    try {
      const run = delivery.drainMessage(message, {
        onMessage: async () => {
          accepted.resolve(undefined);
          await releaseWork.promise;
        },
      });
      await accepted.promise;
      const closing = delivery.close();
      let settled = false;
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(inboxClose).not.toHaveBeenCalled();
      releaseWork.resolve(undefined);
      await storeCloseEntered.promise;
      await Promise.allSettled([run]);
      expect(settled).toBe(false);
      expect(shardClose).toHaveBeenCalledOnce();
      releaseStoreClose.resolve(undefined);
      await expect(closing).rejects.toMatchObject({
        errors: [releaseFailure, storeFailure],
      });
      expect(inboxClose).toHaveBeenCalledOnce();
      expect(shardClose).toHaveBeenCalledOnce();
    } finally {
      releaseWork.resolve(undefined);
      releaseStoreClose.resolve(undefined);
      vi.restoreAllMocks();
    }
  });

  it("starts a successor when input arrives during shard release", async () => {
    const first = createMessage("release-first", "signal-a", 1n);
    const second = createMessage("release-second", "signal-b", 2n);
    const rows = [first];
    const acknowledged = new Set<string>();
    const secondDelivered = Promise.withResolvers<undefined>();
    let releases = 0;
    let selected: ReturnType<Delivery["drainMessage"]> | undefined;
    const delivery = agentDelivery(
      rows,
      (message) => {
        acknowledged.add(message.id.value);
        if (message.id.value === second.id.value) secondDelivered.resolve(undefined);
      },
      () => {
        if (++releases === 1) {
          rows.push(second);
          selected = delivery.drainMessage(second, { onMessage: () => undefined });
        }
      },
      acknowledged,
    );
    delivery.setDispatcher(() => undefined);
    await expect(
      delivery.drainMessage(first, { onMessage: () => undefined }),
    ).resolves.toMatchObject({
      acknowledged: true,
    });
    await secondDelivered.promise;
    await expect(selected).resolves.toMatchObject({ acknowledged: true });
    await delivery.whenIdle();
    expect(releases).toBeGreaterThanOrEqual(2);
  });

  it("fences a direct post when close starts during shard acquisition", async () => {
    const message = createMessage("pickup-close", "signal", 1n);
    const acknowledged = new Set<string>();
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    let entered = 0;
    let releases = 0;
    const delivery = agentDelivery(
      [message],
      (next) => {
        acknowledged.add(next.id.value);
      },
      () => {
        releases++;
      },
      acknowledged,
    );
    delivery.shards.pickUp = () => pickup.promise;
    const posted = delivery.drainMessage(message, {
      onMessage: () => {
        entered++;
      },
    });
    const closing = delivery.close();
    pickup.resolve(session());
    await closing;
    await expect(posted).resolves.toMatchObject({ acknowledged: false });
    expect(entered).toBe(0);
    expect(releases).toBe(1);
  });

  it("reports a failed acquired-session release when close started during pickup", async () => {
    const message = createMessage("pickup-release-failure", "signal", 1n);
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const failure = new Error("pickup release failed");
    let dispatched = 0;
    let releases = 0;
    const delivery = agentDelivery(
      [],
      () => undefined,
      () => {
        releases++;
        throw failure;
      },
    );
    delivery.shards.pickUp = () => pickup.promise;
    const posted = delivery.drainMessage(message, {
      onMessage: () => {
        dispatched++;
      },
    });
    const closing = delivery.close();
    pickup.resolve(session());
    await expect(closing).rejects.toBe(failure);
    await expect(posted).resolves.toMatchObject({ acknowledged: false });
    expect(dispatched).toBe(0);
    expect(releases).toBe(1);
  });

  it("retains a release failure between the synchronous close fence and facility cleanup", async () => {
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const failure = new Error("late release failed");
    const delivery = agentDelivery(
      [],
      () => undefined,
      () => {
        throw failure;
      },
    );
    delivery.shards.pickUp = () => pickup.promise;
    const running = delivery.run({ onMessage: () => undefined });
    delivery.beginClose();
    pickup.resolve(session());
    await expect(running).resolves.toMatchObject({ status: "FAILED" });
    await expect(delivery.close()).rejects.toBe(failure);
  });

  it("retains a public run release error across the fatal startup drain interval", async () => {
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const failure = new Error("public release failed during startup drain");
    const delivery = agentDelivery(
      [],
      () => undefined,
      () => {
        throw failure;
      },
    );
    delivery.shards.pickUp = () => pickup.promise;
    const running = delivery.run({ onMessage: () => undefined });
    delivery.beginStartupDrain();
    await expect(delivery.run({ onMessage: () => undefined })).resolves.toMatchObject({
      status: "STOPPED",
    });
    pickup.resolve(session());
    await expect(running).resolves.toMatchObject({ status: "FAILED" });
    await expect(delivery.close()).rejects.toBe(failure);
  });

  it("permits only an exact pending handoff to start a shared fatal-drain run", async () => {
    const message = createMessage("fatal-exact", "signal", 1n);
    const acknowledged = new Set<string>();
    const delivery = agentDelivery([message], (next) => acknowledged.add(next.id.value));
    let pickups = 0;
    delivery.shards.pickUp = () => Promise.resolve(++pickups === 1 ? session() : undefined);
    delivery.setDispatcher(() => undefined);
    delivery.beginStartupDrain();
    await expect(
      delivery.runControlled({
        shard: message.shard,
        onMessage: () => undefined,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ status: "STOPPED" });
    expect(pickups).toBe(0);
    const selected = await delivery.drainMessage(message, { onMessage: () => undefined });
    expect(selected.acknowledged).toBe(true);
    expect(acknowledged.has(message.id.value)).toBe(true);
    expect(pickups).toBe(1);
    await delivery.close();
  });

  it("does not deliver an unrelated row beside an admitted fatal handoff", async () => {
    const exact = createMessage("fatal-selected", "signal-a", 1n);
    const other = createMessage("fatal-unrelated", "signal-b", 2n);
    const acknowledged = new Set<string>();
    const delivery = agentDelivery([exact, other], (message) => acknowledged.add(message.id.value));
    let delivered = 0;
    delivery.shards.pickUp = () => Promise.resolve(session());
    delivery.setDispatcher(() => {
      delivered++;
    });
    delivery.beginStartupDrain();
    await expect(
      delivery.drainMessage(exact, { onMessage: () => undefined }),
    ).resolves.toMatchObject({
      acknowledged: true,
    });
    await delivery.whenIdle();
    expect(acknowledged.has(exact.id.value)).toBe(true);
    expect(acknowledged.has(other.id.value)).toBe(false);
    expect(delivered).toBe(0);
    await delivery.close();
  });

  it("retains a late exact-handoff release failure until full fatal close", async () => {
    const message = createMessage("fatal-late-release", "signal", 1n);
    const failure = new Error("late exact release failed");
    const delivery = agentDelivery(
      [message],
      () => undefined,
      () => {
        throw failure;
      },
    );
    delivery.shards.pickUp = () => Promise.resolve(session());
    delivery.beginStartupDrain();
    await expect(
      delivery.drainMessage(message, { onMessage: () => undefined }),
    ).resolves.toMatchObject({
      acknowledged: true,
    });
    await expect(delivery.whenIdle()).rejects.toBe(failure);
    await expect(delivery.close()).rejects.toBe(failure);
  });

  it("leaves a fresh shared row pending when its recipient closes after the first predicate", async () => {
    const message = createMessage("closed-recipient", "signal", 1n);
    const validation = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let eligible = true;
    let dispatched = 0;
    let acknowledged = 0;
    const delivery = agentDelivery([message], () => {
      acknowledged++;
    });
    delivery.shards.validateOwnership = async (current) => {
      validation.resolve(undefined);
      await release.promise;
      return current;
    };
    delivery.setDispatcher(
      () => {
        dispatched++;
      },
      () => eligible,
    );
    delivery.wake(message.shard);
    await validation.promise;
    eligible = false;
    release.resolve(undefined);
    await delivery.whenIdle();
    expect(dispatched).toBe(0);
    expect(acknowledged).toBe(0);
    await delivery.close();
  });

  it("does not acknowledge a monitor repeat rejected at its final recipient check", async () => {
    const message = createMessage("repeat-close", "signal", 1n);
    let eligible = true;
    let dispatched = 0;
    let acknowledged = 0;
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((failure) => {
        eligible = false;
        return failure.repeatDispatching();
      });
    const delivery = agentDelivery([message], () => {
      acknowledged++;
    });
    delivery.setDispatcher(
      () => {
        if (++dispatched === 1) throw new Error("first receptor failed");
      },
      () => eligible,
    );
    try {
      delivery.wake(message.shard);
      await delivery.whenIdle();
      expect(dispatched).toBe(1);
      expect(acknowledged).toBe(0);
    } finally {
      monitor.mockRestore();
      await delivery.close();
    }
  });

  it("skips a public custom callback while a shared shard run is active", async () => {
    const message = createMessage("shared-versus-custom", "signal", 1n);
    const acknowledged = new Set<string>();
    const delivery = agentDelivery(
      [message],
      (next) => acknowledged.add(next.id.value),
      undefined,
      acknowledged,
    );
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let pickups = 0;
    let delivered = 0;
    let custom = 0;
    delivery.shards.pickUp = () => Promise.resolve(++pickups === 1 ? session() : undefined);
    delivery.inbox.read = async () => {
      entered.resolve(undefined);
      await release.promise;
      return acknowledged.has(message.id.value) ? [] : [message];
    };
    delivery.setDispatcher(() => {
      delivered++;
    });
    delivery.wake(message.shard);
    await entered.promise;
    const explicit = delivery.run({
      onMessage: () => {
        custom++;
      },
    });
    release.resolve(undefined);
    await expect(explicit).resolves.toMatchObject({ status: "SKIPPED" });
    await delivery.whenIdle();
    expect(pickups).toBe(1);
    expect(delivered).toBe(1);
    expect(custom).toBe(0);
    await delivery.close();
  });

  it("reports an unconfirmed acquired-session release during pending-pickup close", async () => {
    const message = createMessage("pickup-unconfirmed", "signal", 1n);
    const pickup = Promise.withResolvers<ReturnType<typeof session>>();
    const delivery = agentDelivery([], () => undefined);
    delivery.shards.pickUp = () => pickup.promise;
    delivery.shards.release = () => Promise.resolve(false);
    const posted = delivery.drainMessage(message, { onMessage: () => undefined });
    const closing = delivery.close();
    pickup.resolve(session());
    await expect(closing).rejects.toThrow("Shard release was not confirmed.");
    await expect(posted).resolves.toMatchObject({ acknowledged: false });
  });
  it("does not acquire a shard after an operation is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let pickups = 0;
    const delivery = new Delivery({
      context: { name: "Fencing", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox: {
        sessionKind: "LEASED",
        receive: () => Promise.reject(new Error("not used")),
        read: () => Promise.resolve([]),
        readMessage: () => Promise.resolve(undefined),
        newestPending: () => Promise.resolve(undefined),
        markDelivered: () => Promise.resolve(undefined),
        removeDuplicate: () => Promise.resolve(true),
      },
      workRegistry: {
        sessionKind: "LEASED",
        pickUp: () => {
          pickups += 1;
          return Promise.resolve(undefined);
        },
        release: () => Promise.resolve(true),
        validateOwnership: () => Promise.resolve(undefined),
      },
    });
    await expect(
      delivery.drain(ShardIndex.single(), {
        operation: { signal: controller.signal },
        onMessage: () => undefined,
      }),
    ).resolves.toMatchObject({ status: "STOPPED" });
    expect(pickups).toBe(0);
  });

  it("releases a picked shard when monitor start fails", async () => {
    const shard = ShardIndex.single();
    let releases = 0;
    const delivery = new Delivery({
      context: { name: "Fencing", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      monitor: new (class extends DeliveryMonitor {
        override onDeliveryStarted(): void {
          throw new Error("start");
        }
      })(),
      inbox: {
        sessionKind: "LEASED",
        receive: () => Promise.reject(new Error("not used")),
        read: () => Promise.resolve([]),
        readMessage: () => Promise.resolve(undefined),
        newestPending: () => Promise.resolve(undefined),
        markDelivered: () => Promise.resolve(undefined),
        removeDuplicate: () => Promise.resolve(true),
      },
      workRegistry: {
        sessionKind: "LEASED",
        pickUp: () =>
          Promise.resolve({
            kind: "LEASED" as const,
            shard,
            worker: create(WorkerIdSchema, { nodeId: { value: "node" }, value: "worker" }),
            pickedUpAt: new Date(),
            expiresAt: new Date(),
          }),
        release: () => {
          releases += 1;
          return Promise.resolve(true);
        },
        validateOwnership: (session) => Promise.resolve(session),
      },
    });
    await expect(delivery.drain(shard, { onMessage: () => undefined })).resolves.toMatchObject({
      status: "STOPPED",
    });
    expect(releases).toBe(1);
  });
});

function session() {
  return {
    kind: "LEASED" as const,
    shard: ShardIndex.single(),
    worker: create(WorkerIdSchema, { nodeId: { value: "node" }, value: "worker" }),
    pickedUpAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  };
}

function agentDelivery(
  messages: ReturnType<typeof createMessage>[],
  onMark: (message: ReturnType<typeof createMessage>) => void,
  onRelease: () => void = () => undefined,
  acknowledged = new Set<string>(),
  logger?: ILogLayer,
): Delivery {
  return new Delivery({
    context: { name: "AgentDelivery", multitenant: false },
    storageFactory: new InMemoryStorageFactory(),
    ...(logger === undefined ? {} : { logger }),
    inbox: {
      sessionKind: "LEASED",
      receive: () => Promise.reject(new Error("unused")),
      read: () =>
        Promise.resolve(messages.filter((message) => !acknowledged.has(message.id.value))),
      readMessage: (id) =>
        Promise.resolve(messages.find((message) => message.id.value === id.value)),
      newestPending: () => Promise.resolve(undefined),
      markDelivered: (message) => {
        onMark(message);
        acknowledged.add(message.id.value);
        return Promise.resolve({
          ...message,
          status: "DELIVERED" as const,
          keepUntil: new Date(Date.now() + InboxRetention.durationMs),
        });
      },
      removeDuplicate: (message) => {
        acknowledged.add(message.id.value);
        return Promise.resolve(true);
      },
    },
    workRegistry: {
      sessionKind: "LEASED",
      pickUp: () => Promise.resolve(session()),
      release: () => {
        onRelease();
        return Promise.resolve(true);
      },
      validateOwnership: (current) => Promise.resolve(current),
    },
  });
}
