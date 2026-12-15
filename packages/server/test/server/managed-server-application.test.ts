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

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/core";
import { Code, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import {
  CommandService,
  QueryService,
  AppQuerySchema,
  SubscriptionIdSchema,
  SubscriptionSchema,
} from "@spine-event-engine/proto/client";
import { ActorContextSchema } from "@spine-event-engine/proto";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import {
  GetProjectOverview_QuerySchema,
  GetProjectOverview_ResponseSchema,
} from "../../test-fixtures/generated/repository-routing/project_queries_pb.js";
import { ProjectIdSchema } from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";

import {
  InMemorySubscriptionRegistry,
  Application,
  BoundedContext,
  EnvironmentType,
  ManagedServerApplication,
  Server,
  ServerEnvironment,
  type RunningServer,
} from "../../src/index.js";
import {
  ManagedServerCoordinator,
  type ManagedServerCoordinatorDependencies,
  managedServerApplicationAccess,
  managedServerCoordinatorAccess,
} from "../../src/server/managed-server-application.js";
import type { NodeCoordinator } from "../../src/server/node-coordinator.js";

class FakeClock {
  #now = 0;
  readonly delays: number[] = [];
  readonly #timers = new Map<number, { readonly at: number; readonly action: () => void }>();
  #nextTimer = 0;

  now(): number {
    return this.#now;
  }

  setTimeout(action: () => void, delay: number): number {
    const timer = this.#nextTimer++;
    this.delays.push(delay);
    this.#timers.set(timer, { at: this.#now + delay, action });
    return timer;
  }

  clearTimeout(timer: number): void {
    this.#timers.delete(timer);
  }

  advance(delay: number): void {
    this.#now += delay;
    for (const [timer, pending] of [...this.#timers]) {
      if (pending.at > this.#now) continue;
      this.#timers.delete(timer);
      pending.action();
    }
  }
}

const itemAt = <T>(values: readonly T[], index: number, description: string): T => {
  const value = values[index];
  if (value === undefined) throw new Error(`Expected ${description}.`);
  return value;
};

const localRunningServer = (close: () => Promise<void>, port = 42): RunningServer => {
  const server: RunningServer = {
    host: "127.0.0.1",
    port,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    close,
  };
  managedServerApplicationAccess.installRegistriesForTest(server, [
    new InMemorySubscriptionRegistry(),
  ]);
  return server;
};

function managedRegistryChild(registry?: "memory" | "custom"): ChildProcess {
  return fork(
    fileURLToPath(new URL("./managed-server-subscription-registry-child.mjs", import.meta.url)),
    {
      env: {
        ...process.env,
        SPINE_MANAGED_SERVER_CHILD: "true",
        SPINE_MANAGED_SERVER_SLOT: "0",
        SPINE_MANAGED_SERVER_INCARNATION: "registry-test",
        ...(registry === undefined ? {} : { SPINE_MANAGED_REGISTRY: registry }),
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
}

function childExit(child: ChildProcess): Promise<{ readonly code: number | null }> {
  return new Promise((resolve) => {
    child.once("exit", (code) => {
      resolve({ code });
    });
  });
}

function childStderr(child: ChildProcess): { readonly text: () => string } {
  let output = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  return { text: () => output };
}

const managedSignalListener = (
  signal: NodeJS.Signals,
  prior: ReadonlySet<NodeJS.SignalsListener>,
): NodeJS.SignalsListener => {
  const listener = process.listeners(signal).find((candidate) => !prior.has(candidate));
  if (listener === undefined) throw new Error(`Expected a managed ${signal} listener.`);
  return listener;
};

const managedMessageListener = (
  prior: ReadonlySet<NodeJS.MessageListener>,
): NodeJS.MessageListener => {
  const listener = process.listeners("message").find((candidate) => !prior.has(candidate));
  if (listener === undefined) throw new Error("Expected a managed message listener.");
  return listener;
};

const managedDisconnectListener = (
  prior: ReadonlySet<NodeJS.DisconnectListener>,
): NodeJS.DisconnectListener => {
  const listener = process.listeners("disconnect").find((candidate) => !prior.has(candidate));
  if (listener === undefined) throw new Error("Expected a managed disconnect listener.");
  return listener;
};

const fakeChild = (pid: number): ChildProcess => {
  const killCalls: string[] = [];
  return Object.assign(new EventEmitter(), {
    pid,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(),
    kill: vi.fn(function (this: EventEmitter, signal: string) {
      killCalls.push(signal);
      this.emit("exit");
      return true;
    }),
    killCalls,
  }) as unknown as ChildProcess;
};

const fakeSend = (child: ChildProcess): ReturnType<typeof vi.fn> => {
  return Reflect.get(child, "send") as ReturnType<typeof vi.fn>;
};

const acknowledgeFakeChildClose = (child: ChildProcess, incarnation: string, slot = 0): void => {
  fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
    if (message.type === "close") {
      child.emit("message", { type: "draining", slot: String(slot), incarnation });
      child.emit("message", { type: "delivery-drained", slot: String(slot), incarnation });
    } else if (message.type === "finish-close") {
      child.emit("message", { type: "closed", slot: String(slot), incarnation });
      child.emit("exit");
    }
    return true;
  });
};

describe("ManagedServerApplication", () => {
  it("passes configured subscription queue capacity to the parent Coordinator", async () => {
    const child = fakeChild(1);
    let incarnation = "";
    const openCoordinator = vi.fn<
      NonNullable<ManagedServerCoordinatorDependencies["openCoordinator"]>
    >(() =>
      Promise.resolve({
        beginDrain: () => Promise.resolve(),
        closeSubscriptions: () => Promise.resolve(),
        close: () => Promise.resolve(),
      } as NodeCoordinator),
    );
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        subscriptionQueueCapacity: 0,
        childCleanupTimeoutMs: 500,
        maxConcurrentStarts: 3,
        manageProcessSignals: false,
      },
      {
        clock: new FakeClock(),
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
        openCoordinator,
      },
    );
    const starting = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await starting;
    expect(openCoordinator).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionQueueCapacity: 0,
        childCleanupTimeoutMs: 500,
        maxConcurrentStarts: 3,
      }),
    );
    acknowledgeFakeChildClose(child, incarnation);
    await handle.close();
  });

  it("rejects conflicting child forwarding choices before starting managed children", () => {
    expect(
      () =>
        new ManagedServerCoordinator({
          processCount: 1,
          moduleUrl: import.meta.url,
          createServer: () => Promise.reject(new Error("unused")),
          forwarding: "trusted-network",
          forwardingProof: { issue: () => "proof" },
        }),
    ).toThrow("Choose one managed reader forwarding mode.");
  });
  it("keeps private Coordinator membership facts absent for opaque managed handles", () => {
    const opaque = {
      ready: false,
      close: () => Promise.resolve(),
    };

    expect(managedServerApplicationAccess.readyMembers(opaque)).toEqual([]);
    expect(managedServerApplicationAccess.coordinatorEndpoint(opaque)).toBeUndefined();
  });

  it("uses the shared close path for a parent SIGINT", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const priorSignals = new Set(process.listeners("SIGINT"));
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const disconnect = vi.fn();
    const unrelated = vi.fn();
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    const spawned: { slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          spawned.push({ slot, incarnation });
          return child;
        },
      },
    );
    try {
      const started = coordinator.start();
      process.on("SIGINT", unrelated);
      child.emit("message", {
        type: "ready",
        slot: "0",
        incarnation: itemAt(spawned, 0, "the initial replica").incarnation,
        endpoint: "http://127.0.0.1:1",
      });
      await started;
      acknowledgeFakeChildClose(child, itemAt(spawned, 0, "the initial replica").incarnation);
      managedSignalListener("SIGINT", priorSignals)("SIGINT");
      await Promise.resolve();
      await expect(coordinator.close()).resolves.toBeUndefined();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(process.listeners("SIGINT")).toEqual([...priorSignals, unrelated]);
    } finally {
      process.off("SIGINT", unrelated);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
    }
  });

  it("leaves process signals to the caller when managed startup is caller-owned", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const priorSignals = new Set(process.listeners("SIGINT"));
    const unrelated = vi.fn();
    process.on("SIGINT", unrelated);
    const spawned: { slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        manageProcessSignals: false,
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          spawned.push({ slot, incarnation });
          return child;
        },
      },
    );
    try {
      const started = coordinator.start();
      child.emit("message", {
        type: "ready",
        slot: "0",
        incarnation: itemAt(spawned, 0, "the initial replica").incarnation,
        endpoint: "http://127.0.0.1:1",
      });
      await started;
      acknowledgeFakeChildClose(child, itemAt(spawned, 0, "the initial replica").incarnation);

      expect(process.listeners("SIGINT")).toEqual([...priorSignals, unrelated]);
      await coordinator.close();
      expect(process.listeners("SIGINT")).toEqual([...priorSignals, unrelated]);
    } finally {
      process.off("SIGINT", unrelated);
      await coordinator.close().catch(() => undefined);
    }
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes its child when the parent receives %s",
    async (signal) => {
      const parent = fork(
        fileURLToPath(new URL("./managed-server-application-parent.mjs", import.meta.url)),
        [],
        { silent: true },
      );
      const ready = await new Promise<number>((resolve, reject) => {
        parent.once("message", (message: unknown) => {
          if (
            typeof message === "object" &&
            message !== null &&
            (message as { pid?: unknown }).pid !== undefined
          )
            resolve((message as { pid: number }).pid);
          else reject(new Error("Managed parent did not report its child."));
        });
        parent.once("error", reject);
      });
      parent.kill(signal);
      await new Promise<void>((resolve) =>
        parent.once("exit", () => {
          resolve();
        }),
      );
      await expect
        .poll(
          () => {
            try {
              process.kill(ready, 0);
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 5_000 },
        )
        .toBe(false);
    },
    20_000,
  );

  it("starts a public managed cohort without process signals and closes it idempotently", async () => {
    const parent = fork(
      fileURLToPath(new URL("./managed-server-application-start-parent.mjs", import.meta.url)),
      [],
      { silent: true },
    );
    const result = await new Promise<{
      readonly addedAtStart: { readonly sigint: number; readonly sigterm: number };
      readonly addedAfterClose: { readonly sigint: number; readonly sigterm: number };
    }>((resolve, reject) => {
      parent.once("message", (message: unknown) => {
        if (
          typeof message === "object" &&
          message !== null &&
          (message as { readonly type?: unknown }).type === "start-closed"
        )
          resolve(
            message as {
              readonly addedAtStart: { readonly sigint: number; readonly sigterm: number };
              readonly addedAfterClose: { readonly sigint: number; readonly sigterm: number };
            },
          );
        else reject(new Error("Managed start parent did not report closure."));
      });
      parent.once("error", reject);
    });
    await childExit(parent);

    expect(result).toMatchObject({
      addedAtStart: { sigint: 0, sigterm: 0 },
      addedAfterClose: { sigint: 0, sigterm: 0 },
    });
  }, 15_000);

  it("forwards a command through the managed Coordinator to the child normal service", async () => {
    const parent = fork(
      fileURLToPath(new URL("./managed-server-application-parent.mjs", import.meta.url)),
      [],
      { silent: true },
    );
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        parent.once("message", (message: unknown) => {
          const endpoint =
            typeof message === "object" && message !== null
              ? (message as { endpoint?: unknown }).endpoint
              : undefined;
          if (typeof endpoint === "string") resolve(endpoint);
          else reject(new Error("Managed parent did not report its Coordinator endpoint."));
        });
        parent.once("error", reject);
      });
      const response = await createClient(
        CommandService,
        createGrpcTransport({ baseUrl: endpoint }),
      ).post(create(CommandService.method.post.input));
      expect(response.status).toBeDefined();
    } finally {
      parent.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        parent.once("exit", () => {
          resolve();
        });
      });
    }
  }, 20_000);
  it("executes a generated App Query through a verified forked managed child", async () => {
    const parent = fork(
      fileURLToPath(new URL("./managed-server-app-query-parent.mjs", import.meta.url)),
      [],
      { silent: true },
    );
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        parent.once("message", (message: unknown) => {
          const value =
            typeof message === "object" && message !== null
              ? (message as { endpoint?: unknown }).endpoint
              : undefined;
          if (typeof value === "string") resolve(value);
          else reject(new Error("Managed query parent did not report its endpoint."));
        });
        parent.once("error", reject);
        parent.once("exit", (code) => {
          reject(new Error(`Managed query parent exited ${String(code)} before readiness.`));
        });
      });
      const client = createClient(QueryService, createGrpcTransport({ baseUrl: endpoint }));
      const input = create(AppQuerySchema, {
        id: { value: "managed-query-1" },
        context: create(ActorContextSchema, {
          actor: { value: "managed-reader" },
          timestamp: create(TimestampSchema, { seconds: 1n }),
        }),
        message: AnyPacker.pack(
          GetProjectOverview_QuerySchema,
          create(GetProjectOverview_QuerySchema, {
            project: create(ProjectIdSchema, { value: "managed-project" }),
          }),
        ),
      });
      const response = await client.execute(input);
      const packed = response.message[0];
      if (packed === undefined) throw new Error("Expected the managed result.");
      expect(AnyPacker.unpack(packed, GetProjectOverview_ResponseSchema).project?.name).toBe(
        "verified:managed-reader",
      );
      await expect(
        client.execute(
          create(AppQuerySchema, {
            ...input,
            message: AnyPacker.pack(
              GetProjectOverview_QuerySchema,
              create(GetProjectOverview_QuerySchema),
            ),
          }),
        ),
      ).rejects.toMatchObject({ code: Code.InvalidArgument });
    } finally {
      if (parent.exitCode === null) {
        parent.kill("SIGTERM");
        await new Promise<void>((resolve) =>
          parent.once("exit", () => {
            resolve();
          }),
        );
      }
    }
  }, 20_000);
  it("treats one asynchronous child error and its later exit as one failed incarnation", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        restart: { initialDelayMs: 2, maximumDelayMs: 2 },
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
      },
    );
    void coordinator.start();
    child.emit("error", new Error("fork channel failed"));
    child.emit("exit", 1);
    expect(clock.delays).toEqual([2, 1_000]);
    clock.advance(2);
    (child.send as ReturnType<typeof vi.fn>).mockImplementation(
      (message: { readonly type?: string }) => {
        if (message.type === "close") {
          child.emit("message", { type: "draining", slot: "0", incarnation });
          child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
        } else if (message.type === "finish-close") {
          child.emit("message", { type: "closed", slot: "0", incarnation });
          child.emit("exit");
        }
        return true;
      },
    );
    await coordinator.close();
  });

  it("drains a retired failed child when the coordinator closes", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        restart: { initialDelayMs: 10_000, maximumDelayMs: 10_000 },
      },
      { clock, spawn: () => child },
    );
    void coordinator.start();
    child.emit("error", new Error("child channel failed"));
    const closing = coordinator.close();
    clock.advance(1_000);
    await closing;
  });

  it("bounds a failed asynchronous child-error termination without blocking replacement", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const killCalls: string[] = [];
    Object.assign(child, {
      kill: vi.fn((signal: string) => {
        killCalls.push(signal);
        return true;
      }),
    });
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        restart: { initialDelayMs: 10_000, maximumDelayMs: 10_000 },
      },
      { clock, spawn: () => child },
    );
    void coordinator.start();
    child.emit("error", new Error("child channel failed"));
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(killCalls).toContain("SIGTERM");
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(killCalls).toContain("SIGKILL");
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    const close = coordinator.close();
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(1_000);
    await Promise.resolve();
    await Promise.resolve();
    await expect(close).rejects.toThrow("SIGKILL");
    child.emit("exit");
    await expect(coordinator.close()).resolves.toBeUndefined();
  });

  it("shares a failed parent close, bounds it, and retries the remaining child cleanup", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    Object.assign(child, { kill: vi.fn(() => true) });
    const spawned: { slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          spawned.push({ slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation: itemAt(spawned, 0, "the initial replica").incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    await started;
    const first = coordinator.close();
    expect(coordinator.close()).toBe(first);
    clock.advance(1_000);
    await Promise.resolve();
    clock.advance(1_000);
    await Promise.resolve();
    clock.advance(1_000);
    await Promise.resolve();
    const failure = await first.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      new Error("Managed child did not acknowledge Delivery drain."),
      expect.any(AggregateError),
    ]);
    const termination = (failure as AggregateError).errors[1] as AggregateError;
    expect(termination.errors[1]).toEqual(new Error("Managed child did not exit after SIGKILL."));
    const incarnation = itemAt(spawned, 0, "the initial replica").incarnation;
    (child.send as ReturnType<typeof vi.fn>).mockImplementation(
      (message: { readonly type?: string }) => {
        if (message.type === "close") {
          child.emit("message", { type: "draining", slot: "0", incarnation });
          child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
        } else if (message.type === "finish-close") {
          child.emit("message", { type: "closed", slot: "0", incarnation });
          child.emit("exit");
        }
        return true;
      },
    );
    child.emit("exit");
    await expect(coordinator.close()).rejects.toThrow(
      "Managed child did not acknowledge Delivery drain.",
    );
  });

  it("retains a child exit before Delivery drain across closes and cleans another child", async () => {
    const children = [fakeChild(1), fakeChild(2)];
    const incarnations: string[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 2,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock: new FakeClock(),
        spawn: (_url, slot, incarnation) => {
          incarnations[slot] = incarnation;
          return itemAt(children, slot, "the managed child");
        },
      },
    );
    const started = coordinator.start();
    for (const [slot, child] of children.entries()) {
      child.emit("message", {
        type: "ready",
        slot: String(slot),
        incarnation: itemAt(incarnations, slot, "the child incarnation"),
        endpoint: `http://127.0.0.1:${String(slot + 1)}`,
      });
    }
    await started;
    const failedChild = itemAt(children, 0, "the failed child");
    const otherChild = itemAt(children, 1, "the other child");
    fakeSend(failedChild).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") failedChild.emit("exit");
      return true;
    });
    fakeSend(otherChild).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") {
        otherChild.emit("message", {
          type: "draining",
          slot: "1",
          incarnation: itemAt(incarnations, 1, "the second incarnation"),
        });
        otherChild.emit("message", {
          type: "delivery-drained",
          slot: "1",
          incarnation: itemAt(incarnations, 1, "the second incarnation"),
        });
        otherChild.emit("exit");
      }
      return true;
    });

    const firstFailure = await coordinator.close().catch((error: unknown) => error);
    expect(firstFailure).toBeInstanceOf(AggregateError);
    expect((firstFailure as AggregateError).errors).toContainEqual(
      new Error("Managed child exited before Delivery drained."),
    );
    expect(fakeSend(otherChild)).toHaveBeenCalledWith(
      expect.objectContaining({ type: "close" }),
      expect.any(Function),
    );
    await expect(coordinator.close()).rejects.toThrow(
      "Managed child exited before Delivery drained.",
    );
  });

  it("reports Coordinator startup and managed-child rollback failures together", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    Object.assign(child, { kill: vi.fn(() => true) });
    const spawned: { slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          spawned.push({ slot, incarnation });
          return child;
        },
        openCoordinator: () => Promise.reject(new Error("Coordinator listener failed")),
      },
    );
    const failure = coordinator.start().catch((error: unknown) => error);
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation: itemAt(spawned, 0, "the initial replica").incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    await Promise.resolve();
    await Promise.resolve();
    for (let attempt = 0; attempt < 3; attempt++) {
      clock.advance(1_000);
      await Promise.resolve();
      await Promise.resolve();
    }
    const error = await failure;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      new Error("Coordinator listener failed"),
      new AggregateError(
        [
          new Error("Managed child did not acknowledge Delivery drain."),
          new AggregateError(
            [
              new Error("Managed child did not acknowledge Delivery drain."),
              new Error("Managed child did not exit after SIGKILL."),
            ],
            "Managed child shutdown failed.",
          ),
        ],
        "Managed child quiescence failed during drain.",
      ),
    ]);
    child.emit("exit");
    await expect(coordinator.close()).rejects.toThrow(
      "Managed child did not acknowledge Delivery drain.",
    );
  });

  it("rejects non-canonical, oversized, and stale READY endpoints without retaining them", async () => {
    const clock = new FakeClock();
    const spawned: { child: ChildProcess; slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          const child = fakeChild(1);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    const first = itemAt(spawned, 0, "the initial replica");
    for (const endpoint of [
      "https://127.0.0.1:1",
      "http://localhost:1",
      "http://127.0.0.1:1/path",
      "http://user@127.0.0.1:1",
      "http://127.0.0.1:0",
      "not-a-url",
      `http://127.0.0.1:1/${"x".repeat(300)}`,
    ]) {
      first.child.emit("message", {
        type: "ready",
        slot: String(first.slot),
        incarnation: first.incarnation,
        endpoint,
      });
    }
    expect(managedServerCoordinatorAccess.readyMembers(coordinator)).toEqual([]);
    first.child.emit("message", {
      type: "ready",
      slot: String(first.slot),
      incarnation: "stale",
      endpoint: "http://127.0.0.1:1",
    });
    expect(managedServerCoordinatorAccess.readyMembers(coordinator)).toEqual([]);
    first.child.emit("message", {
      type: "ready",
      slot: String(first.slot),
      incarnation: first.incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    await started;
    expect(managedServerCoordinatorAccess.readyMembers(coordinator)).toHaveLength(1);
    acknowledgeFakeChildClose(first.child, first.incarnation, first.slot);
    await coordinator.close();
  });

  it("does not start synchronization work in the parent", async () => {
    const synchronize = vi.fn(() => Promise.resolve());
    const clock = new FakeClock();
    const child = fakeChild(1);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
        synchronize,
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
      },
    );
    void coordinator.start();
    expect(synchronize).not.toHaveBeenCalled();
    acknowledgeFakeChildClose(child, incarnation);
    await coordinator.close();
  });

  it("removes a draining child from Coordinator admission before its server closes", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const spawned: { slot: number; incarnation: string }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, slot, incarnation) => {
          spawned.push({ slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    const replica = itemAt(spawned, 0, "the initial replica");
    child.emit("message", {
      type: "ready",
      slot: String(replica.slot),
      incarnation: replica.incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    await started;
    acknowledgeFakeChildClose(child, replica.incarnation, replica.slot);

    const closing = coordinator.close();

    expect(managedServerCoordinatorAccess.readyMembers(coordinator)).toEqual([]);
    await closing;
  });

  it("admits a replacement when retained subscriptions were never activated", async () => {
    const clock = new FakeClock();
    const children: ChildProcess[] = [];
    const incarnations: string[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, incarnation) => {
          const child = fakeChild(children.length + 1);
          children.push(child);
          incarnations.push(incarnation);
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions: () => Promise.resolve(),
            close: () => Promise.resolve(),
          } as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    const initial = itemAt(children, 0, "the initial replica");
    initial.emit("message", {
      type: "ready",
      slot: "0",
      incarnation: itemAt(incarnations, 0, "the initial incarnation"),
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;

    initial.emit("exit");
    clock.advance(250);
    const replacement = itemAt(children, 1, "the replacement replica");
    const incarnation = itemAt(incarnations, 1, "the replacement incarnation");
    replacement.emit("message", {
      type: "synchronizing",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:2",
    });

    await coordinator.onRelaySynchronized();
    expect(fakeSend(replacement)).toHaveBeenCalledWith({ type: "activate" }, expect.any(Function));
    replacement.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    expect(coordinator.readyMembers()).toHaveLength(1);
    acknowledgeFakeChildClose(replacement, incarnation);
    await handle.close();
  });

  it("reports graceful child close failure and permits a parent retry", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
      },
    );
    const started = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") {
        child.emit("message", { type: "draining", slot: "0", incarnation });
        child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
      } else if (message.type === "finish-close") {
        child.emit("message", { type: "close-failed", slot: "0", incarnation });
      }
      return true;
    });

    await expect(handle.close()).rejects.toThrow("Managed child server close failed.");

    acknowledgeFakeChildClose(child, incarnation);
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("bounds a closed child which does not exit before parent close", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
      },
    );
    const started = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    (child.send as ReturnType<typeof vi.fn>).mockImplementation(
      (message: { readonly type?: string }) => {
        if (message.type === "close") {
          child.emit("message", { type: "draining", slot: "0", incarnation });
          child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
        } else if (message.type === "finish-close") {
          child.emit("message", { type: "closed", slot: "0", incarnation });
        }
        return true;
      },
    );

    let settled = false;
    const closing = handle.close().then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.waitFor(() => {
      expect(fakeSend(child)).toHaveBeenCalledWith({ type: "finish-close" }, expect.any(Function));
    });
    expect(clock.delays).toEqual([1_000, 1_000]);

    clock.advance(1_000);
    await closing;
    expect((child as ChildProcess & { readonly killCalls: readonly string[] }).killCalls).toEqual([
      "SIGTERM",
    ]);
  });

  it("waits for relay cancellation before releasing child close", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const releaseRelay = Promise.withResolvers<undefined>();
    const closeSubscriptions = vi.fn(() => releaseRelay.promise);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions,
            close: () => Promise.resolve(),
          } as unknown as NodeCoordinator),
      },
    );
    const starting = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await starting;
    fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") {
        child.emit("message", { type: "draining", slot: "0", incarnation });
        child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
      } else if (message.type === "finish-close") {
        child.emit("message", { type: "closed", slot: "0", incarnation });
        child.emit("exit");
      }
      return true;
    });
    const closing = handle.close();
    await vi.waitFor(() => {
      expect(closeSubscriptions).toHaveBeenCalledOnce();
    });
    clock.advance(30_001);
    expect(
      fakeSend(child).mock.calls.map(([message]) => (message as { type: string }).type),
    ).toEqual(["close"]);
    releaseRelay.resolve(undefined);
    await expect(closing).resolves.toBeUndefined();
    expect(
      fakeSend(child).mock.calls.map(([message]) => (message as { type: string }).type),
    ).toEqual(["close", "finish-close"]);
  });

  it("retries relay cleanup without repeating the child drain", async () => {
    const clock = new FakeClock();
    const child = fakeChild(1);
    const relayCleanup = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("relay Cancel failed"))
      .mockResolvedValueOnce(undefined);
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions: relayCleanup,
            close: () => Promise.resolve(),
          } as unknown as NodeCoordinator),
      },
    );
    const starting = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await starting;
    fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") {
        child.emit("message", { type: "draining", slot: "0", incarnation });
        child.emit("message", { type: "delivery-drained", slot: "0", incarnation });
      } else if (message.type === "finish-close") {
        child.emit("message", { type: "closed", slot: "0", incarnation });
        child.emit("exit");
      }
      return true;
    });

    await expect(handle.close()).rejects.toThrow("relay Cancel failed");
    expect(
      fakeSend(child).mock.calls.map(([message]) => (message as { type: string }).type),
    ).toEqual(["close", "finish-close"]);
    clock.advance(100);
    await expect(handle.close()).resolves.toBeUndefined();
    expect(relayCleanup).toHaveBeenCalledTimes(2);
    expect(
      fakeSend(child).mock.calls.map(([message]) => (message as { type: string }).type),
    ).toEqual(["close", "finish-close"]);
  });

  it("closes relays and the Coordinator after a child exits before Delivery drain", async () => {
    const child = fakeChild(1);
    const closeSubscriptions = vi.fn(() => Promise.resolve());
    const closeCoordinator = vi.fn(() => Promise.resolve());
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock: new FakeClock(),
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions,
            close: closeCoordinator,
          } as unknown as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") child.emit("exit");
      return true;
    });

    await expect(handle.close()).rejects.toThrow("Managed child exited before Delivery drained.");
    expect(closeSubscriptions).toHaveBeenCalledOnce();
    expect(closeCoordinator).toHaveBeenCalledOnce();
    expect(fakeSend(child)).toHaveBeenCalledWith({ type: "close" }, expect.any(Function));
    await expect(handle.close()).rejects.toThrow("Managed child exited before Delivery drained.");
    expect(closeSubscriptions).toHaveBeenCalledTimes(2);
    expect(closeCoordinator).toHaveBeenCalledTimes(2);
  });

  it("finishes a drained child when Coordinator drain start fails", async () => {
    const child = fakeChild(1);
    const closeSubscriptions = vi.fn(() => Promise.resolve());
    const closeCoordinator = vi.fn(() => Promise.resolve());
    let incarnation = "";
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock: new FakeClock(),
        spawn: (_url, _slot, value) => {
          incarnation = value;
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.reject(new Error("Coordinator drain failed")),
            closeSubscriptions,
            close: closeCoordinator,
          } as unknown as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    child.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    acknowledgeFakeChildClose(child, incarnation);

    const closing = handle.close();
    await vi.waitFor(() => {
      expect(fakeSend(child)).toHaveBeenCalledWith({ type: "finish-close" }, expect.any(Function));
    });
    await expect(closing).rejects.toThrow("Coordinator drain failed");
    expect(closeSubscriptions).toHaveBeenCalledOnce();
    expect(closeCoordinator).toHaveBeenCalledOnce();
  });

  it("finishes a healthy child after another child fails its Delivery drain", async () => {
    const children = [fakeChild(1), fakeChild(2)];
    const incarnations: string[] = [];
    const closeSubscriptions = vi.fn(() => Promise.resolve());
    const closeCoordinator = vi.fn(() => Promise.resolve());
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 2,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock: new FakeClock(),
        spawn: (_url, slot, incarnation) => {
          incarnations[slot] = incarnation;
          return itemAt(children, slot, "the managed child");
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions,
            close: closeCoordinator,
          } as unknown as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    for (const [slot, child] of children.entries())
      child.emit("message", {
        type: "ready",
        slot: String(slot),
        incarnation: itemAt(incarnations, slot, "the child incarnation"),
        endpoint: `http://127.0.0.1:${String(slot + 1)}`,
      });
    const handle = await started;
    const failed = itemAt(children, 0, "the failed child");
    const healthy = itemAt(children, 1, "the healthy child");
    fakeSend(failed).mockImplementation((message: { readonly type?: string }) => {
      if (message.type === "close") failed.emit("exit");
      return true;
    });
    acknowledgeFakeChildClose(healthy, itemAt(incarnations, 1, "the healthy incarnation"), 1);

    const closing = handle.close();
    await vi.waitFor(() => {
      expect(fakeSend(healthy)).toHaveBeenCalledWith(
        { type: "finish-close" },
        expect.any(Function),
      );
    });
    await expect(closing).rejects.toThrow("Managed child exited before Delivery drained.");
    expect(closeSubscriptions).toHaveBeenCalledOnce();
    expect(closeCoordinator).toHaveBeenCalledOnce();
  });

  it("attempts every child and Coordinator cleanup after relay and IPC failures", async () => {
    const children = [fakeChild(1), fakeChild(2)];
    const incarnations: string[] = [];
    const closeSubscriptions = vi.fn(() => Promise.reject(new Error("relay Cancel failed")));
    const closeCoordinator = vi.fn(() => Promise.reject(new Error("Coordinator close failed")));
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 2,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock: new FakeClock(),
        spawn: (_url, slot, incarnation) => {
          incarnations[slot] = incarnation;
          return itemAt(children, slot, "the managed child");
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions,
            close: closeCoordinator,
          } as unknown as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    for (const [slot, child] of children.entries())
      child.emit("message", {
        type: "ready",
        slot: String(slot),
        incarnation: itemAt(incarnations, slot, "the child incarnation"),
        endpoint: `http://127.0.0.1:${String(slot + 1)}`,
      });
    const handle = await started;
    for (const [slot, child] of children.entries()) {
      const incarnation = itemAt(incarnations, slot, "the child incarnation");
      fakeSend(child).mockImplementation((message: { readonly type?: string }) => {
        if (message.type === "close") {
          child.emit("message", { type: "draining", slot: String(slot), incarnation });
          child.emit("message", { type: "delivery-drained", slot: String(slot), incarnation });
        } else if (message.type === "finish-close") {
          if (slot === 0) {
            child.emit("exit");
            throw new Error("finish-close IPC failed");
          }
          child.emit("message", { type: "closed", slot: String(slot), incarnation });
          child.emit("exit");
        }
        return true;
      });
    }

    const failure = await handle.close().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual(
      expect.arrayContaining([
        new Error("relay Cancel failed"),
        new Error("finish-close IPC failed"),
        new Error("Coordinator close failed"),
      ]),
    );
    expect(fakeSend(itemAt(children, 1, "the other child"))).toHaveBeenCalledWith(
      { type: "finish-close" },
      expect.any(Function),
    );
    expect(closeSubscriptions).toHaveBeenCalledOnce();
    expect(closeCoordinator).toHaveBeenCalledOnce();
  });

  it("waits for the exact replacement subscription before activating Delivery", async () => {
    const clock = new FakeClock();
    const children: ChildProcess[] = [];
    const incarnations: string[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("unused")),
      },
      {
        clock,
        spawn: (_url, _slot, incarnation) => {
          const child = fakeChild(children.length + 1);
          children.push(child);
          incarnations.push(incarnation);
          return child;
        },
        openCoordinator: () =>
          Promise.resolve({
            beginDrain: () => Promise.resolve(),
            closeSubscriptions: () => Promise.resolve(),
            close: () => Promise.resolve(),
          } as NodeCoordinator),
      },
    );
    const started = coordinator.start();
    const initial = itemAt(children, 0, "the initial replica");
    initial.emit("message", {
      type: "ready",
      slot: "0",
      incarnation: itemAt(incarnations, 0, "the initial incarnation"),
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;

    initial.emit("exit");
    clock.advance(250);
    const replacement = itemAt(children, 1, "the replacement replica");
    const incarnation = itemAt(incarnations, 1, "the replacement incarnation");
    replacement.emit("message", {
      type: "synchronizing",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    const member = itemAt(coordinator.relayMembers(), 0, "the replacement relay member");
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "replacement-subscription" }),
    });
    coordinator.onChildSubscriptionActivated(member, subscription);
    coordinator.onChildSubscriptionActivated(member, subscription);
    coordinator.onChildSubscriptionActivated({ ...member, incarnation: "stale" }, subscription);
    coordinator.onChildSubscriptionActivated(member, create(SubscriptionSchema));

    const synchronized = coordinator.onRelaySynchronized();
    await Promise.resolve();
    const replacementSendCalls = (replacement.send as ReturnType<typeof vi.fn>).mock.calls;
    const sentActivation = () =>
      replacementSendCalls.some((call) => {
        const message: unknown = call[0];
        return (
          typeof message === "object" &&
          message !== null &&
          (message as { readonly type?: string }).type === "activate"
        );
      });
    expect(sentActivation()).toBe(false);
    replacement.emit("message", {
      type: "subscription-installed",
      slot: "1",
      incarnation,
      subscriptionId: "replacement-subscription",
    });
    replacement.emit("message", {
      type: "subscription-installed",
      slot: "0",
      incarnation: "stale",
      subscriptionId: "replacement-subscription",
    });
    replacement.emit("message", {
      type: "subscription-installed",
      slot: "0",
      incarnation,
      subscriptionId: "unknown",
    });
    replacement.emit("message", {
      type: "subscription-installed",
      slot: "0",
      incarnation,
      subscriptionId: "replacement-subscription",
    });
    await synchronized;
    expect(sentActivation()).toBe(true);

    const cancelled = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "cancelled-subscription" }),
    });
    coordinator.onChildSubscriptionActivated(member, cancelled);
    coordinator.onChildSubscriptionCancelled({ ...member, incarnation: "stale" }, cancelled);
    coordinator.onChildSubscriptionCancelled(member, create(SubscriptionSchema));
    coordinator.onChildSubscriptionCancelled(member, cancelled);
    await coordinator.onRelaySynchronized();

    replacement.emit("message", {
      type: "ready",
      slot: "0",
      incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    acknowledgeFakeChildClose(replacement, incarnation);
    await handle.close();
  });
  it("delays repeated failed replacements exponentially and caps the delay", async () => {
    const clock = new FakeClock();
    const spawned: {
      readonly child: ChildProcess;
      readonly slot: number;
      readonly incarnation: string;
    }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not used")),
        restart: { initialDelayMs: 2, maximumDelayMs: 5, healthyReadyMs: 100, concurrentStarts: 1 },
      },
      {
        clock,
        spawn: (_moduleUrl, slot, incarnation) => {
          const child = fakeChild(spawned.length + 1);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    let current = itemAt(spawned, 0, "the initial replica");
    current.child.emit("message", {
      type: "ready",
      slot: String(current.slot),
      incarnation: current.incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    for (const expectedDelay of [2, 4, 5]) {
      current.child.emit("exit");
      expect(clock.delays.at(-1)).toBe(expectedDelay);
      clock.advance(expectedDelay);
      const replacement = spawned.at(-1);
      if (replacement === undefined) throw new Error("Replacement did not start.");
      current = replacement;
      current.child.emit("message", {
        type: "ready",
        slot: String(current.slot),
        incarnation: current.incarnation,
        endpoint: "http://127.0.0.1:2",
      });
    }
    clock.advance(100);
    current.child.emit("exit");
    expect(clock.delays.at(-1)).toBe(2);
    await handle.close();
  });

  it("remains alive but unready at zero ready children and ignores malformed READY facts", async () => {
    const clock = new FakeClock();
    const spawned: {
      readonly child: ChildProcess;
      readonly slot: number;
      readonly incarnation: string;
    }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not used")),
        restart: { initialDelayMs: 2, maximumDelayMs: 2, healthyReadyMs: 10, concurrentStarts: 1 },
      },
      {
        clock,
        spawn: (_moduleUrl, slot, incarnation) => {
          const child = fakeChild(spawned.length + 1);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    const first = itemAt(spawned, 0, "the initial replica");
    first.child.emit("message", null);
    first.child.emit("message", {
      type: "ready",
      slot: "wrong",
      incarnation: "wrong",
      endpoint: 1,
    });
    expect(spawned).toHaveLength(1);
    first.child.emit("message", {
      type: "ready",
      slot: String(first.slot),
      incarnation: first.incarnation,
      endpoint: "http://127.0.0.1:1",
    });
    const handle = await started;
    first.child.emit("exit");
    expect(handle.ready).toBe(false);
    clock.advance(2);
    const replacement = itemAt(spawned, 1, "the replacement replica");
    first.child.emit("exit");
    expect(clock.delays).toHaveLength(1);
    replacement.child.emit("message", {
      type: "ready",
      slot: String(replacement.slot),
      incarnation: replacement.incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    expect(handle.ready).toBe(true);
    acknowledgeFakeChildClose(replacement.child, replacement.incarnation, replacement.slot);
    const firstClose = coordinator.close();
    const secondClose = coordinator.close();
    expect(secondClose).toBe(firstClose);
    await firstClose;
    expect(managedServerApplicationAccess.readyMembers(handle).map((member) => member.pid)).toEqual(
      [],
    );
    expect(
      managedServerApplicationAccess.readyMembers(handle).map((member) => member.endpoint),
    ).toEqual([]);
  });

  it("limits concurrent starts while admitting every initial logical slot", async () => {
    const clock = new FakeClock();
    const spawned: {
      readonly child: ChildProcess;
      readonly slot: number;
      readonly incarnation: string;
    }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 2,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not used")),
        restart: { concurrentStarts: 1 },
      },
      {
        clock,
        spawn: (_moduleUrl, slot, incarnation) => {
          const child = fakeChild(spawned.length + 1);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    expect(spawned).toHaveLength(1);
    for (const index of [0, 1]) {
      const current = itemAt(spawned, index, "the next replica");
      current.child.emit("message", {
        type: "ready",
        slot: String(current.slot),
        incarnation: current.incarnation,
        endpoint: `http://127.0.0.1:${String(index + 1)}`,
      });
      if (index === 0) expect(spawned).toHaveLength(2);
    }
    await started;
    for (const current of spawned) {
      acknowledgeFakeChildClose(current.child, current.incarnation, current.slot);
    }
    await coordinator.close();
  });

  it("replaces a child which exits before READY without abandoning initial readiness", async () => {
    const clock = new FakeClock();
    const spawned: {
      readonly child: ChildProcess;
      readonly slot: number;
      readonly incarnation: string;
    }[] = [];
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not used")),
        restart: { initialDelayMs: 2, maximumDelayMs: 2 },
      },
      {
        clock,
        spawn: (_moduleUrl, slot, incarnation) => {
          const child = fakeChild(spawned.length + 1);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    itemAt(spawned, 0, "the initial replica").child.emit("exit");
    expect(clock.delays).toEqual([2]);
    clock.advance(2);
    const replacement = itemAt(spawned, 1, "the replacement replica");
    replacement.child.emit("message", {
      type: "ready",
      slot: String(replacement.slot),
      incarnation: replacement.incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    const handle = await started;
    acknowledgeFakeChildClose(replacement.child, replacement.incarnation, replacement.slot);
    await handle.close();
  });

  it("keeps replacing after a synchronous child-start failure", async () => {
    const clock = new FakeClock();
    const spawned: {
      readonly child: ChildProcess;
      readonly slot: number;
      readonly incarnation: string;
    }[] = [];
    let starts = 0;
    const coordinator = new ManagedServerCoordinator(
      {
        processCount: 1,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not used")),
        restart: { initialDelayMs: 2, maximumDelayMs: 2 },
      },
      {
        clock,
        spawn: (_moduleUrl, slot, incarnation) => {
          starts++;
          if (starts === 1) throw new Error("fork failed");
          const child = fakeChild(starts);
          spawned.push({ child, slot, incarnation });
          return child;
        },
      },
    );
    const started = coordinator.start();
    expect(clock.delays).toEqual([2]);
    clock.advance(2);
    const replacement = itemAt(spawned, 0, "the replacement replica");
    replacement.child.emit("message", {
      type: "ready",
      slot: String(replacement.slot),
      incarnation: replacement.incarnation,
      endpoint: "http://127.0.0.1:2",
    });
    const handle = await started;
    acknowledgeFakeChildClose(replacement.child, replacement.incarnation, replacement.slot);
    await handle.close();
  });
  it("sends a child READY fact only after local assembly and synchronization", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSlot = process.env.SPINE_MANAGED_SERVER_SLOT;
    const priorIncarnation = process.env.SPINE_MANAGED_SERVER_INCARNATION;
    const priorListeners = new Set(process.listeners("message"));
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
      callback(null);
      return true;
    });
    const disconnect = vi.fn();
    Object.defineProperty(process, "send", { configurable: true, value: send });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    process.env.SPINE_MANAGED_SERVER_SLOT = "0";
    process.env.SPINE_MANAGED_SERVER_INCARNATION = "incarnation";
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("retry child close"))
      .mockResolvedValueOnce(undefined);
    try {
      const starting = ManagedServerApplication.run({
        processCount: 1,
        port: 50_051,
        moduleUrl: import.meta.url,
        createServer: () => Promise.resolve(localRunningServer(close)),
        synchronize: () => Promise.resolve(),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(
          {
            type: "synchronizing",
            slot: "0",
            incarnation: "incarnation",
            endpoint: "http://127.0.0.1:42",
          },
          expect.any(Function),
        );
      });
      managedMessageListener(priorListeners)({ type: "activate" }, undefined);
      const handle = await starting;
      expect(send).toHaveBeenCalledWith(
        { type: "ready", slot: "0", incarnation: "incarnation", endpoint: "http://127.0.0.1:42" },
        expect.any(Function),
      );
      await expect(handle.close()).rejects.toThrow("retry child close");
      await expect(handle.close()).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledTimes(2);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      for (const listener of process.listeners("message")) {
        if (!priorListeners.has(listener)) process.off("message", listener);
      }
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
      if (priorSlot === undefined) delete process.env.SPINE_MANAGED_SERVER_SLOT;
      else process.env.SPINE_MANAGED_SERVER_SLOT = priorSlot;
      if (priorIncarnation === undefined) delete process.env.SPINE_MANAGED_SERVER_INCARNATION;
      else process.env.SPINE_MANAGED_SERVER_INCARNATION = priorIncarnation;
    }
  });

  it("closes a child after its READY notification rejects", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorMessages = new Set(process.listeners("message"));
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const send = vi.fn((message: { type: string }, callback: (error: Error | null) => void) => {
      callback(message.type === "ready" ? new Error("READY rejected") : null);
      return true;
    });
    const disconnect = vi.fn();
    Object.defineProperty(process, "send", { configurable: true, value: send });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      const starting = ManagedServerApplication.run({
        processCount: 1,
        port: 50_051,
        moduleUrl: import.meta.url,
        createServer: () => Promise.resolve(localRunningServer(close)),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "synchronizing" }),
          expect.any(Function),
        );
      });
      managedMessageListener(priorMessages)({ type: "activate" }, undefined);
      await expect(starting).rejects.toThrow("READY rejected");
      expect(close).toHaveBeenCalledOnce();
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      for (const listener of process.listeners("message")) {
        if (!priorMessages.has(listener)) process.off("message", listener);
      }
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("rejects a child start when its private parent IPC rejects READY", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const disconnect = vi.fn();
    const send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
      Object.defineProperty(process, "connected", { configurable: true, value: false });
      callback(new Error("closed"));
      return false;
    });
    Object.defineProperty(process, "send", { configurable: true, value: send });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      await expect(
        ManagedServerApplication.run({
          processCount: 1,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: () => Promise.resolve(localRunningServer(close)),
        }),
      ).rejects.toThrow("closed");
      expect(close).toHaveBeenCalledOnce();
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("ignores one private control fact before accepting close", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const priorMessages = new Set(process.listeners("message"));
    const send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
      callback(null);
      return true;
    });
    const disconnect = vi.fn();
    Object.defineProperty(process, "send", { configurable: true, value: send });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      const starting = ManagedServerApplication.run({
        processCount: 1,
        port: 50_051,
        moduleUrl: import.meta.url,
        createServer: () => Promise.resolve(localRunningServer(close)),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalled();
      });
      const onMessage = managedMessageListener(priorMessages);
      onMessage({ type: "activate" }, undefined);
      await starting;
      onMessage({ type: "ignored" }, undefined);
      expect(close).not.toHaveBeenCalled();
      onMessage({ type: "close" }, undefined);
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "delivery-drained" }),
          expect.any(Function),
        );
      });
      onMessage({ type: "finish-close" }, undefined);
      await expect.poll(() => close).toHaveBeenCalledOnce();
      await expect.poll(() => disconnect).toHaveBeenCalledOnce();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      for (const listener of process.listeners("message")) {
        if (!priorMessages.has(listener)) process.off("message", listener);
      }
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("closes a drained child when its parent IPC disconnects before final close", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const priorMessages = new Set(process.listeners("message"));
    const priorDisconnects = new Set(process.listeners("disconnect"));
    const send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
      callback(null);
      return true;
    });
    const disconnect = vi.fn();
    Object.defineProperty(process, "send", { configurable: true, value: send });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      const starting = ManagedServerApplication.run({
        processCount: 1,
        port: 50_051,
        moduleUrl: import.meta.url,
        createServer: () => Promise.resolve(localRunningServer(close)),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalled();
      });
      managedMessageListener(priorMessages)({ type: "activate" }, undefined);
      await starting;
      managedMessageListener(priorMessages)({ type: "close" }, undefined);
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "delivery-drained" }),
          expect.any(Function),
        );
      });
      expect(close).not.toHaveBeenCalled();
      const onDisconnect = managedDisconnectListener(priorDisconnects);
      onDisconnect();
      process.off("disconnect", onDisconnect);
      await expect.poll(() => close).toHaveBeenCalledOnce();
      await expect.poll(() => disconnect).toHaveBeenCalledOnce();
      expect(process.listeners("disconnect")).toEqual([...priorDisconnects]);
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      for (const listener of process.listeners("message")) {
        if (!priorMessages.has(listener)) process.off("message", listener);
      }
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("closes local assembly when a marked child has no parent IPC", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    Object.defineProperty(process, "send", { configurable: true, value: undefined });
    Object.defineProperty(process, "connected", { configurable: true, value: false });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      await expect(
        ManagedServerApplication.run({
          processCount: 1,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: () => Promise.resolve(localRunningServer(close)),
        }),
      ).rejects.toThrow("no parent IPC");
      expect(close).toHaveBeenCalledOnce();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("closes a started endpoint before its Application when the child callback throws", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const order: string[] = [];
    const storage = new InMemoryStorageFactory();
    const originalClose = storage.close.bind(storage);
    vi.spyOn(storage, "close").mockImplementation(async () => {
      order.push("storage");
      await originalClose();
    });
    try {
      await expect(
        ManagedServerApplication.run({
          processCount: 1,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: async () => {
            const application = await Application.newBuilder()
              .setServerEnvironment(
                ServerEnvironment.newBuilder()
                  .under(EnvironmentType.Local, (setting) => {
                    setting.use({ storageFactory: storage });
                  })
                  .build(),
              )
              .add(BoundedContext.singleTenant("Child"))
              .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
            await Server.atPort(0)
              .setApplication(application)
              .addResource({
                close: () => {
                  order.push("endpoint");
                },
              })
              .start();
            throw new Error("callback failed after listener start");
          },
        }),
      ).rejects.toThrow(/callback failed after listener start/);
      expect(order).toEqual(["endpoint", "storage"]);
    } finally {
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("retries retained child endpoint cleanup before another callback starts", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const storage = new InMemoryStorageFactory();
    const closeStorage = vi.spyOn(storage, "close");
    const closeEndpointResource = vi
      .fn()
      .mockRejectedValueOnce(new Error("endpoint resource close failed"))
      .mockResolvedValueOnce(undefined);
    const base = {
      processCount: 1,
      port: 50_051,
      moduleUrl: import.meta.url,
    };
    try {
      await expect(
        ManagedServerApplication.run({
          ...base,
          createServer: async () => {
            const application = await Application.newBuilder()
              .setServerEnvironment(
                ServerEnvironment.newBuilder()
                  .under(EnvironmentType.Local, (setting) => {
                    setting.use({ storageFactory: storage });
                  })
                  .build(),
              )
              .add(BoundedContext.singleTenant("RetryChild"))
              .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
            await Server.atPort(0)
              .setApplication(application)
              .addResource({ close: closeEndpointResource })
              .start();
            throw new Error("callback failed");
          },
        }),
      ).rejects.toThrow(/Managed child startup cleanup failed/);
      expect(closeStorage).not.toHaveBeenCalled();
      const nextFactory = vi.fn(() => Promise.reject(new Error("next callback")));
      await expect(
        ManagedServerApplication.run({ ...base, createServer: nextFactory }),
      ).rejects.toThrow("next callback");
      expect(closeEndpointResource).toHaveBeenCalledTimes(2);
      expect(closeStorage).toHaveBeenCalledOnce();
      expect(nextFactory).toHaveBeenCalledOnce();
    } finally {
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("closes an independent Application when a sibling endpoint close fails", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const firstStorage = new InMemoryStorageFactory();
    const secondStorage = new InMemoryStorageFactory();
    const closeFirstStorage = vi.spyOn(firstStorage, "close");
    const closeSecondStorage = vi.spyOn(secondStorage, "close");
    const closeFirstEndpoint = vi
      .fn()
      .mockRejectedValueOnce(new Error("first endpoint close failed"))
      .mockResolvedValueOnce(undefined);
    const options = { processCount: 1, port: 50_051, moduleUrl: import.meta.url };
    const startEndpoint = async (
      name: string,
      storage: InMemoryStorageFactory,
      close: () => Promise<void>,
    ) => {
      const application = await Application.newBuilder()
        .setServerEnvironment(
          ServerEnvironment.newBuilder()
            .under(EnvironmentType.Local, (setting) => {
              setting.use({ storageFactory: storage });
            })
            .build(),
        )
        .add(BoundedContext.singleTenant(name))
        .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
      await Server.atPort(0).setApplication(application).addResource({ close }).start();
    };
    try {
      await expect(
        ManagedServerApplication.run({
          ...options,
          createServer: async () => {
            await startEndpoint("FirstChild", firstStorage, closeFirstEndpoint);
            await startEndpoint("SecondChild", secondStorage, () => Promise.resolve());
            throw new Error("callback failed after two starts");
          },
        }),
      ).rejects.toThrow(/Managed child startup cleanup failed/);
      expect(closeFirstStorage).not.toHaveBeenCalled();
      expect(closeSecondStorage).toHaveBeenCalledOnce();
      const nextFactory = vi.fn(() => Promise.reject(new Error("next callback")));
      await expect(
        ManagedServerApplication.run({ ...options, createServer: nextFactory }),
      ).rejects.toThrow("next callback");
      expect(closeFirstEndpoint).toHaveBeenCalledTimes(2);
      expect(closeFirstStorage).toHaveBeenCalledOnce();
      expect(closeSecondStorage).toHaveBeenCalledOnce();
      expect(nextFactory).toHaveBeenCalledOnce();
    } finally {
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("closes a Server.run wrapper when its child callback throws", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorInt = new Set(process.listeners("SIGINT"));
    const priorTerm = new Set(process.listeners("SIGTERM"));
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const storage = new InMemoryStorageFactory();
    const closeStorage = vi.spyOn(storage, "close");
    try {
      await expect(
        ManagedServerApplication.run({
          processCount: 1,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: async () => {
            const application = await Application.newBuilder()
              .setServerEnvironment(
                ServerEnvironment.newBuilder()
                  .under(EnvironmentType.Local, (setting) => {
                    setting.use({ storageFactory: storage });
                  })
                  .build(),
              )
              .add(BoundedContext.singleTenant("ManagedWrapper"))
              .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
            await Server.atPort(0).setApplication(application).run();
            throw new Error("callback failed after managed start");
          },
        }),
      ).rejects.toThrow("callback failed after managed start");
      expect(closeStorage).toHaveBeenCalledOnce();
      expect(new Set(process.listeners("SIGINT"))).toEqual(priorInt);
      expect(new Set(process.listeners("SIGTERM"))).toEqual(priorTerm);
    } finally {
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });

  it("contains a synchronous READY IPC failure after closing local assembly", async () => {
    const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
    const priorSend = Object.getOwnPropertyDescriptor(process, "send");
    const priorConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const priorDisconnect = Object.getOwnPropertyDescriptor(process, "disconnect");
    const disconnect = vi.fn();
    Object.defineProperty(process, "send", {
      configurable: true,
      value: () => {
        throw new Error("ipc write failed");
      },
    });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "disconnect", { configurable: true, value: disconnect });
    process.env.SPINE_MANAGED_SERVER_CHILD = "true";
    const close = vi.fn(() => Promise.resolve());
    try {
      await expect(
        ManagedServerApplication.run({
          processCount: 1,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: () => Promise.resolve(localRunningServer(close)),
        }),
      ).rejects.toThrow("ipc write failed");
      expect(close).toHaveBeenCalledOnce();
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      if (priorSend === undefined) delete (process as { send?: unknown }).send;
      else Object.defineProperty(process, "send", priorSend);
      if (priorConnected === undefined) delete (process as { connected?: unknown }).connected;
      else Object.defineProperty(process, "connected", priorConnected);
      if (priorDisconnect === undefined) delete (process as { disconnect?: unknown }).disconnect;
      else Object.defineProperty(process, "disconnect", priorDisconnect);
      if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
      else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
    }
  });
  it("starts one separate complete child for an explicit single-replica cohort", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      expect(managed.ready).toBe(true);
      expect(
        managedServerApplicationAccess.readyMembers(managed).map((member) => member.pid),
      ).toHaveLength(1);
      expect(
        managedServerApplicationAccess.readyMembers(managed).map((member) => member.pid)[0],
      ).not.toBe(process.pid);
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("rejects a persistent normal Server registry before a managed child reports READY", async () => {
    const child = managedRegistryChild();
    const messages: unknown[] = [];
    const stderr = childStderr(child);
    child.on("message", (message) => messages.push(message));
    const exited = childExit(child);
    try {
      await expect(exited).resolves.toMatchObject({ code: 1 });
      expect(messages).toEqual([]);
      expect(stderr.text()).toContain("in-memory Stand subscription registry");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
    }
  }, 20_000);

  it("rejects a custom non-persistent registry before a managed child reports READY", async () => {
    const child = managedRegistryChild("custom");
    const messages: unknown[] = [];
    const stderr = childStderr(child);
    child.on("message", (message) => messages.push(message));
    const exited = childExit(child);
    let completed = false;

    try {
      await expect(exited).resolves.toMatchObject({ code: 1 });
      completed = true;
      expect(messages).toEqual([]);
      expect(stderr.text()).toContain("in-memory Stand subscription registry");
    } finally {
      if (!completed) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  }, 20_000);

  it("admits an in-memory normal Server registry as a managed READY child", async () => {
    const child = managedRegistryChild("memory");
    childStderr(child);
    const ready = new Promise<void>((resolve) => {
      child.on("message", (message: { readonly type?: string }) => {
        if (message.type === "synchronizing") child.send({ type: "activate" });
        else if (message.type === "ready") resolve();
        else if (message.type === "delivery-drained") child.send({ type: "finish-close" });
      });
    });

    const exited = childExit(child);
    try {
      await ready;
      child.send({ type: "close" });
      await expect(exited).resolves.toMatchObject({ code: 0 });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
    }
  }, 20_000);

  it("does not block readiness when a child writes verbose standard output", async () => {
    const priorVerbose = process.env.SPINE_MANAGED_SERVER_VERBOSE;
    process.env.SPINE_MANAGED_SERVER_VERBOSE = "true";
    try {
      const managed = await ManagedServerApplication.run({
        processCount: 1,
        port: 0,
        moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
        createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
      });
      await managed.close();
    } finally {
      if (priorVerbose === undefined) delete process.env.SPINE_MANAGED_SERVER_VERBOSE;
      else process.env.SPINE_MANAGED_SERVER_VERBOSE = priorVerbose;
    }
  }, 20_000);

  it("starts four distinct child processes for one managed cohort", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 4,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      expect(
        new Set(managedServerApplicationAccess.readyMembers(managed).map((member) => member.pid))
          .size,
      ).toBe(4);
      expect(
        managedServerApplicationAccess.readyMembers(managed).map((member) => member.pid),
      ).not.toContain(process.pid);
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("binds the Coordinator to an operating-system-selected port when configured with zero", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      const endpoint = managedServerApplicationAccess.coordinatorEndpoint(managed);
      expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(new URL(endpoint ?? "http://127.0.0.1:0").port).not.toBe("0");
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("reports each child's actual local listener only after that child is ready", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      expect(
        managedServerApplicationAccess.readyMembers(managed).map((member) => member.endpoint),
      ).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/)]);
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("waits for child-local synchronization before admitting its private listener", async () => {
    const startedAt = Date.now();
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-gated-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
      expect(
        managedServerApplicationAccess.readyMembers(managed).map((member) => member.endpoint),
      ).toHaveLength(1);
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("replaces only the unexpected child exit and retains its surviving sibling", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 2,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
    });
    try {
      const memberPids = managedServerApplicationAccess
        .readyMembers(managed)
        .map((member) => member.pid);
      const failed = itemAt(memberPids, 0, "a failed child PID");
      const survivor = itemAt(memberPids, 1, "a surviving child PID");
      process.kill(failed, "SIGKILL");
      await expect
        .poll(
          () =>
            managedServerApplicationAccess
              .readyMembers(managed)
              .map((member) => member.pid)
              .includes(survivor),
          { timeout: 10_000 },
        )
        .toBe(true);
      await expect
        .poll(
          () =>
            managedServerApplicationAccess
              .readyMembers(managed)
              .map((member) => member.pid)
              .some((pid) => pid !== failed && pid !== survivor),
          {
            timeout: 10_000,
          },
        )
        .toBe(true);
    } finally {
      await managed.close();
    }
  }, 20_000);

  it.each([
    { initialDelayMs: 0 },
    { maximumDelayMs: 1, initialDelayMs: 2 },
    { healthyReadyMs: Number.POSITIVE_INFINITY },
    { concurrentStarts: 2 },
  ])("rejects invalid bounded restart settings %o", async (restart) => {
    await expect(
      ManagedServerApplication.run({
        processCount: 1,
        port: 50_051,
        moduleUrl: import.meta.url,
        createServer: () => Promise.reject(new Error("not reached")),
        restart,
      }),
    ).rejects.toThrow("restart");
  });

  it("starts a managed Coordinator with independent trusted-network hop choices", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
      readerAdmission: "trusted-network",
      forwarding: "trusted-network",
    });
    try {
      expect(managedServerApplicationAccess.coordinatorEndpoint(managed)).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+$/,
      );
    } finally {
      await managed.close();
    }
  }, 20_000);

  it("does not restart a child that the managed cohort closes", async () => {
    const managed = await ManagedServerApplication.run({
      processCount: 1,
      port: 0,
      moduleUrl: new URL("./managed-server-application-child.mjs", import.meta.url).href,
      createServer: () => Promise.reject(new Error("Parent must not assemble a child.")),
      restart: { initialDelayMs: 1, maximumDelayMs: 1, healthyReadyMs: 1 },
    });
    await managed.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      managedServerApplicationAccess.readyMembers(managed).map((member) => member.pid),
    ).toEqual([]);
  }, 20_000);
  it.each([undefined, 0, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid explicit process count %s without deriving a machine default",
    async (processCount) => {
      await expect(
        ManagedServerApplication.run({
          processCount: processCount as unknown as number,
          port: 50_051,
          moduleUrl: import.meta.url,
          createServer: () => Promise.resolve(localRunningServer(() => Promise.resolve(), 1)),
        }),
      ).rejects.toThrow("processCount");
    },
  );

  it.each([undefined, -1, 65_536, 1.5, Number.POSITIVE_INFINITY])(
    "rejects an unusable Coordinator port %s before local child assembly",
    async (port) => {
      const priorChild = process.env.SPINE_MANAGED_SERVER_CHILD;
      process.env.SPINE_MANAGED_SERVER_CHILD = "true";
      const createServer = vi.fn(() =>
        Promise.resolve(localRunningServer(() => Promise.resolve())),
      );
      try {
        await expect(
          ManagedServerApplication.run({
            processCount: 1,
            // @ts-expect-error Exercises runtime validation of an omitted port.
            port,
            moduleUrl: import.meta.url,
            createServer,
          }),
        ).rejects.toThrow("Managed server Coordinator port");
        expect(createServer).not.toHaveBeenCalled();
      } finally {
        if (priorChild === undefined) delete process.env.SPINE_MANAGED_SERVER_CHILD;
        else process.env.SPINE_MANAGED_SERVER_CHILD = priorChild;
      }
    },
  );
});
