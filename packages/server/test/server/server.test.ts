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

/* eslint-disable @typescript-eslint/no-empty-function, @typescript-eslint/require-await */

import * as http2 from "node:http2";
import * as http from "node:http";
import * as net from "node:net";

import { create, toBinary, type Message } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import {
  connectNodeAdapter,
  createConnectTransport,
  createGrpcTransport,
} from "@connectrpc/connect-node";
import { createGrpcWebTransport } from "@connectrpc/connect-web";
import {
  InMemorySubscriptionBindings,
  OpaqueSessionCookies,
  SubscriptionGateway,
} from "@spine-event-engine/auth";
import type { RequestCredential, SessionResolver } from "@spine-event-engine/auth";
import { AnyPacker, spineCoreRegistry, TypeRegistry, TypeUrls } from "@spine-event-engine/core";
import { ReaderForwarding } from "@spine-event-engine/core/spi/reader-forwarding";
import { ApplicationNode } from "@spine-event-engine/deployment";
import { AuthenticationService, ResolveContextRequestSchema } from "@spine-event-engine/proto/auth";
import {
  ActorContextSchema,
  CommandContextSchema,
  CommandSchema,
  ResponseSchema,
  StatusSchema,
  TenantIdSchema,
  UserIdSchema,
} from "@spine-event-engine/proto";
import {
  CommandService,
  AppQuerySchema,
  QueryIdSchema,
  QuerySchema,
  QueryService,
  SubscriptionService,
  SubscriptionIdSchema,
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { TargetFiltersSchema, TargetSchema } from "@spine-event-engine/proto/client";
import {
  InMemoryStorageFactory,
  type RecordSpec,
  type RecordStorage,
  type StorageContext,
} from "@spine-event-engine/storage";
import { InMemoryTransportFactory } from "@spine-event-engine/transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Application,
  BoundedContext,
  Projection,
  Repository,
  EnvironmentType,
  Server,
  ServerEnvironment,
  type RunningServer,
  type ServerEnvironmentCloseable,
  type ServerEnvironmentSettings,
} from "../../src/index.js";
import { ReadSideFilter, type ReadSideContext } from "../../src/stand/read-side-filter.js";
import {
  ProjectOverviewStateSchema,
  type ProjectOverviewState,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  BrowserServer as BrowserHost,
  DurableSubscriptionBindings,
  type BrowserServerOptions,
  type StandaloneBrowserServerOptions,
} from "../../src/browser/index.js";
import { browserServerTestAccess as BrowserServer } from "../../src/browser/browser-server.js";
import { runningServerAccess, serverBuilderAccess } from "../../src/server/server.js";
import { boundedContextAccess } from "../../src/context/bounded-context.js";
import { attachDurableSubscriptionCleanup } from "../../src/browser/durable-subscription-bindings.js";
import { EnvironmentTests } from "../../src/server/environment.js";
import { GetProjectOverview_QuerySchema } from "../../test-fixtures/generated/repository-routing/project_queries_pb.js";
import { ProjectIdSchema } from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import type { ILogLayer } from "loglayer";

const emptyBrowserAdmission = Object.freeze({
  csrfHeaderNames: Object.freeze([]),
  credentialCookieNames: Object.freeze([]),
  stateCookieNames: Object.freeze([]),
});

const observeHttp2Server = vi.hoisted(() =>
  vi.fn<(server: import("node:http2").Http2Server) => void>(),
);

vi.mock("node:http2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http2")>();
  return {
    ...actual,
    createServer(...args: Parameters<typeof actual.createServer>) {
      const server = actual.createServer(...args);
      observeHttp2Server(server);
      return server;
    },
  };
});

type AuthenticatedBrowserServerOptions = Extract<
  BrowserServerOptions,
  { readonly sessions: SessionResolver }
>;
type PublicBrowserServerOptions = Extract<BrowserServerOptions, { readonly publicAccess: true }>;

function verifyBrowserAdmissionTypes(options: BrowserServerOptions): void {
  const {
    sessions: _sessions,
    publicAccess: _publicAccess,
    bindings: _bindings,
    ...common
  } = options;
  void [_sessions, _publicAccess, _bindings];
  // @ts-expect-error Browser admission requires either sessions or public access.
  const neither: BrowserServerOptions = common;
  // @ts-expect-error Browser admission does not permit both sessions and public access.
  const both: BrowserServerOptions = {
    ...common,
    sessions: { resolve: () => Promise.resolve(undefined) },
    publicAccess: true,
  };
  // @ts-expect-error Public browser admission owns its process-local bindings.
  const publicWithBindings: BrowserServerOptions = {
    ...common,
    publicAccess: true,
    bindings: inMemoryBindings(),
  };
  void [neither, both, publicWithBindings];
}
void verifyBrowserAdmissionTypes;
function openStandalone(options: StandaloneBrowserServerOptions) {
  return BrowserHost.open(undefined, options);
}

async function openCombined(native: Server, options: BrowserServerOptions): Promise<RunningServer> {
  const application = await Application.newBuilder()
    .setServerEnvironment(ServerEnvironment.newBuilder().build())
    .add(BoundedContext.singleTenant("BrowserNative"))
    .build({ createStorageStructures: false, startSubscriptionMonitoring: false });
  try {
    const running = await native.setApplication(application).start();
    const browser = await BrowserHost.open(running, options);
    return {
      host: browser.host,
      port: browser.port,
      baseUrl: browser.baseUrl,
      close: async () => {
        await browser.close();
        await application.close();
      },
    };
  } catch (error) {
    await application.close();
    throw error;
  }
}

async function rawBrowserResponse(
  url: string,
  fields: string[],
): Promise<{ status: number; cookies: string[] }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const socket = net.connect(Number(parsed.port), parsed.hostname, () => {
      const pairs: string[] = [];
      for (let index = 0; index < fields.length; index += 2) {
        const name = fields[index];
        const value = fields[index + 1];
        if (name === undefined || value === undefined)
          throw new Error("Incomplete raw header pair.");
        pairs.push(`${name}: ${value}`);
      }
      const request = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Connection: close",
        ...pairs,
        "",
        "",
      ].join("\r\n");
      socket.write(request);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const lines = Buffer.concat(chunks).toString("utf8").split("\r\n");
      const status = Number(lines[0]?.split(" ")[1]);
      const cookies = lines
        .filter((line) => /^set-cookie:/i.test(line))
        .map((line) => line.slice(11).trim());
      resolve({ status, cookies });
    });
  });
}

async function createTestApplication(
  settings: ServerEnvironmentSettings = {},
  type = EnvironmentType.Local,
): Promise<Application> {
  EnvironmentTests.use(type);
  const environment = ServerEnvironment.newBuilder()
    .under(type, (setting) => {
      setting.use(settings);
    })
    .build();
  return Application.newBuilder()
    .setServerEnvironment(environment)
    .add(BoundedContext.singleTenant("ServerTest"))
    .build();
}

async function startTestServer(builder: Server, application?: Application): Promise<RunningServer> {
  const app = application ?? (await createTestApplication());
  let endpoint: RunningServer;
  try {
    endpoint = await builder.setApplication(app).start();
  } catch (error) {
    try {
      await app.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Test Server startup cleanup failed.");
    }
    throw error;
  }
  return {
    host: endpoint.host,
    port: endpoint.port,
    baseUrl: endpoint.baseUrl,
    close: async () => {
      await endpoint.close();
      await app.close();
    },
  };
}

async function runTestServer(builder: Server, application?: Application): Promise<RunningServer> {
  const app = application ?? (await createTestApplication());
  return builder.setApplication(app).run();
}

describe("Server", () => {
  afterEach(() => {
    EnvironmentTests.reset();
  });
  it("recognizes only exact IPv4 and IPv6 loopback hosts for browser composition", () => {
    for (const host of ["127.0.0.1", "127.12.34.255", "::1", "::ffff:127.0.0.1"]) {
      expect(serverBuilderAccess.isLoopback(Server.atPort(0, { host }))).toBe(true);
    }
    for (const host of ["0.0.0.0", "192.168.1.1", "127.0.0.256", "127.0.0.1.example"]) {
      expect(serverBuilderAccess.isLoopback(Server.atPort(0, { host }))).toBe(false);
    }
  });

  it("rejects a public native builder before it starts browser composition", async () => {
    const native = Server.atPort(0, { host: "0.0.0.0" });

    await expect(BrowserHost.run(native, browserGateway())).rejects.toThrow(
      "loopback native listener",
    );

    const running = await startTestServer(native);
    await running.close();
  });

  it("starts and closes a loopback combined browser host without standalone forwarding", async () => {
    const native = Server.atPort(0, { host: "127.0.0.1" });
    const application = await createTestApplication();
    const running = await BrowserHost.run(native.setApplication(application), browserGateway());

    expect(running.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/u);
    await running.close();
  });

  it("preflights invalid combined options before native start", async () => {
    const native = Server.atPort(0, { host: "127.0.0.1" });
    const start = vi.spyOn(native, "start");

    await expect(BrowserHost.run(native, { ...browserGateway(), origins: [] })).rejects.toThrow(
      "origins must be unique and non-empty",
    );
    expect(start).not.toHaveBeenCalled();
  });

  it("rejects localhost before combined native start", async () => {
    const native = Server.atPort(0, { host: "localhost" });
    const start = vi.spyOn(native, "start");

    await expect(BrowserHost.run(native, browserGateway())).rejects.toThrow(
      "loopback native listener",
    );
    expect(start).not.toHaveBeenCalled();
  });

  it("closes an accepted native listener when public option preflight fails", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const native: RunningServer = {
      host: "127.0.0.1",
      port: 65534,
      baseUrl: "http://127.0.0.1:65534",
      close,
    };

    await expect(BrowserHost.open(native, { ...browserGateway(), origins: [] })).rejects.toThrow(
      "origins must be unique and non-empty",
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it("aggregates accepted-native preflight and close failures in order", async () => {
    const closeError = new Error("native close failed");
    const close = vi.fn().mockRejectedValue(closeError);
    const native: RunningServer = {
      host: "127.0.0.1",
      port: 65534,
      baseUrl: "http://127.0.0.1:65534",
      close,
    };

    const error = await BrowserHost.open(native, { ...browserGateway(), origins: [] }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: "Server browser origins must be unique and non-empty.",
    });
    expect((error as AggregateError).errors[1]).toBe(closeError);
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects a non-loopback running native listener without presenting it as protected", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const native: RunningServer = {
      host: "0.0.0.0",
      port: 65534,
      baseUrl: "http://0.0.0.0:65534",
      close,
    };

    await expect(BrowserHost.open(native, browserGateway())).rejects.toThrow(
      "loopback native listener",
    );
    expect(close).not.toHaveBeenCalled();
  });

  it("rejects a standalone public gateway without backend or discovery", async () => {
    await expect(BrowserServer.run(browserGateway() as BrowserServerOptions)).rejects.toThrow(
      "requires a backend or discovery",
    );
  });

  it("exposes subscription registry facts only for framework-owned running servers", async () => {
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(BoundedContext.singleTenant("RegistryFacts"))
      .build();
    const running = await Server.atPort(0).setApplication(application).start();

    try {
      expect(runningServerAccess.subscriptionRegistries(running)).toEqual([{ persistent: true }]);
      const unrelated: RunningServer = {
        host: "127.0.0.1",
        port: 0,
        baseUrl: "http://127.0.0.1:0",
        close: () => Promise.resolve(),
      };
      expect(runningServerAccess.subscriptionRegistries(unrelated)).toBeUndefined();
      await expect(runningServerAccess.drainDelivery(unrelated)).resolves.toBeUndefined();
      await expect(runningServerAccess.drainDelivery(running)).resolves.toBeUndefined();
    } finally {
      await running.close();
      await application.close();
    }
  });

  it("propagates the environment logger child to built context event buses", async () => {
    const errors: { readonly message: string; readonly facts: Record<string, unknown> }[] = [];
    const child = {
      withMetadata: (facts: Record<string, unknown>) => ({
        error: (message: string) => errors.push({ message, facts }),
      }),
    };
    const logger = { child: vi.fn(() => child) };
    const application = await Application.newBuilder()
      .setServerEnvironment(
        ServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({
              logger: logger as unknown as ILogLayer,
            });
          })
          .build(),
      )
      .add(BoundedContext.singleTenant("Tasks"))
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected logger test Bounded Context.");
    const server = await Server.atPort(0).setApplication(application).start();
    expect(logger.child).toHaveBeenCalledTimes(1);
    expect(
      (
        boundedContextAccess as unknown as { loggerFor(context: BoundedContext): ILogLayer }
      ).loggerFor(context),
    ).toBe(child);
    expect(errors).toEqual([]);

    expect("recordDispatchFailure" in boundedContextAccess).toBe(false);
    expect(errors).toEqual([]);
    await server.close();
    await application.close();
  });

  it("maps discovered TLS authority to the Node HTTP/2 server name", () => {
    expect(
      BrowserServer.dynamicTransportOptions(
        new ApplicationNode({
          id: "node/a",
          endpoint: "https://10.0.0.1",
          tlsServerName: "api.example.test",
        }),
      ),
    ).toEqual({ baseUrl: "https://10.0.0.1", nodeOptions: { servername: "api.example.test" } });
  });

  it("runs durable subscription recovery with the configured gateway clock", async () => {
    const bindings = inMemoryBindings() as InMemorySubscriptionBindings & {
      recoverActive: NonNullable<
        import("@spine-event-engine/auth").SubscriptionBindings["recoverActive"]
      >;
    };
    let recoveredAt: number | undefined;
    bindings.recoverActive = async ({ nowMs }) => {
      recoveredAt = nowMs;
    };
    const server = await openStandalone({
      port: 0,
      ...browserGateway(),
      backend: { baseUrl: "http://127.0.0.1:65534" },
      bindings,
    });

    expect(recoveredAt).toBe(0);
    await server.close();
  });

  it("closes subscription resources when durable recovery fails during startup", async () => {
    const bindings = inMemoryBindings() as InMemorySubscriptionBindings & {
      recoverActive: NonNullable<
        import("@spine-event-engine/auth").SubscriptionBindings["recoverActive"]
      >;
    };
    let closed = false;
    const close = bindings.close.bind(bindings);
    bindings.close = async () => {
      closed = true;
      await close();
    };
    bindings.recoverActive = async () => {
      throw new Error("recovery failed");
    };

    await expect(
      openStandalone({
        port: 0,
        ...browserGateway(),
        backend: { baseUrl: "http://127.0.0.1:65534" },
        bindings,
      }),
    ).rejects.toThrow("recovery failed");
    expect(closed).toBe(true);
  });
  beforeEach(() => {
    observeHttp2Server.mockReset();
  });

  it("accepts every non-empty unique canonical standalone backend origin in configured order", () => {
    expect(
      BrowserServer.backendUrls(["https://first.example.test", "https://second.example.test"]),
    ).toEqual(["https://first.example.test", "https://second.example.test"]);
    expect(
      BrowserServer.backendUrls(
        Array.from({ length: 40 }, (_, index) => `https://node-${index.toString()}.example.test`),
      ),
    ).toHaveLength(40);
  });

  it.each([
    [[], "at least one origin"],
    [["https://same.example.test", "https://same.example.test"], "unique"],
    [["https://backend.example.test/private"], "canonical HTTP(S) origin"],
  ])("rejects invalid standalone backend topology %j", (baseUrls, error) => {
    expect(() => BrowserServer.backendUrls(baseUrls)).toThrow(error);
  });

  it.each([
    [{ baseUrl: "https://backend.example.test", baseUrls: ["https://other.example.test"] }],
    [{}],
  ])("rejects standalone backend configuration with both or neither URL form", (backend) => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend,
          bindings: inMemoryBindings(),
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow("exactly one of baseUrl or baseUrls");
  });

  it.each([
    { baseUrls: [123] },
    { baseUrls: [] },
    { baseUrls: ["https://same.example.test", "https://same.example.test"] },
    { baseUrls: ["https://backend.example.test/path"] },
    { baseUrls: "https://backend.example.test" },
  ])("rejects malformed standalone backend URL lists", (backend) => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend,
          bindings: inMemoryBindings(),
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow();
  });

  it("rejects non-string backend URLs before opening a standalone server", async () => {
    await expect(
      openStandalone({
        ...browserGateway(),
        backend: { baseUrls: [123] },
      } as unknown as StandaloneBrowserServerOptions),
    ).rejects.toThrow("Server browser backend URLs must be strings.");
  });

  it("accepts ordered backend URL lists with direct durable bindings", async () => {
    const bindings = new DurableSubscriptionBindings({
      storageFactory: new InMemoryStorageFactory(),
      namespace: "fan-in",
      nextId: () => "binding",
      cleanup: () => Promise.resolve(),
    });
    BrowserServer.requireDurableBindings(
      {
        ...browserGateway(),
        backend: {
          baseUrls: ["https://first.example.test", "https://second.example.test"],
        },
        bindings,
      },
      false,
    );
    const running = await BrowserServer.open(
      ["https://first.example.test", "https://second.example.test"],
      {
        ...browserGateway(),
        bindings,
        host: "127.0.0.1",
        port: 0,
        readMaxBytes: 1_048_576,
        writeMaxBytes: 1_048_576,
        production: false,
      },
    );
    await running.close();
  });

  it("uses discovery membership instead of fixed backend membership when both are supplied", async () => {
    let watches = 0;
    let stops = 0;
    const created: string[] = [];
    const discovery = {
      watch(onSnapshot: (nodes: readonly ApplicationNode[]) => void) {
        watches++;
        onSnapshot([
          new ApplicationNode({
            id: "node/a",
            endpoint: "https://10.0.0.1",
            tlsServerName: "api.example.test",
          }),
        ]);
        return async () => {
          stops++;
        };
      },
    };
    const running = await BrowserServer.open("http://127.0.0.1:65534", {
      ...browserGateway(),
      bindings: inMemoryBindings(),
      discovery,
      dynamicManagerFactory: (node) =>
        ({
          abort: () => {
            created.push(node.id);
          },
        }) as never,
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
    });
    expect(watches).toBe(1);
    await Promise.resolve();
    await Promise.all([running.close(), running.close()]);
    expect(stops).toBe(1);
    expect(created).toEqual(["node/a"]);
  });

  it("rolls back discovery and dynamic resources once when durable cleanup is pre-attached", async () => {
    let stops = 0;
    const aborted: string[] = [];
    const native = {
      host: "127.0.0.1",
      port: 65534,
      baseUrl: "http://127.0.0.1:65534",
      close: vi.fn().mockResolvedValue(undefined),
    };
    const bindings = new DurableSubscriptionBindings({
      storageFactory: new InMemoryStorageFactory(),
      namespace: "pre-attached",
      nextId: () => "subscription",
      cleanup: () => Promise.resolve(),
    });
    attachDurableSubscriptionCleanup(bindings, () => Promise.resolve());

    await expect(
      BrowserServer.open(native as never, {
        ...browserGateway(),
        bindings,
        discovery: {
          watch: (publish) => {
            publish([
              new ApplicationNode({ id: "node/pre-attached", endpoint: "https://10.0.0.1" }),
            ]);
            return async () => {
              stops++;
            };
          },
        },
        dynamicManagerFactory: (node) =>
          ({
            abort: () => {
              aborted.push(node.id);
            },
          }) as never,
        host: "127.0.0.1",
        port: 0,
        readMaxBytes: 1_048_576,
        writeMaxBytes: 1_048_576,
        production: false,
      }),
    ).rejects.toThrow("already attached");
    expect(stops).toBe(1);
    expect(aborted).toEqual(["node/pre-attached"]);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("aborts owned dynamic session managers on removal and browser close", async () => {
    let publish: ((nodes: readonly ApplicationNode[]) => void) | undefined;
    const aborted: string[] = [];
    const running = await BrowserServer.open("http://127.0.0.1:65534", {
      ...browserGateway(),
      bindings: inMemoryBindings(),
      discovery: {
        watch: (onSnapshot) => {
          publish = onSnapshot;
          return async () => {};
        },
      },
      dynamicManagerFactory: (node) =>
        ({
          abort: () => {
            aborted.push(node.id);
          },
        }) as never,
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
    });
    publish?.([
      new ApplicationNode({ id: "a", endpoint: "https://10.0.0.1", tlsServerName: "a.test" }),
    ]);
    await Promise.resolve();
    publish?.([]);
    await Promise.resolve();
    publish?.([
      new ApplicationNode({ id: "b", endpoint: "https://10.0.0.2", tlsServerName: "b.test" }),
    ]);
    await Promise.resolve();
    await running.close();
    expect(aborted.sort()).toEqual(["a", "b"]);
  });

  it("retries only a failed discovery-stop phase after later cleanup runs", async () => {
    let stops = 0;
    let nativeCloses = 0;
    const native: RunningServer = {
      host: "127.0.0.1",
      port: 1,
      baseUrl: "http://127.0.0.1:65534",
      close: async () => {
        nativeCloses++;
      },
    };
    const running = await BrowserServer.open(native, {
      ...browserGateway(),
      bindings: inMemoryBindings(),
      discovery: {
        watch: () => async () => {
          stops++;
          if (stops === 1) throw new Error("stop failed");
        },
      },
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
    });
    await expect(running.close()).rejects.toThrow("stop failed");
    expect(nativeCloses).toBe(1);
    await expect(running.close()).resolves.toBeUndefined();
    expect(stops).toBe(2);
    expect(nativeCloses).toBe(1);
  });

  it("keeps discovery and native failures retryable while preserving discovery as primary", async () => {
    let stops = 0;
    let nativeCloses = 0;
    const native: RunningServer = {
      host: "127.0.0.1",
      port: 1,
      baseUrl: "http://127.0.0.1:65534",
      close: async () => {
        nativeCloses++;
        if (nativeCloses === 1) throw new Error("native failed");
      },
    };
    const running = await BrowserServer.open(native, {
      ...browserGateway(),
      bindings: inMemoryBindings(),
      discovery: {
        watch: () => async () => {
          stops++;
          if (stops === 1) throw new Error("discovery failed");
        },
      },
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
    });
    let error: unknown;
    try {
      await running.close();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("discovery failed");
    expect((error as Error & { cleanupErrors?: unknown[] }).cleanupErrors?.[0]).toMatchObject({
      message: "native failed",
    });
    await expect(running.close()).resolves.toBeUndefined();
    expect(stops).toBe(2);
    expect(nativeCloses).toBe(2);
  });

  it("starts one array-configured backend and handles empty browser request facts", async () => {
    const requests = BrowserServer.requests(browserGateway());
    const requestHeader = new Headers();

    expect(requests.credential({ requestHeader })).toBeUndefined();
    expect(requests.transport({ requestHeader })).toBeDefined();

    const unopened = http.createServer();
    await expect(BrowserServer.closeListener(unopened)).resolves.toBeUndefined();

    const running = await BrowserServer.open(["http://127.0.0.1:65534"], {
      ...browserGateway(),
      bindings: inMemoryBindings(),
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
    });
    await running.close();
  });

  it("rejects production browser bindings before context assembly or listener startup", async () => {
    const application = await createTestApplication(
      {
        storageFactory: new InMemoryStorageFactory(),
        integrationChannelFactory: new InMemoryTransportFactory(),
        typeRegistry: spineCoreRegistry,
      },
      EnvironmentType.Production,
    );
    let resourceClosed = false;

    try {
      await expect(
        BrowserHost.run(
          new Server().setApplication(application).addResource({
            close: () => {
              resourceClosed = true;
            },
          }),
          { port: 0, ...browserGateway() },
        ),
      ).rejects.toThrow("requires durable subscription bindings");
      expect(resourceClosed).toBe(false);
    } finally {
      await application.close();
    }
  });

  it("rejects an invalid standalone backend before context assembly or listener startup", async () => {
    let resourceClosed = false;
    const browser = {
      ...browserGateway(),
      backend: { baseUrl: "https://backend.example.test/private" },
    } as BrowserServerOptions;

    const starting = openStandalone(browser as StandaloneBrowserServerOptions);
    void new Server().addResource({
      close: () => {
        resourceClosed = true;
      },
    });

    try {
      await expect(starting).rejects.toThrow("canonical HTTP(S) origin");
    } finally {
      await starting.then(
        (running) => running.close(),
        () => undefined,
      );
    }

    expect(resourceClosed).toBe(false);
  });

  it("requires a registry before admitting a production standalone gateway", () => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend: { baseUrl: "https://backend.example.test" },
          bindings: { durable: true, namespace: "gateway" },
        } as unknown as BrowserServerOptions,
        true,
      );
    }).toThrow("type registry");
  });

  it("keeps standalone browser hosting separate from local resource ownership", async () => {
    let closed = false;
    const native = new Server({ resources: [{ close: () => (closed = true) }] });
    const gateway = await openStandalone({
      ...browserGateway(),
      backend: { baseUrl: "http://127.0.0.1:65534" },
      bindings: inMemoryBindings(),
    });
    await gateway.close();
    expect(closed).toBe(false);
    await startTestServer(native).then((running) => running.close());
    expect(closed).toBe(true);
  });

  it("ends pending direct native authentication before standalone listener shutdown", async () => {
    const entered = Promise.withResolvers<undefined>();
    let stopped = false;
    const native = new Server({
      services: {
        readerAdmission: {
          direct: {
            authenticate: async ({ signal }) => {
              entered.resolve(undefined);
              await new Promise<void>((resolve) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    stopped = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              return undefined;
            },
          },
        },
      },
    });
    const running = await startTestServer(native);
    const client = createClient(QueryService, createGrpcTransport({ baseUrl: running.baseUrl }));
    const pending = client.read(create(QuerySchema)).then(
      () => undefined,
      (error: unknown) => error,
    );
    await entered.promise;
    await running.close();
    expect(stopped).toBe(true);
    expect(await pending).toBeInstanceOf(Error);
  });

  it("requires a named durable binding registry before admitting a production standalone gateway", () => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend: { baseUrl: "https://backend.example.test" },
          registry: new TypeRegistry(),
          bindings: { durable: true, namespace: " " },
        } as unknown as BrowserServerOptions,
        true,
      );
    }).toThrow("durable subscription bindings");
  });

  it("rejects missing standalone authentication collaborators before listener startup", () => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend: { baseUrl: "https://backend.example.test" },
          sessions: undefined,
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow("sessions");
  });

  it.each([
    [{ sessions: { resolve: "invalid" } }, "sessions"],
    [{ authorize: "invalid" }, "authorization"],
    [{ contexts: {} }, "context resolution"],
    [{ contexts: { resolve: () => undefined } }, "context resolution"],
    [{ contexts: { resolveContext: () => undefined } }, "context resolution"],
    [{ clock: { now: "invalid" } }, "clock"],
    [{ bindings: undefined }, "subscription bindings"],
  ])("rejects malformed standalone collaborator %j", (malformed, expected) => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend: { baseUrl: "https://backend.example.test" },
          ...malformed,
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow(expected);
  });

  it.each([
    ["authorization", { authorize: undefined }, "authorization"],
    ["context resolution", { contexts: undefined }, "context resolution"],
    ["clock", { clock: undefined }, "clock"],
  ] as const)(
    "rejects a standalone browser gateway missing %s before listener startup",
    (_name, missing, expected) => {
      expect(() => {
        BrowserServer.requireDurableBindings(
          {
            ...browserGateway(),
            backend: { baseUrl: "https://backend.example.test" },
            ...missing,
          } as unknown as BrowserServerOptions,
          false,
        );
      }).toThrow(expected);
    },
  );

  it.each([0, 0.5])(
    "rejects an invalid browser auth admission limit before listener startup: %s",
    async (maxActiveAuthRequests) => {
      const starting = BrowserServer.open("http://127.0.0.1:65534", {
        ...browserGateway(),
        host: "127.0.0.1",
        port: 0,
        readMaxBytes: 1_048_576,
        writeMaxBytes: 1_048_576,
        production: false,
        bindings: inMemoryBindings(),
        maxActiveAuthRequests,
      });

      await expect(starting).rejects.toThrow("maxActiveAuthRequests");
    },
  );

  it("requires explicit standalone subscription bindings outside production", () => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...browserGateway(),
          backend: { baseUrl: "https://backend.example.test" },
          bindings: undefined,
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow("explicit subscription bindings");
  });

  it("opens the browser pipeline against a standalone backend origin", async () => {
    const server = await BrowserServer.open("http://127.0.0.1:65534", {
      ...browserGateway(),
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: false,
      bindings: inMemoryBindings(),
    });

    await server.close();
  });

  it("owns process-local bindings for a production public standalone gateway", async () => {
    const options = {
      ...publicBrowserGateway(),
      backend: { baseUrl: "http://127.0.0.1:65534" },
      registry: spineCoreRegistry,
      host: "127.0.0.1",
      port: 0,
      readMaxBytes: 1_048_576,
      writeMaxBytes: 1_048_576,
      production: true,
    } satisfies Parameters<typeof BrowserServer.open>[1];
    BrowserServer.requireDurableBindings(options, true);
    const server = await BrowserServer.open("http://127.0.0.1:65534", options);

    await server.close();
  });

  it("rejects caller-supplied bindings for public access", () => {
    expect(() => {
      BrowserServer.requireDurableBindings(
        {
          ...publicBrowserGateway(),
          backend: { baseUrl: "http://127.0.0.1:65534" },
          bindings: inMemoryBindings(),
        } as unknown as BrowserServerOptions,
        false,
      );
    }).toThrow("Public browser access owns process-local subscription bindings");
  });

  it("does not attach a standalone browser gateway to a native server environment", async () => {
    const environment = ServerEnvironment.newBuilder().build();
    const server = await openStandalone({
      port: 0,
      ...browserGateway(),
      backend: { baseUrl: "http://127.0.0.1:65534" },
      bindings: inMemoryBindings(),
    });

    try {
      await expect(environment.close()).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("uses discovery-only browser hosting without a local environment attachment", async () => {
    let watches = 0;
    let stops = 0;
    const environment = ServerEnvironment.newBuilder().build();
    const server = await openStandalone({
      port: 0,
      ...browserGateway(),
      discovery: {
        watch: () => {
          watches += 1;
          return async () => {
            stops += 1;
          };
        },
      },
      bindings: inMemoryBindings(),
    });

    try {
      expect(watches).toBe(1);
      await expect(environment.close()).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
    expect(stops).toBe(1);
  });

  it("rejects local ownership for discovery-only browser hosting", async () => {
    const closed = false;
    await expect(
      openStandalone({
        ...browserGateway(),
        discovery: { watch: async () => async () => undefined },
        bindings: inMemoryBindings(),
      }),
    ).resolves.toMatchObject({});
    expect(closed).toBe(false);
  });

  it("forwards an authenticated browser command through the supplied standalone backend", async () => {
    const paths: string[] = [];
    const backend = http2.createServer();
    backend.on("stream", (stream, headers) => {
      paths.push(String(headers[":path"]));
      stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" });
      stream.end();
    });
    await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
    const address = backend.address();
    if (address === null || typeof address === "string") throw new Error("backend address missing");
    const actor = create(UserIdSchema, { value: "ada" });
    const context = create(ActorContextSchema, { actor, timestamp: create(TimestampSchema) });
    const server = await openStandalone({
      port: 0,
      ...browserGateway(),
      forwardingProof: { issue: async () => "path-probe-peer-proof" },
      backend: { baseUrl: `http://127.0.0.1:${address.port.toString()}` },
      bindings: inMemoryBindings(),
      sessions: {
        resolve: () =>
          Promise.resolve({ principal: { id: "ada" }, expiresAt: create(TimestampSchema) }),
      },
      authorize: () => Promise.resolve(true),
      contexts: {
        resolve: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
        resolveContext: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
      },
    });
    const client = createClient(
      CommandService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );

    try {
      await expect(
        client.post(
          create(CommandSchema, {
            context: create(CommandContextSchema, { actorContext: context }),
          }),
          { headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" } },
        ),
      ).rejects.toMatchObject({ code: 2 });
      expect(paths).toEqual(["/spine.client.CommandService/Post"]);
    } finally {
      await server.close();
      await new Promise<void>((resolve, reject) =>
        backend.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  });

  it("passes a Gateway reader to a real Server read filter without a proof", async () => {
    await import("../../test-fixtures/generated/proto-module.js");
    const seen: ReadSideContext[] = [];
    class NetworkProjection extends Projection<string, typeof ProjectOverviewStateSchema> {}
    class NetworkFilter extends ReadSideFilter<typeof ProjectOverviewStateSchema> {
      constructor() {
        super(ProjectOverviewStateSchema);
      }
      filter(state: ProjectOverviewState, facts: ReadSideContext): ProjectOverviewState {
        seen.push(facts);
        return state;
      }
    }
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("GatewayNetworkReader")
          .add(
            new Repository({ entityType: NetworkProjection, schema: ProjectOverviewStateSchema }),
          )
          .addReadSideFilter(new NetworkFilter()),
      )
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected network reader Bounded Context.");
    await context
      .stand()
      .update(
        ProjectOverviewStateSchema,
        create(ProjectOverviewStateSchema, { id: "project-1", name: "Visible" }),
      );
    const app = await startTestServer(
      new Server({
        services: {
          readerAdmission: "trusted-network",
        },
      }),
      application,
    );
    const gateway = await openStandalone({
      ...browserGateway(),
      backend: { baseUrl: app.baseUrl },
      bindings: inMemoryBindings(),
      forwarding: "trusted-network",
      sessions: {
        resolve: () =>
          Promise.resolve({
            principal: { id: "reader/alice" },
            expiresAt: create(TimestampSchema, { seconds: 100n }),
          }),
      },
      authorize: () => Promise.resolve(true),
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor/bob" }),
            timestamp: create(TimestampSchema, { seconds: 1n }),
            authorityFacts: { team: "ops" },
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor/bob" }),
            timestamp: create(TimestampSchema, { seconds: 1n }),
          }),
      },
    });
    const query = create(QuerySchema, {
      id: create(QueryIdSchema, { value: "read-1" }),
      target: create(TargetSchema, {
        type: TypeUrls.derive(ProjectOverviewStateSchema),
        criterion: {
          case: "filters",
          value: create(TargetFiltersSchema, {
            idFilter: {
              id: [
                AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "project-1" }),
                ),
              ],
            },
          }),
        },
      }),
      context: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "actor/bob" }),
        timestamp: create(TimestampSchema, { seconds: 1n }),
      }),
    });
    try {
      await createClient(
        QueryService,
        createConnectTransport({
          baseUrl: gateway.baseUrl,
          httpVersion: "1.1",
        }),
      ).read(query, {
        headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.principal?.id).toBe("reader/alice");
      expect(seen[0]?.authorityFacts).toEqual({ team: "ops" });
      expect(seen[0]?.actorContext?.actor?.value).toBe("actor/bob");
      await createClient(QueryService, createGrpcTransport({ baseUrl: app.baseUrl })).read(query);
      expect(seen[1]?.principal).toBeUndefined();
      expect(seen[1]?.authorityFacts).toBeUndefined();
    } finally {
      await gateway.close();
      await app.close();
    }
  });

  it("rejects conflicting browser forwarding choices before opening a listener", () => {
    expect(() =>
      BrowserServer.preflight("standalone", {
        ...browserGateway(),
        backend: { baseUrl: "http://127.0.0.1:9000" },
        forwarding: "trusted-network",
        forwardingProof: { issue: () => "proof" },
      }),
    ).toThrow("Choose one browser reader forwarding mode.");
  });

  it("rejects an unknown browser forwarding mode before opening a listener", () => {
    expect(() =>
      BrowserServer.preflight("standalone", {
        ...browserGateway(),
        backend: { baseUrl: "http://127.0.0.1:9000" },
        forwarding: "unspecified",
      } as never),
    ).toThrow("Invalid browser reader forwarding mode.");
  });

  it.each(["proof", "trusted-network"] as const)(
    "keeps ResolveContext local and routes every backend descriptor with %s",
    async (mode) => {
      const paths: string[] = [];
      const proofs: unknown[] = [];
      const readers: unknown[] = [];
      const backend = http2.createServer();
      backend.on("stream", (stream, headers) => {
        paths.push(String(headers[":path"]));
        proofs.push(headers["spine-internal-reader-proof"]);
        readers.push(headers["spine-internal-reader"]);
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" });
        stream.end(Buffer.from([0, 0, 0, 0, 0]));
      });
      await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
      const address = backend.address();
      if (address === null || typeof address === "string")
        throw new Error("backend address missing");
      const actor = create(UserIdSchema, { value: "ada" });
      const server = await openStandalone({
        port: 0,
        ...browserGateway(),
        ...(mode === "trusted-network"
          ? { forwarding: "trusted-network" as const }
          : { forwardingProof: { issue: async () => "path-probe-peer-proof" } }),
        backend: { baseUrl: `http://127.0.0.1:${address.port.toString()}` },
        bindings: inMemoryBindings(),
        sessions: {
          resolve: () =>
            Promise.resolve({
              principal: { id: "ada" },
              expiresAt: create(TimestampSchema, { seconds: 100n }),
            }),
        },
        authorize: () => Promise.resolve(true),
        contexts: {
          resolve: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
          resolveContext: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
        },
      });
      const transport = createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" });
      const headers = { origin: "http://127.0.0.1:5173", authorization: "Bearer token" };
      try {
        await expect(
          createClient(AuthenticationService, transport).resolveContext(
            create(ResolveContextRequestSchema),
            { headers },
          ),
        ).resolves.toMatchObject({ actor });
        await createClient(CommandService, transport)
          .post(
            create(CommandSchema, {
              context: create(CommandContextSchema, {
                actorContext: create(ActorContextSchema, { actor }),
              }),
            }),
            { headers },
          )
          .catch(() => undefined);
        await createClient(QueryService, transport)
          .read(create(QuerySchema, { context: create(ActorContextSchema, { actor }) }), {
            headers,
          })
          .catch(() => undefined);
        await createClient(QueryService, transport)
          .execute(
            create(AppQuerySchema, {
              id: create(QueryIdSchema, { value: "browser-path-query" }),
              context: create(ActorContextSchema, { actor }),
              message: AnyPacker.pack(
                GetProjectOverview_QuerySchema,
                create(GetProjectOverview_QuerySchema, {
                  project: create(ProjectIdSchema, { value: "project-1" }),
                }),
              ),
            }),
            { headers },
          )
          .catch(() => undefined);
        const subscriptions = createClient(SubscriptionService, transport);
        const subscription = await subscriptions.subscribe(
          create(TopicSchema, {
            id: { value: "project-view" },
            context: { actor },
            target: [
              {
                type: TypeUrls.derive(ProjectOverviewStateSchema),
                criterion: { case: "includeAll", value: true },
              },
            ],
          }),
          { headers },
        );
        // This raw path probe returns an empty backend stream; the protocol ACK is covered below.
        await subscriptions
          .activate(subscription, { headers })
          [Symbol.asyncIterator]()
          .next()
          .catch(() => undefined);
        await subscriptions.cancel(subscription, { headers });
        expect(paths).toEqual([
          "/spine.client.CommandService/Post",
          "/spine.client.QueryService/Read",
          "/spine.client.QueryService/Execute",
          "/spine.client.SubscriptionService/Subscribe",
          "/spine.client.SubscriptionService/Activate",
          "/spine.client.SubscriptionService/Cancel",
        ]);
        expect(readers.slice(0, 4).map((entry) => typeof entry)).toEqual(Array(4).fill("string"));
        expect(proofs.slice(0, 4)).toEqual(
          Array(4).fill(mode === "proof" ? "path-probe-peer-proof" : undefined),
        );
      } finally {
        await server.close();
        await new Promise<void>((resolve) =>
          backend.close(() => {
            resolve();
          }),
        );
      }
    },
  );

  it.each([
    ["connect", "proof"],
    ["connect", "trusted-network"],
    ["grpc-web", "proof"],
    ["grpc-web", "trusted-network"],
  ] as const)(
    "forwards one logical idle activation ACK over %s with %s reader forwarding",
    async (protocol, mode) => {
      let childActivations = 0;
      let childCancellations = 0;
      const childRequests = new Map<string, { headers: Headers; bytes: Uint8Array }>();
      const backend = http2.createServer(
        connectNodeAdapter({
          routes: (router) =>
            router.service(SubscriptionService, {
              subscribe: (topic, context) => {
                childRequests.set("Subscribe", {
                  headers: new Headers(context.requestHeader),
                  bytes: toBinary(TopicSchema, topic),
                });
                return create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `native-${protocol}` }),
                  topic,
                });
              },
              activate: async function* (subscription, context) {
                childRequests.set("Activate", {
                  headers: new Headers(context.requestHeader),
                  bytes: toBinary(SubscriptionSchema, subscription),
                });
                childActivations++;
                yield create(SubscriptionUpdateSchema, {
                  subscription,
                  response: create(ResponseSchema, {
                    status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                  }),
                });
                await new Promise<void>((resolve) => {
                  if (context.signal.aborted) resolve();
                  else
                    context.signal.addEventListener(
                      "abort",
                      () => {
                        resolve();
                      },
                      { once: true },
                    );
                });
              },
              cancel: (subscription, context) => {
                childRequests.set("Cancel", {
                  headers: new Headers(context.requestHeader),
                  bytes: toBinary(SubscriptionSchema, subscription),
                });
                childCancellations++;
                return create(ResponseSchema);
              },
            }),
        }),
      );
      await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
      const address = backend.address();
      if (address === null || typeof address === "string")
        throw new Error("backend address missing");
      const actor = create(UserIdSchema, { value: "ada" });
      const seenCredentials: string[] = [];
      const server = await openStandalone({
        port: 0,
        ...browserGateway(),
        ...(mode === "trusted-network"
          ? { forwarding: "trusted-network" as const }
          : { forwardingProof: { issue: async () => "path-probe-peer-proof" } }),
        backend: { baseUrl: `http://127.0.0.1:${address.port.toString()}` },
        bindings: inMemoryBindings(),
        credentials: {
          admission: emptyBrowserAdmission,
          read: async ({ headers }) => {
            const authorization = headers.authorization;
            if (typeof authorization !== "string") throw new Error("missing stream credential");
            return { kind: "bearer" as const, value: authorization.slice("Bearer ".length) };
          },
        },
        sessions: {
          resolve: (credential) => {
            seenCredentials.push(credential.value);
            return Promise.resolve({
              principal: { id: "ada" },
              expiresAt: create(TimestampSchema, { seconds: 100n }),
            });
          },
        },
        authorize: () => Promise.resolve(true),
        contexts: {
          resolve: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
          resolveContext: () => Promise.resolve({ actor, timestamp: create(TimestampSchema) }),
        },
      });
      const transport =
        protocol === "connect"
          ? createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" })
          : createGrpcWebTransport({ baseUrl: server.baseUrl });
      const client = createClient(SubscriptionService, transport);
      const headers = { origin: "http://127.0.0.1:5173", authorization: "Bearer stream-one" };
      const controller = new AbortController();
      let stage = "subscribe";
      try {
        const subscription = await client.subscribe(
          create(TopicSchema, {
            id: { value: "project-view" },
            context: { actor },
            target: [
              {
                type: TypeUrls.derive(ProjectOverviewStateSchema),
                criterion: { case: "includeAll", value: true },
              },
            ],
          }),
          { headers },
        );
        stage = "activate";
        const iterator = client
          .activate(subscription, { headers, signal: controller.signal })
          [Symbol.asyncIterator]();
        const first = await iterator.next();
        expect(first.done).toBe(false);
        const acknowledgement = first.value as
          import("@spine-event-engine/proto/client").SubscriptionUpdate | undefined;
        expect(acknowledgement?.subscription?.id?.value).toBe(subscription.id?.value);
        expect(acknowledgement?.response?.status?.status.case).toBe("ok");
        expect(acknowledgement?.update.case).toBeUndefined();
        expect(childActivations).toBe(1);
        await createClient(AuthenticationService, transport).resolveContext(
          create(ResolveContextRequestSchema),
          {
            headers: { ...headers, authorization: "Bearer stream-two" },
          },
        );
        stage = "cancel";
        await client.cancel(subscription, { headers });
        controller.abort();
        await iterator.return?.();
        await expect.poll(() => childCancellations).toBe(1);
        for (const method of ["Subscribe", "Activate", "Cancel"]) {
          const received = childRequests.get(method);
          expect(received).toBeDefined();
          if (received === undefined) continue;
          if (mode === "trusted-network") {
            expect(received.headers.has("spine-internal-reader-proof")).toBe(false);
            expect(
              ReaderForwarding.decode(
                received.headers,
                "spine.client.SubscriptionService",
                method,
                4_194_304,
              ).principal?.id,
            ).toBe("ada");
          } else {
            expect(received.headers.get("spine-internal-reader-proof")).toBe(
              "path-probe-peer-proof",
            );
            await expect(
              ReaderForwarding.open(
                received.headers,
                "spine.client.SubscriptionService",
                method,
                received.bytes,
                { verify: (_bytes, proof) => proof === "path-probe-peer-proof" },
                {},
                4_194_304,
              ),
            ).resolves.toMatchObject({ principal: { id: "ada" } });
          }
        }
        expect(
          seenCredentials.filter((credential) => credential === "stream-one").length,
        ).toBeGreaterThanOrEqual(3);
        expect(seenCredentials.filter((credential) => credential === "stream-two")).toHaveLength(1);
      } catch (error) {
        throw new Error(`${protocol} ${stage} failed`, { cause: error });
      } finally {
        controller.abort();
        await server.close();
        await new Promise<void>((resolve) =>
          backend.close(() => {
            resolve();
          }),
        );
      }
    },
  );

  it("dispatches one exact standalone auth callback without an Origin", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/callback",
          origins: ["http://127.0.0.1:5173"],
          allowMissingOrigin: true,
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: (request) =>
            new URL(request.url).searchParams.get("state") === "proof"
              ? new Response("ok", { status: 200 })
              : new Response("missing state", { status: 401 }),
        },
      ],
    });
    try {
      const response = await fetch(`${server.baseUrl}/auth/callback?state=proof`);
      await expect(response.text()).resolves.toBe("ok");
      expect(response.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("lets an originless custom callback validate state outside cookies", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/without-state",
          origins: ["http://127.0.0.1:5173"],
          allowMissingOrigin: true,
          admission: emptyBrowserAdmission,
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: (request) => {
            calls += 1;
            return new Response(
              new URL(request.url).searchParams.get("state") === "proof" ? "ok" : "missing state",
              { status: new URL(request.url).searchParams.get("state") === "proof" ? 200 : 401 },
            );
          },
        },
      ],
    });
    try {
      const refused = await fetch(`${server.baseUrl}/auth/without-state`);
      const admitted = await fetch(`${server.baseUrl}/auth/without-state?state=proof`);
      expect(refused.status).toBe(401);
      expect(admitted.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("retains auth callback query and forwards separate Set-Cookie fields", async () => {
    let callbackUrl = "";
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/query",
          origins: ["http://127.0.0.1:5173"],
          admission: { csrfHeaderNames: [], credentialCookieNames: [], stateCookieNames: [] },
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: (request) => {
            callbackUrl = request.url;
            if (new URL(request.url).searchParams.has("empty"))
              return new Response(null, { status: 204 });
            const headers = new Headers();
            headers.append("Set-Cookie", "__Host-first=a; Path=/; Secure");
            headers.append("Set-Cookie", "__Host-second=b; Path=/; Secure");
            return new Response("ok", { headers });
          },
        },
      ],
    });
    try {
      const response = await fetch(`${server.baseUrl}/auth/query?code=one&state=two`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(response.status).toBe(200);
      expect(new URL(callbackUrl).search).toBe("?code=one&state=two");
      expect(response.headers.getSetCookie()).toEqual([
        "__Host-first=a; Path=/; Secure",
        "__Host-second=b; Path=/; Secure",
      ]);
      const empty = await fetch(`${server.baseUrl}/auth/query?empty=1`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(empty.status).toBe(204);
    } finally {
      await server.close();
    }
  });

  it("rejects repeated raw Origin before invoking an auth route", async () => {
    let called = false;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/raw",
          origins: ["http://127.0.0.1:5173"],
          admission: { csrfHeaderNames: [], credentialCookieNames: [], stateCookieNames: [] },
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: () => {
            called = true;
            return new Response("unexpected");
          },
        },
      ],
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = http.request(
          `${server.baseUrl}/auth/raw`,
          {
            headers: ["Origin", "http://127.0.0.1:5173", "Origin", "http://127.0.0.1:5173"],
          },
          (response) => {
            response.resume();
            response.on("end", () => {
              resolve(response.statusCode ?? 0);
            });
          },
        );
        request.on("error", reject);
        request.end();
      });
      expect(status).toBe(400);
      expect(called).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("checks split Cookie fields and duplicate selected names before the route", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/split",
          origins: ["http://127.0.0.1:5173"],
          admission: {
            csrfHeaderNames: ["X-Flow-CSRF"],
            credentialCookieNames: ["__Host-flow"],
            stateCookieNames: ["__Host-state"],
          },
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: () => {
            calls += 1;
            return new Response("ok");
          },
        },
      ],
    });
    try {
      const base = ["Origin", "http://127.0.0.1:5173"];
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "theme=a; __Host-flow=one",
            "Cookie",
            "__Host-state=proof; theme=b",
          ])
        ).status,
      ).toBe(200);
      expect(calls).toBe(1);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "__Host-flow=one",
            "Cookie",
            "__Host-flow=one",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "__Host-state=first",
            "Cookie",
            "__Host-state=second",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "X-Flow-CSRF",
            "one",
            "x-flow-csrf",
            "two",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Origin",
            "http://127.0.0.1:5173",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Authorization",
            "Bearer one",
            "Authorization",
            "Bearer two",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "__Host-flow",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "theme=one, theme=two",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "bad name=value",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/split`, [
            ...base,
            "Cookie",
            "theme=one",
            "Cookie",
            "theme=two",
          ])
        ).status,
      ).toBe(200);
      expect(calls).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("uses only the active declaration for simultaneous primary-cookie conflicts", async () => {
    const read = vi.fn().mockResolvedValue({ kind: "bearer", value: "selected" });
    let routeCalls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: {
        admission: {
          csrfHeaderNames: [],
          credentialCookieNames: ["__Host-rpc"],
          stateCookieNames: [],
        },
        read,
      },
      authRoutes: [
        {
          method: "GET",
          path: "/auth/other-engine",
          origins: ["http://127.0.0.1:5173"],
          admission: {
            csrfHeaderNames: [],
            credentialCookieNames: ["__Host-route"],
            stateCookieNames: [],
          },
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: () => {
            routeCalls += 1;
            return new Response("ok");
          },
        },
      ],
    });
    try {
      const base = ["Origin", "http://127.0.0.1:5173", "Authorization", "Bearer token"];
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/other-engine`, [
            ...base,
            "Cookie",
            "__Host-rpc=one",
          ])
        ).status,
      ).toBe(200);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/other-engine`, [
            ...base,
            "Reason",
            "ordinary-client-field",
          ])
        ).status,
      ).toBe(200);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/other-engine`, [
            ...base,
            "Cookie",
            "__Host-route=one",
          ])
        ).status,
      ).toBe(400);
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/other-engine`, [
            ...base,
            "Cookie",
            "__Host-route=",
          ])
        ).status,
      ).toBe(400);
      expect(routeCalls).toBe(2);
      expect(read).not.toHaveBeenCalled();
      const rpc = `${server.baseUrl}/spine.auth.AuthenticationService/ResolveContext`;
      await fetch(rpc, {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:5173",
          authorization: "Bearer token",
          cookie: "__Host-route=one",
          "content-type": "application/json",
          "connect-protocol-version": "1",
        },
        body: "{}",
      });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });

  it("rejects missing reader metadata before starting the native server", async () => {
    const native = Server.atPort(0, { host: "127.0.0.1" });
    const start = vi.spyOn(native, "start");
    await expect(
      BrowserHost.run(native, {
        ...browserGateway(),
        credentials: { read: () => Promise.resolve(undefined) } as never,
      }),
    ).rejects.toThrow("admission metadata is required");
    expect(start).not.toHaveBeenCalled();
  });

  it("rejects mixing the explicit reader with the legacy cookie reader", async () => {
    const cookies = new OpaqueSessionCookies({
      csrfSecret: new Uint8Array(32).fill(5),
      origins: ["http://127.0.0.1:5173"],
    });
    try {
      expect(() =>
        BrowserServer.preflight("standalone", {
          ...browserGateway(),
          backend: { baseUrl: "http://127.0.0.1:65534" },
          cookies,
          credentials: { admission: emptyBrowserAdmission, read: () => Promise.resolve(undefined) },
        }),
      ).toThrow("cannot both be configured");
    } finally {
      await cookies.close();
    }
  });

  it("uses the default bearer reader only for valid single Authorization fields", async () => {
    const resolve = vi.fn().mockResolvedValue(undefined);
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      sessions: { resolve },
    });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      const request = create(ResolveContextRequestSchema);
      const origin = "http://127.0.0.1:5173";
      await expect(
        client.resolveContext(request, {
          headers: { origin, authorization: "Basic no" },
        }),
      ).rejects.toMatchObject({ code: 16 });
      expect(resolve).not.toHaveBeenCalled();
      await expect(
        client.resolveContext(request, {
          headers: { origin, authorization: "Bearer token" },
        }),
      ).rejects.toMatchObject({ code: 16 });
      expect(resolve).toHaveBeenCalledWith({ kind: "bearer", value: "token" });
    } finally {
      await server.close();
    }
  });

  it.each([
    [{ credentialCookieNames: [], stateCookieNames: [] }, "csrfHeaderNames"],
    [
      {
        csrfHeaderNames: Object.assign(new Array<string>(2), { 1: "x-csrf" }),
        credentialCookieNames: [],
        stateCookieNames: [],
      },
      "sparse",
    ],
    [
      { csrfHeaderNames: ["x-csrf", "X-CSRF"], credentialCookieNames: [], stateCookieNames: [] },
      "duplicate",
    ],
    [
      { csrfHeaderNames: ["authorization"], credentialCookieNames: [], stateCookieNames: [] },
      "reserved",
    ],
    [{ csrfHeaderNames: ["bad name"], credentialCookieNames: [], stateCookieNames: [] }, "invalid"],
    [
      {
        csrfHeaderNames: [],
        credentialCookieNames: ["__Host-a", "__Host-a"],
        stateCookieNames: [],
      },
      "duplicate",
    ],
    [
      { csrfHeaderNames: [], credentialCookieNames: ["__Host-a"], stateCookieNames: ["__Host-a"] },
      "distinct",
    ],
  ])("rejects invalid browser admission metadata before listening: %s", (admission, message) => {
    expect(() =>
      BrowserServer.preflight("standalone", {
        ...browserGateway(),
        backend: { baseUrl: "http://127.0.0.1:65534" },
        credentials: { admission, read: () => Promise.resolve(undefined) } as never,
      }),
    ).toThrow(message);
  });

  it("treats reader rejection and failure as terminal before session resolution", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ kind: "rejected" })
      .mockRejectedValueOnce(new Error("unavailable"));
    const resolve = vi.fn().mockResolvedValue(undefined);
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: { admission: emptyBrowserAdmission, read },
      sessions: { resolve },
    });
    try {
      const url = `${server.baseUrl}/spine.auth.AuthenticationService/ResolveContext`;
      for (const status of [401, 503]) {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            origin: "http://127.0.0.1:5173",
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: "{}",
        });
        expect(response.status).toBe(status);
        expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
        expect(response.headers.get("access-control-allow-credentials")).toBe("true");
      }
      expect(read).toHaveBeenCalledTimes(2);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("answers RPC preflight before invoking an unavailable credential reader", async () => {
    const read = vi.fn().mockRejectedValue(new Error("reader unavailable"));
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: {
        admission: {
          csrfHeaderNames: ["X-Flow-CSRF"],
          credentialCookieNames: [],
          stateCookieNames: [],
        },
        read,
      },
    });
    try {
      const response = await fetch(
        `${server.baseUrl}/spine.auth.AuthenticationService/ResolveContext`,
        {
          method: "OPTIONS",
          headers: {
            origin: "http://127.0.0.1:5173",
            "access-control-request-method": "POST",
            "access-control-request-headers": "x-flow-csrf,content-type",
          },
        },
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
      expect(response.headers.get("access-control-allow-credentials")).toBe("true");
      expect(response.headers.get("access-control-allow-headers")).toContain("x-flow-csrf");
      expect(read).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("keeps exact-origin credentialed CORS on auth preflight and terminal responses", async () => {
    const read = vi.fn().mockRejectedValue(new Error("reader unavailable"));
    const route = vi.fn((request: Request) => {
      if (new URL(request.url).searchParams.has("throw")) throw new Error("callback failed");
      return new Response("denied", {
        status: 401,
        headers: { "access-control-allow-origin": "*", vary: "Accept-Encoding" },
      });
    });
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: { admission: emptyBrowserAdmission, read },
      authRoutes: [
        {
          method: "POST",
          path: "/auth/cors",
          origins: ["http://127.0.0.1:5173"],
          admission: {
            csrfHeaderNames: ["X-Auth-CSRF"],
            credentialCookieNames: [],
            stateCookieNames: [],
          },
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          onRequest: route,
        },
      ],
    });
    try {
      const origin = "http://127.0.0.1:5173";
      const preflight = await fetch(`${server.baseUrl}/auth/cors`, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "x-auth-csrf",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
      expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
      expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("x-auth-csrf");
      expect(read).not.toHaveBeenCalled();
      expect(route).not.toHaveBeenCalled();
      const malformed = await fetch(`${server.baseUrl}/auth/cors`, {
        method: "POST",
        headers: { origin, cookie: "malformed" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.headers.get("access-control-allow-origin")).toBe(origin);
      expect(route).not.toHaveBeenCalled();
      for (const suffix of ["", "?throw=1"]) {
        const response = await fetch(`${server.baseUrl}/auth/cors${suffix}`, {
          method: "POST",
          headers: { origin },
        });
        expect(response.status).toBe(suffix === "" ? 401 : 500);
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
        expect(response.headers.get("access-control-allow-credentials")).toBe("true");
        expect(response.headers.get("vary")).toContain("Origin");
        if (suffix === "") expect(response.headers.get("vary")).toContain("Accept-Encoding");
      }
    } finally {
      await server.close();
    }
  });

  it("uses Connect's deadline while an RPC credential reader is pending", async () => {
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const read = vi.fn(() => {
      started();
      return new Promise<RequestCredential>(() => undefined);
    });
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: { admission: emptyBrowserAdmission, read },
    });
    let request: http.ClientRequest | undefined;
    try {
      const result = new Promise<number>((resolve) => {
        request = http.request(
          `${server.baseUrl}/spine.auth.AuthenticationService/ResolveContext`,
          {
            method: "POST",
            headers: {
              origin: "http://127.0.0.1:5173",
              "content-type": "application/json",
              "connect-protocol-version": "1",
              "connect-timeout-ms": "30",
            },
          },
          (response) => {
            response.resume();
            response.on("end", () => {
              resolve(response.statusCode ?? 0);
            });
          },
        );
        request.on("error", () => {
          resolve(0);
        });
        request.end("{}");
      });
      await reading;
      expect(
        await Promise.race([
          result,
          new Promise<number>((resolve) => {
            setTimeout(() => {
              resolve(0);
            }, 150);
          }),
        ]),
      ).toBe(504);
    } finally {
      request?.destroy();
      await server.close();
    }
  });

  it("closes after client abort and host drain with never-settling readers", async () => {
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resolve = vi.fn().mockResolvedValue(undefined);
    const read = vi.fn(() => {
      entered();
      return new Promise<RequestCredential>(() => undefined);
    });
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      sessions: { resolve },
      credentials: { admission: emptyBrowserAdmission, read },
    });
    const send = () => {
      const request = http.request(
        `${server.baseUrl}/spine.auth.AuthenticationService/ResolveContext`,
        {
          method: "POST",
          headers: {
            origin: "http://127.0.0.1:5173",
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
        },
      );
      request.on("error", () => undefined);
      request.end("{}");
      return request;
    };
    const first = send();
    let second: http.ClientRequest | undefined;
    try {
      await reading;
      first.destroy();
      second = send();
      await expect.poll(() => read.mock.calls.length).toBe(2);
      await expect(server.close()).resolves.toBeUndefined();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      first.destroy();
      second?.destroy();
      await server.close();
    }
  });

  it("keeps interleaved reader credentials and request-local URLs separate", async () => {
    const seen: string[] = [];
    const views: URL[] = [];
    let arrived = 0;
    let both!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (both = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const read = async (request: {
      readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
      readonly method: string;
      readonly url: URL;
    }) => {
      expect(Object.keys(request).sort()).toEqual(["headers", "method", "url"]);
      expect(request.method).toBe("POST");
      expect(Object.isFrozen(request.headers)).toBe(true);
      const value = request.headers["x-test-credential"];
      if (typeof value !== "string") throw new Error("missing test credential");
      views.push(request.url);
      arrived += 1;
      if (arrived === 2) both();
      await blocked;
      request.url.pathname = "/auth/mutated";
      return { kind: "bearer" as const, value };
    };
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: { admission: emptyBrowserAdmission, read },
      sessions: {
        resolve: (credential) => {
          seen.push(credential.value);
          return Promise.resolve(undefined);
        },
      },
    });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      const call = (value: string) =>
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173", "x-test-credential": value },
        });
      const first = call("one");
      const second = call("two");
      await waiting;
      expect(views[0]).not.toBe(views[1]);
      release();
      const results = await Promise.allSettled([first, second]);
      expect(results.every((result) => result.status === "rejected")).toBe(true);
      expect(seen.sort()).toEqual(["one", "two"]);
    } finally {
      release();
      await server.close();
    }
  });

  it("does not dispatch a credential returned after the RPC client disconnects", async () => {
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const resolve = vi.fn().mockResolvedValue(undefined);
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: {
        admission: emptyBrowserAdmission,
        read: async () => {
          entered();
          await blocked;
          return { kind: "bearer" as const, value: "late" };
        },
      },
      sessions: { resolve },
    });
    const controller = new AbortController();
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      const call = client
        .resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173" },
          signal: controller.signal,
        })
        .catch(() => undefined);
      await reading;
      controller.abort();
      await call;
      await new Promise((resolve) => setTimeout(resolve, 10));
      release();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      release();
      await server.close();
    }
  });

  it("does not dispatch a credential returned after browser host closure", async () => {
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const resolve = vi.fn().mockResolvedValue(undefined);
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      credentials: {
        admission: emptyBrowserAdmission,
        read: async () => {
          entered();
          await blocked;
          return { kind: "bearer" as const, value: "late" };
        },
      },
      sessions: { resolve },
    });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    const call = client
      .resolveContext(create(ResolveContextRequestSchema), {
        headers: { origin: "http://127.0.0.1:5173" },
      })
      .catch(() => undefined);
    try {
      await reading;
      await server.close();
      release();
      await call;
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      release();
      await server.close();
    }
  });

  it("uses one validated route and name snapshot across pending native startup", async () => {
    const application = await createTestApplication();
    const native = Server.atPort(0, { host: "127.0.0.1" }).setApplication(application);
    const originalRun = native.run.bind(native);
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(native, "run").mockImplementation(async () => {
      entered();
      await blocked;
      return originalRun();
    });
    const admission = {
      csrfHeaderNames: [] as string[],
      credentialCookieNames: ["__Host-original"],
      stateCookieNames: [] as string[],
    };
    const route = {
      method: "GET" as const,
      path: "/auth/original",
      origins: ["http://127.0.0.1:5173"],
      admission,
      maxRequestBytes: 1024,
      timeoutMs: 1000,
      onRequest: () => new Response("ok"),
    };
    const running = BrowserHost.run(native, { ...browserGateway(), authRoutes: [route] });
    await waiting;
    route.path = "/auth/changed";
    route.origins[0] = "https://other.example";
    admission.credentialCookieNames[0] = "__Host-changed";
    release();
    const server = await running;
    try {
      const base = ["Origin", "http://127.0.0.1:5173"];
      expect(
        (
          await rawBrowserResponse(`${server.baseUrl}/auth/original`, [
            ...base,
            "Cookie",
            "__Host-original=one; __Host-original=two",
          ])
        ).status,
      ).toBe(400);
      expect((await rawBrowserResponse(`${server.baseUrl}/auth/original`, base)).status).toBe(200);
      expect((await rawBrowserResponse(`${server.baseUrl}/auth/changed`, base)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("fails closed for an auth route's wrong origin, method, and bounded body", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/exchange",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 2,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => new Response(),
        },
      ],
    });
    try {
      await expect(
        fetch(`${server.baseUrl}/auth/exchange`, {
          method: "POST",
          headers: { origin: "https://other.example" },
        }),
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        fetch(`${server.baseUrl}/auth/exchange`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 405 });
      await expect(
        fetch(`${server.baseUrl}/auth/exchange`, {
          method: "OPTIONS",
          headers: { origin: "https://other.example" },
        }),
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        fetch(`${server.baseUrl}/auth/exchange`, {
          method: "POST",
          headers: { origin: "http://127.0.0.1:5173" },
          body: "too long",
        }),
      ).resolves.toMatchObject({ status: 413 });
    } finally {
      await server.close();
    }
  });

  it("aborts a timed out auth handler with a fixed gateway timeout", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/wait",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 1024,
          timeoutMs: 5,
          admission: emptyBrowserAdmission,
          onRequest: () => new Promise<Response>(() => undefined),
        },
      ],
    });
    try {
      await expect(
        fetch(`${server.baseUrl}/auth/wait`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 504 });
    } finally {
      await server.close();
    }
  });

  it("aborts active auth work before close settles", async () => {
    let abort!: () => void;
    let start!: () => void;
    const aborted = new Promise<void>((resolve) => (abort = resolve));
    const started = new Promise<void>((resolve) => (start = resolve));
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/close",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 1024,
          timeoutMs: 10_000,
          admission: emptyBrowserAdmission,
          onRequest: (_request, signal) => {
            start();
            return new Promise<Response>((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  abort();
                  resolve(new Response());
                },
                { once: true },
              );
            });
          },
        },
      ],
    });
    const request = fetch(`${server.baseUrl}/auth/close`, {
      headers: { origin: "http://127.0.0.1:5173" },
    }).catch(() => undefined);
    await started;
    await server.close();
    await expect(aborted).resolves.toBeUndefined();
    await request;
  });

  it("rejects retained-connection auth admission while the listener drains", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/drain",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 1024,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => ((calls += 1), new Response()),
        },
      ],
    });
    const close = vi.spyOn(http.Server.prototype, "close").mockImplementationOnce(function (
      this: http.Server,
      callback?: (error?: Error) => void,
    ) {
      setTimeout(() => http.Server.prototype.close.call(this, callback), 50);
      return this;
    });
    try {
      const closing = server.close();
      const response = await fetch(`${server.baseUrl}/auth/drain`, {
        headers: { origin: "http://127.0.0.1:5173" },
      }).catch(() => undefined);
      expect(response?.status).toBe(503);
      expect(calls).toBe(0);
      await closing;
    } finally {
      close.mockRestore();
      await server.close().catch(() => undefined);
    }
  });

  it("aborts auth work when its client disconnects", async () => {
    let start!: () => void;
    let abort!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    const aborted = new Promise<void>((resolve) => (abort = resolve));
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/disconnect",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 1024,
          timeoutMs: 10_000,
          admission: emptyBrowserAdmission,
          onRequest: (_request, signal) => {
            start();
            return new Promise<Response>((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  abort();
                  resolve(new Response());
                },
                { once: true },
              );
            });
          },
        },
      ],
    });
    try {
      const request = http.request(`${server.baseUrl}/auth/disconnect`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      request.on("error", () => undefined);
      request.end();
      await started;
      request.destroy();
      await expect(aborted).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("uses fixed auth errors without starting application work", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/fixed",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 2,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => ((calls += 1), new Response("unexpected")),
        },
      ],
    });
    try {
      await expect(
        fetch(`${server.baseUrl}/missing`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        fetch(`${server.baseUrl}/auth/fixed`, {
          method: "POST",
          headers: { origin: "http://127.0.0.1:5173", "content-length": "3" },
          body: "abc",
        }),
      ).resolves.toMatchObject({ status: 413 });
      expect(calls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("maps auth method, origin, streamed overflow, and handler failure exactly", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/map",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 2,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => {
            throw new Error("private");
          },
        },
      ],
    });
    try {
      await expect(
        fetch(`${server.baseUrl}/auth/map`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 405 });
      await expect(
        fetch(`${server.baseUrl}/auth/map`, {
          method: "POST",
          headers: { origin: "https://other.example" },
        }),
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        fetch(`${server.baseUrl}/auth/map`, {
          method: "POST",
          headers: { origin: "http://127.0.0.1:5173" },
          body: "abc",
        }),
      ).resolves.toMatchObject({ status: 413 });
      await expect(
        fetch(`${server.baseUrl}/auth/map`, {
          method: "POST",
          headers: { origin: "http://127.0.0.1:5173" },
          body: "a",
        }),
      ).resolves.toMatchObject({ status: 500 });
    } finally {
      await server.close();
    }
  });

  it("passes a bounded auth body through its response transfer", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/body",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: async (request) =>
            new Response(await request.text(), { status: 201, headers: { "x-auth": "ok" } }),
        },
      ],
    });
    try {
      const response = await fetch(`${server.baseUrl}/auth/body`, {
        method: "POST",
        headers: { origin: "http://127.0.0.1:5173" },
        body: "body",
      });
      expect(response.status).toBe(201);
      expect(response.headers.get("x-auth")).toBe("ok");
      await expect(response.text()).resolves.toBe("body");
    } finally {
      await server.close();
    }
  });

  it("bounds auth response transfer with the server write limit", async () => {
    let cancelled!: () => void;
    const cancellation = new Promise<void>((resolve) => (cancelled = resolve));
    const server = await openCombined(new Server(), {
      writeMaxBytes: 8,
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/response-limit",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(9));
                },
                cancel() {
                  cancelled();
                  return Promise.reject(new Error("application cancellation failure"));
                },
              }),
              { headers: { "x-private": "no" } },
            ),
        },
      ],
    });
    try {
      const response = await fetch(`${server.baseUrl}/auth/response-limit`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(response.status).toBe(413);
      expect(response.headers.get("x-private")).toBeNull();
      await expect(response.text()).resolves.toBe("");
      await expect(cancellation).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("finishes an oversized auth response when stream cancellation stalls past the deadline", async () => {
    let releaseCancel!: () => void;
    let cancelStarted!: () => void;
    let cancellationSettled = false;
    let pendingAtAbort: boolean | undefined;
    const cancellation = new Promise<void>((resolve) => (releaseCancel = resolve));
    void cancellation.then(() => (cancellationSettled = true));
    const started = new Promise<void>((resolve) => (cancelStarted = resolve));
    let calls = 0;
    const server = await openCombined(new Server(), {
      writeMaxBytes: 8,
      maxActiveAuthRequests: 1,
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/stalled-cancel",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 20,
          admission: emptyBrowserAdmission,
          onRequest: (_request, signal) => {
            calls += 1;
            if (calls > 1) return new Response("ok");
            signal.addEventListener(
              "abort",
              () => {
                pendingAtAbort = !cancellationSettled;
              },
              { once: true },
            );
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(9));
                },
                cancel() {
                  cancelStarted();
                  return cancellation;
                },
              }),
            );
          },
        },
      ],
    });
    let fallback: ReturnType<typeof setTimeout> | undefined;
    try {
      const first = fetch(`${server.baseUrl}/auth/stalled-cancel`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      await started;
      fallback = setTimeout(releaseCancel, 150);
      const response = await first;
      expect(response.status).toBe(504);
      expect(pendingAtAbort).toBe(true);
      await expect(response.text()).resolves.toBe("");
      const next = await fetch(`${server.baseUrl}/auth/stalled-cancel`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(next.status).toBe(200);
      await expect(next.text()).resolves.toBe("ok");
      releaseCancel();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toBe(2);
    } finally {
      if (fallback !== undefined) clearTimeout(fallback);
      releaseCancel();
      await server.close();
    }
  });

  it("releases auth admission when a client disconnects during oversized response cancellation", async () => {
    let cancelStarted!: () => void;
    let releaseCancel!: () => void;
    let reportAbort!: () => void;
    const started = new Promise<void>((resolve) => (cancelStarted = resolve));
    const aborted = new Promise<void>((resolve) => (reportAbort = resolve));
    const cancellation = new Promise<void>((resolve) => (releaseCancel = resolve));
    let calls = 0;
    const server = await openCombined(new Server(), {
      writeMaxBytes: 8,
      maxActiveAuthRequests: 1,
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/disconnect-cancel",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: (_request, signal) => {
            calls += 1;
            if (calls > 1) return new Response("ok");
            signal.addEventListener("abort", reportAbort, { once: true });
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(9));
                },
                cancel() {
                  cancelStarted();
                  return cancellation;
                },
              }),
            );
          },
        },
      ],
    });
    try {
      const request = http.request(`${server.baseUrl}/auth/disconnect-cancel`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      request.on("error", () => undefined);
      request.end();
      await started;
      request.destroy();
      await aborted;
      const next = await fetch(`${server.baseUrl}/auth/disconnect-cancel`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(next.status).toBe(200);
      await expect(next.text()).resolves.toBe("ok");
      expect(calls).toBe(2);
    } finally {
      releaseCancel();
      await server.close();
    }
  });

  it("applies the auth deadline while response transfer is pending", async () => {
    let cancel!: () => void;
    const cancelled = new Promise<void>((resolve) => (cancel = resolve));
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/response-timeout",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 5,
          admission: emptyBrowserAdmission,
          onRequest: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull: () => new Promise<void>(() => undefined),
                cancel,
              }),
            ),
        },
      ],
    });
    try {
      await expect(
        fetch(`${server.baseUrl}/auth/response-timeout`, {
          headers: { origin: "http://127.0.0.1:5173" },
        }),
      ).resolves.toMatchObject({ status: 504 });
      await expect(cancelled).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("times out body intake before invoking an auth handler", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/drip",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 5,
          admission: emptyBrowserAdmission,
          onRequest: () => ((calls += 1), new Response()),
        },
      ],
    });
    try {
      let requestClosed!: () => void;
      const closed = new Promise<void>((resolve) => (requestClosed = resolve));
      const result = await new Promise<{
        readonly connection: string | undefined;
        readonly status: number | undefined;
      }>((resolve, reject) => {
        const request = http.request(`${server.baseUrl}/auth/drip`, {
          method: "POST",
          headers: { origin: "http://127.0.0.1:5173", "transfer-encoding": "chunked" },
        });
        request.once("error", reject);
        request.once("close", requestClosed);
        request.once("response", (response) => {
          response.resume();
          response.once("end", () => {
            resolve({ connection: response.headers.connection, status: response.statusCode });
          });
        });
        request.write("a");
      });
      expect(result.status).toBe(504);
      expect(result.connection).toBe("close");
      await expect(closed).resolves.toBeUndefined();
      expect(calls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("refuses excess auth admission and recovers after completion", async () => {
    let release!: () => void;
    let started!: () => void;
    let calls = 0;
    const ready = new Promise<void>((resolve) => (started = resolve));
    const server = await openCombined(new Server(), {
      port: 0,
      maxActiveAuthRequests: 1,
      ...browserGateway(),
      authRoutes: [
        {
          method: "GET",
          path: "/auth/admission",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => {
            calls += 1;
            if (calls > 1) return new Response("ok");
            return new Promise<Response>((resolve) => {
              started();
              release = () => {
                resolve(new Response("ok"));
              };
            });
          },
        },
      ],
    });
    try {
      const first = fetch(`${server.baseUrl}/auth/admission`, {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      await ready;
      await expect(
        fetch(`${server.baseUrl}/auth/admission`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 503 });
      release();
      await first;
      await expect(
        fetch(`${server.baseUrl}/auth/admission`, { headers: { origin: "http://127.0.0.1:5173" } }),
      ).resolves.toMatchObject({ status: 200 });
    } finally {
      await server.close();
    }
  });

  it("rejects noncanonical and unbounded auth route registrations before listening", () => {
    const route = {
      method: "POST" as const,
      path: "/auth/valid",
      origins: ["http://127.0.0.1:5173"],
      maxRequestBytes: 16,
      timeoutMs: 1000,
      admission: emptyBrowserAdmission,
      onRequest: () => new Response(),
    };
    expect(() => BrowserServer.authRoutes([{ ...route, path: "/" }])).toThrow("canonical non-root");
    expect(() => BrowserServer.authRoutes([{ ...route, maxRequestBytes: 0 }])).toThrow(
      "positive safe transport bound",
    );
    expect(() => BrowserServer.authRoutes([{ ...route, maxRequestBytes: 4_194_305 }])).toThrow(
      "positive safe transport bound",
    );
    expect(() => BrowserServer.authRoutes([{ ...route, timeoutMs: 0 }])).toThrow(
      "safe positive millisecond",
    );
    expect(() => BrowserServer.authRoutes([{ ...route, timeoutMs: 2_147_483_648 }])).toThrow(
      "safe positive millisecond",
    );
    expect(() => BrowserServer.authRoutes([route, route])).toThrow("one method per canonical path");
    expect(() => BrowserServer.authRoutes([{ ...route, method: "GET" }])).not.toThrow();
    expect(() => BrowserServer.authRoutes([{ ...route, method: "PUT" as "POST" }])).toThrow(
      "GET or POST",
    );
    expect(() => BrowserServer.authRoutes([route, { ...route, method: "GET" }])).toThrow(
      "one method per canonical path",
    );
  });

  it.each(["GET", "POST"] as const)(
    "rejects a %s auth route collision with a reserved RPC path before listener startup",
    async (method) => {
      let calls = 0;
      const starting = openCombined(new Server(), {
        port: 0,
        ...browserGateway(),
        authRoutes: [
          {
            method,
            path: "/spine.client.CommandService/Post",
            origins: ["http://127.0.0.1:5173"],
            maxRequestBytes: 16,
            timeoutMs: 1000,
            admission: emptyBrowserAdmission,
            onRequest: () => ((calls += 1), new Response()),
          },
        ],
      });

      await expect(starting).rejects.toThrow("reserved Spine RPC paths");
      expect(calls).toBe(0);
    },
  );

  it("rejects a chunked auth body that exceeds its bound before handler work", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/chunked",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 2,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => ((calls += 1), new Response()),
        },
      ],
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = http.request(
          `${server.baseUrl}/auth/chunked`,
          {
            method: "POST",
            headers: { origin: "http://127.0.0.1:5173", "transfer-encoding": "chunked" },
          },
          (response) => {
            resolve(response.statusCode ?? 0);
          },
        );
        request.once("error", reject);
        request.end("abc");
      });
      expect(status).toBe(413);
      expect(calls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("answers an allowed exact auth preflight without application work", async () => {
    let calls = 0;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/preflight",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 16,
          timeoutMs: 1000,
          admission: emptyBrowserAdmission,
          onRequest: () => ((calls += 1), new Response()),
        },
      ],
    });
    try {
      const response = await fetch(`${server.baseUrl}/auth/preflight`, {
        method: "OPTIONS",
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
      expect(response.headers.get("access-control-allow-methods")).toBe("POST,OPTIONS");
      expect(calls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("starts on 127.0.0.1 by default and exposes its local base URL", async () => {
    const server = await startTestServer(Server.atPort(0));

    try {
      expect(server.host).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThan(0);
      expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port.toString()}`);
    } finally {
      await server.close();
    }
  });

  it("runs a server under process-owned signal shutdown", async () => {
    const withMetadata = vi.fn(() => ({ warn: vi.fn(), error: vi.fn() }));
    const application = await createTestApplication({
      logger: { child: () => ({ withMetadata }) } as never,
    });
    const server = await runTestServer(Server.atPort(0), application);
    const session = http2.connect(server.baseUrl);
    session.on("error", () => undefined);
    await once(session, "remoteSettings");
    const closed = once(session, "close");

    process.emit("SIGTERM");

    await expect(closed).resolves.toBeUndefined();
    await server.close();
    expect(withMetadata).toHaveBeenCalledWith({ operation: "server.setup_storage" });
    expect(withMetadata).toHaveBeenCalledWith({ operation: "server.setup_transport" });
    expect(withMetadata).toHaveBeenCalledWith({ operation: "server.setup_delivery" });
  });

  it("keeps a standalone discovery gateway signal-managed without retiring its environment", async () => {
    const closed: string[] = [];
    let stops = 0;
    const application = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const gateway = await BrowserHost.run({
      port: 0,
      ...browserGateway(),
      discovery: {
        watch: () => async () => {
          stops += 1;
        },
      },
      bindings: inMemoryBindings(),
    });

    process.emit("SIGTERM");
    await waitFor(() => stops === 1);

    expect(closed).toEqual([]);
    await gateway.close();
    await application.close();
  });

  it("retires the last local environment owner while a standalone gateway remains running", async () => {
    const closed: string[] = [];
    let stops = 0;
    const app = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const application = await runTestServer(Server.atPort(0), app);
    const gateway = await BrowserHost.run({
      port: 0,
      ...browserGateway(),
      discovery: {
        watch: () => async () => {
          stops += 1;
        },
      },
      bindings: inMemoryBindings(),
    });

    await application.close();

    expect(closed).toEqual(["storage"]);
    expect(stops).toBe(0);
    await gateway.close();
    expect(stops).toBe(1);
  });

  it("coalesces concurrent run calls before process lifecycle admission", async () => {
    const sigintListeners = process.listenerCount("SIGINT");
    const sigtermListeners = process.listenerCount("SIGTERM");
    const server = Server.atPort(0).setApplication(await createTestApplication());

    const [first, second] = await Promise.all([server.run(), server.run()]);

    try {
      expect(second).toBe(first);
      expect(process.listenerCount("SIGINT")).toBe(sigintListeners + 1);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners + 1);
    } finally {
      await first.close();
    }

    expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
  });

  it("starts a fresh managed server after the earlier handle closes", async () => {
    const server = Server.atPort(0).setApplication(await createTestApplication());
    const running = await server.run();

    await running.close();
    await expect(server.run()).rejects.toThrow("Application is closed.");

    const restarted = await runTestServer(Server.atPort(0));
    expect(restarted).not.toBe(running);
    await restarted.close();
  });

  it("closes process-owned servers in reverse successful-start order", async () => {
    const closed: string[] = [];
    const first = await runTestServer(
      Server.atPort(0).addResource({ close: () => closed.push("first") }),
    );
    const second = await runTestServer(
      Server.atPort(0).addResource({ close: () => closed.push("second") }),
    );

    process.emit("SIGINT");

    await Promise.all([first.close(), second.close()]);
    expect(closed).toEqual(["second", "first"]);
  });

  it("shares close work when an explicit close races a process signal", async () => {
    let closes = 0;
    const server = await runTestServer(
      Server.atPort(0).addResource({
        close: () => {
          closes += 1;
        },
      }),
    );
    const closing = server.close();
    process.emit("SIGTERM");
    await closing;
    expect(closes).toBe(1);
  });

  it("keeps a failed signal close retryable", async () => {
    const original = process.exitCode;
    const errors: { readonly message: string; readonly facts: Record<string, unknown> }[] = [];
    const child = {
      withMetadata: (facts: Record<string, unknown>) => ({
        error: (message: string) => errors.push({ message, facts }),
      }),
    };
    const application = await createTestApplication({
      logger: { child: () => child } as unknown as ILogLayer,
    });
    let attempts = 0;
    const server = await runTestServer(
      Server.atPort(0).addResource({
        close: () => {
          attempts += 1;
          if (attempts === 1) throw new Error("close failed");
        },
      }),
      application,
    );
    try {
      process.emit("SIGTERM");
      process.emit("SIGINT");
      await waitFor(() => process.exitCode === 1);
      expect(process.exitCode).toBe(1);
      expect(attempts).toBe(1);
      expect(errors).toEqual([
        {
          message: "Process-owned server shutdown failed.",
          facts: { operation: "server.process_shutdown", reasonCode: "close_failed" },
        },
      ]);
      process.emit("SIGTERM");
      await waitFor(() => attempts === 2);
      expect(attempts).toBe(2);
      expect(errors).toHaveLength(1);
    } finally {
      await server.close().catch(() => undefined);
      process.exitCode = original;
    }
  });

  it("retries a failed final environment close on a later process signal", async () => {
    const original = process.exitCode;
    const closed: string[] = [];
    const storageError = new Error("storage close failed once");
    const sigintListeners = process.listenerCount("SIGINT");
    const sigtermListeners = process.listenerCount("SIGTERM");
    const application = await createTestApplication({
      storageFactory: new FlakyCloseStorageFactory(closed, storageError),
    });
    const server = await runTestServer(Server.atPort(0), application);

    try {
      process.emit("SIGTERM");
      await waitFor(() => closed.length === 1);
      expect(process.listenerCount("SIGINT")).toBe(sigintListeners + 1);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners + 1);

      process.emit("SIGTERM");
      await waitFor(() => closed.length === 2);
      expect(closed).toEqual(["storage", "storage"]);
      expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
    } finally {
      await server.close().catch(() => undefined);
      process.exitCode = original;
    }
  });

  it("releases failed run ownership without installing process signal listeners", async () => {
    const sigintListeners = process.listenerCount("SIGINT");
    const sigtermListeners = process.listenerCount("SIGTERM");
    const occupied = http.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const address = occupied.address();
    if (address === null || typeof address === "string") {
      throw new Error("Test listener did not expose a TCP port.");
    }

    try {
      await expect(runTestServer(Server.atPort(address.port))).rejects.toMatchObject({
        code: "EADDRINUSE",
      });
      expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
    } finally {
      await new Promise<void>((resolve, reject) =>
        occupied.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        }),
      );
    }

    const callerManaged = await startTestServer(Server.atPort(0));
    await callerManaged.close();
  });

  it("allows a run-managed sibling while a caller-managed server is active", async () => {
    const callerManaged = await startTestServer(Server.atPort(0));
    const siblingPort = await unusedPort();

    try {
      const sibling = await runTestServer(Server.atPort(siblingPort));
      expect(sibling.port).toBe(siblingPort);
      await sibling.close();
    } finally {
      await callerManaged.close();
    }
  });

  it("allows a caller-managed sibling while a run-managed server is active", async () => {
    const runManaged = await runTestServer(Server.atPort(0));
    const siblingPort = await unusedPort();

    try {
      const sibling = await startTestServer(Server.atPort(siblingPort));
      expect(sibling.port).toBe(siblingPort);
      await sibling.close();
    } finally {
      await runManaged.close();
    }
  });

  it("keeps a run-managed sibling usable while each Application closes its facilities", async () => {
    const closed: string[] = [];
    const firstApp = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const secondApp = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const first = await runTestServer(Server.atPort(0), firstApp);
    const second = await runTestServer(Server.atPort(0), secondApp);

    await first.close();
    const session = http2.connect(second.baseUrl);
    session.on("error", () => undefined);
    await once(session, "remoteSettings");
    session.close();
    await once(session, "close");
    expect(closed).toEqual(["storage"]);

    await second.close();
    expect(closed).toEqual(["storage", "storage"]);
  });

  it("retries a failed final run-managed environment close without repeating server cleanup", async () => {
    const closed: string[] = [];
    const storageError = new Error("storage close failed once");
    let resourceCloses = 0;
    const application = await createTestApplication({
      storageFactory: new FlakyCloseStorageFactory(closed, storageError),
    });
    const server = await runTestServer(
      Server.atPort(0).addResource({
        close() {
          resourceCloses += 1;
        },
      }),
      application,
    );

    await expect(server.close()).rejects.toMatchObject({
      message: "Application close failed.",
      errors: [{ message: "ServerEnvironment close failed.", errors: [storageError] }],
    });
    expect(resourceCloses).toBe(1);
    await expect(server.close()).resolves.toBeUndefined();
    expect(resourceCloses).toBe(1);
    expect(closed).toEqual(["storage", "storage"]);
  });

  it("serves browser preflight only to configured origins", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
    });

    try {
      const allowed = await fetch(`${server.baseUrl}/spine.client.CommandService/Post`, {
        method: "OPTIONS",
        headers: { origin: "http://127.0.0.1:5173" },
      });
      const forbidden = await fetch(`${server.baseUrl}/spine.client.CommandService/Post`, {
        method: "OPTIONS",
        headers: { origin: "http://localhost:5173" },
      });

      expect(allowed.status).toBe(204);
      expect(allowed.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
      expect(allowed.headers.get("vary")).toBe("Origin");
      expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
      expect(allowed.headers.get("access-control-expose-headers")).toContain("grpc-status");
      expect(forbidden.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it.each(["http://example.test/path", "ftp://example.test", "not an origin"])(
    "rejects a noncanonical browser origin %s",
    async (origin) => {
      await expect(
        openCombined(new Server(), { ...browserGateway(), origins: [origin] }),
      ).rejects.toThrow("canonical HTTP(S) origins");
    },
  );

  it("rejects duplicate browser origins", async () => {
    await expect(
      openCombined(new Server(), {
        ...browserGateway(),
        origins: ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
      }),
    ).rejects.toThrow("unique and non-empty");
  });

  it("rejects an empty browser origin list", async () => {
    await expect(openCombined(new Server(), { ...browserGateway(), origins: [] })).rejects.toThrow(
      "unique and non-empty",
    );
  });

  it("accepts a canonical HTTPS browser origin", async () => {
    const server = await openCombined(new Server(), {
      ...browserGateway(),
      port: 0,
      origins: ["https://chat.example"],
    });
    try {
      const response = await fetch(`${server.baseUrl}/spine.client.CommandService/Post`, {
        method: "OPTIONS",
        headers: { origin: "https://chat.example" },
      });
      expect(response.status).toBe(204);
    } finally {
      await server.close();
    }
  });

  it("formats an IPv6 browser listener URL", async () => {
    const server = await openCombined(new Server(), { ...browserGateway(), host: "::1", port: 0 });
    try {
      expect(server.host).toBe("::1");
      expect(server.baseUrl).toBe(`http://[::1]:${server.port.toString()}`);
    } finally {
      await server.close();
    }
  });

  it("rejects a browser request without an origin", async () => {
    const server = await openCombined(new Server(), { port: 0, ...browserGateway() });
    try {
      const response = await fetch(`${server.baseUrl}/spine.client.CommandService/Post`, {
        method: "POST",
      });
      expect(response.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("routes browser Connect RPCs through its authentication boundary", async () => {
    const server = await openCombined(new Server(), { port: 0, ...browserGateway() });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );

    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173" },
        }),
      ).rejects.toMatchObject({ code: 16 });
    } finally {
      await server.close();
    }
  });

  it("accepts an application type registry for browser request decoding", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      registry: new TypeRegistry([TenantIdSchema]),
    });
    try {
      expect(server.port).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it("enforces the configured browser request-message limit", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      readMaxBytes: 32,
      ...browserGateway(),
    });
    const client = createClient(
      CommandService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      await expect(
        client.post(
          create(CommandSchema, {
            message: { typeUrl: "type.example.test/Large", value: new Uint8Array(128) },
          }),
          { headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" } },
        ),
      ).rejects.toMatchObject({ code: 8 });
    } finally {
      await server.close();
    }
  });

  it("enforces the configured browser response-message limit", async () => {
    const options = {
      ...browserGateway(),
      sessions: {
        resolve: () =>
          Promise.resolve({ principal: { id: "ada" }, expiresAt: create(TimestampSchema) }),
      },
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "x".repeat(128) }),
            timestamp: create(TimestampSchema),
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "x".repeat(128) }),
            timestamp: create(TimestampSchema),
          }),
      },
    };
    const server = await openCombined(new Server(), { port: 0, writeMaxBytes: 32, ...options });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
        }),
      ).rejects.toMatchObject({ code: 8 });
    } finally {
      await server.close();
    }
  });

  it("enforces the configured browser request-message limit over gRPC-Web", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      readMaxBytes: 32,
      ...browserGateway(),
    });
    const client = createClient(
      CommandService,
      createGrpcWebTransport({ baseUrl: server.baseUrl }),
    );
    try {
      await expect(
        client.post(
          create(CommandSchema, {
            message: { typeUrl: "type.example.test/Large", value: new Uint8Array(128) },
          }),
          { headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" } },
        ),
      ).rejects.toMatchObject({ code: 8 });
    } finally {
      await server.close();
    }
  });

  it("enforces the configured browser response-message limit over gRPC-Web", async () => {
    const options = {
      ...browserGateway(),
      sessions: {
        resolve: () =>
          Promise.resolve({ principal: { id: "ada" }, expiresAt: create(TimestampSchema) }),
      },
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "x".repeat(128) }),
            timestamp: create(TimestampSchema),
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "x".repeat(128) }),
            timestamp: create(TimestampSchema),
          }),
      },
    };
    const server = await openCombined(new Server(), { port: 0, writeMaxBytes: 32, ...options });
    const client = createClient(
      AuthenticationService,
      createGrpcWebTransport({ baseUrl: server.baseUrl }),
    );
    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
        }),
      ).rejects.toMatchObject({ code: 8 });
    } finally {
      await server.close();
    }
  });

  it("routes browser gRPC-Web RPCs through its authentication boundary", async () => {
    const server = await openCombined(new Server(), { port: 0, ...browserGateway() });
    const client = createClient(
      AuthenticationService,
      createGrpcWebTransport({ baseUrl: server.baseUrl }),
    );

    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: { origin: "http://127.0.0.1:5173" },
        }),
      ).rejects.toMatchObject({ code: 16 });
    } finally {
      await server.close();
    }
  });

  it("extracts an opaque browser session cookie before gateway admission", async () => {
    const cookies = new OpaqueSessionCookies({
      csrfSecret: new Uint8Array(32).fill(7),
      origins: ["http://127.0.0.1:5173"],
    });
    const sessionId = "a".repeat(43);
    let credential: string | undefined;
    const options = {
      ...browserGateway(),
      cookies,
      sessions: {
        resolve(value: RequestCredential) {
          credential = `${value.kind}:${value.value}`;
          return Promise.resolve(undefined);
        },
      },
    };
    const server = await openCombined(new Server(), { port: 0, ...options });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );

    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: {
            origin: "http://127.0.0.1:5173",
            cookie: cookies
              .issue(sessionId, create(TimestampSchema, { seconds: 100n }))
              .map((value) => value.split(";", 1)[0])
              .join("; "),
            "x-spine-csrf": cookies.csrf(sessionId),
          },
        }),
      ).rejects.toMatchObject({ code: 16 });
      expect(credential).toBe(`cookie:${sessionId}`);
    } finally {
      await server.close();
      await cookies.close();
    }
  });

  it("does not admit malformed bearer or rejected cookie credentials", async () => {
    const cookies = new OpaqueSessionCookies({
      csrfSecret: new Uint8Array(32).fill(8),
      origins: ["http://127.0.0.1:5173"],
    });
    const values: string[] = [];
    const options = {
      ...browserGateway(),
      cookies,
      sessions: {
        resolve(value: RequestCredential) {
          values.push(value.value);
          return Promise.resolve(undefined);
        },
      },
    };
    const server = await openCombined(new Server(), { port: 0, ...options });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      for (const { headers, code } of [
        { headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer one two" }, code: 16 },
        {
          headers: {
            origin: "http://127.0.0.1:5173",
            authorization: "Bearer valid, Bearer other",
            cookie: "broken",
            "x-spine-csrf": "bad",
          },
          code: 13,
        },
      ])
        await expect(
          client.resolveContext(create(ResolveContextRequestSchema), { headers }),
        ).rejects.toMatchObject({ code });
      expect(values).toEqual([]);
    } finally {
      await server.close();
      await cookies.close();
    }
  });

  it("extracts an exact bearer credential before gateway admission", async () => {
    let credential: RequestCredential | undefined;
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      sessions: {
        resolve(value: RequestCredential) {
          credential = value;
          return Promise.resolve(undefined);
        },
      },
    });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      await expect(
        client.resolveContext(create(ResolveContextRequestSchema), {
          headers: {
            origin: "http://127.0.0.1:5173",
            authorization: "Bearer exact-token",
          },
        }),
      ).rejects.toMatchObject({ code: 16 });
      expect(credential).toEqual({ kind: "bearer", value: "exact-token" });
    } finally {
      await server.close();
    }
  });

  it("forces a stalled permitted browser request closed before native cleanup", async () => {
    let admitted = false;
    const closed: string[] = [];
    const options = {
      ...browserGateway(),
      sessions: {
        resolve: () => {
          admitted = true;
          return new Promise<undefined>(() => undefined);
        },
      },
    };
    const server = await openCombined(
      new Server({ resources: [{ close: () => closed.push("native") }] }),
      { port: 0, ...options },
    );
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    const request = client.resolveContext(create(ResolveContextRequestSchema), {
      headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
    });
    const rejected = request.catch(() => undefined);
    try {
      await waitFor(() => admitted);
      await expect(
        Promise.race([
          server.close(),
          delay(1_000).then(() => {
            throw new Error("close timed out");
          }),
        ]),
      ).resolves.toBeUndefined();
      expect(closed).toEqual(["native"]);
    } finally {
      await rejected;
      await server.close().catch(() => undefined);
    }
  });

  it("shares a pending listener drain across a failed browser subscription close", async () => {
    let admitted = false;
    const closed: string[] = [];
    const drain = vi.spyOn(http.Server.prototype, "closeAllConnections");
    const subscriptionClose = vi
      .spyOn(SubscriptionGateway.prototype, "close")
      .mockRejectedValueOnce(new Error("subscription cleanup failed"));
    const server = await openCombined(
      new Server({
        resources: [
          {
            close: () => {
              expect(drain).toHaveBeenCalledTimes(1);
              closed.push("native");
            },
          },
        ],
      }),
      {
        port: 0,
        ...browserGateway(),
        sessions: {
          resolve: () => {
            admitted = true;
            return new Promise<undefined>(() => undefined);
          },
        },
      },
    );
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    const request = client.resolveContext(create(ResolveContextRequestSchema), {
      headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
    });
    const rejected = request.catch(() => undefined);
    try {
      await waitFor(() => admitted);
      await expect(server.close()).rejects.toThrow("subscription cleanup failed");
      const retry = server.close();
      await delay(25);
      expect(closed).toEqual(["native"]);
      await expect(retry).resolves.toBeUndefined();
      expect(closed).toEqual(["native"]);
    } finally {
      subscriptionClose.mockRestore();
      drain.mockRestore();
      await rejected;
      await server.close().catch(() => undefined);
    }
  });

  it("retries a failed browser listener close", async () => {
    const close = vi.spyOn(http.Server.prototype, "close");
    const server = await openCombined(new Server(), { port: 0, ...browserGateway() });
    close.mockImplementationOnce(function (this: http.Server, callback?: (error?: Error) => void) {
      callback?.(new Error("browser listener close failed"));
      return this;
    });
    try {
      await expect(server.close()).rejects.toThrow("browser listener close failed");
      close.mockRestore();
      await expect(server.close()).resolves.toBeUndefined();
    } finally {
      close.mockRestore();
      await server.close().catch(() => undefined);
    }
  });

  it("replaces browser actor and tenant facts with trusted context", async () => {
    const options = {
      ...browserGateway(),
      sessions: {
        resolve: () =>
          Promise.resolve({
            principal: { id: "ada" },
            expiresAt: create(TimestampSchema, { seconds: 10n }),
          }),
      },
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "ada" }),
            timestamp: create(TimestampSchema),
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "ada" }),
            tenant: create(TenantIdSchema, { kind: { case: "value", value: "acme" } }),
            timestamp: create(TimestampSchema),
          }),
      },
    };
    const server = await openCombined(new Server(), { port: 0, ...options });
    const client = createClient(
      AuthenticationService,
      createConnectTransport({ baseUrl: server.baseUrl, httpVersion: "1.1" }),
    );
    try {
      const response = await client.resolveContext(create(ResolveContextRequestSchema), {
        headers: { origin: "http://127.0.0.1:5173", authorization: "Bearer token" },
      });
      expect(response.actor?.value).toBe("ada");
      expect(response.tenant?.kind.value).toBe("acme");
    } finally {
      await server.close();
    }
  });

  it("rolls back the private native server when the public browser port is unavailable", async () => {
    const occupied = await startTestServer(Server.atPort(0));
    const closed: string[] = [];
    try {
      await expect(
        openCombined(new Server({ resources: [{ close: () => closed.push("resource") }] }), {
          port: occupied.port,
          ...browserGateway(),
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(closed).toEqual(["resource"]);
    } finally {
      await occupied.close();
    }
  });

  it("aggregates admitted browser cleanup failures when its listener cannot bind", async () => {
    const occupied = await startTestServer(Server.atPort(0));
    const bindingFailure = new Error("binding cleanup failed");
    const discoveryFailure = new Error("discovery cleanup failed");
    const nativeFailure = new Error("native cleanup failed");
    const bindings = inMemoryBindings();
    const bindingClose = vi.spyOn(bindings, "close").mockRejectedValue(bindingFailure);
    const native = {
      host: "127.0.0.1",
      port: 65534,
      baseUrl: "http://127.0.0.1:65534",
      close: vi.fn().mockRejectedValue(nativeFailure),
    };
    const stopped = vi.fn().mockRejectedValue(discoveryFailure);
    const aborted = vi.fn();

    try {
      const error = await BrowserServer.open(native as never, {
        ...browserGateway(),
        bindings,
        discovery: {
          async watch(publish) {
            publish([new ApplicationNode({ id: "node/a", endpoint: "https://10.0.0.1" })]);
            await Promise.resolve();
            return stopped;
          },
        },
        dynamicManagerFactory: () => ({ abort: aborted }) as never,
        host: "127.0.0.1",
        port: occupied.port,
        readMaxBytes: 1_048_576,
        writeMaxBytes: 1_048_576,
        production: false,
      }).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual(
        expect.arrayContaining([bindingFailure, discoveryFailure, nativeFailure]),
      );
      expect(bindingClose).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledOnce();
      expect(aborted).toHaveBeenCalledOnce();
      expect(native.close).toHaveBeenCalledOnce();
    } finally {
      bindingClose.mockRestore();
      await occupied.close();
    }
  });

  it("releases framework-owned public gateway resources when its listener cannot bind", async () => {
    const occupied = await startTestServer(Server.atPort(0));
    const aborted = vi.fn();

    try {
      await expect(
        BrowserServer.open(undefined, {
          ...publicBrowserGateway(),
          backend: { baseUrl: "https://10.0.0.1" },
          dynamicManagerFactory: () => ({ abort: aborted }) as never,
          host: "127.0.0.1",
          port: occupied.port,
          readMaxBytes: 1_048_576,
          writeMaxBytes: 1_048_576,
          production: false,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });

      expect(aborted).toHaveBeenCalledOnce();
    } finally {
      await occupied.close();
    }
  });

  it.each([
    ["host", { host: " \t" }, "host must not be blank"],
    ["port", { port: -1 }, "port must be an integer"],
    ["read bound", { readMaxBytes: 0 }, "readMaxBytes must be a positive integer"],
    ["write bound", { writeMaxBytes: 0 }, "writeMaxBytes must be a positive integer"],
    ["auth capacity", { maxActiveAuthRequests: 0 }, "maxActiveAuthRequests must be a positive"],
  ] as const)(
    "rejects an invalid browser %s before opening a listener",
    (_name, override, message) => {
      expect(() =>
        BrowserServer.preflight("combined", { ...browserGateway(), ...override }),
      ).toThrow(message);
    },
  );

  it("requires a named durable binding for an authenticated production gateway", () => {
    const bindings = new DurableSubscriptionBindings({
      storageFactory: new InMemoryStorageFactory(),
      namespace: "gateway",
      nextId: () => "subscription",
      cleanup: () => Promise.resolve(),
    });
    const options = {
      ...browserGateway(),
      backend: { baseUrl: "https://backend.example.test" },
      bindings,
      registry: spineCoreRegistry,
    };

    expect(() => {
      BrowserServer.requireDurableBindings(options, true);
    }).not.toThrow();
    (bindings as { namespace: string }).namespace = " ";
    expect(() => {
      BrowserServer.requireDurableBindings(options, true);
    }).toThrow("named durable subscription bindings");
  });

  it.each([
    "not a URL",
    "ftp://backend.example.test",
    "https://backend.example.test/path",
    "https://backend.example.test?query=value",
    "https://backend.example.test#fragment",
    "https://user@backend.example.test",
    "https://user:secret@backend.example.test",
  ])("rejects a noncanonical standalone backend %s", (backend) => {
    expect(() => BrowserServer.backendUrl(backend)).toThrow("canonical HTTP(S) origin");
  });

  it("aborts an overdue browser auth callback with a gateway timeout response", async () => {
    const server = await openCombined(new Server(), {
      port: 0,
      ...browserGateway(),
      authRoutes: [
        {
          method: "POST",
          path: "/auth/timeout",
          origins: ["http://127.0.0.1:5173"],
          maxRequestBytes: 32,
          timeoutMs: 1,
          admission: emptyBrowserAdmission,
          onRequest: () => new Promise<Response>(() => undefined),
        },
      ],
    });

    try {
      const response = await fetch(`${server.baseUrl}/auth/timeout`, {
        method: "POST",
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(response.status).toBe(504);
    } finally {
      await server.close();
    }
  });

  it("retries only the unfinished native close phase behind the browser listener", async () => {
    let attempts = 0;
    const server = await openCombined(
      new Server({
        resources: [
          {
            close: () => {
              attempts += 1;
              if (attempts === 1) throw new Error("close failed");
            },
          },
        ],
      }),
      { port: 0, ...browserGateway() },
    );
    await expect(server.close()).rejects.toThrow("close failed");
    await expect(server.close()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("honors an explicit host and port", async () => {
    const server = await startTestServer(new Server({ host: "127.0.0.1", port: 0 }));

    try {
      expect(server.host).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it("rejects blank hosts before opening a listener", () => {
    expect(() => new Server({ host: "" })).toThrow("Server host must not be blank.");
    expect(() => new Server({ host: " \t " })).toThrow("Server host must not be blank.");
  });

  it("rejects invalid network message bounds before opening a listener", () => {
    for (const value of [0, 1.5, 0x1_0000_0000, Number.NaN]) {
      expect(() => new Server({ readMaxBytes: value })).toThrow(
        "Server readMaxBytes must be an integer from 1 through 4294967295.",
      );
      expect(() => new Server({ writeMaxBytes: value })).toThrow(
        "Server writeMaxBytes must be an integer from 1 through 4294967295.",
      );
    }
  });

  it("closes active HTTP/2 sessions before owned resources", async () => {
    const order: string[] = [];
    observeHttp2Server.mockImplementationOnce((httpServer) => {
      httpServer.on("session", (session) => {
        session.on("close", () => order.push("session"));
      });
    });
    const server = await startTestServer(
      Server.atPort(0).addResource({
        close() {
          order.push("resource");
        },
      }),
    );
    const session = http2.connect(server.baseUrl);
    session.on("error", () => undefined);
    const clientClosed = once(session, "close");
    await once(session, "remoteSettings");

    await server.close();

    expect(order).toEqual(["session", "resource"]);
    await clientClosed;
  });

  it("destroys non-draining HTTP/2 streams and still closes owned resources", async () => {
    const application = await createTestApplication();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected stream test Bounded Context.");
    const closed: string[] = [];
    const server = await startTestServer(
      Server.atPort(0).addResource({
        close() {
          closed.push("resource");
        },
      }),
      application,
    );
    const session = http2.connect(server.baseUrl);
    session.on("error", () => undefined);
    const request = session.request({
      [http2.constants.HTTP2_HEADER_METHOD]: "POST",
      [http2.constants.HTTP2_HEADER_PATH]: "/spine.client.SubscriptionService/Activate",
      [http2.constants.HTTP2_HEADER_CONTENT_TYPE]: "application/connect+proto",
    });
    request.on("error", () => undefined);
    request.on("close", () => closed.push("stream"));
    const streamClosed = once(request, "close");
    await once(session, "remoteSettings");
    request.write(Buffer.from([0]));
    await nextTurn();

    const close = server.close();
    const result = await Promise.race([
      close.then(() => "closed"),
      delay(500).then(() => "timed-out"),
    ]);
    if (result !== "closed") {
      request.close();
      session.destroy();
      await close.catch(() => undefined);
    }
    await streamClosed;

    expect(result).toBe("closed");
    expect(closed).toContain("stream");
    expect(closed).toContain("resource");
    await expect(context.commandBus().post(create(CommandSchema))).rejects.toMatchObject({
      operation: "enqueue",
      state: "closed",
    });
  });

  it("ignores sessions already destroyed before server shutdown", async () => {
    const server = await startTestServer(Server.atPort(0));
    const session = http2.connect(server.baseUrl);
    session.on("error", () => undefined);
    await once(session, "remoteSettings");

    session.destroy();
    await server.close();
  });

  it("attempts all owned resource closes and retries only failed closes", async () => {
    const firstError = new Error("first close failed");
    const closed: string[] = [];
    let firstAttempts = 0;
    const server = await startTestServer(
      Server.atPort(0)
        .addResource({
          close() {
            firstAttempts += 1;
            closed.push("first");
            if (firstAttempts === 1) {
              throw firstError;
            }
          },
        })
        .addResource({
          close() {
            closed.push("second");
          },
        }),
    );

    await expect(server.close()).rejects.toMatchObject({
      errors: [firstError],
      message: "Server close failed while closing listener resources.",
    });
    await expect(server.close()).resolves.toBeUndefined();
    expect(closed).toEqual(["first", "second", "first"]);
  });

  it("ignores non-closeable resources and flattens aggregate close failures", async () => {
    const firstError = new Error("first nested close failed");
    const secondError = new Error("second nested close failed");
    const closed: string[] = [];
    const server = await startTestServer(
      new Server({
        resources: [
          null as unknown as { close(): unknown },
          {} as { close(): unknown },
          {
            close() {
              throw new AggregateError([firstError, secondError], "Nested close failed.");
            },
          },
          {
            close() {
              closed.push("after aggregate");
            },
          },
        ],
      }),
    );

    await expect(server.close()).rejects.toMatchObject({
      errors: [firstError, secondError],
      message: "Server close failed while closing listener resources.",
    });
    expect(closed).toEqual(["after aggregate"]);
  });

  it("closes Bounded Contexts after the Application closes", async () => {
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(BoundedContext.singleTenant("Tasks"))
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected lifecycle test Bounded Context.");
    const server = await Server.atPort(0).setApplication(application).start();

    await server.close();
    await server.close();
    expect(context.stand().stateTypes()).toEqual([]);
    await application.close();

    await expect(context.commandBus().post(create(CommandSchema))).rejects.toMatchObject({
      operation: "enqueue",
      state: "closed",
    });
    expect(() => context.stand().stateTypes()).toThrow("Stand is closed.");
  });

  it("builds Application Bounded Contexts with their environment storage factory", async () => {
    const storageFactory = new TrackingStorageFactory();
    const application = await Application.newBuilder()
      .setServerEnvironment(
        ServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({ storageFactory });
          })
          .build(),
      )
      .add(BoundedContext.singleTenant("Tasks"))
      .build();
    const server = await Server.atPort(0).setApplication(application).start();

    try {
      expect(storageFactory.contextNames()).toContain("Tasks:subscriptions");
    } finally {
      await server.close();
      await application.close();
    }

    expect(storageFactory.storages.every((storage) => !storage.isOpen())).toBe(true);
  });

  it("uses one configured storage factory for every Application Bounded Context", async () => {
    const storageFactory = new TrackingStorageFactory();
    const application = await Application.newBuilder()
      .setServerEnvironment(
        ServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({ storageFactory });
          })
          .build(),
      )
      .add(BoundedContext.singleTenant("Tasks"))
      .add(BoundedContext.singleTenant("Projects"))
      .build();
    const server = await Server.atPort(0).setApplication(application).start();

    try {
      expect(storageFactory.contextNames()).toContain("Tasks:subscriptions");
      expect(storageFactory.contextNames()).toContain("Projects:subscriptions");
    } finally {
      await server.close();
      await application.close();
    }
  });

  it("closes Bounded Contexts built earlier when later Application assembly fails", async () => {
    const storageFactory = new TrackingStorageFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({ storageFactory });
      })
      .build();
    const brokenBuilder = BoundedContext.singleTenant("Broken").addEventDispatcher({
      messageSchemas() {
        throw new Error("Cannot read event schemas.");
      },
      dispatch: () => Promise.resolve(),
    });

    await expect(
      Application.newBuilder()
        .setServerEnvironment(environment)
        .add(BoundedContext.singleTenant("Tasks"))
        .add(brokenBuilder)
        .build(),
    ).rejects.toThrow("Cannot read event schemas.");

    expect(storageFactory.contextNames()).toContain("Tasks:subscriptions");
    expect(storageFactory.storages.every((storage) => !storage.isOpen())).toBe(true);
  });

  it("leaves Application facilities open when its endpoint closes", async () => {
    const closed: string[] = [];
    const application = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const server = await Server.atPort(0).setApplication(application).start();

    await server.close();

    expect(closed).toEqual([]);

    await application.close();

    expect(closed).toEqual(["storage"]);
  });

  it("retries failed environment facility closes without rerunning successful closes", async () => {
    const closed: string[] = [];
    const storageError = new Error("storage close failed once");
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({ storageFactory: new FlakyCloseStorageFactory(closed, storageError) });
      })
      .build();

    await expect(environment.close()).rejects.toMatchObject({
      errors: [storageError],
      message: "ServerEnvironment close failed.",
    });
    await expect(environment.close()).resolves.toBeUndefined();

    expect(closed).toEqual(["storage", "storage"]);
  });

  it("closes configured optional Application environment facilities", async () => {
    const closed: string[] = [];
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({
          delivery: new CloseTrackingCloseable(
            closed,
            "delivery",
          ) satisfies ServerEnvironmentCloseable,
          storageFactory: new CloseTrackingStorageFactory(closed),
        });
      })
      .build();

    await environment.close();
    expect(closed).toEqual(["delivery", "storage"]);
  });

  it("closes endpoint resources before Application facilities and disconnects clients", async () => {
    const closed: string[] = [];
    const application = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const server = await Server.atPort(0)
      .setApplication(application)
      .addResource({
        close() {
          closed.push("resource");
        },
      })
      .start();
    const session = http2.connect(server.baseUrl);
    session.on("error", () => undefined);
    session.on("close", () => closed.push("session"));
    const clientClosed = once(session, "close");
    await once(session, "remoteSettings");

    await server.close();
    // The client close event may follow server-side network and resource cleanup.
    expect(closed.filter((event) => event !== "session")).toEqual(["resource"]);
    await clientClosed;
    await application.close();
    expect(closed.filter((event) => event !== "session")).toEqual(["resource", "storage"]);
    expect(closed.filter((event) => event === "session")).toEqual(["session"]);
  });

  it("cleans up listener resources while another Application remains open", async () => {
    const closed: string[] = [];
    const firstApplication = await createTestApplication({
      storageFactory: new CloseTrackingStorageFactory(closed),
    });
    const first = await Server.atPort(0).setApplication(firstApplication).start();
    const failedApplication = await createTestApplication();

    try {
      await expect(
        Server.atPort(first.port)
          .setApplication(failedApplication)
          .addResource({
            close() {
              closed.push("resource");
            },
          })
          .start(),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });

      expect(closed).toEqual(["resource"]);
      await first.close();
      await firstApplication.close();
      expect(closed).toEqual(["resource", "storage"]);
    } finally {
      await first.close();
      await failedApplication.close();
    }
  });
});

function once(target: NodeJS.EventEmitter, event: string): Promise<void> {
  return new Promise((resolve) => {
    target.once(event, () => {
      resolve();
    });
  });
}

async function unusedPort(): Promise<number> {
  const listener = http.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (address === null || typeof address === "string") {
    throw new Error("Test listener did not expose a TCP port.");
  }
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    }),
  );
  return address.port;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await nextTurn();
  }
  throw new Error("Timed out waiting for signal shutdown.");
}

function browserGateway(): AuthenticatedBrowserServerOptions {
  return {
    origins: ["http://127.0.0.1:5173"],
    sessions: { resolve: () => Promise.resolve(undefined) },
    authorize: () => Promise.resolve(false),
    contexts: {
      resolve: () =>
        Promise.resolve({
          actor: create(UserIdSchema, { value: "test" }),
          timestamp: create(TimestampSchema),
        }),
      resolveContext: () =>
        Promise.resolve({
          actor: create(UserIdSchema, { value: "test" }),
          timestamp: create(TimestampSchema),
        }),
    },
    clock: { now: () => create(TimestampSchema) },
  };
}

function publicBrowserGateway(): PublicBrowserServerOptions {
  return {
    origins: ["http://127.0.0.1:5173"],
    publicAccess: true,
    authorize: () => Promise.resolve(true),
    contexts: {
      resolve: () =>
        Promise.resolve({
          actor: create(UserIdSchema, { value: "public" }),
          timestamp: create(TimestampSchema),
        }),
      resolveContext: () =>
        Promise.resolve({
          actor: create(UserIdSchema, { value: "public" }),
          timestamp: create(TimestampSchema),
        }),
    },
    clock: { now: () => create(TimestampSchema) },
  };
}

function inMemoryBindings(): InMemorySubscriptionBindings {
  return new InMemorySubscriptionBindings({
    nextId: () => globalThis.crypto.randomUUID(),
    dispose: () => Promise.resolve(),
  });
}

class CloseTrackingStorageFactory extends InMemoryStorageFactory {
  readonly #closed: string[];

  constructor(closed: string[]) {
    super();
    this.#closed = closed;
  }

  override close(): Promise<void> {
    this.#closed.push("storage");
    return super.close();
  }
}

class TrackingStorageFactory extends InMemoryStorageFactory {
  readonly contexts: StorageContext[] = [];
  readonly storages: RecordStorage<never, Message>[] = [];

  override createRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    this.contexts.push(context);
    const storage = super.createRecordStorage(context, recordSpec);

    this.storages.push(storage as unknown as RecordStorage<never, Message>);
    return storage;
  }

  contextNames(): readonly string[] {
    return this.contexts.map((context) => context.name);
  }
}

class FlakyCloseStorageFactory extends InMemoryStorageFactory {
  readonly #closed: string[];
  readonly #error: Error;
  #attempts = 0;

  constructor(closed: string[], error: Error) {
    super();
    this.#closed = closed;
    this.#error = error;
  }

  override close(): Promise<void> {
    this.#attempts += 1;
    this.#closed.push("storage");
    if (this.#attempts === 1) {
      return Promise.reject(this.#error);
    }
    return super.close();
  }
}

class CloseTrackingCloseable {
  readonly #closed: string[];
  readonly #label: string;

  constructor(closed: string[], label: string) {
    this.#closed = closed;
    this.#label = label;
  }

  close(): void {
    this.#closed.push(this.#label);
  }
}
