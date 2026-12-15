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

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS } from "@spine-event-engine/core/spi/subscription-lifecycle";
import { TypeUrl } from "@spine-event-engine/core";
import { TaskCreatedSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import {
  ActorContextSchema,
  TenantIdSchema,
  UserIdSchema,
  ZoneIdSchema,
} from "@spine-event-engine/proto";
import {
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  TargetSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { describe, expect, it, vi } from "vitest";
import {
  InMemorySubscriptionBindings,
  SubscriptionGateway,
  SubscriptionUpdateRelay,
  TransportFacts,
} from "../../src/index.js";
import type {
  ResolvedSession,
  SessionResolver,
  SubscriptionGatewayOptions,
} from "../../src/index.js";

type AuthenticatedSubscriptionGatewayOptions = Extract<
  SubscriptionGatewayOptions,
  { readonly sessions: SessionResolver }
>;
type PublicSubscriptionGatewayOptions = Extract<
  SubscriptionGatewayOptions,
  { readonly publicAccess: true }
>;
type MutableFixtureOptions = {
  -readonly [
    Key in keyof Omit<AuthenticatedSubscriptionGatewayOptions, "publicAccess">
  ]: AuthenticatedSubscriptionGatewayOptions[Key];
} & { publicAccess?: true };

const service = "spine.client.SubscriptionService";
const topic = toBinary(
  TopicSchema,
  create(TopicSchema, {
    target: [create(TargetSchema)],
    context: create(ActorContextSchema, {
      actor: { value: "owner-a" },
      tenantId: tenant("tenant-a"),
    }),
  }),
);

function verifySubscriptionAdmissionTypes(options: SubscriptionGatewayOptions): void {
  const { sessions: _sessions, publicAccess: _publicAccess, ...common } = options;
  void [_sessions, _publicAccess];
  // @ts-expect-error Subscription admission requires either sessions or public access.
  const neither: SubscriptionGatewayOptions = common;
  // @ts-expect-error Subscription admission does not permit both sessions and public access.
  const both: SubscriptionGatewayOptions = {
    ...common,
    sessions: { resolve: () => Promise.resolve(undefined) },
    publicAccess: true,
  };
  void [neither, both];
}
void verifySubscriptionAdmissionTypes;

function tenant(value: string) {
  return create(TenantIdSchema, { kind: { case: "value", value } });
}
function request(method: "Subscribe" | "Activate" | "Cancel", bytes: Uint8Array) {
  return {
    service,
    method,
    wire:
      method === "Subscribe"
        ? { kind: "subscription-topic" as const, bytes }
        : { kind: "public-subscription" as const, bytes },
    credential: { kind: "bearer" as const, value: "credential" },
    transport: TransportFacts.from({ service, method }),
  };
}
function user(value: string) {
  return create(UserIdSchema, { value });
}
function defined<Value>(value: Value | undefined, message: string): Value {
  if (value === undefined) throw new Error(message);
  return value;
}
function setup(
  overrides: {
    readonly activate?: () => Promise<void>;
    readonly cancel?: () => Promise<void>;
  } = {},
) {
  let nextId = 0;
  const bindings = new InMemorySubscriptionBindings({
    nextId: () => `gateway-${String(++nextId)}`,
    dispose: () => Promise.resolve(),
  });
  const calls: string[] = [];
  return {
    bindings,
    calls,
    options: {
      bindings,
      sessions: {
        resolve: () =>
          Promise.resolve({
            principal: { id: "owner-a" },
            expiresAt: create(TimestampSchema, { seconds: 100n }),
          }),
      },
      authorize: () => Promise.resolve(true),
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: user("owner-a"),
            tenant: tenant("tenant-a"),
            timestamp: create(TimestampSchema, { seconds: 10n }),
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: user("owner-a"),
            timestamp: create(TimestampSchema),
          }),
      },
      clock: { now: () => create(TimestampSchema, { seconds: 10n }) },
      creator: {
        subscribe: () => {
          calls.push("subscribe");
          return Promise.resolve();
        },
        activate: async () => {
          calls.push("activate");
          await overrides.activate?.();
        },
        cancel: async () => {
          calls.push("cancel");
          await overrides.cancel?.();
        },
      },
    } as MutableFixtureOptions,
  };
}
function gateway(
  fixture: ReturnType<typeof setup>,
  limits?: { readonly maxRequestBytes?: number },
) {
  const options =
    fixture.options.publicAccess === true ? publicOptions(fixture) : authenticatedOptions(fixture);
  return new SubscriptionGateway(limits === undefined ? options : { ...options, limits });
}
function authenticatedOptions(
  fixture: ReturnType<typeof setup>,
): AuthenticatedSubscriptionGatewayOptions {
  return fixture.options as AuthenticatedSubscriptionGatewayOptions;
}
function publicOptions(fixture: ReturnType<typeof setup>): PublicSubscriptionGatewayOptions {
  const { sessions: _sessions, publicAccess: _publicAccess, ...options } = fixture.options;
  void [_sessions, _publicAccess];
  return { ...options, publicAccess: true };
}
async function subscribe(gateway: SubscriptionGateway) {
  const result = await gateway.handle(request("Subscribe", topic));
  if (result.kind !== "subscribed") throw new Error("fixture subscription rejected");
  return result.wire.bytes;
}
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
function subscriptionWire(id: string, actor = "owner-a", tenantId = "tenant-a") {
  return toBinary(
    SubscriptionSchema,
    create(SubscriptionSchema, {
      id: { value: id },
      topic: create(TopicSchema, {
        context: create(ActorContextSchema, {
          actor: { value: actor },
          tenantId: tenant(tenantId),
        }),
      }),
    }),
  );
}
function canonicalBinding(id: string, whenExpires: number) {
  const definition = subscriptionWire(id);
  const subscription = fromBinary(SubscriptionSchema, definition);
  return {
    topic: {
      kind: "subscription-topic" as const,
      bytes: toBinary(TopicSchema, subscription.topic ?? create(TopicSchema)),
    },
    whenExpires,
    reader: anonymousReader,
  };
}
const anonymousReader = { kind: "anonymous" as const };
function trustedContext() {
  return create(ActorContextSchema, {
    actor: user("owner-a"),
    tenantId: tenant("tenant-a"),
  });
}

describe("SubscriptionGateway", () => {
  it("does not forward a definition created after request cancellation", async () => {
    const fixture = setup();
    let backendCancels = 0;
    fixture.options.creator.cancel = () => {
      backendCancels++;
      return Promise.reject(new Error("unknown backend definition"));
    };
    const original = fixture.bindings.create.bind(fixture.bindings);
    let release: (() => void) | undefined;
    fixture.bindings.create = async (input) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(input);
    };
    const controller = new AbortController();
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle({
      ...request("Subscribe", topic),
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    defined(release, "expected pending binding creation")();

    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual([]);
    expect(backendCancels).toBe(0);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("compensates a backend Subscribe completed after request cancellation", async () => {
    const fixture = setup();
    let release: (() => void) | undefined;
    fixture.options.creator.subscribe = () => {
      fixture.calls.push("subscribe");
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const controller = new AbortController();
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle({
      ...request("Subscribe", topic),
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    defined(release, "expected pending backend Subscribe")();

    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("compensates invalidation between Subscribe confirmation and result delivery", async () => {
    const fixture = setup();
    const invalidation = new AbortController();
    let reads = 0;
    fixture.options.clock = {
      now: () => {
        if (++reads === 3)
          queueMicrotask(() => {
            invalidation.abort();
          });
        return create(TimestampSchema, { seconds: 10n });
      },
    };
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
        invalidated: invalidation.signal,
      });
    const subscriptionGateway = gateway(fixture);

    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("does not deliver a Subscribe result after late invalidation", async () => {
    const depth = 5;
    const fixture = setup();
    const requestAbort = new AbortController();
    let operation: AbortSignal | undefined;
    let liveAtAbort: boolean | undefined;
    fixture.options.sessions.resolve = (_credential, signal) => {
      operation = signal;
      return Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
      });
    };
    fixture.options.creator.subscribe = () => {
      const abortAfter = (remaining: number): void => {
        if (remaining === 0) {
          liveAtAbort = operation?.aborted === false;
          requestAbort.abort();
        } else
          queueMicrotask(() => {
            abortAfter(remaining - 1);
          });
      };
      queueMicrotask(() => {
        abortAfter(depth);
      });
      return Promise.resolve();
    };
    const subscriptionGateway = gateway(fixture);
    const originalTimeout = globalThis.setTimeout;
    let expirySchedules = 0;
    const schedule = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args) => {
        if (delay === 90_000) expirySchedules++;
        return originalTimeout(callback, delay, ...args);
      });
    try {
      const result = await subscriptionGateway.handle({
        ...request("Subscribe", topic),
        signal: requestAbort.signal,
      });
      expect(liveAtAbort).toBe(true);
      expect(result).toEqual({ kind: "rejected", reason: "denied" });
      expect(fixture.bindings.size).toBe(0);
      expect(expirySchedules).toBe(0);
    } finally {
      schedule.mockRestore();
      await subscriptionGateway.close();
    }
  });

  it("clears a timer if the trusted scheduling clock invalidates admission", async () => {
    const fixture = setup();
    const invalidation = new AbortController();
    let reads = 0;
    fixture.options.clock = {
      now: () => {
        if (++reads === 4) invalidation.abort();
        return create(TimestampSchema, { seconds: 10n });
      },
    };
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
        invalidated: invalidation.signal,
      });
    const originalTimeout = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let cleared = false;
    const schedule = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args) => {
        const timer = originalTimeout(callback, delay, ...args);
        if (delay === 90_000) scheduled = timer;
        return timer;
      });
    const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
      if (timer === scheduled) cleared = true;
      originalClear(timer);
    });
    const subscriptionGateway = gateway(fixture);
    try {
      await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toEqual({
        kind: "rejected",
        reason: "denied",
      });
      expect(scheduled).toBeDefined();
      expect(cleared).toBe(true);
      expect(fixture.bindings.size).toBe(0);
    } finally {
      schedule.mockRestore();
      clear.mockRestore();
      await subscriptionGateway.close();
    }
  });

  it("clears a confirmed Subscribe when scheduling reads fail", async () => {
    const fixture = setup();
    const failure = new Error("trusted scheduling clock failed");
    let reads = 0;
    fixture.options.clock = {
      now: () => {
        if (++reads === 4) throw failure;
        return create(TimestampSchema, { seconds: 10n });
      },
    };
    const subscriptionGateway = gateway(fixture);
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).rejects.toBe(failure);
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("treats an explicitly undefined optional invalidation as absent", async () => {
    const fixture = setup();
    const session: ResolvedSession = {
      principal: { id: "owner-a" },
      expiresAt: create(TimestampSchema, { seconds: 100n }),
    };
    Object.defineProperty(session, "invalidated", { value: undefined, enumerable: true });
    fixture.options.sessions.resolve = () => Promise.resolve(session);
    const subscriptionGateway = gateway(fixture);
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
    await subscriptionGateway.close();
  });

  it("keeps the original session invalidation through awaited authorization", async () => {
    const fixture = setup();
    const original = new AbortController();
    const replacement = new AbortController();
    const session = {
      principal: { id: "owner-a", attributes: { role: "reader" } },
      expiresAt: create(TimestampSchema, { seconds: 100n }),
      invalidated: original.signal,
    };
    fixture.options.sessions.resolve = () => Promise.resolve(session);
    let release: (() => void) | undefined;
    fixture.options.authorize = () =>
      new Promise<boolean>((resolve) => {
        release = () => {
          resolve(true);
        };
      });
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle(request("Subscribe", topic));
    await tick();
    session.principal.id = "attacker";
    session.principal.attributes.role = "admin";
    session.expiresAt.seconds = 200n;
    session.invalidated = replacement.signal;
    original.abort();
    defined(release, "expected pending authorization")();

    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual([]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("uses detached principal and expiry after awaited context resolution", async () => {
    const fixture = setup();
    const session = {
      principal: { id: "owner-a", attributes: { role: "reader" } },
      expiresAt: create(TimestampSchema, { seconds: 100n }),
    };
    fixture.options.sessions.resolve = () => Promise.resolve(session);
    const resolveContext = fixture.options.contexts.resolve.bind(fixture.options.contexts);
    let release: (() => void) | undefined;
    fixture.options.contexts.resolve = async (...args) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return resolveContext(...args);
    };
    let forwarded: unknown;
    fixture.options.creator.subscribe = (wire) => {
      forwarded = wire.reader?.principal;
      return Promise.resolve();
    };
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle(request("Subscribe", topic));
    await tick();
    session.principal.id = "attacker";
    session.principal.attributes.role = "admin";
    session.expiresAt.seconds = 1n;
    defined(release, "expected pending context resolution")();

    await expect(pending).resolves.toMatchObject({ kind: "subscribed" });
    expect(forwarded).toEqual({ id: "owner-a", attributes: { role: "reader" } });
    await subscriptionGateway.close();
  });

  it("does not begin Cancel after operation cancellation", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const controller = new AbortController();
    controller.abort();

    await expect(
      subscriptionGateway.handle({ ...request("Cancel", wire), signal: controller.signal }),
    ).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["subscribe"]);
    expect(fixture.bindings.size).toBe(1);
    await subscriptionGateway.close();
  });

  it("finishes started Cancel cleanup but does not acknowledge after invalidation", async () => {
    let release: (() => void) | undefined;
    const fixture = setup({
      cancel: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const controller = new AbortController();
    const pending = subscriptionGateway.handle({
      ...request("Cancel", wire),
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    defined(release, "expected started Cancel")();

    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("does not acknowledge Cancel after late invalidation", async () => {
    const depth = 9;
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const requestAbort = new AbortController();
    let operation: AbortSignal | undefined;
    let liveAtAbort: boolean | undefined;
    fixture.options.sessions.resolve = (_credential, signal) => {
      operation = signal;
      return Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
      });
    };
    const cancelBackend = fixture.options.creator.cancel.bind(fixture.options.creator);
    fixture.options.creator.cancel = (...args) => {
      const result = cancelBackend(...args);
      const abortAfter = (remaining: number): void => {
        if (remaining === 0) {
          liveAtAbort = operation?.aborted === false;
          requestAbort.abort();
        } else
          queueMicrotask(() => {
            abortAfter(remaining - 1);
          });
      };
      queueMicrotask(() => {
        abortAfter(depth);
      });
      return result;
    };
    const result = await subscriptionGateway.handle({
      ...request("Cancel", wire),
      signal: requestAbort.signal,
    });
    expect(liveAtAbort).toBe(true);
    expect(result).toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("keeps verified reader facts private when a binding returns them", async () => {
    const fixture = setup();
    const original = fixture.bindings.create.bind(fixture.bindings);
    fixture.bindings.create = async (input) => ({
      ...(await original(input)),
      reader: { principal: { id: "retained-reader" } },
    });
    let internalReader: unknown;
    fixture.options.creator.subscribe = (wire) => {
      internalReader = wire.reader;
      return Promise.resolve();
    };
    const fullTopic = toBinary(
      TopicSchema,
      create(TopicSchema, {
        id: { value: "task-created-topic" },
        target: [
          {
            type: TypeUrl.from(TaskCreatedSchema),
            criterion: { case: "includeAll", value: true },
          },
        ],
        context: create(ActorContextSchema, {
          actor: { value: "owner-a" },
          tenantId: tenant("tenant-a"),
        }),
      }),
    );
    const result = await gateway(fixture).handle(request("Subscribe", fullTopic));
    expect(result.kind).toBe("subscribed");
    if (result.kind !== "subscribed") return;
    expect(result.wire).not.toHaveProperty("reader");
    expect(internalReader).toMatchObject({ principal: { id: "owner-a" } });
  });
  it.each([
    ["neither", { sessions: undefined }],
    ["both", { publicAccess: true }],
  ] as const)("rejects %s authenticated/public admission configuration", (_name, override) => {
    const fixture = setup();

    expect(
      () =>
        new SubscriptionGateway({
          ...fixture.options,
          ...override,
        } as SubscriptionGatewayOptions),
    ).toThrow("exactly one of sessions or publicAccess");
  });

  it("rejects an authenticated subscription request without a credential", async () => {
    const fixture = setup();

    await expect(
      gateway(fixture).handle({ ...request("Subscribe", topic), credential: undefined }),
    ).resolves.toEqual({ kind: "rejected", reason: "unauthenticated" });
    expect(fixture.calls).toEqual([]);
    expect(fixture.bindings.size).toBe(0);
  });

  it("keeps a public subscription active beyond five minutes without a session expiry", async () => {
    let now = 10n;
    const fixture = setup();
    fixture.options.clock = { now: () => create(TimestampSchema, { seconds: now }) };
    const publicGateway = new SubscriptionGateway(publicOptions(fixture));

    const subscribed = await publicGateway.handle({
      ...request("Subscribe", topic),
      credential: undefined,
    });
    if (subscribed.kind !== "subscribed") throw new Error("public subscription rejected");
    const wire = subscribed.wire.bytes;
    now = 10n + 5n * 60n + 1n;

    await expect(
      publicGateway.handle({ ...request("Activate", wire), credential: undefined }),
    ).resolves.toEqual({ kind: "activated" });
  });

  it("cleans a public definition that never reaches Activate", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      const publicGateway = new SubscriptionGateway({
        ...publicOptions(fixture),
      });

      await subscribe(publicGateway);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS - 1);
      expect(fixture.calls).toEqual(["subscribe"]);
      expect(fixture.bindings.size).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.calls).toEqual(["subscribe", "cancel"]);
      expect(fixture.bindings.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await publicGateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries one failed pending cleanup without accumulating timers", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const fixture = setup({
        cancel: () => {
          attempts++;
          return attempts === 1
            ? Promise.reject(new Error("pending cleanup failed"))
            : Promise.resolve();
        },
      });
      const publicGateway = new SubscriptionGateway({
        ...publicOptions(fixture),
      });

      await subscribe(publicGateway);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS);
      expect(attempts).toBe(1);
      expect(fixture.bindings.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS);
      expect(attempts).toBe(2);
      expect(fixture.bindings.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await publicGateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a denied pending cleanup result without accumulating timers", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      const original = fixture.bindings;
      let attempts = 0;
      fixture.options.bindings = {
        create: original.create.bind(original),
        activate: original.activate.bind(original),
        cancel: (input) => {
          attempts++;
          return attempts === 1
            ? Promise.resolve({ kind: "denied" as const })
            : original.cancel(input);
        },
        purgeExpired: original.purgeExpired.bind(original),
        close: original.close.bind(original),
      };
      fixture.options.publicAccess = true;
      const publicGateway = gateway(fixture);

      await subscribe(publicGateway);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS);
      expect(attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS);
      expect(attempts).toBe(2);
      expect(fixture.bindings.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await publicGateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an activated public stream alive beyond the handshake window", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      fixture.options.publicAccess = true;
      fixture.options.creator.activate = (_request, signal) => {
        fixture.calls.push("activate");
        return new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      };
      const publicGateway = gateway(fixture);
      const wire = await subscribe(publicGateway);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS - 1);
      const downstream = new AbortController();
      const active = publicGateway.handle({
        ...request("Activate", wire),
        signal: downstream.signal,
      });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS * 2);
      expect(fixture.calls).toEqual(["subscribe", "activate"]);
      expect(fixture.bindings.size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      downstream.abort();
      await expect(active).rejects.toThrow("subscription operation aborted");
      expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
      expect(fixture.bindings.size).toBe(0);
      await publicGateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces public activation cleanup failure", async () => {
    const cleanupFailure = new Error("public cleanup failed");
    const fixture = setup({ cancel: () => Promise.reject(cleanupFailure) });
    fixture.options.publicAccess = true;
    const publicGateway = gateway(fixture);
    const wire = await subscribe(publicGateway);

    await expect(publicGateway.handle(request("Activate", wire))).rejects.toBe(cleanupFailure);
    expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("preserves activation failure before public cleanup failure", async () => {
    const activationFailure = new Error("public activation failed");
    const cleanupFailure = new Error("public cleanup failed");
    const fixture = setup({
      activate: () => Promise.reject(activationFailure),
      cancel: () => Promise.reject(cleanupFailure),
    });
    fixture.options.publicAccess = true;
    const publicGateway = gateway(fixture);
    const wire = await subscribe(publicGateway);

    const outcome = publicGateway
      .handle(request("Activate", wire))
      .catch((error: unknown) => error);
    await expect(outcome).resolves.toBeInstanceOf(AggregateError);
    const error = (await outcome) as AggregateError;
    expect(error.errors).toEqual([activationFailure, cleanupFailure]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("normalizes non-Error public activation and cleanup failures", async () => {
    const fixture = setup({
      // Deliberately covers defensive normalization of third-party non-Error rejections.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      activate: () => Promise.reject("activation primitive"),
      // Deliberately covers defensive normalization of third-party non-Error rejections.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      cancel: () => Promise.reject("cleanup primitive"),
    });
    fixture.options.publicAccess = true;
    const publicGateway = gateway(fixture);
    const wire = await subscribe(publicGateway);

    const outcome = await publicGateway
      .handle(request("Activate", wire))
      .catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(AggregateError);
    const [activation, cleanup] = (outcome as AggregateError).errors as Error[];
    expect(activation).toMatchObject({
      message: "Public subscription activation failed with a non-Error value.",
      cause: "activation primitive",
    });
    expect(cleanup).toMatchObject({
      message: "Public subscription cleanup failed with a non-Error value.",
      cause: "cleanup primitive",
    });
  });

  it("clears public pending timers during close", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      fixture.options.publicAccess = true;
      const publicGateway = gateway(fixture);
      await subscribe(publicGateway);
      expect(vi.getTimerCount()).toBe(1);

      await publicGateway.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS * 2);
      expect(fixture.calls).toEqual(["subscribe"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears only the explicitly cancelled public pending timer", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      fixture.options.publicAccess = true;
      const publicGateway = gateway(fixture);
      const first = await subscribe(publicGateway);
      await subscribe(publicGateway);
      expect(vi.getTimerCount()).toBe(2);

      await expect(publicGateway.handle(request("Cancel", first))).resolves.toEqual({
        kind: "cancelled",
      });
      expect(vi.getTimerCount()).toBe(1);
      await publicGateway.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start native activation for a pre-aborted downstream request", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const controller = new AbortController();
    controller.abort();

    await expect(
      subscriptionGateway.handle({ ...request("Activate", wire), signal: controller.signal }),
    ).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["subscribe"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("does not start queued native activation after its downstream signal aborts", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "queued-activation",
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("queued-activation", 100));
    const first = bindings.activate({
      reader: anonymousReader,
      id: "queued-activation",
      context: trustedContext(),
      nowMs: 1,
      signal: new AbortController().signal,
      onDefinition: async () => {
        await firstMayFinish;
        throw new Error("first activation failed");
      },
    });
    await tick();
    const controller = new AbortController();
    let queuedNativeCalls = 0;
    const queued = bindings.activate({
      reader: anonymousReader,
      id: "queued-activation",
      context: trustedContext(),
      nowMs: 1,
      signal: controller.signal,
      onDefinition: () => {
        queuedNativeCalls++;
        return Promise.resolve();
      },
    });
    controller.abort();
    defined(releaseFirst, "expected first activation release")();

    await expect(first).rejects.toThrow("first activation failed");
    await expect(queued).resolves.toEqual({ kind: "denied" });
    expect(queuedNativeCalls).toBe(0);
    expect(bindings.size).toBe(1);
  });

  it("cancels an active binding once after aborting its native effect", async () => {
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "active-cancel",
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("active-cancel", 100));
    let cancels = 0;
    const active = bindings.activate({
      reader: anonymousReader,
      id: "active-cancel",
      context: trustedContext(),
      nowMs: 1,
      signal: new AbortController().signal,
      onDefinition: async (_backend, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        throw new Error("native activation stopped during cancellation");
      },
    });
    await tick();
    const cancelled = bindings.cancel({
      reader: anonymousReader,
      id: "active-cancel",
      context: trustedContext(),
      nowMs: 1,
      onDefinition: () => {
        cancels++;
        return Promise.resolve();
      },
    });
    await expect(active).resolves.toEqual({ kind: "activated" });
    await expect(cancelled).resolves.toEqual({ kind: "closed" });
    expect(cancels).toBe(1);
    expect(bindings.size).toBe(0);
  });

  it("keeps an active update stream open beyond the finite-operation timeout", async () => {
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "long-lived-activation",
      limits: { operationTimeoutMs: 5 },
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("long-lived-activation", 100));
    const controller = new AbortController();
    let settled = false;
    const active = bindings.activate({
      reader: anonymousReader,
      id: "long-lived-activation",
      context: trustedContext(),
      nowMs: 1,
      signal: controller.signal,
      onDefinition: async (_definition, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    void active.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    controller.abort();

    await expect(active).rejects.toThrow("aborted");
  });

  it("observes browser cancellation triggered synchronously by active work", async () => {
    vi.useFakeTimers();
    try {
      const bindings = new InMemorySubscriptionBindings({
        nextId: () => "synchronous-cancellation",
        dispose: () => Promise.resolve(),
      });
      await bindings.create(canonicalBinding("synchronous-cancellation", 100));
      const controller = new AbortController();
      const active = bindings.activate({
        reader: anonymousReader,
        id: "synchronous-cancellation",
        context: trustedContext(),
        nowMs: 1,
        signal: controller.signal,
        onDefinition: () => {
          controller.abort();
          return new Promise<void>(() => undefined);
        },
      });
      const cancellation = Promise.race([
        active,
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error("activation did not observe synchronous cancellation"));
          }, 1);
        }),
      ]);
      const assertion = expect(cancellation).rejects.toThrow("subscription operation aborted");

      await vi.advanceTimersByTimeAsync(1);

      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains a naturally completed native activation until cancellation or expiry", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);

    await expect(subscriptionGateway.handle(request("Activate", wire))).resolves.toEqual({
      kind: "activated",
    });
    expect(fixture.calls).toEqual(["subscribe", "activate"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("expires a live activation without another gateway request", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      let nanos = 0;
      const started = Promise.withResolvers<undefined>();
      fixture.options.sessions.resolve = () =>
        Promise.resolve({
          principal: { id: "owner-a" },
          expiresAt: create(TimestampSchema, { seconds: 10n, nanos: 20_000_000 }),
        });
      fixture.options.clock = { now: () => create(TimestampSchema, { seconds: 10n, nanos }) };
      fixture.options.creator.activate = async (_request, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
          started.resolve(undefined);
        });
      };
      const subscriptionGateway = gateway(fixture);
      const wire = await subscribe(subscriptionGateway);
      const active = subscriptionGateway.handle(request("Activate", wire));
      const cancelled = expect(active).rejects.toThrow("aborted");
      await started.promise;

      nanos = 20_000_000;
      await vi.advanceTimersByTimeAsync(20);
      await cancelled;
      expect(fixture.bindings.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts B3 work and retains the binding when its update sink rejects malformed bytes", async () => {
    const fixture = setup();
    let activated = false;
    fixture.options.creator.activate = async ({ updates }) => {
      activated = true;
      await updates({ kind: "subscription-update", bytes: new Uint8Array([255]) });
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const relay = new SubscriptionUpdateRelay();

    await expect(
      subscriptionGateway.handle({
        ...request("Activate", wire),
        updates: (update) => relay.push(update),
      }),
    ).rejects.toThrow();
    expect(activated).toBe(true);
    expect(fixture.calls).toEqual(["subscribe"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("passes the platform AbortSignal to subscription callbacks", async () => {
    let received: AbortSignal | undefined;
    const fixture = setup();
    fixture.options.creator.subscribe = (_request, signal) => {
      received = signal;
      return Promise.resolve();
    };
    await gateway(fixture).handle(request("Subscribe", topic));
    expect(received).toBeInstanceOf(AbortSignal);
    expect(received?.addEventListener.bind(received)).toBeTypeOf("function");
  });

  it("forwards copied public updates through the activation sink for the backend stream lifetime", async () => {
    const fixture = setup();
    let received: Uint8Array | undefined;
    fixture.options.creator.activate = async ({ updates }) => {
      const source = toBinary(
        SubscriptionUpdateSchema,
        create(SubscriptionUpdateSchema, {
          subscription: create(SubscriptionSchema, {
            id: { value: "backend-owned" },
            topic: create(TopicSchema, {
              id: { value: "backend-topic" },
              target: [
                create(TargetSchema, {
                  type: "example.Backend",
                  criterion: { case: "includeAll", value: true },
                }),
              ],
            }),
          }),
        }),
      );
      await updates({ kind: "subscription-update", bytes: source });
      source.fill(9);
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const result = await subscriptionGateway.handle({
      ...request("Activate", wire),
      updates: (update) => {
        received = update.bytes;
        return Promise.resolve();
      },
    });
    expect(result).toEqual({ kind: "activated" });
    const emitted = fromBinary(SubscriptionUpdateSchema, defined(received, "expected update"));
    const publicSubscription = fromBinary(SubscriptionSchema, wire);
    const emittedSubscription = defined(emitted.subscription, "expected emitted subscription");
    const emittedTopic = defined(emittedSubscription.topic, "expected emitted topic");
    const emittedTarget = defined(
      emittedTopic.target[emitted.targetIndex],
      "expected emitted target",
    );
    const publicTopic = defined(publicSubscription.topic, "expected public topic");
    const publicTarget = defined(publicTopic.target[emitted.targetIndex], "expected public target");
    expect(toBinary(TargetSchema, emittedTarget)).toEqual(toBinary(TargetSchema, publicTarget));
    expect(emitted.subscription).toEqual(publicSubscription);
  });

  it("aborts a quiet activation through the admitted downstream signal while retaining it", async () => {
    const fixture = setup();
    fixture.options.creator.activate = async (_request, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const controller = new AbortController();
    const activating = subscriptionGateway.handle({
      ...request("Activate", wire),
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    await expect(activating).rejects.toThrow("aborted");
    expect(fixture.calls).toEqual(["subscribe"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("stops backend activation and suppresses late updates on session invalidation", async () => {
    const fixture = setup();
    const invalidation = new AbortController();
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
        invalidated: invalidation.signal,
      });
    let backendAborted = false;
    let forwarded = 0;
    fixture.options.creator.activate = async ({ updates }, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            backendAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      await updates({
        kind: "subscription-update",
        bytes: toBinary(SubscriptionUpdateSchema, create(SubscriptionUpdateSchema)),
      });
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const pending = subscriptionGateway.handle({
      ...request("Activate", wire),
      updates: () => {
        forwarded++;
        return Promise.resolve();
      },
    });
    await tick();
    invalidation.abort();
    await pending.catch(() => undefined);
    expect(backendAborted).toBe(true);
    expect(forwarded).toBe(0);
    await subscriptionGateway.close();
  });

  it("rejects a session invalidated during context resolution before subscription creation", async () => {
    const fixture = setup();
    const invalidation = new AbortController();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
        invalidated: invalidation.signal,
      });
    const resolveContext = fixture.options.contexts.resolve.bind(fixture.options.contexts);
    fixture.options.contexts.resolve = async (...args) => {
      entered.resolve(undefined);
      await release.promise;
      return resolveContext(...args);
    };
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle(request("Subscribe", topic));
    await entered.promise;
    invalidation.abort();
    release.resolve(undefined);
    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual([]);
    expect(fixture.bindings.size).toBe(0);
    await subscriptionGateway.close();
  });

  it("rejects a session already invalidated by the time resolution returns", async () => {
    const fixture = setup();
    const invalidation = new AbortController();
    invalidation.abort();
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
        invalidated: invalidation.signal,
      });
    const subscriptionGateway = gateway(fixture);
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual([]);
    await subscriptionGateway.close();
  });

  it("does not run global expiry maintenance for a request", async () => {
    const fixture = setup();
    const original = fixture.bindings;
    fixture.options.bindings = {
      create: original.create.bind(original),
      activate: original.activate.bind(original),
      cancel: original.cancel.bind(original),
      purgeExpired: () => {
        throw new Error("unexpected purge");
      },
      close: original.close.bind(original),
    };
    await expect(gateway(fixture).handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
  });

  it("refuses an empty Topic before consulting the reader policy or opening a stream", async () => {
    const fixture = setup();
    const authorize = vi.fn(() => Promise.resolve(true));
    fixture.options.authorize = authorize;
    const empty = fromBinary(TopicSchema, topic);
    empty.target = [];
    const subscriptionGateway = gateway(fixture);
    try {
      await expect(
        subscriptionGateway.handle(request("Subscribe", toBinary(TopicSchema, empty))),
      ).resolves.toEqual({ kind: "rejected", reason: "forbidden" });
      expect(authorize).not.toHaveBeenCalled();
      expect(fixture.calls).toEqual([]);
    } finally {
      await subscriptionGateway.close();
    }
  });

  it("forwards the original grouped Topic after a policy changes its copy", async () => {
    const fixture = setup();
    const seen: string[] = [];
    fixture.options.authorize = (_principal, incoming) => {
      if (incoming.kind !== "subscribe") return Promise.resolve(true);
      const target = defined(incoming.targets[0], "expected a single authorization target");
      seen.push(target.type);
      target.type = "type.example/ChangedByPolicy";
      incoming.topic.target.length = 0;
      return Promise.resolve(true);
    };
    const types = ["type.example/ProjectCreated", "type.example/ProjectOverview"];
    const grouped = fromBinary(TopicSchema, topic);
    grouped.target = types.map((type) =>
      create(TargetSchema, { type, criterion: { case: "includeAll", value: true } }),
    );
    let forwarded: string[] = [];
    fixture.options.creator.subscribe = (wire) => {
      const definition = fromBinary(SubscriptionSchema, wire.bytes);
      forwarded = defined(definition.topic, "expected the registered Topic").target.map(
        (target) => target.type,
      );
      return Promise.resolve();
    };
    const subscriptionGateway = gateway(fixture);
    try {
      const result = await subscriptionGateway.handle(
        request("Subscribe", toBinary(TopicSchema, grouped)),
      );
      expect(result.kind).toBe("subscribed");
      expect(seen).toEqual(types);
      expect(forwarded).toEqual(types);
    } finally {
      await subscriptionGateway.close();
    }
  });

  it("refuses a grouped Topic when only its first target is permitted", async () => {
    const fixture = setup();
    const seen: string[] = [];
    fixture.options.authorize = (_principal, incoming) => {
      if (incoming.kind !== "subscribe") return Promise.resolve(false);
      const target = incoming.targets[0];
      if (target === undefined) throw new Error("Missing authorization target.");
      seen.push(target.type);
      return Promise.resolve(target.type === "type.example/Visible");
    };
    const grouped = fromBinary(TopicSchema, topic);
    grouped.target = ["type.example/Visible", "type.example/Hidden"].map((type) =>
      create(TargetSchema, { type, criterion: { case: "includeAll", value: true } }),
    );
    await expect(
      gateway(fixture).handle(request("Subscribe", toBinary(TopicSchema, grouped))),
    ).resolves.toEqual({ kind: "rejected", reason: "forbidden" });
    expect(seen).toEqual(["type.example/Visible", "type.example/Hidden"]);
    expect(fixture.calls).toEqual([]);
  });

  it("rejects terminal, invalid, and unauthorized gateway requests", async () => {
    const closed = gateway(setup());
    await closed.close();
    await expect(closed.handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    await expect(
      gateway(setup()).handle({ ...request("Subscribe", topic), service: "unknown.Service" }),
    ).resolves.toEqual({ kind: "rejected", reason: "unknown-operation" });
    await expect(
      gateway(setup()).handle(request("Subscribe", new Uint8Array([255]))),
    ).resolves.toEqual({
      kind: "rejected",
      reason: "malformed-request",
    });
    const invalidTime = setup();
    invalidTime.options.clock = { now: () => create(TimestampSchema, { seconds: 10n, nanos: -1 }) };
    await expect(gateway(invalidTime).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    const unauthenticated = setup();
    unauthenticated.options.sessions.resolve = () => Promise.resolve(undefined);
    await expect(gateway(unauthenticated).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "unauthenticated",
    });
    const forbidden = setup();
    forbidden.options.authorize = () => Promise.resolve(false);
    await expect(gateway(forbidden).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "forbidden",
    });
    const expired = setup();
    expired.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 10n }),
      });
    await expect(gateway(expired).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
  });

  it("rejects a session timestamp whose milliseconds exceed the safe integer range", async () => {
    const fixture = setup();
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 9_007_199_254_741n }),
      });

    await expect(gateway(fixture).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual([]);
  });

  it("normalizes identifier failures and distinguishes absent from expired cancellation", async () => {
    const unavailableId = new InMemorySubscriptionBindings({
      nextId: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- exercises raw identifier normalization.
        throw "identifier source unavailable";
      },
      dispose: () => Promise.resolve(),
    });
    await expect(unavailableId.create(canonicalBinding("unavailable", 100))).rejects.toThrow(
      "subscription binding creation failed",
    );

    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    const cancel = (id: string, nowMs: number) =>
      bindings.cancel({
        reader: anonymousReader,
        id,
        context: trustedContext(),
        nowMs,
        onDefinition: () => Promise.resolve(),
      });
    await expect(cancel("missing", 0)).resolves.toEqual({ kind: "closed" });
    await bindings.create(canonicalBinding("one", 1));
    await expect(cancel("one", 1)).resolves.toEqual({ kind: "denied" });
    await tick();
    expect(bindings.size).toBe(0);
  });

  it("preserves present transport facts while accepting a tenant-less trusted context", async () => {
    const fixture = setup();
    const tenantlessTopic = toBinary(
      TopicSchema,
      create(TopicSchema, {
        target: [create(TargetSchema)],
        context: create(ActorContextSchema, { actor: user("owner-a") }),
      }),
    );
    fixture.options.contexts.resolve = () =>
      Promise.resolve({
        actor: user("owner-a"),
        timestamp: create(TimestampSchema, { seconds: 10n }),
      });
    let seen: Parameters<SubscriptionGatewayOptions["authorize"]>[1]["transport"] | undefined;
    fixture.options.authorize = (_principal, incoming) => {
      seen = incoming.transport;
      return Promise.resolve(true);
    };
    const incoming = request("Subscribe", tenantlessTopic);
    incoming.transport = TransportFacts.from({
      service,
      method: "Subscribe",
      origin: "https://browser.example",
      headers: { "x-request-id": "request", "x-correlation-id": "correlation" },
      peerAddress: "127.0.0.1",
      userAgent: "browser",
    });
    await expect(gateway(fixture).handle(incoming)).resolves.toMatchObject({ kind: "subscribed" });
    expect(seen).toMatchObject({
      origin: "https://browser.example",
      requestId: "request",
      correlationId: "correlation",
      peerAddress: "127.0.0.1",
      userAgent: "browser",
    });
  });

  it("retains optional trusted zone and language facts in the public Subscription", async () => {
    const fixture = setup();
    fixture.options.contexts.resolve = () =>
      Promise.resolve({
        actor: user("owner-a"),
        tenant: tenant("tenant-a"),
        timestamp: create(TimestampSchema, { seconds: 10n }),
        zoneId: create(ZoneIdSchema, { value: "Europe/Lisbon" }),
        language: 1,
      });

    const result = await gateway(fixture).handle(request("Subscribe", topic));
    if (result.kind !== "subscribed") throw new Error("expected subscription");
    const retained = fromBinary(SubscriptionSchema, result.wire.bytes).topic?.context;
    expect(retained).toMatchObject({ zoneId: { value: "Europe/Lisbon" }, language: 1 });
  });

  it("rejects a lifecycle method paired with the wrong public wire shape", async () => {
    const fixture = setup();
    await expect(
      gateway(fixture).handle({
        ...request("Cancel", topic),
        wire: { kind: "subscription-topic", bytes: topic },
      } as never),
    ).resolves.toEqual({ kind: "rejected", reason: "unknown-operation" });
  });

  it("keeps logical definition bounds separate from native child-envelope bounds", async () => {
    const oversize = new InMemorySubscriptionBindings({
      nextId: () => "one",
      limits: { maxBackendEnvelopeBytes: 1 },
      dispose: () => Promise.resolve(),
    });
    await expect(oversize.create(canonicalBinding("one", 100))).resolves.toMatchObject({
      kind: "public-subscription",
    });
    const emptyId = new InMemorySubscriptionBindings({
      nextId: () => "",
      dispose: () => Promise.resolve(),
    });
    await expect(emptyId.create(canonicalBinding("empty", 100))).rejects.toThrow("unique");
    const duplicateId = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    const input = canonicalBinding("one", 100);
    await duplicateId.create(input);
    await expect(duplicateId.create(input)).rejects.toThrow("unique");
  });

  it("rejects invalid public binding limits before accepting a definition", () => {
    expect(
      () =>
        new InMemorySubscriptionBindings({
          nextId: () => "one",
          dispose: () => Promise.resolve(),
          limits: { pendingOperationLimit: 0 },
        }),
    ).toThrow("positive safe integers");
  });

  it("does not apply a native child-envelope bound to the logical definition", async () => {
    const fixture = setup();
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    fixture.options.creator.subscribe = () => Promise.resolve();
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      bindings,
      limits: { maxBackendEnvelopeBytes: 1 },
    });

    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
  });

  it("denies a foreign cancel before its definition callback", async () => {
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("one", 100));
    await expect(
      bindings.cancel({
        reader: anonymousReader,
        id: "one",
        context: create(ActorContextSchema, {
          actor: user("other"),
          tenantId: tenant("tenant-a"),
        }),
        nowMs: 1,
        onDefinition: () => {
          throw new Error("must not run");
        },
      }),
    ).resolves.toEqual({ kind: "denied" });
  });

  it("returns only a copied public subscription wire and never a backend envelope", async () => {
    const fixture = setup();
    const result = await gateway(fixture).handle(request("Subscribe", topic));
    expect(result.kind).toBe("subscribed");
    if (result.kind !== "subscribed") return;
    expect(result.wire.kind).toBe("public-subscription");
    expect(fromBinary(SubscriptionSchema, result.wire.bytes).id?.value).toBe("gateway-1");
    expect(result.wire.bytes).not.toEqual(topic);
  });

  it("isolates admission, store, and callback bytes from mutation", async () => {
    let callbackBytes: Uint8Array | undefined;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    const source = new Uint8Array([1, 2, 3]);
    await bindings.create(canonicalBinding("one", 100));
    source.fill(9);
    await bindings.activate({
      reader: anonymousReader,
      id: "one",
      context: trustedContext(),
      nowMs: 1,
      signal: new AbortController().signal,
      onDefinition: ({ bytes }) => {
        callbackBytes = bytes;
        bytes.fill(8);
        return Promise.resolve();
      },
    });
    expect(callbackBytes).toEqual(
      new Uint8Array(defined(callbackBytes, "expected callback bytes").byteLength),
    );
    let retryBytes: Uint8Array | undefined;
    await bindings.cancel({
      reader: anonymousReader,
      id: "one",
      context: trustedContext(),
      nowMs: 1,
      onDefinition: ({ bytes }) => {
        retryBytes = bytes;
        return Promise.resolve();
      },
    });
    expect(retryBytes).toEqual(
      new Uint8Array(defined(retryBytes, "expected retry bytes").byteLength),
    );
  });

  it("serializes delayed activate before cancel backend effects", async () => {
    let release: (() => void) | undefined;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = setup({
      activate: async () => {
        await wait;
      },
    });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const activating = subscriptionGateway.handle(request("Activate", wire));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const cancelling = subscriptionGateway.handle(request("Cancel", wire));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
    defined(release, "expected release")();
    await activating;
    await cancelling;
    expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
  });

  it("closes cancel-first bindings and rejects a later activate", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    await expect(subscriptionGateway.handle(request("Cancel", wire))).resolves.toEqual({
      kind: "cancelled",
    });
    await expect(subscriptionGateway.handle(request("Activate", wire))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
  });

  it("coalesces simultaneous authenticated Cancels before the bounded operation queue", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = setup({ activate: async () => held });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const activating = subscriptionGateway.handle(request("Activate", wire));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const queued = subscriptionGateway.handle(request("Cancel", wire));
    const duplicate = subscriptionGateway.handle(request("Cancel", wire));
    defined(release, "expected release")();
    await activating;
    await expect(queued).resolves.toEqual({ kind: "cancelled" });
    await expect(duplicate).resolves.toEqual({ kind: "cancelled" });
    expect(fixture.calls.filter((call) => call === "cancel")).toHaveLength(1);
  });

  it("does not join a foreign actor's Cancel to a pending authenticated cleanup", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = setup({
      cancel: () => {
        return held;
      },
    });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const id = fromBinary(SubscriptionSchema, wire).id?.value;
    if (id === undefined) throw new Error("Expected a subscription ID.");
    const originalCancel = fixture.bindings.cancel.bind(fixture.bindings);
    let attemptedCancels = 0;
    fixture.bindings.cancel = (input) => {
      attemptedCancels++;
      return originalCancel(input);
    };
    const authorized = subscriptionGateway.handle(request("Cancel", wire));
    await vi.waitFor(() => {
      expect(fixture.calls).toContain("cancel");
    });

    fixture.options.contexts.resolve = () =>
      Promise.resolve({
        actor: user("owner-b"),
        tenant: tenant("tenant-a"),
        timestamp: create(TimestampSchema, { seconds: 10n }),
      });
    const foreign = subscriptionGateway.handle(request("Cancel", subscriptionWire(id, "owner-b")));
    await vi.waitFor(() => {
      expect(attemptedCancels).toBe(2);
    });
    defined(release, "expected cancellation release")();

    await expect(authorized).resolves.toEqual({ kind: "cancelled" });
    await expect(foreign).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls.filter((call) => call === "cancel")).toHaveLength(1);
  });

  it("retains failed cancellation cleanup for a retry and then clears it", async () => {
    let attempt = 0;
    const fixture = setup({
      cancel: () => {
        attempt++;
        if (attempt === 1) throw new Error("cleanup failed");
        return Promise.resolve();
      },
    });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    await expect(subscriptionGateway.handle(request("Cancel", wire))).rejects.toThrow(
      "cleanup failed",
    );
    expect(fixture.bindings.size).toBe(1);
    await expect(subscriptionGateway.handle(request("Cancel", wire))).resolves.toEqual({
      kind: "cancelled",
    });
    expect(attempt).toBe(2);
    expect(fixture.bindings.size).toBe(0);
  });

  it("maps direct binding busy and denied outcomes to public rejections", async () => {
    const fixture = setup();
    const original = fixture.bindings;
    fixture.options.bindings = {
      create: original.create.bind(original),
      activate: () => Promise.reject(new Error("binding-busy")),
      cancel: () => Promise.resolve({ kind: "denied" as const }),
      purgeExpired: original.purgeExpired.bind(original),
      close: original.close.bind(original),
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    await expect(subscriptionGateway.handle(request("Activate", wire))).resolves.toEqual({
      kind: "rejected",
      reason: "binding-busy",
    });
    await expect(subscriptionGateway.handle(request("Cancel", wire))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
  });

  it("rejects activate and cancel wires without a usable subscription ID", async () => {
    const subscriptionGateway = gateway(setup());
    const withoutId = toBinary(
      SubscriptionSchema,
      create(SubscriptionSchema, { topic: create(TopicSchema) }),
    );
    for (const method of ["Activate", "Cancel"] as const)
      await expect(subscriptionGateway.handle(request(method, withoutId))).resolves.toEqual({
        kind: "rejected",
        reason: "denied",
      });
    for (const method of ["Activate", "Cancel"] as const)
      await expect(
        subscriptionGateway.handle(request(method, subscriptionWire(""))),
      ).resolves.toEqual({
        kind: "rejected",
        reason: "denied",
      });
  });

  it("maps a direct cancellation busy error to its public rejection", async () => {
    const fixture = setup();
    const original = fixture.bindings;
    fixture.options.bindings = {
      create: original.create.bind(original),
      activate: original.activate.bind(original),
      cancel: () => Promise.reject(new Error("binding-busy")),
      purgeExpired: original.purgeExpired.bind(original),
      close: original.close.bind(original),
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    await expect(subscriptionGateway.handle(request("Cancel", wire))).resolves.toEqual({
      kind: "rejected",
      reason: "binding-busy",
    });
  });

  it("does not block cancellation on maintenance contention", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const original = fixture.bindings;
    fixture.options.bindings = {
      create: original.create.bind(original),
      activate: original.activate.bind(original),
      cancel: original.cancel.bind(original),
      purgeExpired: () => Promise.reject(new Error("binding-busy")),
      close: original.close.bind(original),
    };
    const guarded = gateway(fixture);

    await expect(guarded.handle(request("Cancel", wire))).resolves.toEqual({ kind: "cancelled" });
  });

  it("does not block subscription on a maintenance failure", async () => {
    const failure = new Error("binding maintenance failed");
    const fixture = setup();
    const original = fixture.bindings;
    fixture.options.bindings = {
      create: original.create.bind(original),
      activate: original.activate.bind(original),
      cancel: original.cancel.bind(original),
      purgeExpired: () => Promise.reject(failure),
      close: original.close.bind(original),
    };

    await expect(gateway(fixture).handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
  });

  it("runs mandatory cancellation cleanup after an activation callback rejects", async () => {
    const failure = new Error("activate failed");
    const fixture = setup({ activate: async () => Promise.reject(failure) });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    await expect(subscriptionGateway.handle(request("Activate", wire))).rejects.toBe(failure);
    expect(fixture.calls).toEqual(["subscribe", "activate"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("makes store close terminal for concurrent and late creation", async () => {
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    const closing = bindings.close();
    const create = bindings.create(canonicalBinding("one", 10));
    await closing;
    await expect(create).rejects.toThrow("closed");
    expect(bindings.size).toBe(0);
  });

  it("waits for an aborted activation before disposing its binding during close", async () => {
    let releaseActivation: (() => void) | undefined;
    let activationAborted = false;
    let disposeCalls = 0;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => {
        disposeCalls++;
        return Promise.resolve();
      },
    });
    await bindings.create(canonicalBinding("one", 100));
    const activating = bindings.activate({
      reader: anonymousReader,
      id: "one",
      context: trustedContext(),
      nowMs: 0,
      signal: new AbortController().signal,
      onDefinition: async (_envelope, signal) => {
        await new Promise<void>((resolve) => {
          releaseActivation = resolve;
          signal.addEventListener(
            "abort",
            () => {
              activationAborted = true;
            },
            { once: true },
          );
        });
      },
    });
    await tick();
    const activationOutcome = activating.catch((error: unknown) => error);
    const closing = bindings.close();
    await tick();
    expect(activationAborted).toBe(true);
    expect(disposeCalls).toBe(0);
    defined(releaseActivation, "expected held activation")();
    await expect(activationOutcome).resolves.toBeInstanceOf(Error);
    await closing;
    expect(disposeCalls).toBe(1);
    expect(bindings.size).toBe(0);
  });

  it("disposes an expired binding once when close overlaps its active effect", async () => {
    let releaseActivation: (() => void) | undefined;
    let disposeCalls = 0;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => {
        disposeCalls++;
        return Promise.resolve();
      },
    });
    await bindings.create(canonicalBinding("one", 1));
    const activating = bindings.activate({
      reader: anonymousReader,
      id: "one",
      context: trustedContext(),
      nowMs: 0,
      signal: new AbortController().signal,
      onDefinition: async () =>
        new Promise<void>((resolve) => {
          releaseActivation = resolve;
        }),
    });
    await tick();
    const activationOutcome = activating.catch((error: unknown) => error);
    await bindings.purgeExpired(1);
    await bindings.purgeExpired(1);
    const closing = bindings.close();
    await tick();
    expect(disposeCalls).toBe(0);
    defined(releaseActivation, "expected held activation")();
    await expect(activationOutcome).resolves.toBeInstanceOf(Error);
    await closing;
    expect(disposeCalls).toBe(1);
    expect(bindings.size).toBe(0);
  });

  it("retries failed in-memory expiry cleanup without another request", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const bindings = new InMemorySubscriptionBindings({
        nextId: () => "one",
        dispose: () => {
          attempts++;
          return attempts === 1 ? Promise.reject(new Error("cleanup failed")) : Promise.resolve();
        },
      });
      await bindings.create(canonicalBinding("one", 1));
      await bindings.purgeExpired(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(bindings.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(bindings.size).toBe(0);
      expect(attempts).toBe(2);
      await bindings.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a failed in-memory expiry retry on close", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const bindings = new InMemorySubscriptionBindings({
        nextId: () => "one",
        dispose: () => {
          attempts++;
          return Promise.reject(new Error("cleanup failed"));
        },
      });
      await bindings.create(canonicalBinding("one", 1));
      await bindings.purgeExpired(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await expect(bindings.close()).rejects.toBeInstanceOf(AggregateError);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed scheduled gateway purge without another request", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      let attempts = 0;
      let nowMs = 10_000;
      fixture.options.clock = {
        now: () =>
          create(TimestampSchema, {
            seconds: 10n,
            nanos: (nowMs - 10_000) * 1_000_000,
          }),
      };
      const original = fixture.bindings;
      fixture.options.bindings = {
        create: original.create.bind(original),
        activate: original.activate.bind(original),
        cancel: original.cancel.bind(original),
        purgeExpired: async (cutoff) => {
          attempts++;
          if (attempts === 1) throw new Error("transient purge failure");
          await original.purgeExpired(cutoff);
        },
        close: original.close.bind(original),
      };
      const guarded = gateway(fixture);
      guarded.scheduleExpiry(10_001);
      nowMs = 10_001;
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempts).toBe(2);
      await guarded.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a valid clock before removing a retained subscription", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      let nanos = 0;
      fixture.options.clock = { now: () => create(TimestampSchema, { seconds: 10n, nanos }) };
      const purge = vi.spyOn(fixture.bindings, "purgeExpired");
      const guarded = gateway(fixture);
      guarded.scheduleExpiry(10_001);
      nanos = -1;
      await vi.advanceTimersByTimeAsync(1);
      expect(purge).not.toHaveBeenCalled();

      nanos = 1_000_000;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(purge).toHaveBeenCalledExactlyOnceWith(10_001);
      await guarded.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a long session expiry pending across platform timer intervals", async () => {
    vi.useFakeTimers();
    try {
      const fixture = setup();
      let nowMs = 10_000;
      fixture.options.clock = {
        now: () =>
          create(TimestampSchema, {
            seconds: BigInt(Math.floor(nowMs / 1_000)),
            nanos: (nowMs % 1_000) * 1_000_000,
          }),
      };
      const purges: number[] = [];
      const original = fixture.bindings;
      fixture.options.bindings = {
        create: original.create.bind(original),
        activate: original.activate.bind(original),
        cancel: original.cancel.bind(original),
        purgeExpired: (cutoff) => {
          purges.push(cutoff);
          return Promise.resolve();
        },
        close: original.close.bind(original),
      };
      const guarded = gateway(fixture);
      const deadline = nowMs + 30 * 24 * 60 * 60 * 1_000;
      guarded.scheduleExpiry(deadline);
      await vi.advanceTimersByTimeAsync(1);
      expect(purges).toEqual([]);
      nowMs = deadline;
      await vi.advanceTimersByTimeAsync(2_147_483_646);
      expect(purges).toEqual([deadline]);
      await guarded.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks a synchronous callback failure and releases its subscription definition", async () => {
    let envelope: Uint8Array | undefined;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("one", 100));
    await expect(
      bindings.activate({
        reader: anonymousReader,
        id: "one",
        context: trustedContext(),
        nowMs: 0,
        signal: new AbortController().signal,
        onDefinition: (received) => {
          envelope = received.bytes;
          throw new Error("synchronous activation failure");
        },
      }),
    ).rejects.toThrow("synchronous activation failure");
    expect(envelope).toEqual(new Uint8Array(defined(envelope, "expected definition").byteLength));
    await expect(bindings.close()).resolves.toBeUndefined();
    expect(bindings.size).toBe(0);
  });

  it("normalizes a synchronous non-Error callback throw without losing its cause", async () => {
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    await bindings.create(canonicalBinding("one", 100));

    await expect(
      bindings.activate({
        reader: anonymousReader,
        id: "one",
        context: trustedContext(),
        nowMs: 0,
        signal: new AbortController().signal,
        onDefinition: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- exercises raw callback normalization.
          throw "non-Error callback failure";
        },
      }),
    ).rejects.toMatchObject({
      message: "Subscription backend callback threw a non-Error value.",
      cause: "non-Error callback failure",
    });
    await expect(bindings.close()).resolves.toBeUndefined();
  });

  it("finishes disposal after an abort-ignoring activation settles during close", async () => {
    let releaseActivation: (() => void) | undefined;
    let disposeCalls = 0;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      limits: { shutdownTimeoutMs: 1 },
      dispose: () => {
        disposeCalls++;
        return Promise.resolve();
      },
    });
    await bindings.create(canonicalBinding("one", 100));
    const activating = bindings.activate({
      reader: anonymousReader,
      id: "one",
      context: trustedContext(),
      nowMs: 0,
      signal: new AbortController().signal,
      onDefinition: async () =>
        new Promise<void>((resolve) => {
          releaseActivation = resolve;
        }),
    });
    await tick();
    const activationOutcome = activating.catch((error: unknown) => error);
    const closing = bindings.close();
    try {
      await expect(closing).rejects.toBeInstanceOf(AggregateError);
      expect(disposeCalls).toBe(0);
    } finally {
      defined(releaseActivation, "expected held activation")();
    }
    await expect(activationOutcome).resolves.toBeInstanceOf(Error);
    await tick();
    expect(disposeCalls).toBe(1);
    expect(bindings.size).toBe(0);
  });

  it("rejects a fabricated actor context before the definition callback", async () => {
    const fixture = setup();
    const fabricated = toBinary(
      TopicSchema,
      create(TopicSchema, {
        target: [
          create(TargetSchema, {
            type: "type.example/Visible",
            criterion: { case: "includeAll", value: true },
          }),
        ],
        context: create(ActorContextSchema, {
          actor: { value: "other" },
          tenantId: tenant("tenant-a"),
        }),
      }),
    );
    await expect(gateway(fixture).handle(request("Subscribe", fabricated))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual([]);
  });

  it("rejects an oversize request synchronously before session resolution", async () => {
    let sessionCalls = 0;
    const fixture = setup();
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      sessions: { resolve: () => Promise.resolve((++sessionCalls, undefined)) },
      limits: { maxRequestBytes: 1 },
    });
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "request-too-large",
    });
    expect(sessionCalls).toBe(0);
  });

  it("does not let a delayed binding block another binding", async () => {
    let release: (() => void) | undefined;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let activation = 0;
    const fixture = setup({
      activate: async () => {
        activation++;
        if (activation === 1) await delayed;
      },
    });
    const subscriptionGateway = gateway(fixture);
    const first = await subscribe(subscriptionGateway);
    const secondTopic = toBinary(
      TopicSchema,
      create(TopicSchema, {
        target: [
          create(TargetSchema, {
            type: "type.example/Visible",
            criterion: { case: "includeAll", value: true },
          }),
        ],
        context: create(ActorContextSchema, {
          actor: { value: "owner-a" },
          tenantId: tenant("tenant-a"),
        }),
      }),
    );
    const second = await subscriptionGateway.handle(request("Subscribe", secondTopic));
    if (second.kind !== "subscribed") throw new Error("second subscription rejected");
    const firstActivation = subscriptionGateway.handle(request("Activate", first));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      subscriptionGateway.handle(request("Activate", second.wire.bytes)),
    ).resolves.toEqual({ kind: "activated" });
    defined(release, "expected release")();
    await firstActivation;
  });

  it("disposes an expired binding without blocking an unrelated binding", async () => {
    const calls: string[] = [];
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bindings = new InMemorySubscriptionBindings({
      nextId: (() => {
        let id = 0;
        return () => String(++id);
      })(),
      dispose: async () => {
        calls.push("dispose");
        await held;
      },
    });
    const first = await bindings.create(canonicalBinding("1", 1));
    const second = await bindings.create(canonicalBinding("2", 100));
    const purging = bindings.purgeExpired(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      bindings.activate({
        reader: anonymousReader,
        id: defined(fromBinary(SubscriptionSchema, second.bytes).id, "expected subscription id")
          .value,
        context: trustedContext(),
        nowMs: 2,
        signal: new AbortController().signal,
        onDefinition: () => {
          calls.push("activate");
          return Promise.resolve();
        },
      }),
    ).resolves.toEqual({ kind: "activated" });
    expect(calls).toEqual(["dispose", "activate"]);
    defined(release, "expected release")();
    await purging;
    await vi.waitFor(() => {
      expect(bindings.size).toBe(1);
    });
    expect(
      defined(fromBinary(SubscriptionSchema, first.bytes).id, "expected subscription id").value,
    ).toBe("1");
  });

  it("closes terminally within one timeout while disposing every retained binding", async () => {
    const started: string[] = [];
    const bindings = new InMemorySubscriptionBindings({
      nextId: (() => {
        let id = 0;
        return () => String(++id);
      })(),
      limits: { shutdownTimeoutMs: 1 },
      dispose: async (_envelope, signal) => {
        started.push(signal.aborted ? "aborted" : "live");
        await new Promise<void>(() => undefined);
      },
    });
    for (let id = 0; id < 2; id++) await bindings.create(canonicalBinding(String(id + 1), 100));
    await expect(bindings.close()).rejects.toBeInstanceOf(AggregateError);
    expect(started).toEqual(["live", "live"]);
    expect(bindings.size).toBe(2);
  });

  it("admits copied wire and transport facts synchronously before awaiting session security", async () => {
    const fixture = setup();
    let releaseSession: (() => void) | undefined;
    const sessionHeld = new Promise<void>((resolve) => (releaseSession = resolve));
    const seen: {
      readonly actor: string | undefined;
      readonly requestId: string | undefined;
    }[] = [];
    fixture.options.sessions.resolve = async () => {
      await sessionHeld;
      return {
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 100n }),
      };
    };
    fixture.options.authorize = (_principal, incoming) => {
      seen.push({
        actor: incoming.requestedContext.actor?.value,
        requestId: incoming.transport.requestId,
      });
      return Promise.resolve(true);
    };
    const mutableWire = topic.slice();
    const mutable = request("Subscribe", mutableWire);
    const transport = mutable.transport as { requestId?: string };
    transport.requestId = "original";
    const pending = gateway(fixture).handle(mutable);
    mutableWire.fill(0);
    transport.requestId = "mutated";
    defined(releaseSession, "expected session release")();
    await expect(pending).resolves.toMatchObject({ kind: "subscribed" });
    expect(seen).toEqual([{ actor: "owner-a", requestId: "original" }]);
  });

  it("rejects Subscribe when an awaited authorization gate outlives the session", async () => {
    let now = 10n;
    const fixture = setup();
    fixture.options.clock = { now: () => create(TimestampSchema, { seconds: now }) };
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: 11n }),
      });
    fixture.options.authorize = () => {
      now = 12n;
      return Promise.resolve(true);
    };

    await expect(gateway(fixture).handle(request("Subscribe", topic))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual([]);
    expect(fixture.bindings.size).toBe(0);
  });

  it("compensates an expired delayed Subscribe", async () => {
    let now = 10n;
    let expiresAt = 11n;
    let releaseBackend: (() => void) | undefined;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    const fixture = setup();
    fixture.options.bindings = bindings;
    fixture.options.clock = { now: () => create(TimestampSchema, { seconds: now }) };
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: expiresAt }),
      });
    fixture.options.creator.subscribe = () =>
      new Promise((resolve) => {
        releaseBackend = () => {
          resolve();
        };
      });
    const subscriptionGateway = gateway(fixture);
    const pending = subscriptionGateway.handle(request("Subscribe", topic));
    await tick();
    now = 12n;
    defined(releaseBackend, "expected delayed backend Subscribe")();

    await expect(pending).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["cancel"]);
    expect(bindings.size).toBe(0);

    expiresAt = 100n;
    fixture.options.creator.subscribe = () => Promise.resolve();
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
    expect(bindings.size).toBe(1);
    await subscriptionGateway.close();
  });

  it.each(["authenticated", "public"] as const)(
    "compensates a %s-mode Subscribe when the trusted clock becomes invalid after backend creation",
    async (mode) => {
      let clockValid = true;
      const fixture = setup();
      fixture.options.clock = {
        now: () =>
          create(TimestampSchema, clockValid ? { seconds: 10n } : { seconds: 10n, nanos: -1 }),
      };
      fixture.options.creator.subscribe = () => {
        clockValid = false;
        return Promise.resolve();
      };
      if (mode === "public") {
        fixture.options.publicAccess = true;
      }
      const incoming = {
        ...request("Subscribe", topic),
        ...(mode === "public" ? { credential: undefined } : {}),
      };

      await expect(gateway(fixture).handle(incoming)).resolves.toEqual({
        kind: "rejected",
        reason: "denied",
      });
      expect(fixture.calls).toEqual(["cancel"]);
      expect(fixture.bindings.size).toBe(0);
    },
  );

  it.each(["authenticated", "public"] as const)(
    "cleans a failed %s-mode Subscribe when the trusted clock becomes invalid",
    async (mode) => {
      let clockValid = true;
      const failure = new Error("backend Subscribe failed");
      const fixture = setup();
      fixture.options.clock = {
        now: () =>
          create(TimestampSchema, clockValid ? { seconds: 10n } : { seconds: 10n, nanos: -1 }),
      };
      fixture.options.creator.subscribe = () => {
        clockValid = false;
        return Promise.reject(failure);
      };
      if (mode === "public") {
        fixture.options.publicAccess = true;
      }
      const incoming = {
        ...request("Subscribe", topic),
        ...(mode === "public" ? { credential: undefined } : {}),
      };

      await expect(gateway(fixture).handle(incoming)).rejects.toBe(failure);
      expect(fixture.calls).toEqual(["cancel"]);
      expect(fixture.bindings.size).toBe(0);
    },
  );

  it("rejects Activate when an awaited authorization gate outlives the session", async () => {
    let now = 10n;
    let expiresAt = 100n;
    const fixture = setup();
    fixture.options.clock = { now: () => create(TimestampSchema, { seconds: now }) };
    fixture.options.sessions.resolve = () =>
      Promise.resolve({
        principal: { id: "owner-a" },
        expiresAt: create(TimestampSchema, { seconds: expiresAt }),
      });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    expiresAt = 11n;
    fixture.options.authorize = () => {
      now = 12n;
      return Promise.resolve(true);
    };

    await expect(subscriptionGateway.handle(request("Activate", wire))).resolves.toEqual({
      kind: "rejected",
      reason: "denied",
    });
    expect(fixture.calls).toEqual(["subscribe"]);
    expect(fixture.bindings.size).toBe(1);
  });

  it("rejects stale Actor and Tenant Activate and Cancel at the gateway without definition callbacks", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const staleActor = subscriptionWire(
      defined(fromBinary(SubscriptionSchema, wire).id, "expected subscription id").value,
      "other",
      "tenant-a",
    );
    const staleTenant = subscriptionWire(
      defined(fromBinary(SubscriptionSchema, wire).id, "expected subscription id").value,
      "owner-a",
      "other",
    );
    for (const [method, candidate] of [
      ["Activate", staleActor],
      ["Cancel", staleActor],
      ["Activate", staleTenant],
      ["Cancel", staleTenant],
    ] as const)
      await expect(subscriptionGateway.handle(request(method, candidate))).resolves.toEqual({
        kind: "rejected",
        reason: "denied",
      });
    expect(fixture.calls).toEqual(["subscribe"]);
  });

  it("denies foreign Cancels before the legitimate queued Cancel", async () => {
    let release: (() => void) | undefined;
    const active = new Promise<void>((resolve) => (release = resolve));
    const fixture = setup({ activate: async () => active });
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const activating = subscriptionGateway.handle(request("Activate", wire));
    await tick();
    const id = defined(fromBinary(SubscriptionSchema, wire).id, "expected subscription id").value;
    await expect(
      subscriptionGateway.handle(request("Cancel", subscriptionWire(id, "other", "tenant-a"))),
    ).resolves.toEqual({ kind: "rejected", reason: "denied" });
    await expect(
      subscriptionGateway.handle(request("Cancel", subscriptionWire(id, "owner-a", "other"))),
    ).resolves.toEqual({ kind: "rejected", reason: "denied" });
    const cancelling = subscriptionGateway.handle(request("Cancel", wire));
    await tick();
    expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
    defined(release, "expected release")();
    await activating;
    await expect(cancelling).resolves.toEqual({ kind: "cancelled" });
    expect(fixture.calls).toEqual(["subscribe", "activate", "cancel"]);
  });

  it("aborts a hung Subscribe at its operation timeout and settles its handle", async () => {
    const fixture = setup();
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      dispose: () => Promise.resolve(),
    });
    let aborted = false;
    fixture.options.creator.subscribe = async (_request, signal) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      await new Promise<void>(() => undefined);
    };
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      bindings,
      limits: { operationTimeoutMs: 1 },
    });
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).rejects.toThrow(
      "aborted",
    );
    expect(aborted).toBe(true);
    fixture.options.creator.subscribe = () => Promise.resolve();
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
  });

  it("propagates a direct binding creation failure", async () => {
    const fixture = setup();
    fixture.options.creator.subscribe = () => Promise.resolve();
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      limits: { operationTimeoutMs: 1, maxBackendEnvelopeBytes: 1 },
    });
    await expect(subscriptionGateway.handle(request("Subscribe", topic))).resolves.toMatchObject({
      kind: "subscribed",
    });
    const failingBindings = {
      create: () => {
        throw new Error("create failed");
      },
      activate: fixture.bindings.activate.bind(fixture.bindings),
      cancel: fixture.bindings.cancel.bind(fixture.bindings),
      purgeExpired: fixture.bindings.purgeExpired.bind(fixture.bindings),
      close: fixture.bindings.close.bind(fixture.bindings),
    };
    const createFailureGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      bindings: failingBindings,
      limits: { operationTimeoutMs: 1 },
    });
    await expect(createFailureGateway.handle(request("Subscribe", topic))).rejects.toThrow(
      "create failed",
    );
  });

  it("does not call a backend subscription when direct binding creation fails", async () => {
    const fixture = setup();
    let cancellations = 0;
    fixture.options.creator.cancel = () => {
      cancellations++;
      return Promise.resolve();
    };
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      bindings: {
        create: () => {
          throw new Error("durable binding write failed");
        },
        activate: fixture.bindings.activate.bind(fixture.bindings),
        cancel: fixture.bindings.cancel.bind(fixture.bindings),
        purgeExpired: fixture.bindings.purgeExpired.bind(fixture.bindings),
        close: fixture.bindings.close.bind(fixture.bindings),
      },
    });

    await expect(subscriptionGateway.handle(request("Subscribe", topic))).rejects.toThrow(
      "durable binding write failed",
    );
    expect(cancellations).toBe(0);
  });

  it("lets a concurrent Cancel close first when Activate is delayed before store admission", async () => {
    const fixture = setup();
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    let releaseContext: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (releaseContext = resolve));
    const original = fixture.options.contexts.resolve.bind(fixture.options.contexts);
    fixture.options.contexts.resolve = async (principal, incoming, clock) => {
      if (incoming.kind === "activate") await held;
      return original(principal, incoming, clock);
    };
    const activating = subscriptionGateway.handle(request("Activate", wire));
    await tick();
    await expect(subscriptionGateway.handle(request("Cancel", wire))).resolves.toEqual({
      kind: "cancelled",
    });
    defined(releaseContext, "expected context release")();
    await expect(activating).resolves.toEqual({ kind: "rejected", reason: "denied" });
    expect(fixture.calls).toEqual(["subscribe", "cancel"]);
  });

  it("expires active and queued work in order, aborts the effect, and leaves no binding retained", async () => {
    let now = 10n;
    let activeAborted = false;
    const fixture = setup();
    fixture.options.clock = { now: () => create(TimestampSchema, { seconds: now }) };
    fixture.options.creator.activate = async (_request, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            activeAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    };
    const subscriptionGateway = gateway(fixture);
    const wire = await subscribe(subscriptionGateway);
    const activating = subscriptionGateway.handle(request("Activate", wire));
    await tick();
    const queued = subscriptionGateway.handle(request("Cancel", wire));
    now = 100n;
    await fixture.bindings.purgeExpired(100_000);
    await expect(activating).rejects.toThrow("aborted");
    await expect(queued).resolves.toEqual({ kind: "rejected", reason: "denied" });
    await tick();
    expect(activeAborted).toBe(true);
    expect(fixture.bindings.size).toBe(0);
  });

  it("close aborts and settles an active effect and bounded cleanup with zero retained bindings", async () => {
    let activeAborted = false;
    let cleanupAborted = false;
    const bindings = new InMemorySubscriptionBindings({
      nextId: () => "one",
      limits: { shutdownTimeoutMs: 1 },
      dispose: async (_backend, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              cleanupAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    const fixture = setup();
    fixture.options.creator.activate = async (_request, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            activeAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    };
    const subscriptionGateway = new SubscriptionGateway({
      ...authenticatedOptions(fixture),
      bindings,
      limits: { shutdownTimeoutMs: 1 },
    });
    const wire = await subscribe(subscriptionGateway);
    const activating = subscriptionGateway.handle(request("Activate", wire));
    const activeSettled = activating.catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("aborted");
    });
    await tick();
    await expect(subscriptionGateway.close()).rejects.toBeInstanceOf(AggregateError);
    await activeSettled;
    expect(activeAborted).toBe(true);
    expect(cleanupAborted).toBe(false);
    expect(bindings.size).toBe(1);
  });
});
