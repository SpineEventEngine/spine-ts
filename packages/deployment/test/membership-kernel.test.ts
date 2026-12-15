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

/* eslint-disable @typescript-eslint/no-confusing-void-expression */
/* eslint-disable @typescript-eslint/no-empty-function */
/* eslint-disable @typescript-eslint/require-await */

import { describe, expect, it, vi } from "vitest";
import {
  type BackendMemberClient,
  BackendMembershipKernel,
} from "../src/internal/backend-membership-kernel.js";

interface Member {
  readonly id: string;
  readonly endpoint?: string;
}
interface Child {
  readonly id: string;
  readonly bytes: Uint8Array;
}
type Client = BackendMemberClient<string, Child, string>;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const definition = (id: string): Uint8Array => encoder.encode(id);

describe("BackendMembershipKernel", () => {
  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])(
    "rejects invalid maxConcurrentStarts %p",
    (maxConcurrentStarts) => {
      expect(() => kernel({ maxConcurrentStarts })).toThrow("maxConcurrentStarts");
    },
  );
  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])(
    "rejects invalid maxChildBytes %p",
    (maxChildBytes) => {
      expect(() => kernel({ maxChildBytes })).toThrow("maxChildBytes");
    },
  );
  it("accepts child envelopes larger than the former default", async () => {
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async () => child(member.id, new Uint8Array(1_048_577)),
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await expect(
      owner.subscribe(definition("x"), new AbortController().signal),
    ).resolves.toBeUndefined();
    await owner.close();
  });

  it("starts all members when no concurrency limit is supplied", async () => {
    const gate = deferred();
    let started = 0;
    const owner = kernel({
      create: async (member) => {
        started++;
        await gate.promise;
        return client(member);
      },
    });
    const reconciling = owner.reconcile(
      Array.from({ length: 10 }, (_, index) => ({ id: String(index) })),
    );
    await vi.waitFor(() => expect(started).toBe(10));
    gate.resolve(undefined);
    await reconciling;
    await owner.close();
  });

  it("reuses an explicit start slot as soon as one member completes", async () => {
    const first = deferred();
    const second = deferred();
    const started: string[] = [];
    const owner = kernel({
      maxConcurrentStarts: 2,
      create: async (member) => {
        started.push(member.id);
        if (member.id === "a") await first.promise;
        if (member.id === "b") await second.promise;
        return client(member);
      },
    });
    const reconciling = owner.reconcile([{ id: "a" }, { id: "b" }, { id: "c" }]);
    await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
    second.resolve(undefined);
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]));
    first.resolve(undefined);
    await reconciling;
    await owner.close();
  });

  it("does not start queued children after their definition is cancelled", async () => {
    const first = deferred<Child>();
    const started: string[] = [];
    const owner = kernel({
      maxConcurrentStarts: 1,
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            started.push(member.id);
            return member.id === "a" ? first.promise : child(member.id, wire);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }, { id: "c" }]);
    const subscribing = owner.subscribe(definition("x"), new AbortController().signal);
    await vi.waitFor(() => expect(started).toEqual(["a"]));
    await owner.cancel(definition("x"), new AbortController().signal);
    first.resolve(child("a", definition("x")));
    await expect(subscribing).rejects.toThrow("cancelled");
    expect(started).toEqual(["a"]);
    await owner.close();
  });

  it("stops waiting for child disposal when cancellation is aborted", async () => {
    const pending = deferred();
    const entered = deferred();
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            entered.resolve(undefined);
            await pending.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const cancelling = owner.cancel(definition("x"), controller.signal);
    await entered.promise;
    controller.abort();
    await expect(cancelling).rejects.toThrow("cleanup remains incomplete");
    pending.resolve(undefined);
    await owner.close();
  });

  it("creates an independent subscription while an earlier disposal ignores abort", async () => {
    const entered = deferred();
    const release = deferred();
    const started: string[] = [];
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            started.push(decoder.decode(wire));
            return child(member.id, wire);
          },
          dispose: async () => {
            entered.resolve(undefined);
            await release.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("A"), new AbortController().signal);
    const controller = new AbortController();
    const cancelling = owner.cancel(definition("A"), controller.signal);
    await entered.promise;
    controller.abort();
    await expect(cancelling).rejects.toThrow("cleanup remains incomplete");
    const second = owner.subscribe(definition("B"), new AbortController().signal);
    await vi.waitFor(() => expect(started).toContain("B/a"));
    await second;
    release.resolve(undefined);
    await owner.close();
  });

  it("does not wait for a detached stream after successful disposal with a timeout", async () => {
    const owner = kernel({
      childCleanupTimeoutMs: 1_000,
      create: async (member) =>
        client(member, {
          activate: async () => new Promise<void>(() => undefined),
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const active = owner.activate(definition("x"), async () => {}, new AbortController().signal);
    await Promise.resolve();
    await expect(
      owner.cancel(definition("x"), new AbortController().signal),
    ).resolves.toBeUndefined();
    await active;
    await owner.close();
  });

  it("does not enter native disposal for an already aborted cancellation", async () => {
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            disposals++;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    controller.abort();
    await expect(owner.cancel(definition("x"), controller.signal)).rejects.toThrow(
      "cleanup remains incomplete",
    );
    expect(disposals).toBe(0);
    await owner.close();
    expect(disposals).toBe(1);
  });

  it("isolates failed cleanup from another logical cancellation", async () => {
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async (value) => {
            if (decoder.decode(value.bytes).startsWith("a/")) throw new Error("failed A");
          },
        }),
    });
    await owner.reconcile([{ id: "one" }]);
    await owner.subscribe(definition("a"), new AbortController().signal);
    await owner.subscribe(definition("b"), new AbortController().signal);
    await expect(owner.cancel(definition("a"), new AbortController().signal)).rejects.toThrow(
      "cleanup remains incomplete",
    );
    await expect(
      owner.cancel(definition("b"), new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("rewrites only the immediate child definition for each member", async () => {
    const received: string[] = [];
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            received.push(decoder.decode(wire));
            return child(member.id, wire);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("logical"), new AbortController().signal);
    await owner.subscribe(definition("logical"), new AbortController().signal);
    expect(received).toEqual(["logical/a", "logical/b"]);
    await owner.close();
  });
  it("keeps a joining member out of unary selection until retained children synchronize", async () => {
    const childStarted = deferred();
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === "joining") await childStarted.promise;
            return child(member.id, wire);
          },
        }),
    });
    await owner.reconcile([{ id: "current" }]);
    await owner.subscribe(definition("logical"), new AbortController().signal);

    const joining = owner.reconcile([{ id: "current" }, { id: "joining" }]);
    await Promise.resolve();

    expect(decoder.decode(await owner.forward("first"))).toBe("current");
    expect(decoder.decode(await owner.forward("second"))).toBe("current");

    childStarted.resolve(undefined);
    await joining;
    expect([
      decoder.decode(await owner.forward("after-sync-first")),
      decoder.decode(await owner.forward("after-sync-second")),
    ]).toEqual(["current", "joining"]);
    await owner.close();
  });
  it.each([undefined, 2])(
    "starts separate retained definitions on a joining member with limit %s",
    async (maxConcurrentStarts) => {
      const release = deferred();
      const started: string[] = [];
      const delivered: string[] = [];
      const owner = kernel({
        ...(maxConcurrentStarts === undefined ? {} : { maxConcurrentStarts }),
        create: async (member) =>
          client(member, {
            activate: async (value, updates, signal) => {
              await updates(decoder.decode(value.bytes));
              await waitForAbort(signal);
            },
            subscribe: async (wire) => {
              if (member.id === "b") {
                started.push(decoder.decode(wire));
                if (decoder.decode(wire) === "one/b") await release.promise;
              }
              return child(member.id, wire);
            },
          }),
      });
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("one"), new AbortController().signal);
      await owner.subscribe(definition("two"), new AbortController().signal);
      const controller = new AbortController();
      const active = owner.activate(
        definition("two"),
        async (update) => {
          delivered.push(update);
        },
        controller.signal,
      );
      await vi.waitFor(() => expect(delivered).toEqual(["two/a"]));
      const joining = owner.reconcile([{ id: "a" }, { id: "b" }]);
      try {
        await vi.waitFor(() => expect(delivered).toEqual(["two/a", "two/b"]));
        expect(started).toEqual(["one/b", "two/b"]);
      } finally {
        release.resolve(undefined);
        controller.abort();
        await Promise.all([joining, active]);
      }
      await owner.close();
    },
  );
  it("skips a cancelled definition queued behind another joining child", async () => {
    const release = deferred();
    const started: string[] = [];
    const owner = kernel({
      maxConcurrentStarts: 1,
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === "b") {
              started.push(decoder.decode(wire));
              if (decoder.decode(wire) === "one/b") await release.promise;
            }
            return child(member.id, wire);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("one"), new AbortController().signal);
    await owner.subscribe(definition("two"), new AbortController().signal);
    const joining = owner.reconcile([{ id: "a" }, { id: "b" }]);
    await vi.waitFor(() => expect(started).toEqual(["one/b"]));
    await owner.cancel(definition("two"), new AbortController().signal);
    release.resolve(undefined);
    await joining;
    expect(started).toEqual(["one/b"]);
    await owner.close();
  });
  it("keeps a joining member out of unary selection when retained child creation fails", async () => {
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === "failing") throw new Error("child creation failed");
            return child(member.id, wire);
          },
        }),
    });
    await owner.reconcile([{ id: "current" }]);
    await owner.subscribe(definition("logical"), new AbortController().signal);

    await owner.reconcile([{ id: "current" }, { id: "failing" }]);

    expect(decoder.decode(await owner.forward("first"))).toBe("current");
    expect(decoder.decode(await owner.forward("second"))).toBe("current");
    await owner.close();
  });
  it("rejects missing IDs, absent members, invalid bounds, and aborted creation", async () => {
    const missing = kernel({ definitionKey: () => undefined });
    await expect(missing.subscribe(definition("x"), new AbortController().signal)).rejects.toThrow(
      "subscription ID",
    );
    const owner = kernel();
    await expect(owner.subscribe(definition("x"), new AbortController().signal)).rejects.toThrow(
      "membership is unavailable",
    );
    await owner.reconcile([{ id: "a" }]);
    await expect(owner.subscribe(definition("x"), new AbortController().signal, 0)).rejects.toThrow(
      "maxChildBytes",
    );
    const aborted = new AbortController();
    aborted.abort();
    await expect(owner.subscribe(definition("x"), aborted.signal)).rejects.toThrow(
      "membership is unavailable",
    );
    await owner.close();
  });
  it("rejects a logical subscription unless every discovered backend installed a child", async () => {
    const owner = kernel({
      create: async (member) => {
        if (member.id === "unreachable") throw new Error("connection refused");
        return client(member);
      },
    });
    await owner.reconcile([{ id: "reachable" }, { id: "unreachable" }]);
    await expect(owner.subscribe(definition("x"), new AbortController().signal)).rejects.toThrow(
      "backend membership is unavailable",
    );
    await owner.close();
  });
  it("rejects a logical subscription when every discovered backend connection fails", async () => {
    const owner = kernel({
      create: async () => {
        throw new Error("connection refused");
      },
    });
    await owner.reconcile([{ id: "unreachable" }]);
    await expect(owner.subscribe(definition("x"), new AbortController().signal)).rejects.toThrow(
      "backend membership is unavailable",
    );
    await owner.close();
  });
  it("settles cancelled activation while a late child Subscribe ignores abort and cleans its result", async () => {
    const entered = deferred();
    const release = deferred<Child>();
    const disposed: string[] = [];
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === "late") {
              entered.resolve(undefined);
              return release.promise;
            }
            return child(member.id, wire);
          },
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            await waitForAbort(signal);
          },
          dispose: async () => {
            disposed.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "ready" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      const joining = owner.reconcile([{ id: "ready" }, { id: "late" }]);
      await entered.promise;
      const cancelling = owner.cancel(definition("x"), new AbortController().signal);
      controller.abort();
      await cancelling;
      await expect(activation).resolves.toBeUndefined();
      release.resolve(child("late", definition("x/late")));
      await joining;
      await vi.waitFor(() => expect(disposed.sort()).toEqual(["late", "ready"]));
      expect(delivered).toHaveLength(1);
    } finally {
      controller.abort();
      release.resolve(child("late", definition("x/late")));
      await owner.close().catch(() => undefined);
    }
  });
  it("aborts a delayed subscription when its definition is cancelled", async () => {
    let aborted = false;
    const entered = deferred();
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: (_wire, signal) =>
            new Promise((_, reject) => {
              entered.resolve(undefined);
              signal.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("cancelled"));
              });
            }),
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    const creating = owner.subscribe(definition("x"), new AbortController().signal);
    await entered.promise;
    await owner.cancel(definition("x"), new AbortController().signal);
    await expect(creating).rejects.toThrow("cancelled");
    expect(aborted).toBe(true);
    await owner.close();
  });
  it("rehydrates before membership and installs when a member arrives", async () => {
    let starts = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, { subscribe: async (wire) => (starts++, child(member.id, wire)) }),
    });
    await owner.rehydrate(definition("x"));
    expect(starts).toBe(0);
    await owner.rehydrate(definition("x"));
    await owner.reconcile([{ id: "a" }]);
    expect(starts).toBe(1);
    await owner.close();
  });
  it("rejects invalid, missing, closed, and failed rehydration", async () => {
    const invalid = kernel({ definitionKey: () => "" });
    await expect(invalid.rehydrate(definition("x"))).rejects.toThrow("subscription ID");
    await expect(invalid.rehydrate(definition("x"), 0)).rejects.toThrow("maxChildBytes");
    const failing = kernel({
      create: async (member) =>
        client(member, { subscribe: async () => Promise.reject(new Error("child")) }),
    });
    await failing.reconcile([{ id: "a" }]);
    await expect(failing.rehydrate(definition("x"))).rejects.toThrow("child");
    await failing.close();
    await expect(failing.rehydrate(definition("x"))).rejects.toThrow("closed");
  });
  it("ignores activation for unknown definitions and pre-aborted signals", async () => {
    let activations = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, _updates, signal) => {
            activations++;
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.activate(definition("unknown"), async () => {}, new AbortController().signal);
    await kernel({ definitionKey: () => undefined }).activate(
      definition("unknown"),
      async () => {},
      new AbortController().signal,
    );
    await owner.subscribe(definition("x"), new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort();
    await owner.activate(definition("x"), async () => {}, aborted.signal);
    expect(activations).toBe(0);
    const normal = new AbortController();
    const resumed = owner.activate(definition("x"), async () => {}, normal.signal);
    await vi.waitFor(() => expect(activations).toBe(1));
    normal.abort();
    await resumed;
    await owner.close();
  });
  it("ignores cancellation whose definition cannot be identified", async () => {
    const owner = kernel({ definitionKey: () => undefined });
    await expect(
      owner.cancel(definition("unknown"), new AbortController().signal),
    ).resolves.toBeUndefined();
    await owner.close();
  });
  it("tracks concurrent cleanup for separate definitions on one member", async () => {
    const entered = deferred<number>();
    const release = deferred();
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            disposals++;
            if (disposals === 2) entered.resolve(disposals);
            await release.promise;
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      await owner.subscribe(definition("y"), new AbortController().signal);
      const cancelled = Promise.all([
        owner.cancel(definition("x"), new AbortController().signal),
        owner.cancel(definition("y"), new AbortController().signal),
      ]);
      await entered.promise;
      release.resolve(undefined);
      await cancelled;
    } finally {
      await owner.close().catch(() => undefined);
    }
  });
  it("relays updates until activation cancellation", async () => {
    const delivered: string[] = [];
    let entered: (() => void) | undefined;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(member.id);
            entered?.();
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const activated = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    await activated;
    controller.abort();
    await activation;
    expect(delivered).toEqual(["a"]);
    await owner.close();
  });
  it("waits for every child ACK before forwarding one logical activation ACK", async () => {
    const secondAck = deferred();
    const entered = new Set<string>();
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            entered.add(member.id);
            if (member.id === "b") await secondAck.promise;
            await updates(`ack:${member.id}`);
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(entered.size).toBe(2));
      expect(delivered).toEqual([]);
      secondAck.resolve(undefined);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]).toMatch(/^ack:/u);
    } finally {
      secondAck.resolve(undefined);
      controller.abort();
      await activation.catch(() => undefined);
      await owner.close();
    }
  });
  it.each([
    { label: "same-key endpoint replacement", next: { id: "b", endpoint: "v2" } },
    { label: "removed key and new key", next: { id: "c", endpoint: "v1" } },
  ])("keeps readiness pending through $label", async ({ next }) => {
    const replacementStarted = deferred();
    const releaseReplacement = deferred();
    const firstAck = deferred();
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === next.id && member.endpoint === next.endpoint) {
              replacementStarted.resolve(undefined);
              await releaseReplacement.promise;
            }
            return child(member.id, wire);
          },
          activate: async (_child, updates, signal) => {
            if (member.id === "a") {
              await updates("ack:a");
              firstAck.resolve(undefined);
            } else if (member.id === next.id && member.endpoint === next.endpoint) {
              await updates(`ack:${next.id}`);
            }
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([
      { id: "a", endpoint: "v1" },
      { id: "b", endpoint: "v1" },
    ]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    try {
      await firstAck.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const replacing = owner.reconcile([{ id: "a", endpoint: "v1" }, next]);
      await replacementStarted.promise;
      await Promise.resolve();
      expect(delivered).toEqual([]);
      releaseReplacement.resolve(undefined);
      await replacing;
      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });
      expect(delivered[0]).toMatch(/^ack:/u);
    } finally {
      releaseReplacement.resolve(undefined);
      controller.abort();
      await activation.catch(() => undefined);
      await owner.close();
    }
  });
  it("rejects pending readiness when a required replacement child cannot attach", async () => {
    const firstAck = deferred();
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => {
            if (member.id === "b" && member.endpoint === "v2")
              throw new Error("replacement subscription unavailable");
            return child(member.id, wire);
          },
          activate: async (_child, updates, signal) => {
            if (member.id === "a") {
              await updates("ack:a");
              firstAck.resolve(undefined);
            }
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([
      { id: "a", endpoint: "v1" },
      { id: "b", endpoint: "v1" },
    ]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    const result = activation.catch((error: unknown) => error);
    try {
      await firstAck.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await owner.reconcile([
        { id: "a", endpoint: "v1" },
        { id: "b", endpoint: "v2" },
      ]);
      const outcome = await result;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("replacement subscription unavailable");
      expect(delivered).toEqual([]);
    } finally {
      controller.abort();
      await result;
      await owner.close();
    }
  });
  it("ignores an intentionally replaced child's rejection before the replacement ACK", async () => {
    const firstAck = deferred();
    const releaseReplacement = deferred();
    const oldStarted = deferred();
    const oldRejected = deferred();
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            if (member.id === "a") {
              await updates("ack:a");
              firstAck.resolve(undefined);
              await waitForAbort(signal);
            } else if (member.endpoint === "v1") {
              oldStarted.resolve(undefined);
              await waitForAbort(signal);
              oldRejected.resolve(undefined);
              throw new Error("old child rejected on intentional replacement");
            } else {
              await releaseReplacement.promise;
              await updates("ack:b");
              await waitForAbort(signal);
            }
          },
        }),
    });
    await owner.reconcile([
      { id: "a", endpoint: "v1" },
      { id: "b", endpoint: "v1" },
    ]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    const outcome = activation.then(
      () => "cancelled" as const,
      (error: unknown) => error,
    );
    try {
      await firstAck.promise;
      await oldStarted.promise;
      const replacing = owner.reconcile([
        { id: "a", endpoint: "v1" },
        { id: "b", endpoint: "v2" },
      ]);
      await oldRejected.promise;
      expect(delivered).toEqual([]);
      releaseReplacement.resolve(undefined);
      await replacing;
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      controller.abort();
      await expect(outcome).resolves.toBe("cancelled");
    } finally {
      releaseReplacement.resolve(undefined);
      controller.abort();
      await outcome;
      await owner.close();
    }
  });
  it("settles strict activation cancellation before any child ACK", async () => {
    let started = false;
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, _updates, signal) => {
            started = true;
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    try {
      await vi.waitFor(() => {
        expect(started).toBe(true);
      });
      controller.abort();
      await expect(activation).resolves.toBeUndefined();
      expect(delivered).toEqual([]);
    } finally {
      controller.abort();
      await owner.close();
    }
  });
  it("settles strict activation when a separate cancellation removes its definition", async () => {
    const entered = deferred();
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, _updates, signal) => {
            entered.resolve(undefined);
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const activation = owner.activate(
      definition("x"),
      async () => {},
      new AbortController().signal,
    );
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await owner.cancel(definition("x"), new AbortController().signal);
    await expect(activation).resolves.toBeUndefined();
    await owner.close();
  });
  it.each([
    { first: "event:before-ack", failure: "activation ACK is missing or invalid" },
    { first: "ack:a", failure: "duplicate activation ACK" },
  ])("rejects a child's $failure and removes its retained child", async ({ first, failure }) => {
    const disposed: string[] = [];
    const ackSink = deferred();
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates) => {
            await updates(first);
            if (first.startsWith("ack:")) await updates("ack:a");
          },
          dispose: async () => {
            disposed.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    try {
      await expect(
        owner.activate(definition("x"), () => ackSink.promise, new AbortController().signal),
      ).rejects.toThrow(failure);
      expect(disposed).toEqual(["a"]);
    } finally {
      ackSink.resolve(undefined);
      await owner.close();
    }
  });
  it("reports a logical ACK sink failure and cleans every installed child", async () => {
    const disposed: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            await waitForAbort(signal);
          },
          dispose: async () => {
            disposed.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    try {
      await expect(
        owner.activate(
          definition("x"),
          async () => {
            throw new Error("logical ACK delivery failed");
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow("logical ACK delivery failed");
      expect(disposed.sort()).toEqual(["a", "b"]);
    } finally {
      await owner.close();
    }
  });
  it("reports logical ACK transformation failure without admitting the subscription", async () => {
    let disposals = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      logicalActivationAck: () => {
        throw new Error("logical ACK transformation failed");
      },
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates("ack:a");
            await waitForAbort(signal);
          },
          dispose: async () => {
            disposals++;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    try {
      await expect(
        owner.activate(definition("x"), async () => {}, new AbortController().signal),
      ).rejects.toThrow("logical ACK transformation failed");
      expect(disposals).toBe(1);
    } finally {
      await owner.close();
    }
  });
  it("retains a failed child cleanup after readiness rejection and retries it on reconciliation", async () => {
    let disposals = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async () => {
            throw new Error("child attachment failed");
          },
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("child cleanup failed");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    try {
      await expect(
        owner.activate(definition("x"), async () => {}, new AbortController().signal),
      ).rejects.toMatchObject({
        message: "Child activation cleanup failed.",
        errors: [
          expect.objectContaining({ message: "child attachment failed" }),
          expect.objectContaining({ message: "backend child cleanup remains incomplete." }),
        ],
      });
      await owner.reconcile([{ id: "a" }]);
      expect(disposals).toBe(2);
    } finally {
      await owner.close();
    }
  });
  it("coalesces overlapping cancellation while the same child disposal is still running", async () => {
    const disposalEntered = deferred();
    const releaseDisposal = deferred();
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            disposals++;
            disposalEntered.resolve(undefined);
            await releaseDisposal.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    try {
      const first = owner.cancel(definition("x"), new AbortController().signal);
      await disposalEntered.promise;
      const second = owner.cancel(definition("x"), new AbortController().signal);
      releaseDisposal.resolve(undefined);
      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
      expect(disposals).toBe(1);
    } finally {
      releaseDisposal.resolve(undefined);
      await owner.close();
    }
  });
  it("rejects a child failure before readiness and cleans up every installed child", async () => {
    const disposals: string[] = [];
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            if (member.id === "b") throw new Error("child attachment failed");
            await updates("ack:a");
            await waitForAbort(signal);
          },
          dispose: async () => {
            disposals.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    await expect(
      owner.activate(
        definition("x"),
        async (update) => {
          delivered.push(update);
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("child attachment failed");
    expect(delivered).toEqual([]);
    expect(disposals.sort()).toEqual(["a", "b"]);
    await owner.close();
  });
  it("consumes a late joining child's ACK without repeating logical readiness", async () => {
    const delivered: string[] = [];
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      logicalActivationAck: (wire) => `ack:${decoder.decode(wire)}`,
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            if (member.id === "b") await updates("event:b");
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async (update) => {
        delivered.push(update);
      },
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(delivered).toEqual(["ack:x"]));
      await owner.reconcile([{ id: "a" }, { id: "b" }]);
      await vi.waitFor(() => expect(delivered).toEqual(["ack:x", "event:b"]));
    } finally {
      controller.abort();
      await activation;
      await owner.close();
    }
  });
  it("rejects an unexpectedly ended ready child and permits a new logical subscription", async () => {
    let activations = 0;
    let disposals = 0;
    const ready = deferred();
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            activations++;
            await updates(`ack:${member.id}`);
            if (activations === 1) await ready.promise;
            else await waitForAbort(signal);
          },
          dispose: async () => {
            disposals++;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const active = owner.activate(
      definition("x"),
      async () => {
        ready.resolve(undefined);
      },
      controller.signal,
    );
    const terminal = expect(active).rejects.toThrow("stream ended");
    try {
      await terminal;
      await vi.waitFor(() => expect(disposals).toBe(1));
      await owner.subscribe(definition("x"), new AbortController().signal);
      const nextController = new AbortController();
      const next = owner.activate(definition("x"), async () => {}, nextController.signal);
      await vi.waitFor(() => expect(activations).toBe(2));
      nextController.abort();
      await next;
    } finally {
      controller.abort();
      await owner.close();
    }
  });
  it.each(["rejection", "EOF"])(
    "terminates a ready logical activation when its child ends by %s",
    async (ending) => {
      const ready = deferred();
      const finishChild = deferred();
      const failure = new Error("native child stream failed");
      let disposals = 0;
      const owner = kernel({
        isActivationAck: (update) => update.startsWith("ack:"),
        create: async (member) =>
          client(member, {
            activate: async (_child, updates) => {
              await updates(`ack:${member.id}`);
              await finishChild.promise;
              if (ending === "rejection") throw failure;
            },
            dispose: async () => {
              disposals++;
            },
          }),
      });
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const controller = new AbortController();
      const active = owner.activate(
        definition("x"),
        async () => ready.resolve(undefined),
        controller.signal,
      );
      let outcome:
        { readonly status: "resolved" | "rejected"; readonly error?: unknown } | undefined;
      void active.then(
        () => {
          outcome = { status: "resolved" };
        },
        (error: unknown) => {
          outcome = { status: "rejected", error };
        },
      );
      try {
        await ready.promise;
        finishChild.resolve(undefined);
        await vi.waitFor(() => expect(outcome?.status).toBe("rejected"), { timeout: 500 });
        expect(outcome?.error).toBeInstanceOf(Error);
        expect((outcome?.error as Error).message).toContain(
          ending === "rejection" ? "native child stream failed" : "stream ended",
        );
        expect(disposals).toBe(1);
      } finally {
        controller.abort();
        await active.catch(() => undefined);
        await owner.close();
      }
    },
  );
  it.each(["rejection", "EOF"])(
    "cleans up a generic child after %s following a business update",
    async (ending) => {
      const delivered = deferred();
      const finishChild = deferred();
      const failure = new Error("generic relay failed");
      let disposals = 0;
      const owner = kernel({
        create: async (member) =>
          client(member, {
            activate: async (_child, updates) => {
              await updates("business update");
              await finishChild.promise;
              if (ending === "rejection") throw failure;
            },
            dispose: async () => {
              disposals++;
            },
          }),
      });
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const active = owner.activate(
        definition("x"),
        async () => delivered.resolve(undefined),
        new AbortController().signal,
      );
      const terminal =
        ending === "rejection"
          ? expect(active).rejects.toBe(failure)
          : expect(active).rejects.toThrow("Backend child stream ended unexpectedly.");
      await delivered.promise;
      finishChild.resolve(undefined);
      await terminal;
      expect(disposals).toBe(1);
      await owner.subscribe(definition("x"), new AbortController().signal);
      await owner.close();
    },
  );
  it("retains failed generic child cleanup and aggregates it with the original failure", async () => {
    const delivered = deferred();
    const finishChild = deferred();
    const failure = new Error("generic child failed");
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates) => {
            await updates("business update");
            await finishChild.promise;
            throw failure;
          },
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("generic cleanup failed");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const active = owner.activate(
      definition("x"),
      async () => delivered.resolve(undefined),
      new AbortController().signal,
    );
    const terminal = expect(active).rejects.toMatchObject({
      message: "Child activation cleanup failed.",
      errors: [
        failure,
        expect.objectContaining({ message: "backend child cleanup remains incomplete." }),
      ],
    });
    try {
      await delivered.promise;
      finishChild.resolve(undefined);
      await terminal;
      expect(disposals).toBe(1);
      await owner.cancel(definition("x"), new AbortController().signal);
      expect(disposals).toBe(2);
    } finally {
      finishChild.resolve(undefined);
      await owner.close();
    }
  });
  it("does not relay a late update from an aborted generic child into a replacement activation", async () => {
    const firstStarted = deferred();
    const releaseOld = deferred();
    const secondSeen = deferred();
    const firstUpdates: string[] = [];
    const secondUpdates: string[] = [];
    let attempts = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            attempts++;
            if (attempts === 1) {
              firstStarted.resolve(undefined);
              await releaseOld.promise;
              await updates("late old update");
              return;
            }
            await updates("current update");
            secondSeen.resolve(undefined);
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const firstController = new AbortController();
    const first = owner.activate(
      definition("x"),
      async (update) => {
        firstUpdates.push(update);
      },
      firstController.signal,
    );
    await firstStarted.promise;
    firstController.abort();
    await first;
    const secondController = new AbortController();
    const second = owner.activate(
      definition("x"),
      async (update) => {
        secondUpdates.push(update);
      },
      secondController.signal,
    );
    try {
      releaseOld.resolve(undefined);
      await secondSeen.promise;
      expect(firstUpdates).toEqual([]);
      expect(secondUpdates).toEqual(["current update"]);
    } finally {
      secondController.abort();
      await second;
      await owner.close();
    }
  });
  it("ends all ready sibling relays after one child fails", async () => {
    const ready = deferred();
    const fail = deferred();
    const failure = new Error("one child failed");
    const disposed: string[] = [];
    let acknowledgements = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            if (member.id === "b") {
              await fail.promise;
              throw failure;
            }
            await waitForAbort(signal);
            await updates("late sibling update");
          },
          dispose: async () => {
            disposed.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const active = owner.activate(
      definition("x"),
      async () => {
        acknowledgements++;
        ready.resolve(undefined);
      },
      new AbortController().signal,
    );
    const terminal = expect(active).rejects.toBe(failure);
    await ready.promise;
    fail.resolve(undefined);
    await terminal;
    expect(acknowledgements).toBe(1);
    expect(disposed.sort()).toEqual(["a", "b"]);
    await owner.close();
  });
  it("fails a logical activation while its single ACK callback is still pending", async () => {
    const ackEntered = deferred();
    const releaseAck = deferred();
    const failChild = deferred();
    const failure = new Error("child failed while ACK was pending");
    const disposed: string[] = [];
    let logicalAcks = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            if (member.id === "b") {
              await failChild.promise;
              throw failure;
            }
            await waitForAbort(signal);
          },
          dispose: async () => {
            disposed.push(member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const active = owner.activate(
      definition("x"),
      async () => {
        logicalAcks++;
        ackEntered.resolve(undefined);
        await releaseAck.promise;
      },
      new AbortController().signal,
    );
    const terminal = expect(active).rejects.toBe(failure);
    try {
      await ackEntered.promise;
      failChild.resolve(undefined);
      await terminal;
      expect(logicalAcks).toBe(1);
      expect(disposed.sort()).toEqual(["a", "b"]);
    } finally {
      releaseAck.resolve(undefined);
      await owner.close();
    }
  });
  it("treats a child rejection after public cancellation as the cancelled activation", async () => {
    const ready = deferred();
    const rejectChild = deferred();
    let activations = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates) => {
            activations++;
            await updates(`ack:${member.id}`);
            await rejectChild.promise;
            throw new Error("late child rejection");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const active = owner.activate(
      definition("x"),
      async () => ready.resolve(undefined),
      controller.signal,
    );
    try {
      await ready.promise;
      controller.abort();
      rejectChild.resolve(undefined);
      await expect(active).resolves.toBeUndefined();
      expect(activations).toBe(1);
    } finally {
      rejectChild.resolve(undefined);
      await owner.close();
    }
  });
  it("ends a ready logical relay when a late joining child fails after its ACK", async () => {
    const ready = deferred();
    const failure = new Error("late child failed");
    let logicalAcks = 0;
    const owner = kernel({
      isActivationAck: (update) => update.startsWith("ack:"),
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            await updates(`ack:${member.id}`);
            if (member.id === "b") throw failure;
            await waitForAbort(signal);
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const active = owner.activate(
      definition("x"),
      async () => {
        logicalAcks++;
        ready.resolve(undefined);
      },
      new AbortController().signal,
    );
    const terminal = expect(active).rejects.toBe(failure);
    await ready.promise;
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    await terminal;
    expect(logicalAcks).toBe(1);
    await owner.close();
  });
  it("bounds cancellation when a native activation ignores abort", async () => {
    vi.useFakeTimers();
    const owner = kernel({
      childCleanupTimeoutMs: 1_000,
      create: async (member) =>
        client(member, { activate: async () => new Promise<void>(() => undefined) }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const active = owner.activate(definition("x"), async () => {}, new AbortController().signal);
      await Promise.resolve();
      const cancelled = owner.cancel(definition("x"), new AbortController().signal);
      const complete = expect(cancelled).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await complete;
      await active;
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);
  it("bounds member removal when a native activation ignores abort", async () => {
    vi.useFakeTimers();
    const owner = kernel({
      childCleanupTimeoutMs: 1_000,
      create: async (member) =>
        client(member, { activate: async () => new Promise<void>(() => undefined) }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      void owner.activate(definition("x"), async () => {}, new AbortController().signal);
      await Promise.resolve();

      const removed = owner.reconcile([]);
      const complete = expect(removed).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await complete;
      await owner.close();
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);
  it("rejects a concurrent activation and cancellation terminates its owner", async () => {
    const owner = kernel({
      create: async (member) =>
        client(member, { activate: async (_child, _updates, signal) => waitForAbort(signal) }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const first = owner.activate(definition("x"), async () => {}, new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort();

    await expect(owner.activate(definition("x"), async () => {}, aborted.signal)).rejects.toThrow(
      "already active",
    );
    await owner.cancel(definition("x"), new AbortController().signal);
    await expect(first).resolves.toBeUndefined();
    await owner.close();
  });
  it("reactivates retained children after the prior caller aborts", async () => {
    const delivered: string[] = [];
    let activations = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            activations++;
            await updates(`${member.id}-${String(activations)}`);
            await waitForAbort(signal);
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const firstController = new AbortController();
      const first = owner.activate(
        definition("x"),
        async (update) => {
          delivered.push(update);
        },
        firstController.signal,
      );
      await vi.waitFor(() => expect(delivered).toEqual(["a-1"]));
      firstController.abort();
      await first;

      const secondController = new AbortController();
      const second = owner.activate(
        definition("x"),
        async (update) => {
          delivered.push(update);
        },
        secondController.signal,
      );
      await vi.waitFor(() => expect(delivered).toEqual(["a-1", "a-2"]));
      secondController.abort();
      await second;
      expect(activations).toBe(2);
    } finally {
      await owner.close().catch(() => undefined);
    }
  });
  it("restarts a held aborted child for an immediate replacement activation", async () => {
    const release = deferred();
    const delivered: string[] = [];
    let calls = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            calls++;
            if (calls === 1) await release.promise;
            await updates(`${member.id}-${String(calls)}`);
            await waitForAbort(signal);
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const firstController = new AbortController();
      const first = owner.activate(definition("x"), async () => {}, firstController.signal);
      await vi.waitFor(() => expect(calls).toBe(1));
      firstController.abort();
      await first;
      const secondController = new AbortController();
      const second = owner.activate(
        definition("x"),
        async (update) => {
          delivered.push(update);
        },
        secondController.signal,
      );
      release.resolve(undefined);
      await vi.waitFor(() => expect(delivered).toEqual(["a-2"]));
      secondController.abort();
      await second;
    } finally {
      await owner.close().catch(() => undefined);
    }
  });
  it("activates a late synchronized member without a concurrent second owner", async () => {
    const activated: string[] = [];
    const owner = kernel({
      create: async (member) =>
        client(member, {
          activate: async (_child, updates, signal) => {
            activated.push(member.id);
            await updates(member.id);
            await waitForAbort(signal);
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "current" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const controller = new AbortController();
      const activation = owner.activate(definition("x"), async () => {}, controller.signal);
      await vi.waitFor(() => expect(activated).toEqual(["current"]));

      await expect(
        owner.activate(definition("x"), async () => {}, new AbortController().signal),
      ).rejects.toThrow("already active");
      await owner.reconcile([{ id: "current" }, { id: "late" }]);
      await vi.waitFor(() => expect(activated).toEqual(["current", "late"]));

      controller.abort();
      await activation;
    } finally {
      await owner.close().catch(() => undefined);
    }
  });
  it("forwards no request without members and selects members round robin", async () => {
    const owner = kernel({
      create: async (member) => client(member, { forward: async () => encoder.encode(member.id) }),
    });
    await expect(owner.forward("request")).rejects.toThrow("membership is unavailable");
    await owner.reconcile([{ id: "a" }, { id: "b" }]);
    expect(decoder.decode(await owner.forward("request"))).toBe("a");
    expect(decoder.decode(await owner.forward("request"))).toBe("b");
    expect(decoder.decode(await owner.forward("request"))).toBe("a");
    await owner.close();
  });
  it("contains conflicting duplicates and replaces a removed or stale member", async () => {
    const closed: string[] = [];
    const owner = kernel({
      create: async (member) =>
        client(member, {
          forward: async () => encoder.encode(member.endpoint ?? member.id),
          close: async () => {
            closed.push(member.endpoint ?? member.id);
          },
        }),
    });
    await owner.reconcile([{ id: "saved", endpoint: "saved" }]);
    await owner.reconcile([
      { id: "a", endpoint: "one" },
      { id: "a", endpoint: "two" },
    ]);
    expect(decoder.decode(await owner.forward("request"))).toBe("saved");
    await owner.reconcile([{ id: "saved", endpoint: "next" }]);
    expect(closed).toEqual(["saved"]);
    expect(decoder.decode(await owner.forward("request"))).toBe("next");
    await owner.close();
  });
  it("keeps a latest retained member open when an older removal is blocked", async () => {
    const closed: string[] = [];
    const release = deferred();
    const owner = kernel({
      create: async (member) =>
        client(member, {
          close: async () => {
            closed.push(member.id);
            if (member.id === "a") await release.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }, { id: "b" }]);

    const removing = owner.reconcile([]);
    await Promise.resolve();
    const retaining = owner.reconcile([{ id: "b" }]);
    release.resolve(undefined);
    await Promise.all([removing, retaining]);

    expect(closed).toEqual(["a"]);
    expect(decoder.decode(await owner.forward("request"))).toBe("b");
    await owner.close();
  });
  it("retries failed member close and child disposal on later reconciliation", async () => {
    let closes = 0;
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          close: async () => {
            closes++;
            if (closes === 1) throw new Error("close");
          },
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("dispose");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    await owner.reconcile([]);
    await owner.reconcile([]);
    expect(closes).toBe(2);
    expect(disposals).toBe(2);
    await owner.close();
  });
  it("compensates oversized and stale children", async () => {
    const disposed: string[] = [];
    let release: (() => void) | undefined;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: (wire) =>
            member.id === "slow"
              ? new Promise((resolve) => {
                  release = () => resolve(child(member.id, wire));
                })
              : Promise.resolve({ id: member.id, bytes: new Uint8Array([1, 2]) }),
          dispose: async (value) => {
            disposed.push(value.id);
          },
        }),
    });
    await owner.reconcile([{ id: "big" }]);
    await expect(
      owner.subscribe(definition("big"), new AbortController().signal, 1),
    ).rejects.toThrow("too-large");
    await owner.reconcile([{ id: "slow" }]);
    const starting = owner.subscribe(definition("slow"), new AbortController().signal);
    await vi.waitFor(() => expect(release).toBeDefined());
    const changed = owner.reconcile([{ id: "next" }]);
    release?.();
    await Promise.all([starting.catch(() => undefined), changed]);
    expect(disposed).toContain("big");
    expect(disposed).toContain("slow");
    await owner.close();
  });
  it("retries a failed oversized-child compensation on later reconciliation", async () => {
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async () => ({ id: member.id, bytes: new Uint8Array([1, 2]) }),
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("dispose");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);

    await expect(owner.subscribe(definition("x"), new AbortController().signal, 1)).rejects.toThrow(
      "too-large",
    );
    await owner.reconcile([{ id: "a" }]);

    expect(disposals).toBe(2);
    await owner.close();
  });
  it("lets the latest snapshot supersede a blocked failed-child cleanup retry", async () => {
    const retryEntered = deferred();
    const releaseRetry = deferred();
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async () => ({ id: member.id, bytes: new Uint8Array([1, 2]) }),
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("dispose");
            retryEntered.resolve(undefined);
            await releaseRetry.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await expect(owner.subscribe(definition("x"), new AbortController().signal, 1)).rejects.toThrow(
      "too-large",
    );

    const retrying = owner.reconcile([{ id: "a" }]);
    await retryEntered.promise;
    const latest = owner.reconcile([{ id: "a" }]);
    releaseRetry.resolve(undefined);
    await Promise.all([retrying, latest]);

    expect(decoder.decode(await owner.forward("request"))).toBe("a");
    await owner.close();
  });
  it("lets the latest snapshot supersede a blocked failed-member cleanup retry", async () => {
    const retryEntered = deferred();
    const releaseRetry = deferred();
    let closes = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          close: async () => {
            if (member.id !== "a") return;
            closes++;
            if (closes === 1) throw new Error("close");
            retryEntered.resolve(undefined);
            await releaseRetry.promise;
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.reconcile([]);

    const retrying = owner.reconcile([]);
    await retryEntered.promise;
    const latest = owner.reconcile([{ id: "b" }]);
    releaseRetry.resolve(undefined);
    await Promise.all([retrying, latest]);

    expect(decoder.decode(await owner.forward("request"))).toBe("b");
    await owner.close();
  });
  it("disposes a stale connecting member before the latest snapshot starts", async () => {
    const connected = deferred<Client>();
    const closed: string[] = [];
    const owner = kernel({
      create: async (member) =>
        member.id === "a"
          ? connected.promise
          : client(member, {
              close: async () => {
                closed.push(member.id);
              },
            }),
    });

    const stale = owner.reconcile([{ id: "a" }]);
    await Promise.resolve();
    const latest = owner.reconcile([{ id: "b" }]);
    connected.resolve(
      client(
        { id: "a" },
        {
          close: async () => {
            closed.push("a");
          },
        },
      ),
    );
    await Promise.all([stale, latest]);

    expect(closed).toEqual(["a"]);
    expect(decoder.decode(await owner.forward("request"))).toBe("b");
    await owner.close();
  });
  it("retries a failed stale-child compensation on later reconciliation", async () => {
    const created = deferred<Child>();
    const entered = deferred();
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: (wire) =>
            member.id === "a"
              ? (entered.resolve(undefined), created.promise)
              : Promise.resolve(child(member.id, wire)),
          dispose: async () => {
            disposals++;
            if (disposals === 1) throw new Error("dispose");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);

    const subscribing = owner.subscribe(definition("x"), new AbortController().signal);
    await entered.promise;
    const replacing = owner.reconcile([]);
    created.resolve(child("a", definition("x/a")));
    await Promise.all([subscribing.catch(() => undefined), replacing]);
    await owner.reconcile([]);

    expect(disposals).toBe(2);
    await owner.close();
  });
  it("reports a failed update sink without recreating a child in that activation", async () => {
    let activates = 0;
    let subscriptions = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          subscribe: async (wire) => (subscriptions++, child(member.id, wire)),
          activate: async (_child, updates) => {
            activates++;
            await updates("update");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const controller = new AbortController();
    const activation = owner.activate(
      definition("x"),
      async () => {
        throw new Error("consumer");
      },
      controller.signal,
    );
    await expect(activation).rejects.toThrow("consumer");
    await owner.reconcile([{ id: "a" }]);
    expect(activates).toBe(1);
    expect(subscriptions).toBe(1);
    await owner.close();
  });
  it("cancels definitions with and without a client and coalesces repeated removal", async () => {
    let disposals = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            disposals++;
          },
        }),
    });
    await owner.rehydrate(definition("without"));
    await owner.cancel(definition("without"), new AbortController().signal);
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("with"), new AbortController().signal);
    const removals = await Promise.allSettled([
      owner.cancel(definition("with"), new AbortController().signal),
      owner.cancel(definition("with"), new AbortController().signal),
    ]);
    expect(removals.filter((result) => result.status === "rejected")).toHaveLength(0);
    expect(disposals).toBe(1);
    await owner.close();
  });
  it("rejects incomplete child disposal and retries it on later reconciliation", async () => {
    let attempts = 0;
    const owner = kernel({
      create: async (member) =>
        client(member, {
          dispose: async () => {
            attempts++;
            if (attempts === 1) throw new Error("transient dispose");
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    await expect(owner.cancel(definition("x"), new AbortController().signal)).rejects.toThrow(
      "cleanup remains incomplete",
    );
    await owner.reconcile([{ id: "a" }]);
    expect(attempts).toBe(2);
    await owner.close();
  });
  it("normalizes a non-Error native child creation rejection", async () => {
    const owner = kernel({
      create: async (member) =>
        // The native boundary must normalize non-Error rejections.
        client(member, {
          subscribe: async () => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            return Promise.reject({ reason: "broken" });
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await expect(owner.subscribe(definition("x"), new AbortController().signal)).rejects.toThrow(
        "native subscription creation failed",
      );
    } finally {
      await owner.close().catch(() => undefined);
    }
  });
  it("retains one ignored-abort disposal until its underlying attempt settles", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const settled = deferred();
    const underlyingSettled = deferred();
    const owner = kernel({
      childCleanupTimeoutMs: 1_000,
      create: async (member) =>
        client(member, {
          dispose: async () => {
            attempts++;
            if (attempts === 1) {
              await settled.promise;
              underlyingSettled.resolve(undefined);
            }
          },
        }),
    });
    try {
      await owner.reconcile([{ id: "a" }]);
      await owner.subscribe(definition("x"), new AbortController().signal);
      const cancelled = owner.cancel(definition("x"), new AbortController().signal);
      const rejected = expect(cancelled).rejects.toThrow("cleanup remains incomplete");
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      const reconciliation = owner.reconcile([{ id: "a" }]);
      await vi.advanceTimersByTimeAsync(1_000);
      await reconciliation;
      const repeated = expect(
        owner.cancel(definition("x"), new AbortController().signal),
      ).rejects.toThrow("cleanup remains incomplete");
      await vi.advanceTimersByTimeAsync(1_000);
      await repeated;
      expect(attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      settled.resolve(undefined);
      await underlyingSettled.promise;
      await Promise.resolve();
      await Promise.resolve();
      await expect(
        owner.cancel(definition("x"), new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(attempts).toBe(1);
      await owner.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it("retries a rejected underlying cleanup attempt after it settles", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const rejected = deferred();
    const underlyingSettled = deferred();
    const owner = kernel({
      childCleanupTimeoutMs: 1_000,
      create: async (member) =>
        client(member, {
          dispose: async () => {
            attempts++;
            if (attempts === 1)
              try {
                await rejected.promise;
              } finally {
                underlyingSettled.resolve(undefined);
              }
          },
        }),
    });
    await owner.reconcile([{ id: "a" }]);
    await owner.subscribe(definition("x"), new AbortController().signal);
    const cancelled = owner.cancel(definition("x"), new AbortController().signal);
    const cancellation = expect(cancelled).rejects.toThrow("cleanup remains incomplete");
    await vi.advanceTimersByTimeAsync(1_000);
    await cancellation;
    expect(attempts).toBe(1);
    rejected.reject(new Error("late rejection"));
    await underlyingSettled.promise;
    await Promise.resolve();
    await Promise.resolve();
    await expect(
      owner.cancel(definition("x"), new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    await owner.close();
    vi.useRealTimers();
  }, 5_000);
  it("aborts pending starts during close and retries an incomplete terminal cleanup", async () => {
    let startAborted = false;
    let closes = 0;
    const owner = kernel({
      create: (_member, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            startAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    void owner.reconcile([{ id: "a" }]);
    await Promise.resolve();
    await owner.close();
    expect(startAborted).toBe(true);
    const retry = kernel({
      create: async (member) =>
        client(member, {
          close: async () => {
            closes++;
            if (closes < 3) throw new Error("close");
          },
        }),
    });
    await retry.reconcile([{ id: "a" }]);
    await expect(retry.close()).rejects.toThrow("cleanup remains incomplete");
    await expect(retry.close()).resolves.toBeUndefined();
    expect(closes).toBe(3);
  });
  it("waits for both future and already-aborted signals", async () => {
    const future = new AbortController();
    const waiting = BackendMembershipKernel.waitForAbort(future.signal);
    future.abort();
    await waiting;
    const past = new AbortController();
    past.abort();
    await expect(BackendMembershipKernel.waitForAbort(past.signal)).resolves.toBeUndefined();
  });
});

function kernel(
  overrides: Partial<
    ConstructorParameters<typeof BackendMembershipKernel<Member, string, Child, string>>[0]
  > = {},
): BackendMembershipKernel<Member, string, Child, string> {
  return new BackendMembershipKernel({
    create: async (member) => client(member),
    memberKey: (member) => member.id,
    sameMember: (left, right) => left.endpoint === right.endpoint,
    definitionKey: (wire) => decoder.decode(wire),
    childDefinition: (wire, member) => encoder.encode(`${decoder.decode(wire)}/${member.id}`),
    childSize: (value) => value.bytes.byteLength,
    ...overrides,
  });
}
function client(member: Member, overrides: Partial<Client> = {}): Client {
  return {
    forward: async () => encoder.encode(member.id),
    subscribe: async (wire) => child(member.id, wire),
    activate: async () => {},
    dispose: async () => {},
    close: async () => {},
    ...overrides,
  };
}
function child(id: string, bytes: Uint8Array): Child {
  return { id, bytes };
}
function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function deferred<Value = undefined>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
