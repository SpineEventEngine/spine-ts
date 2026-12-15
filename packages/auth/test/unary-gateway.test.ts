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

import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AnySchema, TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  ActorContextSchema,
  CommandContextSchema,
  CommandSchema,
  TenantIdSchema,
  UserIdSchema,
  ZoneIdSchema,
} from "@spine-event-engine/proto";
import {
  ResolveContextRequestSchema,
  ResolveContextResponseSchema,
} from "@spine-event-engine/proto/auth";
import { AppQuerySchema, QuerySchema } from "@spine-event-engine/proto/client";
// prettier-ignore
import {
  GetProjectOverview_QuerySchema,
} from "../../server/test-fixtures/generated/repository-routing/project_queries_pb.js";
import { ProjectIdSchema } from "../../server/test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import { AnyPacker } from "@spine-event-engine/core";
import { CreateProjectSchema } from "../../testing/test-fixtures/generated/project_commands_pb.js";
import { describe, expect, it } from "vitest";

import {
  type IncomingRequest,
  type UnaryGatewayRequest,
  type UnaryGatewayOptions,
  UnaryGateway,
  TransportFacts,
} from "../src/index.js";

const clockTimestamp = create(TimestampSchema, { seconds: 101n });
const sessionExpiry = create(TimestampSchema, { seconds: 200n });
const requestedContext = create(ActorContextSchema, {
  actor: { value: "actor-1" },
  tenantId: tenant("tenant-1"),
  timestamp: create(TimestampSchema, { seconds: 1n }),
  zoneId: { value: "Europe/Lisbon" },
  language: 1,
});

function verifyUnaryAdmissionTypes(options: UnaryGatewayOptions): void {
  const { sessions: _sessions, publicAccess: _publicAccess, ...common } = options;
  void [_sessions, _publicAccess];
  // @ts-expect-error Unary admission requires either sessions or public access.
  const neither: UnaryGatewayOptions = common;
  // @ts-expect-error Unary admission does not permit both sessions and public access.
  const both: UnaryGatewayOptions = {
    ...common,
    sessions: { resolve: () => Promise.resolve(undefined) },
    publicAccess: true,
  };
  void [neither, both];
}
void verifyUnaryAdmissionTypes;

function tenant(value: string) {
  return create(TenantIdSchema, { kind: { case: "value", value } });
}

function setup(
  overrides: {
    readonly session?: "missing";
    readonly authorized?: boolean;
    readonly trustedActor?: string;
    readonly trustedTenant?: string;
    readonly maxRequestBytes?: number;
    readonly authorize?: (request: IncomingRequest) => boolean | Promise<boolean>;
    readonly resolve?: (request: IncomingRequest) => void;
    readonly clock?: () => Timestamp;
    readonly forwardReject?: Error;
    readonly forward?: (request: { readonly signal?: AbortSignal }) => Promise<Uint8Array>;
  } = {},
) {
  const calls: string[] = [];
  const forwarded: { service: string; method: string; value: Uint8Array }[] = [];
  const options: UnaryGatewayOptions = {
    maxRequestBytes: overrides.maxRequestBytes ?? 1024,
    sessions: {
      resolve: () => {
        calls.push("session");
        return Promise.resolve(
          overrides.session === "missing"
            ? undefined
            : { principal: { id: "principal" }, expiresAt: sessionExpiry },
        );
      },
    },
    authorize: async (_principal, incoming) => {
      calls.push("authorize");
      return (await overrides.authorize?.(incoming)) ?? overrides.authorized ?? true;
    },
    contexts: {
      resolve: (_principal, incoming) => {
        calls.push("resolve-request");
        overrides.resolve?.(incoming);
        return Promise.resolve({
          actor: create(UserIdSchema, { value: overrides.trustedActor ?? "actor-1" }),
          tenant: tenant(overrides.trustedTenant ?? "tenant-1"),
          timestamp: create(TimestampSchema, { seconds: 2n }),
          zoneId: create(ZoneIdSchema, { value: "Europe/Lisbon" }),
          language: 1,
        });
      },
      resolveContext: () => {
        calls.push("resolve-context");
        return Promise.resolve({
          actor: create(UserIdSchema, { value: "actor-1" }),
          tenant: tenant("tenant-1"),
          timestamp: create(TimestampSchema, { seconds: 2n }),
        });
      },
    },
    clock: { now: overrides.clock ?? (() => clockTimestamp) },
    forward: (request) => {
      calls.push("forward");
      forwarded.push(request);
      if (overrides.forwardReject !== undefined) throw overrides.forwardReject;
      if (overrides.forward !== undefined) return overrides.forward(request);
      return Promise.resolve(new Uint8Array([1]));
    },
  };
  const gateway = new UnaryGateway(options);
  return { calls, forwarded, gateway, options };
}

function request(service: string, method: string, value: Uint8Array): UnaryGatewayRequest {
  return {
    service,
    method,
    value,
    credential: { kind: "bearer" as const, value: "credential-never-forwarded" },
    transport: TransportFacts.from({ service, method }),
  };
}

describe("UnaryGateway", () => {
  it("accepts a request without a configured byte limit", async () => {
    const fixture = setup();
    const { maxRequestBytes: _limit, ...options } = fixture.options;
    void _limit;
    const gateway = new UnaryGateway(options);
    const value = toBinary(ResolveContextRequestSchema, create(ResolveContextRequestSchema));
    const incoming = request("spine.auth.AuthenticationService", "ResolveContext", value);
    await expect(gateway.handle(incoming)).resolves.toMatchObject({ kind: "resolved" });
  });

  it.each([
    ["neither", { sessions: undefined }],
    ["both", { publicAccess: true }],
  ] as const)("rejects %s authenticated/public admission configuration", (_name, override) => {
    const fixture = setup();

    expect(
      () => new UnaryGateway({ ...fixture.options, ...override } as UnaryGatewayOptions),
    ).toThrow("exactly one of sessions or publicAccess");
  });

  it("rejects an authenticated request when no credential was supplied", async () => {
    const fixture = setup();
    const incoming = request(
      "spine.auth.AuthenticationService",
      "ResolveContext",
      toBinary(ResolveContextRequestSchema, create(ResolveContextRequestSchema)),
    );

    await expect(fixture.gateway.handle({ ...incoming, credential: undefined })).resolves.toEqual({
      kind: "rejected",
      reason: "unauthenticated",
    });
    expect(fixture.calls).toEqual([]);
  });

  it("resolves public context without a session expiry", async () => {
    const fixture = setup();
    const gateway = new UnaryGateway({
      ...fixture.options,
      sessions: undefined,
      publicAccess: true,
    } as unknown as UnaryGatewayOptions);

    const result = await gateway.handle({
      ...request(
        "spine.auth.AuthenticationService",
        "ResolveContext",
        toBinary(ResolveContextRequestSchema, create(ResolveContextRequestSchema)),
      ),
      credential: undefined,
    });

    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(fromBinary(ResolveContextResponseSchema, result.value).expiresAt).toBeUndefined();
  });

  it("decodes a Command from the application catalog after asynchronous session resolution", async () => {
    let releaseSession: (() => void) | undefined;
    const seen: unknown[] = [];
    const options = {
      maxRequestBytes: 1024,
      sessions: {
        resolve: () =>
          new Promise<{ principal: { id: string }; expiresAt: Timestamp }>((resolve) => {
            releaseSession = () => {
              resolve({ principal: { id: "principal" }, expiresAt: sessionExpiry });
            };
          }),
      },
      authorize: (_principal: unknown, incoming: IncomingRequest) => {
        seen.push(incoming.kind === "command" ? incoming.message : undefined);
        return Promise.resolve(true);
      },
      contexts: {
        resolve: (_principal: unknown, incoming: IncomingRequest) => {
          seen.push(incoming.kind === "command" ? incoming.message : undefined);
          return Promise.resolve({
            actor: create(UserIdSchema, { value: "actor-1" }),
            tenant: tenant("tenant-1"),
            timestamp: create(TimestampSchema, { seconds: 2n }),
          });
        },
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor-1" }),
            timestamp: create(TimestampSchema),
          }),
      },
      clock: { now: () => clockTimestamp },
      forward: () => Promise.resolve(new Uint8Array([1])),
    };
    const gateway = new UnaryGateway(options);
    const command = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: requestedContext }),
      message: AnyPacker.pack(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-fixed", name: "Fixed" }),
      ),
    });
    const pending = gateway.handle(
      request("spine.client.CommandService", "Post", toBinary(CommandSchema, command)),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseSession?.();

    await expect(pending).resolves.toMatchObject({ kind: "forwarded" });
    expect(seen).toHaveLength(2);
    expect(
      seen.every(
        (message) =>
          (message as { $typeName?: string } | undefined)?.$typeName ===
          CreateProjectSchema.typeName,
      ),
    ).toBe(true);
  });

  it("rejects malformed ResolveContext bytes before session resolution", async () => {
    const { calls, gateway } = setup();
    await expect(
      gateway.handle(
        request("spine.auth.AuthenticationService", "ResolveContext", new Uint8Array([255])),
      ),
    ).resolves.toEqual({ kind: "rejected", reason: "malformed-request" });
    expect(calls).toEqual([]);
  });

  it("decodes catalog-known Command content independently without changing forwarded bytes", async () => {
    let policyMessage: unknown;
    let contextMessage: unknown;
    const command = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: requestedContext }),
      message: AnyPacker.pack(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-application", name: "Application" }),
      ),
    });
    const original = toBinary(CommandSchema, command);
    const { forwarded, gateway } = setup({
      authorize: (incoming) => {
        policyMessage = incoming.kind === "command" ? incoming.message : undefined;
        if (incoming.kind === "command" && incoming.message !== undefined)
          (incoming.message as { name?: unknown }).name = "Mutated";
        return true;
      },
      resolve: (incoming) => {
        contextMessage = incoming.kind === "command" ? incoming.message : undefined;
      },
    });
    await expect(
      gateway.handle(request("spine.client.CommandService", "Post", original)),
    ).resolves.toMatchObject({ kind: "forwarded" });
    expect(policyMessage).toBeDefined();
    expect(contextMessage).toBeDefined();
    expect(contextMessage).not.toBe(policyMessage);
    const [forwardedRequest] = forwarded;
    if (forwardedRequest === undefined) throw new Error("Expected one forwarded request.");
    const forwardedCommand = fromBinary(CommandSchema, forwardedRequest.value);
    expect(forwardedCommand.message).toEqual(command.message);
  });

  it("keeps missing, unknown, and malformed application content undecoded while retaining type URLs", async () => {
    const base = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: requestedContext }),
    });
    const knownTypeUrl = AnyPacker.pack(CreateProjectSchema, create(CreateProjectSchema)).typeUrl;
    for (const entry of [
      { value: toBinary(CommandSchema, base), typeUrl: "" },
      {
        value: toBinary(
          CommandSchema,
          create(CommandSchema, {
            ...base,
            message: create(AnySchema, {
              typeUrl: "type.spine.io/unknown",
              value: new Uint8Array([1]),
            }),
          }),
        ),
        typeUrl: "type.spine.io/unknown",
      },
      {
        value: toBinary(
          CommandSchema,
          create(CommandSchema, {
            ...base,
            message: create(AnySchema, { typeUrl: knownTypeUrl, value: new Uint8Array([255]) }),
          }),
        ),
        typeUrl: knownTypeUrl,
      },
    ]) {
      let message: unknown = "not-called";
      let messageType = "not-called";
      const { gateway } = setup({
        authorize: (incoming) => {
          if (incoming.kind === "command") {
            message = incoming.message;
            messageType = incoming.messageType;
          }
          return true;
        },
      });
      await expect(
        gateway.handle(request("spine.client.CommandService", "Post", entry.value)),
      ).resolves.toMatchObject({ kind: "forwarded" });
      expect(message).toBeUndefined();
      expect(messageType).toBe(entry.typeUrl);
    }
  });
  it("forwards downstream abort capability and cancels noncooperative unary work", async () => {
    let received: AbortSignal | undefined;
    const { gateway } = setup({
      forward: async (request) => {
        received = request.signal;
        await new Promise<void>(() => undefined);
        return new Uint8Array();
      },
    });
    const controller = new AbortController();
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    const pending = gateway.handle({
      ...request("spine.client.CommandService", "Post", command),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();

    await expect(pending).rejects.toThrow("aborted");
    expect(received).toBe(controller.signal);
  });

  it("owns a byte snapshot while session resolution is pending", async () => {
    let releaseSession: (() => void) | undefined;
    const pendingSession = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    const { forwarded } = setup();
    const guarded = new UnaryGateway({
      maxRequestBytes: 1024,
      sessions: {
        resolve: async () => {
          await pendingSession;
          return { principal: { id: "principal" }, expiresAt: sessionExpiry };
        },
      },
      authorize: () => Promise.resolve(true),
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor-1" }),
            tenant: tenant("tenant-1"),
            timestamp: create(TimestampSchema, { seconds: 2n }),
          }),
        resolveContext: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor-1" }),
            tenant: tenant("tenant-1"),
            timestamp: create(TimestampSchema),
          }),
      },
      clock: { now: () => clockTimestamp },
      forward: (entry) => {
        forwarded.push(entry);
        return Promise.resolve(new Uint8Array());
      },
    });
    const result = guarded.handle(request("spine.client.CommandService", "Post", command));
    command.fill(255);
    if (releaseSession === undefined) throw new Error("session release was not captured");
    releaseSession();
    await expect(result).resolves.toMatchObject({ kind: "forwarded" });
    const [firstForward] = forwarded;
    if (firstForward === undefined) throw new Error("expected a forwarded command");
    expect(
      fromBinary(CommandSchema, firstForward.value).context?.actorContext?.actor,
    ).toMatchObject({
      value: "actor-1",
    });
  });

  it("requires a finite non-negative byte bound at construction", () => {
    expect(() => setup({ maxRequestBytes: Number.POSITIVE_INFINITY })).toThrow(
      "maxRequestBytes must be a finite non-negative integer",
    );
    expect(() => setup({ maxRequestBytes: -1 })).toThrow(
      "maxRequestBytes must be a finite non-negative integer",
    );
  });

  it("rejects oversized, malformed, and unknown unary requests before authentication", async () => {
    for (const entry of [
      request("spine.client.CommandService", "Post", new Uint8Array(1025)),
      request("spine.client.QueryService", "Read", new Uint8Array([255])),
      request("spine.client.UnknownService", "Nope", new Uint8Array()),
    ]) {
      const { calls, gateway } = setup();
      await expect(gateway.handle(entry)).resolves.toEqual({
        kind: "rejected",
        reason:
          entry.value.byteLength > 1024
            ? "request-too-large"
            : entry.service === "spine.client.QueryService"
              ? "malformed-request"
              : "unknown-operation",
      });
      expect(calls).toEqual([]);
    }
  });

  it("does not resolve context or forward unauthenticated and denied requests", async () => {
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    for (const overrides of [{ session: "missing" as const }, { authorized: false }]) {
      const { calls, gateway } = setup(overrides);
      await expect(
        gateway.handle(request("spine.client.CommandService", "Post", command)),
      ).resolves.toMatchObject({
        kind: "rejected",
      });
      expect(calls).toEqual(
        overrides.session === "missing" ? ["session"] : ["session", "authorize"],
      );
    }
  });

  it("rejects stale or fabricated actor and tenant hints without forwarding", async () => {
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    for (const overrides of [
      { trustedActor: "another-actor" },
      { trustedTenant: "another-tenant" },
    ]) {
      const { calls, gateway } = setup(overrides);
      await expect(
        gateway.handle(request("spine.client.CommandService", "Post", command)),
      ).resolves.toEqual({
        kind: "rejected",
        reason: "context-stale",
      });
      expect(calls).toEqual(["session", "authorize", "resolve-request"]);
    }
  });

  it("verifies Command identity and forwards its original context once", async () => {
    const command = create(CommandSchema, {
      id: { uuid: "command-1" },
      context: create(CommandContextSchema, { actorContext: requestedContext, targetVersion: 7 }),
      systemProperties: { schedulingTime: create(TimestampSchema, { seconds: 3n }) },
    });
    const { calls, forwarded, gateway } = setup();

    await expect(
      gateway.handle(
        request("spine.client.CommandService", "Post", toBinary(CommandSchema, command)),
      ),
    ).resolves.toEqual({
      kind: "forwarded",
      value: new Uint8Array([1]),
    });

    expect(calls).toEqual(["session", "authorize", "resolve-request", "forward"]);
    const [firstForward] = forwarded;
    if (firstForward === undefined) throw new Error("expected a forwarded command");
    const forwardedCommand = fromBinary(CommandSchema, firstForward.value);
    const restoredCommand = clone(CommandSchema, forwardedCommand);
    restoredCommand.context = command.context;
    expect(toBinary(CommandSchema, restoredCommand)).toEqual(toBinary(CommandSchema, command));
    expect(forwardedCommand).toMatchObject({
      id: { uuid: "command-1" },
      context: {
        actorContext: {
          actor: create(UserIdSchema, { value: "actor-1" }),
          tenantId: { kind: { case: "value", value: "tenant-1" } },
          timestamp: { seconds: 1n },
          zoneId: { value: "Europe/Lisbon" },
          language: 1,
        },
        targetVersion: 7,
      },
      systemProperties: { schedulingTime: { seconds: 3n } },
    });
    expect(forwarded[0]).not.toHaveProperty("credential");
    expect(forwarded).toHaveLength(1);
  });

  it("rewrites Query.Read while preserving every field other than its ActorContext", async () => {
    const query = create(QuerySchema, {
      id: { value: "query-1" },
      target: { type: "type.example.test/Thing", criterion: { case: "includeAll", value: true } },
      context: requestedContext,
      format: { limit: 30 },
    });
    const { calls, forwarded, gateway } = setup();

    await expect(
      gateway.handle(request("spine.client.QueryService", "Read", toBinary(QuerySchema, query))),
    ).resolves.toMatchObject({
      kind: "forwarded",
    });

    expect(calls).toEqual(["session", "authorize", "resolve-request", "forward"]);
    const [firstForward] = forwarded;
    if (firstForward === undefined) throw new Error("expected a forwarded query");
    const forwardedQuery = fromBinary(QuerySchema, firstForward.value);
    expect(toBinary(QuerySchema, { ...forwardedQuery, context: requestedContext })).toEqual(
      toBinary(QuerySchema, query),
    );
    expect(forwardedQuery.context).toMatchObject({ timestamp: { seconds: 2n } });
  });

  it("authorizes and rewrites Execute without changing its packed domain Q", async () => {
    const appQuery = create(AppQuerySchema, {
      id: { value: "query-1" },
      context: requestedContext,
      message: AnyPacker.pack(
        GetProjectOverview_QuerySchema,
        create(GetProjectOverview_QuerySchema, {
          project: create(ProjectIdSchema, { value: "project-1" }),
        }),
      ),
    });
    const { calls, forwarded, gateway } = setup();
    await expect(
      gateway.handle(
        request("spine.client.QueryService", "Execute", toBinary(AppQuerySchema, appQuery)),
      ),
    ).resolves.toMatchObject({ kind: "forwarded" });
    expect(calls).toEqual(["session", "authorize", "resolve-request", "forward"]);
    const entry = forwarded[0];
    expect(entry).toMatchObject({ service: "spine.client.QueryService", method: "Execute" });
    if (entry === undefined) throw new Error("Expected forwarded App Query.");
    const rewritten = fromBinary(AppQuerySchema, entry.value);
    expect(rewritten.message).toEqual(appQuery.message);
    expect(rewritten.context).toMatchObject({ timestamp: { seconds: 2n } });
  });

  it("keeps Execute authentication, authorization, and tenant failures terminal", async () => {
    const appQuery = create(AppQuerySchema, {
      id: { value: "query-denied" },
      context: requestedContext,
      message: AnyPacker.pack(
        GetProjectOverview_QuerySchema,
        create(GetProjectOverview_QuerySchema, {
          project: create(ProjectIdSchema, { value: "project-1" }),
        }),
      ),
    });
    for (const [overrides, reason] of [
      [{ session: "missing" }, "unauthenticated"],
      [{ authorized: false }, "forbidden"],
      [{ trustedTenant: "tenant-2" }, "context-stale"],
    ] as const) {
      const { forwarded, gateway } = setup(overrides);
      await expect(
        gateway.handle(
          request("spine.client.QueryService", "Execute", toBinary(AppQuerySchema, appQuery)),
        ),
      ).resolves.toEqual({ kind: "rejected", reason });
      expect(forwarded).toEqual([]);
    }
  });

  it("forwards detached verified reader and authority facts without credentials", async () => {
    const attributes = { organization: "org-1" };
    const authorityFacts = { role: "reviewer" };
    let forwarded: unknown;
    const fixture = setup();
    const gateway = new UnaryGateway({
      ...fixture.options,
      sessions: {
        resolve: () =>
          Promise.resolve({
            principal: { id: "reader-1", attributes },
            expiresAt: sessionExpiry,
          }),
      },
      contexts: {
        ...fixture.options.contexts,
        resolve: async (principal, incoming, clock) => ({
          ...(await fixture.options.contexts.resolve(principal, incoming, clock)),
          authorityFacts,
        }),
      },
      forward: (request) => {
        forwarded = request;
        return Promise.resolve(new Uint8Array());
      },
    });
    const query = create(QuerySchema, {
      id: { value: "query-1" },
      target: { type: "type.example.test/Thing", criterion: { case: "includeAll", value: true } },
      context: requestedContext,
    });

    await gateway.handle(
      request("spine.client.QueryService", "Read", toBinary(QuerySchema, query)),
    );
    attributes.organization = "changed";
    authorityFacts.role = "changed";
    expect(forwarded).toMatchObject({
      reader: {
        principal: {
          id: "reader-1",
          attributes: { organization: "org-1" },
        },
        authorityFacts: { role: "reviewer" },
      },
    });
    expect(forwarded).not.toHaveProperty("credential");
  });

  it("does not promote the public admission marker or resolver facts to authenticated identity", async () => {
    const fixture = setup();
    let forwarded: unknown;
    const gateway = new UnaryGateway({
      authorize: fixture.options.authorize,
      clock: fixture.options.clock,
      maxRequestBytes: fixture.options.maxRequestBytes,
      publicAccess: true,
      contexts: {
        ...fixture.options.contexts,
        resolve: async (principal, incoming, clock) => ({
          ...(await fixture.options.contexts.resolve(principal, incoming, clock)),
          authorityFacts: { privileged: true },
        }),
      },
      forward: (request) => {
        forwarded = request;
        return Promise.resolve(new Uint8Array());
      },
    });
    const query = create(QuerySchema, {
      id: { value: "query-1" },
      target: { type: "type.example.test/Thing", criterion: { case: "includeAll", value: true } },
      context: requestedContext,
    });

    await gateway.handle({
      ...request("spine.client.QueryService", "Read", toBinary(QuerySchema, query)),
      credential: undefined,
    });
    expect(forwarded).toMatchObject({ reader: {} });
    expect((forwarded as { reader: object }).reader).not.toHaveProperty("principal");
    expect((forwarded as { reader: object }).reader).not.toHaveProperty("authorityFacts");
  });

  it("uses the canonical route and immutable allowlisted transport facts for policy and forwarding", async () => {
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    let policyTransport: unknown;
    let resolverTransport: unknown;
    const { forwarded, gateway } = setup({
      authorize: (incoming) => {
        policyTransport = incoming.transport;
        expect(Object.isFrozen(incoming.transport)).toBe(true);
        expect(Reflect.set(incoming.transport, "method", "Read")).toBe(false);
        return true;
      },
      resolve: (incoming) => {
        resolverTransport = incoming.transport;
      },
    });

    const mismatchedTransport = {
      ...TransportFacts.from({ service: "spine.client.QueryService", method: "Read" }),
      credential: "discarded-runtime-extra",
    };
    await gateway.handle({
      ...request("spine.client.CommandService", "Post", command),
      transport: mismatchedTransport,
    });

    expect(policyTransport).toEqual({
      service: "spine.client.CommandService",
      method: "Post",
    });
    expect(resolverTransport).toEqual({
      service: "spine.client.CommandService",
      method: "Post",
    });
    expect(resolverTransport).not.toBe(policyTransport);
    expect(forwarded[0]).toMatchObject({ service: "spine.client.CommandService", method: "Post" });
  });

  it("isolates mutable collaborator views and preserves the Command creation context", async () => {
    const command = create(CommandSchema, {
      id: { uuid: "original" },
      context: create(CommandContextSchema, { actorContext: requestedContext }),
    });
    const unknownField = new Uint8Array([0xa0, 0x06, 0x01]);
    const wire = new Uint8Array([...toBinary(CommandSchema, command), ...unknownField]);
    const timestamps = [
      create(TimestampSchema, { seconds: 101n }),
      create(TimestampSchema, { seconds: 102n }),
    ];
    const { forwarded, gateway } = setup({
      authorize: (incoming) => {
        if (incoming.kind === "command" && incoming.requestedContext.actor !== undefined)
          incoming.requestedContext.actor.value = "mutated";
        return true;
      },
      resolve: (incoming) => {
        if (incoming.kind === "command" && incoming.command.id !== undefined)
          incoming.command.id.uuid = "mutated";
      },
      clock: () => {
        const timestamp = timestamps.shift();
        if (timestamp === undefined) throw new Error("expected a clock timestamp");
        return timestamp;
      },
    });

    await expect(
      gateway.handle(request("spine.client.CommandService", "Post", wire)),
    ).resolves.toMatchObject({
      kind: "forwarded",
    });

    const [firstForward] = forwarded;
    if (firstForward === undefined) throw new Error("expected a forwarded command");
    const forwardedCommand = fromBinary(CommandSchema, firstForward.value);
    expect(forwardedCommand.id).toMatchObject({ uuid: "original" });
    expect(forwardedCommand.context).toMatchObject({
      actorContext: { timestamp: { seconds: 1n } },
    });
    expect(Array.from(firstForward.value).slice(-3)).toEqual(Array.from(unknownField));
  });

  it("does not retry forwarding or begin later work after a collaborator rejects", async () => {
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    const forwardFailure = new Error("backend unavailable");
    const { calls, gateway } = setup({ forwardReject: forwardFailure });

    await expect(
      gateway.handle(request("spine.client.CommandService", "Post", command)),
    ).rejects.toBe(forwardFailure);
    expect(calls).toEqual(["session", "authorize", "resolve-request", "forward"]);
  });

  it("propagates collaborator failures without starting later work or retrying", async () => {
    const command = toBinary(
      CommandSchema,
      create(CommandSchema, {
        context: create(CommandContextSchema, { actorContext: requestedContext }),
      }),
    );
    for (const stage of ["session", "authorize", "resolve-request"] as const) {
      const failure = new Error(`${stage} failed`);
      const calls: string[] = [];
      const gateway = new UnaryGateway({
        maxRequestBytes: 1024,
        sessions: {
          resolve: () => {
            calls.push("session");
            if (stage === "session") throw failure;
            return Promise.resolve({ principal: { id: "principal" }, expiresAt: sessionExpiry });
          },
        },
        authorize: () => {
          calls.push("authorize");
          if (stage === "authorize") throw failure;
          return Promise.resolve(true);
        },
        contexts: {
          resolve: () => {
            calls.push("resolve-request");
            if (stage === "resolve-request") throw failure;
            return Promise.resolve({
              actor: create(UserIdSchema, { value: "actor-1" }),
              tenant: tenant("tenant-1"),
              timestamp: create(TimestampSchema, { seconds: 2n }),
            });
          },
          resolveContext: () =>
            Promise.resolve({
              actor: create(UserIdSchema, { value: "actor-1" }),
              timestamp: create(TimestampSchema),
            }),
        },
        clock: { now: () => clockTimestamp },
        forward: () => {
          calls.push("forward");
          return Promise.resolve(new Uint8Array());
        },
      });
      await expect(
        gateway.handle(request("spine.client.CommandService", "Post", command)),
      ).rejects.toBe(failure);
      expect(calls).toEqual(
        stage === "session"
          ? ["session"]
          : stage === "authorize"
            ? ["session", "authorize"]
            : ["session", "authorize", "resolve-request"],
      );
    }
  });

  it("returns informational context after session validation without forwarding", async () => {
    const { calls, gateway } = setup();
    const result = await gateway.handle(
      request(
        "spine.auth.AuthenticationService",
        "ResolveContext",
        toBinary(ResolveContextRequestSchema, create(ResolveContextRequestSchema)),
      ),
    );

    expect(result).toMatchObject({ kind: "resolved" });
    expect(
      result.kind === "resolved" && fromBinary(ResolveContextResponseSchema, result.value),
    ).toMatchObject({
      actor: { value: "actor-1" },
      tenant: { kind: { case: "value", value: "tenant-1" } },
      expiresAt: { seconds: 200n },
    });
    expect(calls).toEqual(["session", "resolve-context"]);
  });

  it("stops ResolveContext when its resolver rejects", async () => {
    const failure = new Error("resolve context failed");
    const calls: string[] = [];
    const gateway = new UnaryGateway({
      maxRequestBytes: 1024,
      sessions: {
        resolve: () => {
          calls.push("session");
          return Promise.resolve({ principal: { id: "principal" }, expiresAt: sessionExpiry });
        },
      },
      authorize: () => {
        calls.push("authorize");
        return Promise.resolve(true);
      },
      contexts: {
        resolve: () =>
          Promise.resolve({
            actor: create(UserIdSchema, { value: "actor-1" }),
            timestamp: create(TimestampSchema),
          }),
        resolveContext: () => {
          calls.push("resolve-context");
          throw failure;
        },
      },
      clock: { now: () => clockTimestamp },
      forward: () => {
        calls.push("forward");
        return Promise.resolve(new Uint8Array());
      },
    });
    await expect(
      gateway.handle(
        request("spine.auth.AuthenticationService", "ResolveContext", new Uint8Array()),
      ),
    ).rejects.toBe(failure);
    expect(calls).toEqual(["session", "resolve-context"]);
  });
});
