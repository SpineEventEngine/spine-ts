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

import { create, toBinary, type Message } from "@bufbuild/protobuf";
import {
  AnySchema,
  BoolValueSchema,
  BytesValueSchema,
  EnumValueSchema,
  FieldMaskSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  TimestampSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import {
  Code,
  ConnectError,
  type Interceptor,
  type Transport,
  type UnaryRequest,
  type UnaryResponse,
} from "@connectrpc/connect";
import { AnyPacker } from "@spine-event-engine/base";
import { Time } from "@spine-event-engine/time";
import { Validate } from "@spine-event-engine/validation";
import {
  AckSchema,
  ActorContextSchema,
  CommandIdSchema,
  ErrorSchema,
  EventContextSchema,
  EventIdSchema,
  type EventId,
  EventSchema,
  ResponseSchema,
  StatusSchema,
  TenantIdSchema,
  UserIdSchema,
  ZoneIdSchema,
  type Command,
} from "@spine-event-engine/proto";
import {
  QueryResponseSchema,
  type AppQuery,
  AppQueryResponseSchema,
  EntityStateWithVersionSchema,
  QueryIdSchema,
  type Query,
  QuerySchema,
  ResponseFormatSchema,
  EventUpdatesSchema,
  SubscriptionSchema,
  SubscriptionIdSchema,
  SubscriptionValidationError,
  SubscriptionUpdateSchema,
  type SubscriptionUpdate,
  EntityUpdatesSchema,
  EntityStateUpdateSchema,
  IdFilterSchema,
  TargetFiltersSchema,
  type EntityStateUpdate,
  type Subscription,
  TopicIdSchema,
  TargetSchema,
  type Topic,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  Client,
  ClientProtocolError,
  eq,
  event,
  state,
  SubscriptionActivationTimeoutError,
  type BrowserClientOptions,
  type AppQueryClientResponse,
  type CreateSubscriptionOptions,
  type SubscriptionLifecycle,
  type SubscriptionRetryPolicy,
} from "../src/index.js";
import {
  ProjectOverviewSchema,
  ProjectEnvelopeSchema,
  ProjectProfileViewSchema,
  ProjectSchema,
  ProjectWorkflowSchema,
} from "../../server/test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  ProjectCreatedSchema,
  ProjectRegisteredSchema,
} from "../../server/test-fixtures/generated/repository-routing/project_events_pb.js";
import { CreateProjectSchema } from "../../server/test-fixtures/generated/repository-routing/project_commands_pb.js";
import "../../server/test-fixtures/generated/proto-module.js";
import {
  DecimalProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
  UInt32WrappedProjectSchema,
  UInt64WrappedProjectSchema,
} from "../../core/test-fixtures/generated/identity_states_pb.js";
import {
  GetProjectOverview_QuerySchema,
  GetProjectOverview_ResponseSchema,
  type GetProjectOverview_Query,
  type GetProjectOverview_Response,
} from "../../server/test-fixtures/generated/repository-routing/project_queries_pb.js";
// prettier-ignore
import {
  GetProjectOverview,
} from "../../server/test-fixtures/generated/repository-routing/project_queries_app_query.js";
import {
  ProjectIdSchema,
  type ProjectId,
} from "../../server/test-fixtures/generated/repository-routing/project_identifiers_pb.js";
// prettier-ignore
import {
  RegisteredProjectSchema,
} from "../../server/test-fixtures/generated/repository-routing/project_states_pb.js";
// prettier-ignore
import {
  ProjectOverviewQuery,
} from "../../server/test-fixtures/generated/entity-metadata/project_states_query.js";

const browserFactories = vi.hoisted(() => ({
  connect: vi.fn(),
  grpcWeb: vi.fn(),
}));
const eventSubscription = { kind: "event" } as const;

vi.mock("@connectrpc/connect-web", () => ({
  createConnectTransport: browserFactories.connect,
  createGrpcWebTransport: browserFactories.grpcWeb,
}));

describe("Client", () => {
  it("infers Event and Entity identifiers from generated message schemas", () => {
    const eventTarget = event(ProjectCreatedSchema);
    const stringState = state(ProjectOverviewSchema);
    const messageState = state(RegisteredProjectSchema);
    const anyState = state(ProjectEnvelopeSchema);
    expect(eventTarget.schemas[0]).toBe(ProjectCreatedSchema);
    expect(stringState.schema).toBe(ProjectOverviewSchema);
    expect(messageState.schema).toBe(RegisteredProjectSchema);
    expect(anyState.schema).toBe(ProjectEnvelopeSchema);
    expectTypeOf<Parameters<typeof eventTarget.byId>[0]>().toEqualTypeOf<EventId>();
    expectTypeOf<Parameters<typeof stringState.byId>[0]>().toEqualTypeOf<string>();
    expectTypeOf<Parameters<typeof messageState.byId>[0]>().toEqualTypeOf<ProjectId>();
    expectTypeOf<Parameters<typeof anyState.byId>[0]>().toEqualTypeOf<Any>();
  });

  it("rejects unrelated fields and empty Event IDs before an RPC", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    expect(() => event(ProjectCreatedSchema).byId(create(EventIdSchema))).toThrow(TypeError);
    expect(() => event(ProjectCreatedSchema).where(eq(ProjectSchema.field.archived, true))).toThrow(
      TypeError,
    );
    expect(() =>
      state(ProjectOverviewSchema).where(eq(ProjectCreatedSchema.field.name, "wrong schema")),
    ).toThrow(TypeError);
    expect(calls).toEqual([]);
    await client.close();
  });

  it("rejects a value with the wrong scalar type before an RPC", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const request = client.asGuest();
    for (const receptor of [
      state(ProjectOverviewSchema)
        .where(eq(ProjectOverviewSchema.field.priority, "seven"))
        .observe(() => undefined),
      state(ProjectSchema)
        .where(eq(ProjectSchema.field.archived, "false"))
        .observe(() => undefined),
      state(ProjectOverviewSchema)
        .where(eq(ProjectOverviewSchema.field.name, 7))
        .observe(() => undefined),
      state(ProjectOverviewSchema)
        .where(eq(ProjectOverviewSchema.field.priority, 7.5))
        .observe(() => undefined),
      state(ProjectProfileViewSchema)
        .where(eq(ProjectProfileViewSchema.field.fingerprint, "not bytes"))
        .observe(() => undefined),
      state(ProjectWorkflowSchema)
        .byId(42 as never)
        .observe(() => undefined),
    ]) {
      await expect(request.createSubscription([receptor])).rejects.toThrow(TypeError);
    }
    await expect(
      request.createSubscription([
        state(RegisteredProjectSchema)
          .byId(create(UserIdSchema, { value: "wrong-id" }) as never)
          .observe(() => undefined),
      ]),
    ).rejects.toThrow(TypeError);
    await expect(
      request.createSubscription([
        state(ProjectProfileViewSchema)
          .where(eq(ProjectProfileViewSchema.field.tags, ["wrong-operator"]))
          .observe(() => undefined),
      ]),
    ).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
    await client.close();
  });

  it("rejects non-column recovery filters at both callback entry points", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const request = client.asGuest();
    const selected = state(ProjectSchema)
      .where(eq(ProjectSchema.field.archived, false))
      .observe(() => undefined)
      .onResynchronization(() => undefined);
    await expect(request.createSubscription([selected])).rejects.toThrow(
      /archived.*not a queryable column/,
    );
    await expect(
      request.postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "no-query", name: "No Query" }),
        [selected],
      ),
    ).rejects.toThrow(/archived.*not a queryable column/);
    expect(calls).toEqual([]);
    await client.close();
  });

  it("requires observe callbacks before acquiring either callback handle", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const request = client.asGuest();
    for (const receptor of [
      event(ProjectCreatedSchema),
      state(ProjectOverviewSchema).whenNoLongerMatching(() => undefined),
      state(ProjectOverviewSchema).onResynchronization(() => undefined),
    ]) {
      await expect(request.createSubscription([receptor])).rejects.toThrow(/observe/);
      await expect(
        request.postAndSubscribe(
          CreateProjectSchema,
          create(CreateProjectSchema, { id: "missing-observe", name: "Missing" }),
          [receptor],
        ),
      ).rejects.toThrow(/observe/);
    }
    await expect(
      request.postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "empty-target", name: "Empty" }),
        [],
      ),
    ).rejects.toThrow(/one or more receptor targets/);
    await expect(
      request.createSubscription([
        event(ProjectCreatedSchema).observe(() => undefined),
        ProjectCreatedSchema as never,
      ]),
    ).rejects.toThrow(/one or more receptor targets/);
    expect(calls).toEqual([]);
    await client.close();
  });

  it("delivers decoded Events to the matching receptor in one Topic", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const received: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "receptors" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const scope = client.asGuest();
    const selected = event(ProjectCreatedSchema).observe((event) => {
      received.push(event.name);
    });
    const handle = await scope.createSubscription([
      selected,
      event(ProjectRegisteredSchema).observe((event) => {
        received.push(event.name);
      }),
    ]);
    selected.where(eq(ProjectCreatedSchema.field.name, "late change"));
    selected.observe(() => {
      received.push("late callback");
    });
    await handle.activate();
    expect(wire?.topic?.target).toHaveLength(2);
    expect(wire?.topic?.target[0]?.criterion.case).toBe("includeAll");
    pending.resolve({
      ...projectOutcome(requireValue(wire, "receptor wire"), "matched"),
      targetIndex: 0,
    });
    await vi.waitFor(() => {
      expect(received).toEqual(["matched"]);
    });
    await handle.cancel();
    await client.close();
  });

  it("counts the first Event on receipt while its callback is still running", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const overdue = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "slow-callback" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        event(ProjectCreatedSchema).observe(async () => {
          started.resolve(undefined);
          await finish.promise;
        }),
      ],
      { firstUpdateTimeoutMs: 10, onFirstUpdateTimeout: overdue },
    );
    await handle.activate();
    pending.resolve(projectOutcome(requireValue(wire, "slow callback wire"), "first"));
    await started.promise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(overdue).not.toHaveBeenCalled();
    finish.resolve(undefined);
    await handle.cancel();
    await client.close();
  });

  it("keeps the first-update timer running after an empty live Event batch", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const overdue = vi.fn();
    const delivered = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "empty-live" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client
      .asGuest()
      .createSubscription([event(ProjectCreatedSchema).observe(delivered)], {
        firstUpdateTimeoutMs: 10,
        onFirstUpdateTimeout: overdue,
      });
    await handle.activate();
    pending.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "empty live wire"),
        update: { case: "eventUpdates", value: create(EventUpdatesSchema) },
      }),
    );
    await vi.waitFor(() => {
      expect(overdue).toHaveBeenCalledOnce();
    });
    expect(delivered).not.toHaveBeenCalled();
    await handle.cancel();
    await client.close();
  });

  it("treats malformed Event bytes as a stream failure before callback handling", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const delivered = vi.fn();
    const consuming = vi.fn();
    const streaming = vi.fn(() => {
      throw new Error("stream notice failed");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "bad-event-bytes" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client
      .asGuest()
      .createSubscription([event(ProjectCreatedSchema).observe(delivered)], {
        onConsumingError: consuming,
        onStreamingError: streaming,
      });
    await handle.activate();
    const update = projectOutcome(requireValue(wire, "malformed Event wire"), "invalid");
    if (update.update.case !== "eventUpdates") throw new Error("Expected Event update.");
    const packed = update.update.value.event[0]?.message;
    if (packed === undefined) throw new Error("Expected Event payload.");
    packed.value = new Uint8Array([0xff]);
    pending.resolve(update);
    await vi.waitFor(() => {
      expect(streaming).toHaveBeenCalledOnce();
    });
    await vi.waitFor(() => {
      expect(logged).toHaveBeenCalledOnce();
    });
    expect(logged.mock.calls[0]?.[0]).toMatchObject({ message: "stream notice failed" });
    expect(consuming).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    await handle.cancel();
    await client.close();
    logged.mockRestore();
  });

  it("rejects malformed state bytes even without an observe callback", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const consuming = vi.fn();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "bad-state-bytes" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        state(ProjectOverviewSchema)
          .observe(() => undefined)
          .whenNoLongerMatching(() => undefined),
      ],
      { onConsumingError: consuming },
    );
    await handle.activate();
    const malformed = AnyPacker.pack(
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, { id: "id" }),
    );
    malformed.value = new Uint8Array([0xff]);
    pending.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "malformed state wire"),
        update: {
          case: "entityUpdates",
          value: create(EntityUpdatesSchema, {
            update: [
              create(EntityStateUpdateSchema, {
                id: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "id" })),
                kind: { case: "state", value: malformed },
              }),
            ],
          }),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(logged).toHaveBeenCalledOnce();
    });
    expect(logged.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(consuming).not.toHaveBeenCalled();
    await handle.cancel();
    await client.close();
    logged.mockRestore();
  });

  it.each([
    [
      "Event target receives state",
      "event",
      (wire: Subscription) => stateOutcome(wire, create(EntityStateUpdateSchema)),
    ],
    [
      "Event payload is absent",
      "event",
      (wire: Subscription) =>
        create(SubscriptionUpdateSchema, {
          subscription: wire,
          update: {
            case: "eventUpdates",
            value: create(EventUpdatesSchema, {
              event: [create(EventSchema, { id: create(EventIdSchema, { value: "missing" }) })],
            }),
          },
        }),
    ],
    [
      "Event payload has another Event type",
      "event",
      (wire: Subscription) =>
        create(SubscriptionUpdateSchema, {
          subscription: wire,
          update: {
            case: "eventUpdates",
            value: create(EventUpdatesSchema, {
              event: [
                create(EventSchema, {
                  id: create(EventIdSchema, { value: "wrong" }),
                  message: AnyPacker.pack(ProjectRegisteredSchema, create(ProjectRegisteredSchema)),
                }),
              ],
            }),
          },
        }),
    ],
    [
      "state target receives Event",
      "state",
      (wire: Subscription) => projectOutcome(wire, "wrong-kind"),
    ],
    [
      "state payload has another Entity type",
      "state",
      (wire: Subscription) =>
        stateOutcome(
          wire,
          create(EntityStateUpdateSchema, {
            kind: {
              case: "state",
              value: AnyPacker.pack(ProjectSchema, create(ProjectSchema, { id: "wrong" })),
            },
          }),
        ),
    ],
    [
      "state update kind is absent",
      "state",
      (wire: Subscription) =>
        stateOutcome(
          wire,
          create(EntityStateUpdateSchema, {
            id: AnyPacker.pack(
              StringValueSchema,
              create(StringValueSchema, { value: "missing-kind" }),
            ),
          }),
        ),
    ],
    [
      "removed state ID is absent",
      "state",
      (wire: Subscription) =>
        stateOutcome(
          wire,
          create(EntityStateUpdateSchema, {
            kind: { case: "noLongerMatching", value: true },
          }),
        ),
    ],
    [
      "removed state ID has another scalar type",
      "state",
      (wire: Subscription) =>
        stateOutcome(
          wire,
          create(EntityStateUpdateSchema, {
            id: AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 3 })),
            kind: { case: "noLongerMatching", value: true },
          }),
        ),
    ],
  ] as const)("terminates when %s", async (_name, kind, makeUpdate) => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const delivered = vi.fn();
    const consuming = vi.fn();
    const streaming = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "invalid-indexed-update" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const receptor =
      kind === "event"
        ? event(ProjectCreatedSchema).observe(delivered)
        : state(ProjectOverviewSchema).observe(delivered).whenNoLongerMatching(delivered);
    const handle = await client.asGuest().createSubscription([receptor], {
      onStreamingError: streaming,
      onConsumingError: consuming,
    });
    await handle.activate();
    pending.resolve(makeUpdate(requireValue(wire, "invalid indexed wire")));
    await vi.waitFor(() => {
      expect(streaming).toHaveBeenCalledOnce();
    });
    expect(streaming.mock.calls[0]?.[0]).toBeInstanceOf(ClientProtocolError);
    expect(delivered).not.toHaveBeenCalled();
    expect(consuming).not.toHaveBeenCalled();
    await handle.cancel();
    await client.close();
  });

  it("shares one Event target across callbacks for the same selected Event", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const received: string[] = [];
    const errors: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "shared-event" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        event(ProjectCreatedSchema, ProjectCreatedSchema)
          .observe(() => {
            throw new Error("first failed");
          })
          .observe(() => {
            received.push("first");
          }),
        event(ProjectCreatedSchema).observe(() => {
          received.push("second");
        }),
      ],
      {
        onConsumingError: (error) => {
          errors.push(error.message);
        },
      },
    );
    await handle.activate();
    expect(wire?.topic?.target).toHaveLength(1);
    pending.resolve(projectOutcome(requireValue(wire, "shared Event wire"), "shared"));
    await vi.waitFor(() => {
      expect(received).toEqual(["first", "second"]);
    });
    expect(errors).toEqual(["first failed"]);
    await handle.cancel();
    await client.close();
  });

  it("continues grouped Event callbacks after one consumer fails", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const received: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "grouped-errors" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        event(ProjectCreatedSchema).observe(() => {
          const rejected = Promise.withResolvers<never>();
          rejected.reject("consumer failed");
          return rejected.promise;
        }),
        event(ProjectCreatedSchema).observe(() => {
          received.push("second callback");
        }),
      ],
      {
        onConsumingError: (error) => {
          received.push(error.message);
        },
      },
    );
    await handle.activate();
    pending.resolve(projectOutcome(requireValue(wire, "grouped error wire"), "grouped"));
    await vi.waitFor(() => {
      expect(received).toEqual(["consumer failed", "second callback"]);
    });
    await handle.cancel();
    await client.close();
  });

  it("logs a callback failure when no consuming-error callback is configured", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "default-error" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    try {
      const handle = await client.asGuest().createSubscription([
        event(ProjectCreatedSchema).observe(() => {
          throw new Error("default callback failed");
        }),
      ]);
      await handle.activate();
      pending.resolve(projectOutcome(requireValue(wire, "default error wire"), "default"));
      await vi.waitFor(() => {
        expect(logged).toHaveBeenCalledOnce();
      });
      expect(logged.mock.calls[0]?.[0]).toMatchObject({ message: "default callback failed" });
      await handle.cancel();
    } finally {
      logged.mockRestore();
      await client.close();
    }
  });

  it("decodes state updates and typed removal IDs from a mixed Topic", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const states: string[] = [];
    const removed: string[] = [];
    const errors: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "mixed" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const scope = client.asGuest();
    const handle = await scope.createSubscription(
      [
        event(ProjectCreatedSchema).observe(() => undefined),
        state(ProjectOverviewSchema)
          .byId("project-1")
          .observe(() => {
            throw new Error("state failed");
          })
          .observe((state) => {
            states.push(state.name);
          })
          .whenNoLongerMatching(() => {
            throw new Error("removal failed");
          })
          .whenNoLongerMatching((id) => {
            removed.push(id);
          }),
      ],
      {
        onConsumingError: (error) => {
          errors.push(error.message);
        },
      },
    );
    await handle.activate();
    expect(wire?.topic?.target).toHaveLength(2);
    pending.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "mixed wire"),
        targetIndex: 1,
        update: {
          case: "entityUpdates",
          value: create(EntityUpdatesSchema, {
            update: [
              create(EntityStateUpdateSchema, {
                id: AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "project-1" }),
                ),
                kind: {
                  case: "state",
                  value: AnyPacker.pack(
                    ProjectOverviewSchema,
                    create(ProjectOverviewSchema, { id: "project-1", name: "Current" }),
                  ),
                },
              }),
              create(EntityStateUpdateSchema, {
                id: AnyPacker.pack(
                  StringValueSchema,
                  create(StringValueSchema, { value: "project-1" }),
                ),
                kind: { case: "noLongerMatching", value: true },
              }),
            ],
          }),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(states).toEqual(["Current"]);
    });
    await vi.waitFor(() => {
      expect(removed).toEqual(["project-1"]);
    });
    expect(errors).toEqual(["state failed", "removal failed"]);
    await handle.cancel();
    await client.close();
  });

  it("decodes wrapper, decimal, and enum removals to generated state ID values", async () => {
    let wire: Subscription | undefined;
    const pending = Array.from({ length: 4 }, () => Promise.withResolvers<SubscriptionUpdate>());
    const removed: unknown[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "typed-ids" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () =>
          (async function* () {
            for (const next of pending) yield await next.promise;
            await new Promise<never>(() => undefined);
          })(),
      ),
    });
    const high32 = 0xffff_ffff;
    const high64 = (1n << 64n) - 1n;
    const handle = await client.asGuest().createSubscription([
      state(UInt32WrappedProjectSchema)
        .byId(high32)
        .observe(() => undefined)
        .whenNoLongerMatching((id) => {
          removed.push(id);
        }),
      state(UInt64WrappedProjectSchema)
        .byId(high64)
        .observe(() => undefined)
        .whenNoLongerMatching((id) => {
          removed.push(id);
        }),
      state(DecimalProjectSchema)
        .byId(String(high64))
        .observe(() => undefined)
        .whenNoLongerMatching((id) => {
          removed.push(id);
        }),
      state(PhaseProjectSchema)
        .byId(ProjectPhase.REVIEWING)
        .observe(() => undefined)
        .whenNoLongerMatching((id) => {
          removed.push(id);
        }),
    ]);
    await handle.activate();
    const ids = [
      AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: high32 })),
      AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: high64 })),
      AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: high64 })),
      AnyPacker.pack(EnumValueSchema, create(EnumValueSchema, { name: "REVIEWING", number: 2 })),
    ];
    for (const [index, next] of pending.entries()) {
      next.resolve(
        create(SubscriptionUpdateSchema, {
          subscription: requireValue(wire, "typed ID wire"),
          targetIndex: index,
          update: {
            case: "entityUpdates",
            value: create(EntityUpdatesSchema, {
              update: [{ id: ids[index], kind: { case: "noLongerMatching", value: true } }],
            }),
          },
        }),
      );
    }
    await vi.waitFor(() => {
      expect(removed).toEqual([high32, high64, String(high64), ProjectPhase.REVIEWING]);
    });
    await handle.cancel();
    await client.close();
  });

  it("delivers an Any-valued Entity ID without wrapping its payload again", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const invalid = Promise.withResolvers<SubscriptionUpdate>();
    const removed: unknown[] = [];
    const failures: Error[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "any-id" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () =>
          (async function* () {
            yield await pending.promise;
            yield await invalid.promise;
          })(),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        state(ProjectEnvelopeSchema)
          .observe(() => undefined)
          .whenNoLongerMatching((id) => {
            removed.push(id);
          }),
      ],
      {
        onStreamingError: (error) => {
          failures.push(error);
        },
      },
    );
    await handle.activate();
    const id = AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: "any-project" }));
    pending.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "Any ID wire"),
        update: {
          case: "entityUpdates",
          value: create(EntityUpdatesSchema, {
            update: [
              create(EntityStateUpdateSchema, {
                id,
                kind: { case: "noLongerMatching", value: true },
              }),
            ],
          }),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(removed).toHaveLength(1);
    });
    expect(removed[0]).toBe(id);
    invalid.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "Any ID wire"),
        update: {
          case: "entityUpdates",
          value: create(EntityUpdatesSchema, {
            update: [
              create(EntityStateUpdateSchema, {
                id: create(AnySchema),
                kind: { case: "noLongerMatching", value: true },
              }),
            ],
          }),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    expect(failures[0]).toBeInstanceOf(ClientProtocolError);
    expect(removed).toHaveLength(1);
    await handle.cancel();
    await client.close();
  });

  it.each([
    [
      "message",
      RegisteredProjectSchema,
      AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: "typed-removed" })),
      create(ProjectIdSchema, { value: "typed-removed" }),
    ],
    [
      "int64",
      ProjectWorkflowSchema,
      AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: 42n })),
      42n,
    ],
  ] as const)("decodes a removed state with a %s ID", async (_kind, schema, id, expected) => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const removed: unknown[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "typed-removal" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription([
      state(schema)
        .observe(() => undefined)
        .whenNoLongerMatching((value) => {
          removed.push(value);
        }),
    ]);
    await handle.activate();
    pending.resolve(
      stateOutcome(
        requireValue(wire, "typed removal wire"),
        create(EntityStateUpdateSchema, {
          id,
          kind: { case: "noLongerMatching", value: true },
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(removed).toHaveLength(1);
    });
    expect(removed[0]).toEqual(expected);
    await handle.cancel();
    await client.close();
  });

  it("rejects an update whose target index is outside the Topic", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const failures: Error[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "bad-index" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const scope = client.asGuest();
    const handle = await scope.createSubscription(
      [event(ProjectCreatedSchema).observe(() => undefined)],
      {
        onStreamingError: (error) => {
          failures.push(error);
        },
      },
    );
    await handle.activate();
    pending.resolve({
      ...projectOutcome(requireValue(wire, "bad-index wire"), "late"),
      targetIndex: 2,
    });
    await vi.waitFor(() => {
      expect(failures[0]?.message).toContain("target index");
    });
    await client.close();
  });

  it("posts one Command after activating mixed callback targets", async () => {
    const calls: string[] = [];
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, topics) });
    const scope = client.asGuest();
    const result = await scope.postAndSubscribe(
      CreateProjectSchema,
      create(CreateProjectSchema, { id: "mixed-post", name: "Mixed" }),
      [
        event(ProjectCreatedSchema).observe(() => undefined),
        state(ProjectOverviewSchema).observe(() => undefined),
      ],
      {},
    );
    expect(result.kind).toBe("accepted");
    expect(calls.filter((method) => method === "Subscribe")).toHaveLength(1);
    expect(topics[0]?.target).toHaveLength(2);
    expect(topics[0]?.target[0]?.criterion.case).toBe("filters");
    expect(topics[0]?.target[1]?.criterion.case).toBe("includeAll");
    if (result.kind === "accepted") await result.subscription.cancel();
    await client.close();
  });

  it("keeps Event ID and payload filters with the posted Command origin", async () => {
    const calls: string[] = [];
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, topics) });
    const result = await client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "event-filters", name: "Filters" }),
        [
          event(ProjectCreatedSchema)
            .byId(create(EventIdSchema, { value: "event-1" }))
            .where(eq(ProjectCreatedSchema.field.name, "Filters"))
            .observe(() => undefined),
        ],
      );
    expect(result.kind).toBe("accepted");
    const target = topics[0]?.target[0];
    expect(target?.criterion.case).toBe("filters");
    if (target?.criterion.case === "filters") {
      expect(target.criterion.value.idFilter?.id).toHaveLength(1);
      expect(target.criterion.value.filter).toHaveLength(2);
    }
    if (result.kind === "accepted") await result.subscription.cancel();
    await client.close();
  });

  it("packs numeric state filters using the field's scalar type", async () => {
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport([], topics) });
    const handle = await client.asGuest().createSubscription([
      state(ProjectOverviewSchema)
        .where(eq(ProjectOverviewSchema.field.priority, 7))
        .observe(() => undefined),
    ]);
    await handle.activate();
    const target = topics[0]?.target[0];
    expect(target?.criterion.case).toBe("filters");
    if (target?.criterion.case === "filters") {
      expect(target.criterion.value.filter[0]?.filter[0]?.value?.typeUrl).toBe(
        `p/${Int32ValueSchema.typeName}`,
      );
    }
    await handle.cancel();
    await client.close();
  });

  it("packs message Entity IDs and boolean fields from generated schemas", async () => {
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport([], topics) });
    const projectId = create(ProjectIdSchema, { value: "typed-project" });
    const handle = await client.asGuest().createSubscription([
      state(RegisteredProjectSchema)
        .byId(projectId)
        .observe(() => undefined),
      state(ProjectSchema)
        .where(eq(ProjectSchema.field.archived, false))
        .observe(() => undefined),
    ]);
    projectId.value = "changed-after-acquisition";
    await handle.activate();
    const [identified, archived] = topics[0]?.target ?? [];
    expect(identified?.criterion.case).toBe("filters");
    expect(archived?.criterion.case).toBe("filters");
    if (identified?.criterion.case === "filters") {
      const packedId = identified.criterion.value.idFilter?.id[0];
      expect(
        AnyPacker.unpack(requireValue(packedId, "typed Entity ID"), ProjectIdSchema).value,
      ).toBe("typed-project");
    }
    if (archived?.criterion.case === "filters") {
      const packedBoolean = archived.criterion.value.filter[0]?.filter[0]?.value;
      expect(
        AnyPacker.unpack(requireValue(packedBoolean, "boolean filter"), BoolValueSchema).value,
      ).toBe(false);
    }
    await handle.cancel();
    await client.close();
  });

  it("packs byte comparisons and 64-bit Entity IDs without scalar coercion", async () => {
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport([], topics) });
    const fingerprint = new Uint8Array([0, 7, 255]);
    const handle = await client.asGuest().createSubscription([
      state(ProjectProfileViewSchema)
        .where(eq(ProjectProfileViewSchema.field.fingerprint, fingerprint))
        .observe(() => undefined),
      state(ProjectWorkflowSchema)
        .byId(42n)
        .observe(() => undefined),
    ]);
    await handle.activate();
    const [profile, workflow] = topics[0]?.target ?? [];
    if (profile?.criterion.case === "filters") {
      const packed = profile.criterion.value.filter[0]?.filter[0]?.value;
      expect(
        AnyPacker.unpack(requireValue(packed, "fingerprint filter"), BytesValueSchema).value,
      ).toEqual(fingerprint);
    } else throw new Error("Expected a profile filter.");
    if (workflow?.criterion.case === "filters") {
      const packed = workflow.criterion.value.idFilter?.id[0];
      expect(AnyPacker.unpack(requireValue(packed, "workflow ID"), Int64ValueSchema).value).toBe(
        42n,
      );
    } else throw new Error("Expected a workflow ID filter.");
    await handle.cancel();
    await client.close();
  });

  it("rejects a failed callback update response before dispatch", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const delivered: string[] = [];
    const failures: Error[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "failed-response" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription(
      [
        event(ProjectCreatedSchema).observe(() => {
          delivered.push("delivered");
        }),
      ],
      {
        onStreamingError: (error) => {
          failures.push(error);
        },
      },
    );
    await handle.activate();
    pending.resolve({
      ...projectOutcome(requireValue(wire, "failed response wire"), "failed"),
      response: create(ResponseSchema, {
        status: create(StatusSchema, {
          status: { case: "error", value: create(ErrorSchema, { message: "denied" }) },
        }),
      }),
    });
    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    expect(failures[0]).toBeInstanceOf(ClientProtocolError);
    expect(delivered).toEqual([]);
    await handle.cancel();
    await client.close();
  });

  it("passes the accepted callback handle to the first-update notice", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const notice = Promise.withResolvers<unknown>();
    const result = await client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "notice", name: "Notice" }),
        [event(ProjectCreatedSchema).observe(() => undefined)],
        { firstUpdateTimeoutMs: 1, onFirstUpdateTimeout: notice.resolve },
      );
    expect(result.kind).toBe("accepted");
    if (result.kind === "accepted") {
      expect(await notice.promise).toBe(result.subscription);
      expect("updates" in result.subscription).toBe(false);
      await result.subscription.cancel();
    }
    await client.close();
  });

  it("returns callback Command refusal with one shared Topic and configured error hooks", async () => {
    const calls: string[] = [];
    const topics: Topic[] = [];
    const streaming = vi.fn();
    const consuming = vi.fn();
    const overdue = vi.fn();
    const client = Client.usingTransport({ transport: groupedTransport(calls, topics, "error") });
    const result = await client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "callback-refusal", name: "Refused" }),
        [event(ProjectCreatedSchema).observe(() => undefined)],
        {
          activationTimeoutMs: 1_000,
          firstUpdateTimeoutMs: 1_000,
          onFirstUpdateTimeout: overdue,
          onStreamingError: streaming,
          onConsumingError: consuming,
        },
      );
    expect(result.kind).toBe("refused");
    expect("subscription" in result).toBe(false);
    expect(topics).toHaveLength(1);
    expect(calls.filter((method) => method === "Post")).toHaveLength(1);
    await vi.waitFor(() => {
      expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
    });
    expect(streaming).not.toHaveBeenCalled();
    expect(consuming).not.toHaveBeenCalled();
    expect(overdue).not.toHaveBeenCalled();
    await client.close();
  });

  it("does not post a Command when callback Topic activation is aborted", async () => {
    const calls: string[] = [];
    const subscribed = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          calls.push(method.name);
          if (method.name !== "Subscribe") return create(ResponseSchema);
          subscribed.resolve(undefined);
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "aborted-callback-post" }),
            topic: input as Topic,
          });
        },
        undefined,
        neverEndingUpdates,
        false,
      ),
    });
    const failure = new Error("stop callback activation");
    const posting = client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "aborted-callback", name: "Aborted" }),
        [event(ProjectCreatedSchema).observe(() => undefined)],
        { abortOn: controller.signal, activationTimeoutMs: 1_000 },
      );
    await subscribed.promise;
    controller.abort(failure);
    await expect(posting).rejects.toBe(failure);
    expect(calls).not.toContain("Post");
    await client.close();
  });

  it("exposes the latest callback lifecycle when first read after cancellation", async () => {
    const client = Client.usingTransport({ transport: groupedTransport([], []) });
    const handle = await client
      .asGuest()
      .createSubscription([event(ProjectCreatedSchema).observe(() => undefined)]);
    await handle.activate();
    await handle.cancel();
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await expect(lifecycle.next()).resolves.toMatchObject({
      done: false,
      value: { state: "closed" },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("replays current callback lifecycle when observation starts after activation", async () => {
    const client = Client.usingTransport({ transport: groupedTransport([], []) });
    const handle = await client
      .asGuest()
      .createSubscription([event(ProjectCreatedSchema).observe(() => undefined)]);
    await handle.activate();
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await expect(lifecycle.next()).resolves.toMatchObject({
      done: false,
      value: { state: "connected" },
    });
    await handle.cancel();
    await expect(lifecycle.next()).resolves.toMatchObject({
      done: false,
      value: { state: "closed" },
    });
    await client.close();
  });

  it("streams callback lifecycle transitions when observed before activation", async () => {
    const client = Client.usingTransport({ transport: groupedTransport([], []) });
    const handle = await client
      .asGuest()
      .createSubscription([event(ProjectCreatedSchema).observe(() => undefined)]);
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await handle.activate();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await handle.cancel();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
    await client.close();
  });

  it("queries current state before resuming mixed callback updates", async () => {
    let streams = 0;
    const calls: string[] = [];
    let readTarget: Query["target"];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            calls.push(method.name);
            if (method.name !== "Subscribe") return create(ResponseSchema);
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: `recovery-${String(calls.length)}` }),
              topic: input as Topic,
            });
          },
          (query) => {
            calls.push("Read");
            readTarget = (query as Query).target;
            return create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
              message: [
                create(EntityStateWithVersionSchema, {
                  state: AnyPacker.pack(
                    ProjectOverviewSchema,
                    create(ProjectOverviewSchema, {
                      id: "recovered",
                      name: "Recovered",
                    }),
                  ),
                }),
              ],
            });
          },
          () =>
            ++streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const scope = client.asGuest();
    const rows: string[][] = [];
    const selected = state(ProjectOverviewSchema)
      .observe(() => undefined)
      .onResynchronization((states) => {
        rows.push(states.map((state) => state.name));
      });
    const handle = await scope.createSubscription([
      event(ProjectCreatedSchema).observe(() => undefined),
      selected,
    ]);
    selected.where(eq(ProjectOverviewSchema.field.name, "late change"));
    selected.onResynchronization(() => {
      rows.push(["late callback"]);
    });
    await handle.activate();
    await vi.waitFor(() => {
      expect(rows).toEqual([["Recovered"]]);
    });
    expect(calls.filter((name) => name === "Read")).toHaveLength(1);
    expect(readTarget?.criterion.case).toBe("includeAll");
    await handle.cancel();
    await client.close();
  });

  it("accepts live-only non-column filters and counts empty recovery as the first update", async () => {
    let streams = 0;
    let reads = 0;
    const rows: number[] = [];
    const errors: string[] = [];
    const overdue = vi.fn();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) =>
            method.name === "Subscribe"
              ? create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `empty-${String(streams + 1)}` }),
                  topic: input as Topic,
                })
              : create(ResponseSchema),
          () => {
            reads++;
            return create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
            });
          },
          () =>
            ++streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const handle = await client.asGuest().createSubscription(
      [
        event(ProjectCreatedSchema).observe(() => undefined),
        state(ProjectSchema)
          .where(eq(ProjectSchema.field.archived, false))
          .observe(() => undefined),
        state(ProjectOverviewSchema)
          .observe(() => undefined)
          .onResynchronization(() => {
            throw new Error("recovery callback failed");
          })
          .onResynchronization((states) => {
            rows.push(states.length);
          }),
      ],
      {
        firstUpdateTimeoutMs: 10,
        onFirstUpdateTimeout: overdue,
        onConsumingError: (error) => {
          errors.push(error.message);
        },
      },
    );
    await handle.activate();
    await vi.waitFor(() => {
      expect(rows).toEqual([0]);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads).toBe(1);
    expect(errors).toEqual(["recovery callback failed"]);
    expect(overdue).not.toHaveBeenCalled();
    await handle.cancel();
    await client.close();
  });

  it("reconnects a live-only state and Event Topic without a recovery Read", async () => {
    let streams = 0;
    let reads = 0;
    const seen: string[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) =>
            method.name === "Subscribe"
              ? create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `live-only-${String(streams + 1)}` }),
                  topic: input as Topic,
                })
              : create(ResponseSchema),
          () => {
            reads++;
            return create(QueryResponseSchema);
          },
          () =>
            ++streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : neverEndingUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const handle = await client.asGuest().createSubscription([
      event(ProjectCreatedSchema).observe(() => undefined),
      state(ProjectSchema)
        .where(eq(ProjectSchema.field.archived, false))
        .observe(() => undefined),
    ]);
    const listening = (async () => {
      for await (const notice of handle.lifecycle) {
        seen.push(notice.state);
        if (notice.state === "gapPossible") return;
      }
    })();
    await handle.activate();
    await listening;
    expect(streams).toBe(2);
    expect(reads).toBe(0);
    expect(seen).toContain("gapPossible");
    await handle.cancel();
    await client.close();
  });

  it("keeps all mixed recovery callbacks and held updates back when one state read is refused", async () => {
    let streams = 0;
    let reads = 0;
    let wire: Subscription | undefined;
    let heldReads = 0;
    const callbacks: string[] = [];
    const failures: Error[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name !== "Subscribe") return create(ResponseSchema);
            wire = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: `mixed-refused-${String(++streams)}` }),
              topic: input as Topic,
            });
            return wire;
          },
          () =>
            create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, {
                  status:
                    ++reads === 2
                      ? { case: "error", value: create(ErrorSchema, { message: "refused" }) }
                      : { case: "ok", value: {} },
                }),
              }),
            }),
          () =>
            streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : (async function* () {
                  heldReads++;
                  await Promise.resolve();
                  yield projectOutcome(requireValue(wire, "mixed refused wire"), "held");
                })(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const scope = client.asGuest();
    const handle = await scope.createSubscription(
      [
        state(ProjectOverviewSchema)
          .observe(() => {
            callbacks.push("state-a");
          })
          .onResynchronization(() => {
            callbacks.push("recover-a");
          }),
        event(ProjectCreatedSchema).observe(() => {
          callbacks.push("event");
        }),
        state(ProjectSchema)
          .observe(() => {
            callbacks.push("state-b");
          })
          .onResynchronization(() => {
            callbacks.push("recover-b");
          }),
      ],
      {
        onStreamingError: (error) => {
          failures.push(error);
        },
      },
    );
    await handle.activate();
    await vi.waitFor(() => {
      expect(failures[0]?.message).toContain("not OK");
    });
    expect(reads).toBe(2);
    expect(callbacks).toEqual([]);
    expect(heldReads).toBe(0);
    await client.close();
  });

  it("validates every recovered row before any state callback", async () => {
    let streams = 0;
    let reads = 0;
    const callbacks: string[] = [];
    const failures: Error[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) =>
            method.name === "Subscribe"
              ? create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `row-check-${String(++streams)}` }),
                  topic: input as Topic,
                })
              : create(ResponseSchema),
          () =>
            create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
              message: [
                create(EntityStateWithVersionSchema, {
                  state:
                    ++reads === 2
                      ? AnyPacker.pack(
                          ProjectCreatedSchema,
                          create(ProjectCreatedSchema, { id: "wrong" }),
                        )
                      : AnyPacker.pack(
                          ProjectOverviewSchema,
                          create(ProjectOverviewSchema, { id: "first" }),
                        ),
                }),
              ],
            }),
          () =>
            streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const scope = client.asGuest();
    const handle = await scope.createSubscription(
      [
        state(ProjectOverviewSchema)
          .observe(() => undefined)
          .onResynchronization(() => {
            callbacks.push("first");
          }),
        state(ProjectSchema)
          .observe(() => undefined)
          .onResynchronization(() => {
            callbacks.push("second");
          }),
      ],
      {
        onStreamingError: (error) => {
          failures.push(error);
        },
      },
    );
    await handle.activate();
    await vi.waitFor(() => {
      expect(failures[0]?.message).toContain("type does not match");
    });
    expect(callbacks).toEqual([]);
    await client.close();
  });

  it("rejects unusable Event selections and first-update deadlines before transport", async () => {
    let calls = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(() => {
        calls++;
        return create(ResponseSchema);
      }),
    });
    const command = create(CreateProjectSchema, { id: "selection-1", name: "Selection" });
    await expect(
      client.asGuest().postAndSubscribe(CreateProjectSchema, command, {}),
    ).rejects.toThrow("At least one Event or rejection schema is required.");
    await expect(
      client.asGuest().postAndSubscribe(CreateProjectSchema, command, {
        events: [ProjectCreatedSchema],
        firstUpdateTimeoutMs: 0,
        onFirstUpdateTimeout: () => undefined,
      }),
    ).rejects.toThrow(
      "Client subscription first update timeout must be 1..2147483647 milliseconds.",
    );
    await expect(
      client.asGuest().postAndSubscribe(CreateProjectSchema, command, {
        events: [ProjectCreatedSchema],
        firstUpdateTimeoutMs: 1,
      }),
    ).rejects.toThrow("Subscription first update timeout requires onFirstUpdateTimeout.");
    await expect(
      client.asGuest().postAndSubscribe(CreateProjectSchema, command, {
        events: [ProjectCreatedSchema],
        activationTimeoutMs: 0,
      }),
    ).rejects.toThrow("Client subscription activation timeout must be 1..2147483647 milliseconds.");
    await expect(
      client.asGuest().createSubscription([ProjectCreatedSchema], {
        kind: "entity",
        queryOnReconnect: () =>
          create(QuerySchema, {
            id: create(QueryIdSchema, { value: "entity-recovery" }),
            target: create(TargetSchema, {
              type: ProjectOverviewSchema.typeName,
              criterion: { case: "includeAll", value: true },
            }),
            context: create(ActorContextSchema),
          }),
      } as never),
    ).rejects.toThrow("Grouped subscriptions require kind: 'event'.");
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "client-options-topic" }),
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    await expect(
      client.asGuest().createSubscription(topic, {
        kind: "event",
        firstUpdateTimeoutMs: "soon",
      } as never),
    ).rejects.toThrow("Subscription first update timeout must be a number.");
    expect(calls).toBe(0);
    await client.close();
  });

  it("does not activate a cancelled Event group", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const group = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    await group.cancel();
    await expect(group.activate()).rejects.toThrow("cancelled");
    expect(calls).toEqual([]);
    await client.close();
  });

  it("retries failed remote cancellation of a grouped Event Topic", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: groupedTransport(calls, [], "ok", undefined, { failCancelOnce: true }),
    });
    const group = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    await group.activate();
    await expect(group.cancel()).rejects.toThrow("Group cancellation failed");
    expect(client.cleanupFailures).toHaveLength(1);
    await group.cancel();
    expect(calls.filter((method) => method === "Cancel")).toHaveLength(2);
    expect(client.cleanupFailures).toHaveLength(0);
    await client.close();
  });

  it("retries failed remote cancellation of a raw Topic subscription", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: groupedTransport(calls, [], "ok", undefined, { failCancelOnce: true }),
    });
    const handle = await client.asGuest().createSubscription(eventTopic(), { kind: "event" });
    await handle.activate();
    await expect(handle.cancel()).rejects.toThrow("selected Cancel failed");
    expect(client.cleanupFailures).toHaveLength(1);
    await handle.cancel();
    expect(calls.filter((method) => method === "Cancel")).toHaveLength(2);
    expect(client.cleanupFailures).toHaveLength(0);
    await client.close();
  });

  it("limits grouped Event activation while waiting for the readiness ACK", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          calls.push(method.name);
          if (method.name !== "Subscribe") return create(ResponseSchema);
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "group-activation-deadline" }),
            topic: input as Topic,
          });
        },
        undefined,
        neverEndingUpdates,
        false,
      ),
    });
    try {
      const group = await client
        .asGuest()
        .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
      const failure = expect(group.activate({ activationTimeoutMs: 10 })).rejects.toBeInstanceOf(
        SubscriptionActivationTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(10);
      await failure;
      expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it("activates one Topic for distinct selected Event types before posting a Command", async () => {
    const calls: string[] = [];
    const topics: Topic[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, topics) });
    const result = await client.asGuest().postAndSubscribe(
      CreateProjectSchema,
      create(CreateProjectSchema, {
        id: "project-1",
        name: "First project",
      }),
      {
        events: [ProjectCreatedSchema, ProjectRegisteredSchema, ProjectCreatedSchema],
      },
    );
    expect(result.kind).toBe("accepted");
    expect(calls.filter((method) => method === "Subscribe")).toHaveLength(1);
    expect(calls.filter((method) => method === "Activate")).toHaveLength(1);
    expect(calls.filter((method) => method === "Post")).toHaveLength(1);
    expect(calls.at(-1)).toBe("Post");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.target).toHaveLength(2);
    expect(topics[0]?.target.every((target) => target.criterion.case === "filters")).toBe(true);
    if (result.kind === "accepted") await result.subscription.cancel();
    await client.close();
  });

  it("returns posting refusal without an update handle and cancels every selected stream", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, [], "error") });
    const result = await client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-2", name: "Refused" }),
        {
          events: [ProjectCreatedSchema, ProjectRegisteredSchema],
        },
      );
    expect(result).toMatchObject({ kind: "refused", acknowledgement: { kind: "error" } });
    expect("subscription" in result).toBe(false);
    await vi.waitFor(() => {
      expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
    });
    await client.close();
  });

  it("fails a grouped consumer and cancels siblings when one member terminates", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: groupedTransport(calls, [], "ok", ProjectCreatedSchema.typeName),
    });
    const handle = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    await handle.activate();
    await expect(handle.updates[Symbol.asyncIterator]().next()).rejects.toThrow("member failed");
    await vi.waitFor(() => {
      expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
    });
    await client.close();
  });

  it("fails and cancels both members when an unread group lifecycle overflows", async () => {
    const calls: string[] = [];
    const gap = Promise.withResolvers<undefined>();
    const client = Client.usingTransport(
      {
        transport: groupedTransport(calls, [], "ok", undefined, {
          gapAfterActivation: { typeName: ProjectCreatedSchema.typeName, deliver: gap.promise },
        }),
      },
      { subscriptions: { lifecycleBufferCapacity: 2 } },
    );
    const handle = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    await handle.activate();
    await Promise.resolve();
    gap.resolve(undefined);
    await expect(handle.updates[Symbol.asyncIterator]().next()).rejects.toThrow(
      "lifecycle buffer overflow",
    );
    await vi.waitFor(() => {
      expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
    });
    await client.close();
  });

  it("closes a grouped consumer deliberately when the client closes", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const handle = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    await handle.activate();
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await client.close();
    const notices = [];
    for (;;) {
      const next = await lifecycle.next();
      if (next.done) break;
      notices.push(next.value.state);
    }
    expect(notices.at(-1)).toBe("closed");
    expect(notices).not.toContain("failed");
    expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
  });

  it("rejects a pre-aborted group without starting any remote work", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
    const handle = await client
      .asGuest()
      .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], { kind: "event" });
    const controller = new AbortController();
    const reason = new Error("group activation stopped");
    controller.abort(reason);
    await expect(handle.activate({ abortOn: controller.signal })).rejects.toBe(reason);
    expect(calls).toEqual([]);
    await client.close();
  });

  it("starts the group first-update timer on receipt rather than consumer iteration", async () => {
    vi.useFakeTimers();
    let wire: Subscription | undefined;
    const notify = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe") {
            wire = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "received-before-read" }),
              topic: input as Topic,
            });
            return wire;
          }
          return create(ResponseSchema);
        },
        undefined,
        () =>
          outcomeThenIdle(
            projectOutcome(requireValue(wire, "accepted subscription"), "received-early"),
          ),
      ),
    });
    const handle = await client.asGuest().createSubscription([ProjectCreatedSchema], {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: notify,
    });
    await handle.activate();
    await vi.advanceTimersByTimeAsync(10);
    expect(notify).not.toHaveBeenCalled();
    await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      value: { kind: "update", update: { update: { case: "eventUpdates" } } },
    });
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  it("keeps a grouped Event first-update timer after an empty live batch", async () => {
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const overdue = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          wire = create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "group-empty-live" }),
            topic: input as Topic,
          });
          return wire;
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription([ProjectCreatedSchema], {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: overdue,
    });
    await handle.activate();
    pending.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: requireValue(wire, "empty group wire"),
        update: { case: "eventUpdates", value: create(EventUpdatesSchema) },
      }),
    );
    await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      value: { kind: "update" },
    });
    await vi.waitFor(() => {
      expect(overdue).toHaveBeenCalledOnce();
    });
    await handle.cancel();
    await client.close();
  });

  it("notifies one grouped first-update delay and keeps late Event delivery live", async () => {
    vi.useFakeTimers();
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const notify = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe") {
            wire = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "late-group" }),
              topic: input as Topic,
            });
            return wire;
          }
          return create(ResponseSchema);
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription([ProjectCreatedSchema], {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: notify,
    });
    await handle.activate();
    await vi.advanceTimersByTimeAsync(10);
    expect(notify).toHaveBeenCalledExactlyOnceWith(handle);
    pending.resolve(projectOutcome(requireValue(wire, "accepted subscription"), "late-group"));
    await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      value: { kind: "update", update: { update: { case: "eventUpdates" } } },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(notify).toHaveBeenCalledTimes(1);
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  it("keeps a grouped Event stream live after its timeout callback rejects", async () => {
    vi.useFakeTimers();
    let wire: Subscription | undefined;
    const pending = Promise.withResolvers<SubscriptionUpdate>();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe") {
            wire = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "group-notice-failure" }),
              topic: input as Topic,
            });
            return wire;
          }
          return create(ResponseSchema);
        },
        undefined,
        () => delayedOutcomeThenIdle(pending.promise),
      ),
    });
    const handle = await client.asGuest().createSubscription([ProjectCreatedSchema], {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: () => Promise.reject(new Error("notice callback failed")),
    });
    await handle.activate();
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await vi.advanceTimersByTimeAsync(10);
    const notices = await Promise.all([lifecycle.next(), lifecycle.next(), lifecycle.next()]);
    const failure = notices.at(-1)?.value as SubscriptionLifecycle | undefined;
    if (failure?.state !== "notificationFailed")
      throw new Error("Expected a nonterminal notification failure.");
    expect(failure.error.message).toBe("notice callback failed");
    pending.resolve(projectOutcome(requireValue(wire, "accepted subscription"), "after-notice"));
    await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      value: { kind: "update", update: { update: { case: "eventUpdates" } } },
    });
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  for (const form of ["topic", "group"] as const)
    it(`keeps a canceled ${form} closed when its pending timeout callback rejects`, async () => {
      vi.useFakeTimers();
      const calls: string[] = [];
      const callbackStarted = Promise.withResolvers<undefined>();
      const finishCallback = Promise.withResolvers<undefined>();
      const callbackSettled = Promise.withResolvers<undefined>();
      const client = Client.usingTransport({ transport: groupedTransport(calls, []) });
      try {
        const options = {
          kind: "event" as const,
          firstUpdateTimeoutMs: 10,
          onFirstUpdateTimeout: async () => {
            callbackStarted.resolve(undefined);
            try {
              await finishCallback.promise;
            } finally {
              callbackSettled.resolve(undefined);
            }
          },
        };
        const handle =
          form === "topic"
            ? await client.asGuest().createSubscription(eventTopic(), options)
            : await client
                .asGuest()
                .createSubscription([ProjectCreatedSchema, ProjectRegisteredSchema], options);
        await handle.activate();
        await vi.advanceTimersByTimeAsync(10);
        await callbackStarted.promise;
        await handle.cancel();
        finishCallback.reject(new Error("late application callback failure"));
        await callbackSettled.promise;
        await Promise.resolve();
        const lifecycle: SubscriptionLifecycle[] = [];
        for await (const notice of handle.lifecycle) lifecycle.push(notice);
        expect(lifecycle.at(-1)?.state).toBe("closed");
        expect(lifecycle.some((notice) => notice.state === "notificationFailed")).toBe(false);
        await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
          done: true,
        });
        expect(calls.filter((method) => method === "Cancel")).toHaveLength(1);
      } finally {
        finishCallback.resolve(undefined);
        await client.close();
        vi.useRealTimers();
      }
    });

  it("buffers an outcome received after Post starts but before its acknowledgement", async () => {
    let wire: Subscription | undefined;
    const posted = Promise.withResolvers<Command>();
    const acknowledge = Promise.withResolvers<undefined>();
    const outcome = Promise.withResolvers<SubscriptionUpdate>();
    const received = Promise.withResolvers<undefined>();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe") {
            wire = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "early-outcome" }),
              topic: input as Topic,
            });
            return wire;
          }
          if (method.name === "Post") {
            const command = input as Command;
            posted.resolve(command);
            return acknowledge.promise.then(() => acceptedAck(command));
          }
          return create(ResponseSchema);
        },
        undefined,
        () =>
          delayedOutcomeThenIdle(
            outcome.promise.then((value) => {
              received.resolve(undefined);
              return value;
            }),
          ),
      ),
    });
    const result = client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-early", name: "Early" }),
        { events: [ProjectCreatedSchema] },
      );
    await posted.promise;
    outcome.resolve(projectOutcome(requireValue(wire, "accepted subscription"), "before-ack"));
    await received.promise;
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    acknowledge.resolve(undefined);
    const accepted = await result;
    expect(accepted.kind).toBe("accepted");
    if (accepted.kind !== "accepted") throw new Error("Expected Command acceptance.");
    await expect(
      accepted.subscription.updates[Symbol.asyncIterator]().next(),
    ).resolves.toMatchObject({ value: { kind: "update" } });
    await accepted.subscription.cancel();
    await client.close();
  });

  it("keeps an accepted Post distinct when the late-update callback cancels before ACK", async () => {
    vi.useFakeTimers();
    const posted = Promise.withResolvers<Command>();
    const acknowledge = Promise.withResolvers<undefined>();
    const callbackDone = Promise.withResolvers<undefined>();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe")
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "cancel-before-ack" }),
              topic: input as Topic,
            });
          if (method.name === "Post") {
            const command = input as Command;
            posted.resolve(command);
            return acknowledge.promise.then(() => acceptedAck(command));
          }
          return create(ResponseSchema);
        },
        undefined,
        neverEndingUpdates,
      ),
    });
    const result = client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-cancel", name: "Cancel" }),
        {
          events: [ProjectCreatedSchema],
          firstUpdateTimeoutMs: 10,
          onFirstUpdateTimeout: async (subscription) => {
            await subscription.cancel();
            callbackDone.resolve(undefined);
          },
        },
      );
    await posted.promise;
    await vi.advanceTimersByTimeAsync(10);
    await callbackDone.promise;
    acknowledge.resolve(undefined);
    const accepted = await result;
    expect(accepted.kind).toBe("accepted");
    if (accepted.kind !== "accepted") throw new Error("Expected admission despite cancellation.");
    await expect(
      accepted.subscription.updates[Symbol.asyncIterator]().next(),
    ).resolves.toMatchObject({ done: true });
    await client.close();
    vi.useRealTimers();
  });

  it("prevents Post when the grouped Topic is refused during setup", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport(
      {
        transport: groupedTransport(calls, [], "ok", undefined, {
          failSubscribeTypeName: ProjectRegisteredSchema.typeName,
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
        },
      },
    );
    const posting = client
      .asGuest()
      .postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-partial", name: "Partial" }),
        { events: [ProjectCreatedSchema, ProjectRegisteredSchema] },
      );
    const refused = expect(posting).rejects.toThrow("selected Subscribe failed");
    await vi.waitFor(() => {
      expect(calls.filter((method) => method === "Subscribe")).toHaveLength(2);
    });
    await refused;
    expect(calls).not.toContain("Post");
    expect(calls.filter((method) => method === "Cancel")).toHaveLength(0);
    await client.close();
    expect(client.cleanupFailures).toHaveLength(0);
  });

  it("notifies once for a late first update while leaving the subscription live", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    const wire = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "first-update" }),
      topic,
    });
    const late = Promise.withResolvers<Message>();
    const notify = vi.fn();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => (method.name === "Subscribe" ? wire : create(ResponseSchema)),
        undefined,
        () =>
          (async function* () {
            yield create(SubscriptionUpdateSchema, {
              subscription: wire,
              update: {
                case: "eventUpdates",
                value: create(EventUpdatesSchema, {
                  event: [create(EventSchema, { id: create(EventIdSchema, { value: "empty" }) })],
                }),
              },
            });
            yield await late.promise;
          })(),
      ),
    });
    const handle = await client.asGuest().createSubscription(topic, {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: notify,
    });
    await handle.activate();
    const updates = handle.updates[Symbol.asyncIterator]();
    await expect(updates.next()).resolves.toMatchObject({ done: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(notify).toHaveBeenCalledExactlyOnceWith(handle);
    late.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: wire,
        update: {
          case: "eventUpdates",
          value: create(EventUpdatesSchema, {
            event: [
              create(EventSchema, {
                id: create(EventIdSchema, { value: "late" }),
                context: create(EventContextSchema),
                message: AnyPacker.pack(
                  ProjectCreatedSchema,
                  create(ProjectCreatedSchema, {
                    id: "project-1",
                    name: "Late project",
                    priority: 1,
                  }),
                ),
              }),
            ],
          }),
        },
      }),
    );
    await expect(updates.next()).resolves.toMatchObject({ done: false });
    await vi.advanceTimersByTimeAsync(20);
    expect(notify).toHaveBeenCalledTimes(1);
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  it("reports first-update callback rejection without ending later deliveries", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    const wire = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "callback-reject" }),
      topic,
    });
    const late = Promise.withResolvers<Message>();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => (method.name === "Subscribe" ? wire : create(ResponseSchema)),
        undefined,
        () =>
          (async function* () {
            yield await late.promise;
          })(),
      ),
    });
    const handle = await client.asGuest().createSubscription(topic, {
      kind: "event",
      firstUpdateTimeoutMs: 10,
      onFirstUpdateTimeout: () => {
        throw new Error("notification failed");
      },
    });
    await handle.activate();
    const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
    await vi.advanceTimersByTimeAsync(10);
    const notices = await Promise.all([lifecycle.next(), lifecycle.next(), lifecycle.next()]);
    expect(
      notices.map((notice) => (notice.value as SubscriptionLifecycle | undefined)?.state),
    ).toContain("notificationFailed");
    late.resolve(
      create(SubscriptionUpdateSchema, {
        subscription: wire,
        update: {
          case: "eventUpdates",
          value: create(EventUpdatesSchema, {
            event: [
              create(EventSchema, {
                id: create(EventIdSchema, { value: "after-notice" }),
                message: AnyPacker.pack(
                  ProjectCreatedSchema,
                  create(ProjectCreatedSchema, {
                    id: "project-3",
                    name: "Still live",
                    priority: 1,
                  }),
                ),
              }),
            ],
          }),
        },
      }),
    );
    await expect(handle.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      done: false,
    });
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  it.each(["callback", "group"] as const)(
    "normalizes a non-Error %s first-update callback failure",
    async (form) => {
      vi.useFakeTimers();
      const client = Client.usingTransport({ transport: groupedTransport([], []) });
      try {
        const notice = () => {
          const rejected = Promise.withResolvers<never>();
          rejected.reject("first-update notice rejected");
          return rejected.promise;
        };
        const handle =
          form === "callback"
            ? await client
                .asGuest()
                .createSubscription([event(ProjectCreatedSchema).observe(() => undefined)], {
                  firstUpdateTimeoutMs: 1,
                  onFirstUpdateTimeout: notice,
                })
            : await client.asGuest().createSubscription([ProjectCreatedSchema], {
                kind: "event",
                firstUpdateTimeoutMs: 1,
                onFirstUpdateTimeout: notice,
              });
        await handle.activate();
        const lifecycle = handle.lifecycle[Symbol.asyncIterator]();
        await vi.advanceTimersByTimeAsync(1);
        let failure: SubscriptionLifecycle | undefined;
        for (;;) {
          const next = await lifecycle.next();
          if (next.done) throw new Error("Expected a notification failure.");
          if (next.value.state === "notificationFailed") {
            failure = next.value;
            break;
          }
        }
        expect(failure).toMatchObject({ error: { message: "first-update notice rejected" } });
        await handle.cancel();
      } finally {
        await client.close();
        vi.useRealTimers();
      }
    },
  );

  it("limits initial activation through Subscribe and prevents a late accepted stream", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<Subscription>();
    const client = Client.usingTransport({
      transport: unaryTransport((method) =>
        method.name === "Subscribe" ? pending.promise : create(ResponseSchema),
      ),
    });
    const handle = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const first = expect(handle.activate({ activationTimeoutMs: 10 })).rejects.toBeInstanceOf(
      SubscriptionActivationTimeoutError,
    );
    const concurrent = expect(handle.activate({ activationTimeoutMs: 100 })).rejects.toBeInstanceOf(
      SubscriptionActivationTimeoutError,
    );
    await vi.advanceTimersByTimeAsync(10);
    await first;
    await concurrent;
    pending.resolve(create(SubscriptionSchema, { topic: eventTopic() }));
    await handle.cancel();
    await client.close();
    vi.useRealTimers();
  });

  it("preserves activation timeout when accepted-wire cleanup fails", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe")
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "timeout-cancel" }),
              topic: input as Topic,
            });
          if (method.name === "Cancel" && ++cancels === 1) throw new Error("cancel unavailable");
          return create(ResponseSchema);
        },
        undefined,
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => never<IteratorResult<Message>>(),
          }),
        }),
        false,
      ),
    });
    const handle = await client.asGuest().createSubscription(topic, eventSubscription);
    const activation = expect(handle.activate({ activationTimeoutMs: 10 })).rejects.toBeInstanceOf(
      SubscriptionActivationTimeoutError,
    );
    await vi.advanceTimersByTimeAsync(10);
    await activation;
    expect(client.cleanupFailures).toHaveLength(1);
    await client.close();
    expect(cancels).toBe(2);
    expect(client.cleanupFailures).toHaveLength(0);
    vi.useRealTimers();
  });

  it("settles a local activation deadline before a nonresponsive Cancel", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe")
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "timeout-slow-cancel" }),
              topic: input as Topic,
            });
          if (method.name === "Cancel" && ++cancels === 1) return never<Message>();
          return create(ResponseSchema);
        },
        undefined,
        neverEndingUpdates,
        false,
      ),
    });
    const handle = await client.asGuest().createSubscription(topic, eventSubscription);
    let settled = false;
    const failure = handle.activate({ activationTimeoutMs: 10 }).catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(true);
    expect(await failure).toBeInstanceOf(SubscriptionActivationTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.cleanupFailures).toHaveLength(1);
    await client.close();
    expect(cancels).toBe(2);
    vi.useRealTimers();
  });

  it("waits for deadline cleanup when the client closes immediately", async () => {
    vi.useFakeTimers();
    const cancellation = Promise.withResolvers<Message>();
    let cancels = 0;
    let sourceCloses = 0;
    const transport = unaryTransport(
      (method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "timeout-immediate-close" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel") {
          cancels++;
          return cancellation.promise;
        }
        return create(ResponseSchema);
      },
      undefined,
      neverEndingUpdates,
      false,
    );
    const client = Client.usingTransport({ transport, close: () => sourceCloses++ });
    const handle = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const failure = expect(handle.activate({ activationTimeoutMs: 10 })).rejects.toBeInstanceOf(
      SubscriptionActivationTimeoutError,
    );
    await vi.advanceTimersByTimeAsync(10);
    await failure;
    let closed = false;
    const closing = client.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cancels).toBe(1);
    expect(closed).toBe(false);
    expect(sourceCloses).toBe(0);
    cancellation.resolve(create(ResponseSchema));
    await closing;
    expect(sourceCloses).toBe(1);
    vi.useRealTimers();
  });

  it("stamps browser query context with the shared precise time", async () => {
    const instant = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_000 });
    const previousProvider = Time.setProvider({
      currentTime: () => instant,
      currentZone: () => "Pacific/Auckland",
    });
    let context: Query["context"];
    const client = Client.usingTransport({
      transport: unaryTransport((_method, input) => {
        context = (input as Query).context;
        return create(QueryResponseSchema);
      }),
    });
    try {
      await client.asGuest().send(create(QuerySchema));
      expect(context?.timestamp).toEqual(instant);
      expect(context?.zoneId?.value).toBe("Pacific/Auckland");
    } finally {
      await client.close();
      Time.setProvider(previousProvider);
    }
  });

  it("requires explicit subscription kind and option validation without evaluating entity queries", async () => {
    const client = Client.usingTransport(source());
    const request = client.asGuest();
    const topic = eventTopic();

    await expect(request.createSubscription(topic, undefined as never)).rejects.toThrow("kind");
    await expect(
      request.createSubscription(topic, {
        kind: "event",
        queryOnReconnect: () => create(QuerySchema),
      } as never),
    ).rejects.toThrow("authoritative");
    await expect(request.createSubscription(topic, { kind: "entity" } as never)).rejects.toThrow(
      "authoritative",
    );
    await expect(
      request.createSubscription(topic, {
        kind: "entity",
        queryOnReconnect: () => create(QuerySchema),
      }),
    ).resolves.toBeDefined();
    await client.close();
  });

  it("rejects invalid subscription capacities during client construction", () => {
    for (const subscriptions of [
      { updateBufferCapacity: 0 },
      { updateBufferCapacity: Number.MAX_SAFE_INTEGER + 1 },
      { updateBufferByteCapacity: Number.POSITIVE_INFINITY },
      { updateBufferByteCapacity: -1 },
      { lifecycleBufferCapacity: Number.NaN },
    ]) {
      expect(() => Client.usingTransport(source(), { subscriptions })).toThrow("subscription");
    }
  });

  it("queues more than 64 updates when only the byte limit is configured", async () => {
    let topic: Topic | undefined;
    let queued = false;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name !== "Subscribe") return create(ResponseSchema);
            topic = input as Topic;
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "unbounded-updates" }),
              topic,
            });
          },
          undefined,
          () =>
            (async function* () {
              for (let index = 0; index < 65; index++) {
                yield create(SubscriptionUpdateSchema, {
                  subscription: create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: "unbounded-updates" }),
                    topic: requireValue(topic, "subscription topic"),
                  }),
                  update: {
                    case: "eventUpdates",
                    value: create(EventUpdatesSchema, {
                      event: [
                        create(EventSchema, {
                          id: create(EventIdSchema, { value: `event-${String(index)}` }),
                          message: AnyPacker.pack(
                            ProjectCreatedSchema,
                            create(ProjectCreatedSchema, { id: `project-${String(index)}` }),
                          ),
                        }),
                      ],
                    }),
                  },
                });
              }
              queued = true;
              await never<undefined>();
            })(),
        ),
      },
      { subscriptions: { updateBufferByteCapacity: 1_000_000 } },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    await subscription.activate();
    await vi.waitFor(() => {
      expect(queued).toBe(true);
    });
    for (let index = 0; index < 65; index++) {
      const delivery = await updates.next();
      expect(delivery.done).toBe(false);
      if (delivery.done || delivery.value.kind !== "update")
        throw new Error("Expected a queued Event update.");
      const event = delivery.value.update.update;
      if (event.case !== "eventUpdates") throw new Error("Expected Event updates.");
      expect(event.value.event[0]?.id?.value).toBe(`event-${String(index)}`);
      expect(AnyPacker.tryUnpack(event.value.event[0]?.message, ProjectCreatedSchema)?.id).toBe(
        `project-${String(index)}`,
      );
    }
    await subscription.cancel();
    await client.close();
  });

  it("keeps FIFO order and the count boundary across interleaved reads and writes", async () => {
    let topic: Topic | undefined;
    let releaseThird!: () => void;
    const third = new Promise<void>((resolve) => {
      releaseThird = resolve;
    });
    let queued = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name !== "Subscribe") return create(ResponseSchema);
            topic = input as Topic;
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "interleaved" }),
              topic,
            });
          },
          undefined,
          () =>
            (async function* () {
              for (let index = 0; index < 3; index++) {
                if (index === 2) await third;
                yield create(SubscriptionUpdateSchema, {
                  subscription: create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: "interleaved" }),
                    topic: requireValue(topic, "subscription topic"),
                  }),
                  update: {
                    case: "eventUpdates",
                    value: create(EventUpdatesSchema, {
                      event: [
                        create(EventSchema, {
                          id: create(EventIdSchema, { value: `event-${String(index)}` }),
                          message: AnyPacker.pack(
                            ProjectCreatedSchema,
                            create(ProjectCreatedSchema, { id: `project-${String(index)}` }),
                          ),
                        }),
                      ],
                    }),
                  },
                });
                queued++;
              }
              await never<undefined>();
            })(),
        ),
      },
      { subscriptions: { updateBufferCapacity: 2 } },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    await subscription.activate();
    await vi.waitFor(() => {
      expect(queued).toBe(2);
    });
    const nextId = async (): Promise<string | undefined> => {
      const delivery = await updates.next();
      if (delivery.done || delivery.value.kind !== "update") return undefined;
      const update = delivery.value.update.update;
      return update.case === "eventUpdates" ? update.value.event[0]?.id?.value : undefined;
    };
    expect(await nextId()).toBe("event-0");
    releaseThird();
    await vi.waitFor(() => {
      expect(queued).toBe(3);
    });
    expect(await nextId()).toBe("event-1");
    expect(await nextId()).toBe("event-2");
    await subscription.cancel();
    await client.close();
  });

  it("freezes the discriminated lifecycle and finite retry configuration contract", () => {
    expectTypeOf<CreateSubscriptionOptions>().toExtend<
      | { readonly kind: "event"; readonly signal?: AbortSignal }
      | {
          readonly kind: "entity";
          readonly queryOnReconnect: () => unknown;
          readonly signal?: AbortSignal;
        }
    >();
    expectTypeOf<SubscriptionLifecycle>().toExtend<
      | { readonly state: "connecting"; readonly generation: number; readonly attempt: number }
      | { readonly state: "failed"; readonly generation: number; readonly error: Error }
      | { readonly state: "notificationFailed"; readonly generation: number; readonly error: Error }
      | {
          readonly state: "connected" | "resynchronizing" | "gapPossible" | "closed";
          readonly generation: number;
        }
    >();
    expectTypeOf<SubscriptionRetryPolicy>().toExtend<{
      readonly maxAttempts: number;
      readonly maxElapsedMs: number;
      delayMs(attempt: number): number;
    }>();

    const validPolicy: SubscriptionRetryPolicy = {
      maxAttempts: 1,
      maxElapsedMs: 1,
      delayMs: () => 1,
    };
    expect(() =>
      Client.usingTransport(source(), {
        subscriptions: {
          retryPolicy: validPolicy,
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      }),
    ).not.toThrow();

    for (const retryPolicy of [
      { maxAttempts: 0, maxElapsedMs: 1, delayMs: () => 1 },
      { maxAttempts: 1, maxElapsedMs: Number.NaN, delayMs: () => 1 },
      { maxAttempts: 1, maxElapsedMs: 1, delayMs: () => Number.POSITIVE_INFINITY },
    ])
      expect(() => Client.usingTransport(source(), { subscriptions: { retryPolicy } })).toThrow(
        "retry",
      );

    expect(() =>
      Client.usingTransport(source(), {
        subscriptions: { scheduler: { now: () => Number.NaN, wait: () => Promise.resolve() } },
      }),
    ).toThrow("scheduler");
  });

  it("rejects every invalid retry and scheduler validation branch at construction", () => {
    for (const retryPolicy of [
      { maxAttempts: 1.5, maxElapsedMs: 1, delayMs: () => 1 },
      { maxAttempts: 1, maxElapsedMs: 0, delayMs: () => 1 },
      { maxAttempts: 1, maxElapsedMs: 1, delayMs: () => 0 },
      { maxAttempts: 1, maxElapsedMs: 1 } as SubscriptionRetryPolicy,
    ])
      expect(() => Client.usingTransport(source(), { subscriptions: { retryPolicy } })).toThrow(
        "retry",
      );

    for (const scheduler of [
      { now: () => 0 } as { now(): number; wait(): Promise<void> },
      { now: () => -1, wait: () => Promise.resolve() },
    ])
      expect(() => Client.usingTransport(source(), { subscriptions: { scheduler } })).toThrow(
        "scheduler",
      );
  });

  it("exposes separate single-consumer update and lifecycle streams", async () => {
    const client = Client.usingTransport(source());
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const streams = subscription as unknown as {
      updates: AsyncIterable<unknown>;
      lifecycle: AsyncIterable<unknown>;
    };

    expect(streams.updates).toBeDefined();
    expect(streams.lifecycle).toBeDefined();
    streams.updates[Symbol.asyncIterator]();
    expect(() => streams.updates[Symbol.asyncIterator]()).toThrow("single consumer");
    await subscription.cancel();
    await client.close();
  });

  it("fails both streams and cleans up on count or byte overflow", async () => {
    for (const subscriptions of [{ updateBufferCapacity: 1 }, { updateBufferByteCapacity: 1 }]) {
      const client = Client.usingTransport({ transport: updateTransport() }, { subscriptions });
      const subscription = await client
        .asGuest()
        .createSubscription(eventTopic(), eventSubscription);
      const updates = subscription.updates[Symbol.asyncIterator]();
      const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
      await subscription.activate();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const updateError = await updates.next().catch((error: unknown) => error);
      const lifecycleError = await lifecycle.next().catch((error: unknown) => error);
      expect(updateError).toBe(lifecycleError);
      expect(updateError).toBeInstanceOf(Error);
      expect((updateError as Error).message).toContain("overflow");
      await subscription.cancel();
      await client.close();
    }
  });

  it("reclaims exactly one encoded delivery after dequeue and freezes delivery copies", async () => {
    const now = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_000 });
    const previousProvider = Time.setProvider({ currentTime: () => now });
    try {
      const topic = create(TopicSchema, {
        target: eventTopic().target,
        context: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "guest" }),
          zoneId: create(ZoneIdSchema, { value: "UTC" }),
          timestamp: now,
        }),
      });
      const encodedDeliveryBytes = toBinary(
        SubscriptionUpdateSchema,
        create(SubscriptionUpdateSchema, {
          subscription: create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "updates" }),
            topic,
          }),
        }),
      ).byteLength;
      let releaseSecond: (() => void) | undefined;
      const client = Client.usingTransport(
        {
          transport: updateTransport(
            2,
            () => new Promise<void>((resolve) => (releaseSecond = resolve)),
          ),
        },
        {
          zoneId: "UTC",
          subscriptions: {
            updateBufferCapacity: 2,
            updateBufferByteCapacity: encodedDeliveryBytes,
          },
        },
      );
      const subscription = await client
        .asGuest()
        .createSubscription(eventTopic(), eventSubscription);
      const updates = subscription.updates[Symbol.asyncIterator]();
      await subscription.activate();
      const first = await updates.next();
      expect(first.done).toBe(false);
      if (!first.done && first.value.kind === "update") {
        expect(Object.isFrozen(first.value)).toBe(true);
        expect(Object.isFrozen(first.value.update)).toBe(true);
      }
      await vi.waitFor(() => {
        expect(releaseSecond).toBeTypeOf("function");
      });
      releaseSecond?.();
      await expect(updates.next()).resolves.toMatchObject({ done: false });
      await subscription.cancel();
      await client.close();
    } finally {
      Time.setProvider(previousProvider);
    }
  });

  it("retries unexpected wire EOF once before emitting one terminal failure", async () => {
    const client = Client.usingTransport(
      { transport: updateTransport(2) },
      {
        subscriptions: {
          updateBufferCapacity: 10,
          updateBufferByteCapacity: 10_000,
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await subscription.activate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const updates = subscription.updates[Symbol.asyncIterator]();
    const updateError = await updates.next().catch((error: unknown) => error);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "gapPossible" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    const failed = await lifecycle.next();
    expect(failed).toMatchObject({ value: { state: "failed" } });
    if (!failed.done && failed.value.state === "failed")
      expect(failed.value.error).toBe(updateError);
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("retries a rejected Subscribe and attaches the next accepted wire", async () => {
    let subscribes = 0;
    let cancels = 0;
    let active = 0;
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              if (subscribes === 2) throw new Error("transient subscribe failure");
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `retry-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancels++;
            return create(ResponseSchema);
          },
          undefined,
          () => {
            active++;
            return active < 2 ? emptyUpdates() : neverEndingUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(subscribes).toBe(3);
    });
    expect(cancels).toBe(1);
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 2, attempt: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 3, attempt: 2 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "gapPossible", generation: 3 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 3 },
    });
    await subscription.cancel();
    expect(cancels).toBe(2);
    await client.close();
  });

  it("retries an initial rejected Subscribe before exposing a connected stream", async () => {
    let subscribes = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              if (subscribes === 1) throw new Error("initial subscribe failure");
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "initial-subscribe" }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => neverEndingUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await expect(subscription.activate()).resolves.toBeUndefined();
    expect(subscribes).toBe(2);
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 1, attempt: 0 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 2, attempt: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "gapPossible", generation: 2 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 2 },
    });
    await subscription.cancel();
    await client.close();
  });

  it("resynchronizes complete Entity state before delivering an update held during Read", async () => {
    let subscribes = 0;
    let active = 0;
    let topic: Topic | undefined;
    let queryCalls = 0;
    let readQuery: Message | undefined;
    let releaseRead: (() => void) | undefined;
    let queryFactoryCalls = 0;
    let builtQuery: Message | undefined;
    const target = create(TargetSchema, {
      type: "type.googleapis.com/entity_metadata.ProjectOverview",
      criterion: { case: "includeAll", value: true },
    });
    const entityTopic = create(TopicSchema, {
      target: [target],
      fieldMask: create(FieldMaskSchema, { paths: ["name"] }),
    });
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              topic = input as Topic;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `entity-${String(subscribes)}` }),
                topic,
              });
            }
            return create(ResponseSchema);
          },
          (query) => {
            queryCalls++;
            readQuery = query;
            return new Promise<Message>((resolve) => {
              releaseRead = () => {
                const response = create(QueryResponseSchema, {
                  response: create(ResponseSchema, {
                    status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                  }),
                  message: [
                    create(EntityStateWithVersionSchema, {
                      state: AnyPacker.pack(
                        ProjectOverviewSchema,
                        create(ProjectOverviewSchema, {
                          id: "task-1",
                          name: "Complete",
                          priority: 7,
                        }),
                      ),
                    }),
                  ],
                });
                expect(response.response?.status?.status.case).toBe("ok");
                resolve(response);
              };
            });
          },
          () => {
            active++;
            if (active === 1) return emptyUpdates();
            return (async function* () {
              yield create(SubscriptionUpdateSchema, {
                subscription: create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: "entity-2" }),
                  topic: requireValue(topic, "subscription topic"),
                }),
              });
              await never<undefined>();
            })();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(entityTopic, {
      kind: "entity",
      queryOnReconnect: () => ({
        build: () => {
          queryFactoryCalls++;
          return (builtQuery = create(QuerySchema, {
            id: create(QueryIdSchema, { value: "authoritative-query" }),
            target,
            format: create(ResponseFormatSchema, {
              limit: 7,
              fieldMask: create(FieldMaskSchema, { paths: ["does_not_exist"] }),
            }),
          }));
        },
      }),
    });
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    expect(queryFactoryCalls).toBe(0);
    await subscription.activate();
    await vi.waitFor(() => {
      expect(queryCalls).toBe(1);
    });
    expect(queryFactoryCalls).toBe(1);
    expect(readQuery).toMatchObject({
      id: { value: "authoritative-query" },
      target,
      format: { limit: 7 },
      context: topic?.context,
    });
    expect(readQuery).not.toBe(builtQuery);
    expect((readQuery as { target?: unknown }).target).not.toBe(target);
    expect((readQuery as { context?: unknown }).context).not.toBe(topic?.context);
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 1 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connecting", generation: 2 },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "resynchronizing", generation: 2 },
    });
    releaseRead?.();
    const resynchronization = await updates.next();
    expect(resynchronization).toMatchObject({ value: { kind: "resynchronization" } });
    if (!resynchronization.done && resynchronization.value.kind === "resynchronization") {
      const recovered = resynchronization.value.response.message[0]?.state;
      if (recovered === undefined) throw new Error("Expected recovered Entity state.");
      expect(AnyPacker.tryUnpack(recovered, ProjectOverviewSchema)).toEqual(
        create(ProjectOverviewSchema, {
          id: "task-1",
          name: "Complete",
          priority: 7,
        }),
      );
      expect(Object.isFrozen(resynchronization.value)).toBe(true);
      expect(Object.isFrozen(resynchronization.value.response)).toBe(true);
      expect(Object.isFrozen(resynchronization.value.response.response)).toBe(true);
      expect(Object.isFrozen(resynchronization.value.response.response?.status)).toBe(true);
    }
    await expect(updates.next()).resolves.toMatchObject({ value: { kind: "update" } });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 2 },
    });
    await subscription.cancel();
    await client.close();
  });

  it.each(["queued without byte limit", "direct with byte limit"])(
    "delivers a large reconnect snapshot %s",
    async (deliveryMode) => {
      const target = create(TargetSchema, {
        type: "type.googleapis.com/entity_metadata.ProjectOverview",
        criterion: { case: "includeAll", value: true },
      });
      const response = create(QueryResponseSchema, {
        response: create(ResponseSchema, {
          status: create(StatusSchema, { status: { case: "ok", value: {} } }),
        }),
        message: [
          create(EntityStateWithVersionSchema, {
            state: AnyPacker.pack(
              ProjectOverviewSchema,
              create(ProjectOverviewSchema, { id: "large", name: "x".repeat(1_100_000) }),
            ),
          }),
        ],
      });
      expect(toBinary(QueryResponseSchema, response).byteLength).toBeGreaterThan(1_048_576);
      let active = 0;
      let releaseRead!: () => void;
      const pendingRead = new Promise<Message>((resolve) => {
        releaseRead = () => {
          resolve(response);
        };
      });
      const client = Client.usingTransport(
        {
          transport: unaryTransport(
            (method, input) =>
              method.name === "Subscribe"
                ? create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: "large-recovery" }),
                    topic: input as Topic,
                  })
                : create(ResponseSchema),
            () => pendingRead,
            () => {
              active++;
              if (active === 1) return emptyUpdates();
              return (async function* () {
                yield* [];
                await never<undefined>();
              })();
            },
          ),
        },
        {
          subscriptions: {
            ...(deliveryMode === "direct with byte limit"
              ? { updateBufferByteCapacity: 1 }
              : { updateBufferCapacity: 1 }),
            retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
            scheduler: immediateScheduler(),
          },
        },
      );
      const subscription = await client
        .asGuest()
        .createSubscription(create(TopicSchema, { target: [target] }), {
          kind: "entity",
          queryOnReconnect: () => create(QuerySchema, { target }),
        });
      const updates = subscription.updates[Symbol.asyncIterator]();
      const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
      await subscription.activate();
      await vi.waitFor(() => {
        expect(active).toBe(2);
      });
      const waiting = deliveryMode === "direct with byte limit" ? updates.next() : undefined;
      releaseRead();
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
      await expect(lifecycle.next()).resolves.toMatchObject({
        value: { state: "resynchronizing" },
      });
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
      await expect(waiting ?? updates.next()).resolves.toMatchObject({
        value: { kind: "resynchronization" },
      });
      await subscription.cancel();
      await client.close();
    },
  );

  it("treats Entity recovery query contract failures as terminal without retrying or rereading", async () => {
    const target = create(TargetSchema, {
      type: "type.example/Entity",
      criterion: { case: "includeAll", value: true },
    });
    const cases: readonly {
      readonly name: string;
      readonly query: () => unknown;
      readonly reads: number;
      readonly calls: number;
    }[] = [
      {
        name: "byte-different target",
        query: () =>
          create(QuerySchema, {
            target: create(TargetSchema, {
              type: "type.example/Entity",
              criterion: { case: "includeAll", value: false },
            }),
          }),
        reads: 0,
        calls: 1,
      },
      {
        name: "non-OK response",
        query: () => create(QuerySchema, { target }),
        reads: 1,
        calls: 1,
      },
      {
        name: "factory throw",
        query: () => {
          throw new Error("factory failed");
        },
        reads: 0,
        calls: 1,
      },
      {
        name: "builder throw",
        query: () => ({
          build: () => {
            throw new Error("builder failed");
          },
        }),
        reads: 0,
        calls: 1,
      },
    ];

    for (const testCase of cases) {
      let subscribes = 0;
      let reads = 0;
      let queryCalls = 0;
      const cancelled: string[] = [];
      const client = Client.usingTransport(
        {
          transport: unaryTransport(
            (method, input) => {
              if (method.name === "Subscribe") {
                subscribes++;
                return create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `terminal-${String(subscribes)}` }),
                  topic: input as Topic,
                });
              }
              if (method.name === "Cancel")
                cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
              return create(ResponseSchema);
            },
            () => {
              reads++;
              return create(QueryResponseSchema, {
                response: create(ResponseSchema, {
                  status: create(StatusSchema, {
                    status: { case: "error", value: create(ErrorSchema, { message: "not OK" }) },
                  }),
                }),
              });
            },
            () => emptyUpdates(),
          ),
        },
        {
          subscriptions: {
            retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
            scheduler: immediateScheduler(),
          },
        },
      );
      const subscription = await client
        .asGuest()
        .createSubscription(create(TopicSchema, { target: [target] }), {
          kind: "entity",
          queryOnReconnect: () => {
            queryCalls++;
            return testCase.query() as Query;
          },
        });
      const updates = subscription.updates[Symbol.asyncIterator]();

      await subscription.activate();
      await expect(updates.next()).rejects.toThrow();
      expect(queryCalls, testCase.name).toBe(testCase.calls);
      expect(reads, testCase.name).toBe(testCase.reads);
      expect(subscribes, testCase.name).toBe(2);
      expect(cancelled, testCase.name).toEqual(["terminal-1", "terminal-2"]);
      await client.close();
      expect(cancelled, testCase.name).toEqual(["terminal-1", "terminal-2"]);
    }
  });

  it("retries a transient authoritative Read on a fresh Entity wire and reevaluates the query", async () => {
    let subscribes = 0;
    let reads = 0;
    let queryCalls = 0;
    let activations = 0;
    const cancelled: string[] = [];
    const target = create(TargetSchema, {
      type: "type.example/Entity",
      criterion: { case: "includeAll", value: true },
    });
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `read-retry-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel")
              cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
            return create(ResponseSchema);
          },
          () => {
            reads++;
            if (reads === 1) throw new Error("transient read failure");
            return create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
            });
          },
          () => {
            activations++;
            return activations === 1 ? emptyUpdates() : neverEndingUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client
      .asGuest()
      .createSubscription(create(TopicSchema, { target: [target] }), {
        kind: "entity",
        queryOnReconnect: () => {
          queryCalls++;
          return create(QuerySchema, { target });
        },
      });
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(reads).toBe(2);
    });
    expect(queryCalls).toBe(2);
    expect(subscribes).toBe(3);
    expect(cancelled).toEqual(["read-retry-1", "read-retry-2"]);
    await expect(updates.next()).resolves.toMatchObject({ value: { kind: "resynchronization" } });
    for (let index = 0; index < 6; index++) await lifecycle.next();
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "connected", generation: 3 },
    });
    await subscription.cancel();
    expect(cancelled).toEqual(["read-retry-1", "read-retry-2", "read-retry-3"]);
    await client.close();
  });

  it("fails Entity recovery when its query factory returns no query", async () => {
    let streams = 0;
    let reads = 0;
    const target = create(TargetSchema, {
      type: ProjectOverviewSchema.typeName,
      criterion: { case: "includeAll", value: true },
    });
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) =>
            method.name === "Subscribe"
              ? create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, {
                    value: `missing-query-${String(streams + 1)}`,
                  }),
                  topic: input as Topic,
                })
              : create(ResponseSchema),
          () => {
            reads++;
            return create(QueryResponseSchema);
          },
          () =>
            ++streams === 1
              ? (async function* () {
                  await Promise.reject(new ConnectError("offline", Code.Unavailable));
                  yield undefined as never;
                })()
              : neverEndingUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const handle = await client
      .asGuest()
      .createSubscription(create(TopicSchema, { target: [target] }), {
        kind: "entity",
        queryOnReconnect: () => undefined as never,
      });
    const updates = handle.updates[Symbol.asyncIterator]();
    await handle.activate();
    await expect(updates.next()).rejects.toThrow("authoritative query could not be prepared");
    expect(reads).toBe(0);
    await client.close();
  });

  it.each(["cancel", "close"] as const)(
    "%s during a pending Entity Read is terminal before iterator consumption or resynchronization delivery",
    async (operation) => {
      let subscribes = 0;
      let sourceCloses = 0;
      let nextCalls = 0;
      let activations = 0;
      let releaseRead: (() => void) | undefined;
      const cancelled: string[] = [];
      const target = create(TargetSchema, {
        type: "type.example/Entity",
        criterion: { case: "includeAll", value: true },
      });
      const client = Client.usingTransport(
        {
          transport: unaryTransport(
            (method, input) => {
              if (method.name === "Subscribe") {
                subscribes++;
                return create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `pending-read-${String(subscribes)}` }),
                  topic: input as Topic,
                });
              }
              if (method.name === "Cancel")
                cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
              return create(ResponseSchema);
            },
            () =>
              new Promise<Message>((resolve) => {
                releaseRead = () => {
                  resolve(
                    create(QueryResponseSchema, {
                      response: create(ResponseSchema, {
                        status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                      }),
                    }),
                  );
                };
              }),
            () => {
              activations++;
              if (activations === 1) return emptyUpdates();
              return {
                [Symbol.asyncIterator]: () => ({
                  next: () => {
                    nextCalls++;
                    return never<IteratorResult<Message>>();
                  },
                }),
              };
            },
          ),
          close: () => sourceCloses++,
        },
        {
          subscriptions: {
            retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
            scheduler: immediateScheduler(),
          },
        },
      );
      const subscription = await client
        .asGuest()
        .createSubscription(create(TopicSchema, { target: [target] }), {
          kind: "entity",
          queryOnReconnect: () => create(QuerySchema, { target }),
        });
      const updates = subscription.updates[Symbol.asyncIterator]();
      const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

      await subscription.activate();
      await vi.waitFor(() => {
        expect(releaseRead).toBeTypeOf("function");
      });
      if (operation === "cancel") await subscription.cancel();
      else await client.close();
      expect(nextCalls).toBe(0);
      expect(subscribes).toBe(2);
      expect(cancelled).toEqual(["pending-read-1", "pending-read-2"]);
      expect(sourceCloses).toBe(operation === "close" ? 1 : 0);
      releaseRead?.();
      await Promise.resolve();
      expect(nextCalls).toBe(0);
      await expect(updates.next()).resolves.toMatchObject({ done: true });
      for (let index = 0; index < 4; index++) await lifecycle.next();
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
      await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
      if (operation === "cancel") await client.close();
    },
  );

  it("uses the shared terminal overflow error when a decoded update follows Entity resynchronization", async () => {
    const target = create(TargetSchema, {
      type: "type.example/Entity",
      criterion: { case: "includeAll", value: true },
    });
    const response = create(QueryResponseSchema, {
      response: create(ResponseSchema, {
        status: create(StatusSchema, { status: { case: "ok", value: {} } }),
      }),
    });
    for (const subscriptions of [
      { updateBufferCapacity: 1 },
      { updateBufferByteCapacity: toBinary(QueryResponseSchema, response).byteLength },
    ]) {
      let subscribes = 0;
      let activations = 0;
      let acceptedTopic: Topic | undefined;
      let cancels = 0;
      const client = Client.usingTransport(
        {
          transport: unaryTransport(
            (method, input) => {
              if (method.name === "Subscribe") {
                subscribes++;
                acceptedTopic = input as Topic;
                return create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `overflow-${String(subscribes)}` }),
                  topic: acceptedTopic,
                });
              }
              if (method.name === "Cancel") cancels++;
              return create(ResponseSchema);
            },
            () => response,
            () => {
              activations++;
              if (activations === 1) return emptyUpdates();
              return (async function* () {
                await Promise.resolve();
                yield create(SubscriptionUpdateSchema, {
                  subscription: create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: "overflow-2" }),
                    topic: requireValue(acceptedTopic, "accepted topic"),
                  }),
                });
              })();
            },
          ),
        },
        {
          subscriptions: {
            ...subscriptions,
            retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
            scheduler: immediateScheduler(),
          },
        },
      );
      const subscription = await client
        .asGuest()
        .createSubscription(create(TopicSchema, { target: [target] }), {
          kind: "entity",
          queryOnReconnect: () => create(QuerySchema, { target }),
        });
      const updates = subscription.updates[Symbol.asyncIterator]();
      const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
      await subscription.activate();
      await vi.waitFor(() => {
        expect(cancels).toBe(2);
      });
      const updateError = await updates.next().catch((error: unknown) => error);
      const lifecycleError = await lifecycle.next().catch((error: unknown) => error);
      expect(updateError).toBe(lifecycleError);
      expect((updateError as Error).message).toContain("overflow");
      expect(cancels).toBe(2);
      await client.close();
      expect(cancels).toBe(2);
    }
  });

  it("surfaces structured unknown-tenant subscription failure without retry", async () => {
    const unknown = new ConnectError("Tenant is not registered.", Code.NotFound, undefined, [
      { desc: ErrorSchema, value: create(ErrorSchema, { type: "TENANT_UNKNOWN" }) },
    ]);
    let subscribes = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method) => {
          if (method.name === "Subscribe") {
            subscribes++;
            throw unknown;
          }
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();

    await expect(subscription.activate()).rejects.toBe(unknown);
    await expect(updates.next()).rejects.toBe(unknown);
    expect(subscribes).toBe(1);
    await client.close();
  });

  it("recreates an unknown Event subscription with a fresh ID and gap notice", async () => {
    const unknown = new ConnectError("Subscription is unknown.", Code.NotFound, undefined, [
      {
        desc: ErrorSchema,
        value: create(ErrorSchema, {
          type: "spine.client.SubscriptionValidationError",
          code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
        }),
      },
    ]);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "unknown-event-topic" }),
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    let subscribes = 0;
    const activations: string[] = [];
    const cancelled: string[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              Validate.check(TopicSchema, input as Topic);
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `unknown-${String(++subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancelled.push((input as Subscription).id?.value ?? "");
            return create(ResponseSchema, {
              status: create(StatusSchema, { status: { case: "ok", value: {} } }),
            });
          },
          undefined,
          () => {
            activations.push(`unknown-${String(subscribes)}`);
            if (activations.length === 1) throw unknown;
            return neverEndingUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    expect(subscribes).toBe(2);
    expect(activations).toEqual(["unknown-1", "unknown-2"]);
    expect(cancelled).toEqual(["unknown-1"]);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "gapPossible" } });
    await subscription.cancel();
    await client.close();
  });

  it("retains more than 32 unread lifecycle notices by default", async () => {
    const topic = create(TopicSchema, {
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    let subscribes = 0;
    let activations = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) =>
            method.name === "Subscribe"
              ? create(SubscriptionSchema, {
                  id: create(SubscriptionIdSchema, { value: `retry-${String(++subscribes)}` }),
                  topic: input as Topic,
                })
              : create(ResponseSchema, {
                  status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                }),
          undefined,
          () => {
            if (++activations <= 33) throw new ConnectError("retry", Code.Unavailable);
            return neverEndingUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 40, maxElapsedMs: 1_000_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const notices = [];
    for (let index = 0; index < 34; index++) {
      const notice = await lifecycle.next();
      if (notice.done) throw new Error("Lifecycle stream ended early.");
      notices.push(notice.value.state);
    }
    expect(notices).toHaveLength(34);
    expect(notices).not.toContain("failed");
    await subscription.cancel();
    await client.close();
  });

  it.each([
    ["unrelated not-found", Code.NotFound],
    ["invalid request", Code.InvalidArgument],
    ["permission denied", Code.PermissionDenied],
    ["unauthenticated", Code.Unauthenticated],
  ] as const)("does not recreate after %s", async (_name, code) => {
    const failure = new ConnectError("terminal activation", code);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "terminal-event-topic" }),
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    let subscribes = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              Validate.check(TopicSchema, input as Topic);
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `terminal-${String(++subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema, {
              status: create(StatusSchema, { status: { case: "ok", value: {} } }),
            });
          },
          undefined,
          () => {
            throw failure;
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);

    await expect(subscription.activate()).rejects.toBe(failure);
    expect(subscribes).toBe(1);
    await client.close();
  });

  it("ends one unknown-subscription recovery episode after its bounded replacement fails", async () => {
    const unknown = new ConnectError("Subscription is unknown.", Code.NotFound, undefined, [
      {
        desc: ErrorSchema,
        value: create(ErrorSchema, {
          type: "spine.client.SubscriptionValidationError",
          code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
        }),
      },
    ]);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "exhausted-event-topic" }),
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    let subscribes = 0;
    const cancelled: string[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              Validate.check(TopicSchema, input as Topic);
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, {
                  value: `exhaust-unknown-${String(++subscribes)}`,
                }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancelled.push((input as Subscription).id?.value ?? "");
            return create(ResponseSchema, {
              status: create(StatusSchema, { status: { case: "ok", value: {} } }),
            });
          },
          undefined,
          () => {
            throw unknown;
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();

    await expect(subscription.activate()).rejects.toBe(unknown);
    await expect(updates.next()).rejects.toBe(unknown);
    expect(subscribes).toBe(2);
    expect(cancelled).toEqual(["exhaust-unknown-1", "exhaust-unknown-2"]);
    await client.close();
  });

  it("queries authoritative Entity state after replacing an unknown subscription", async () => {
    const unknown = new ConnectError("Subscription is unknown.", Code.NotFound, undefined, [
      {
        desc: ErrorSchema,
        value: create(ErrorSchema, {
          type: "spine.client.SubscriptionValidationError",
          code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
        }),
      },
    ]);
    const target = create(TargetSchema, {
      type: ProjectOverviewSchema.typeName,
      criterion: { case: "includeAll", value: true },
    });
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "unknown-entity-topic" }),
      target: [target],
    });
    let subscribes = 0;
    let reads = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              Validate.check(TopicSchema, input as Topic);
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, {
                  value: `entity-unknown-${String(++subscribes)}`,
                }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema, {
              status: create(StatusSchema, { status: { case: "ok", value: {} } }),
            });
          },
          (input) => {
            Validate.check(QuerySchema, input as Query);
            reads++;
            return create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
            });
          },
          () => {
            if (subscribes === 1) throw unknown;
            return neverEndingUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, {
      kind: "entity",
      queryOnReconnect: () =>
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "unknown-entity-recovery" }),
          target,
        }),
    });
    const updates = subscription.updates[Symbol.asyncIterator]();

    await subscription.activate();
    expect(subscribes).toBe(2);
    expect(reads).toBe(1);
    await expect(updates.next()).resolves.toMatchObject({ value: { kind: "resynchronization" } });
    await subscription.cancel();
    await client.close();
  });

  it("stops reconnecting when a previously accepted tenant becomes unknown", async () => {
    const unknown = new ConnectError("Tenant is not registered.", Code.NotFound, undefined, [
      { desc: ErrorSchema, value: create(ErrorSchema, { type: "TENANT_UNKNOWN" }) },
    ]);
    let subscribes = 0;
    const cancelled: string[] = [];
    const streamEnd = Promise.withResolvers<undefined>();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              if (subscribes === 2) throw unknown;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "accepted-tenant" }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel")
              cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
            return create(ResponseSchema);
          },
          undefined,
          () =>
            (async function* () {
              await streamEnd.promise;
              yield* emptyUpdates();
            })(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    try {
      await subscription.activate();
      streamEnd.resolve(undefined);
      await expect(updates.next()).rejects.toBe(unknown);
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
      await expect(lifecycle.next()).resolves.toMatchObject({
        value: { state: "failed", error: unknown },
      });
      expect(cancelled).toEqual(["accepted-tenant"]);
      expect(subscribes).toBe(2);
    } finally {
      streamEnd.resolve(undefined);
      await client.close();
    }
    expect(subscribes).toBe(2);
  });

  it("cleans an initially accepted wire when Activate iterator setup fails before retrying", async () => {
    let subscribes = 0;
    const cancelled: string[] = [];
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `initial-wire-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel")
              cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
            return create(ResponseSchema);
          },
          undefined,
          () =>
            subscribes === 1
              ? (() => {
                  throw new Error("initial Activate setup failed");
                })()
              : neverEndingUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);

    await subscription.activate();
    await vi.waitFor(() => {
      expect(subscribes).toBe(2);
    });
    expect(cancelled).toEqual(["initial-wire-1"]);
    await subscription.cancel();
    expect(cancelled).toEqual(["initial-wire-1", "initial-wire-2"]);
    await client.close();
  });

  it("cleans each accepted retry wire once when Activate setup fails before a later retry", async () => {
    let subscribes = 0;
    const cancelled: string[] = [];
    let active = 0;
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `wire-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel")
              cancelled.push((input as { id?: { value?: string } }).id?.value ?? "");
            return create(ResponseSchema);
          },
          undefined,
          () => {
            active++;
            if (active === 2)
              return {
                [Symbol.asyncIterator]: () => {
                  throw new Error("iterator setup failed");
                },
              };
            return active === 3 ? neverEndingUpdates() : emptyUpdates();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);

    await subscription.activate();
    await vi.waitFor(() => {
      expect(subscribes).toBe(3);
    });
    expect(cancelled).toEqual(["wire-1", "wire-2"]);
    await subscription.cancel();
    expect(cancelled).toEqual(["wire-1", "wire-2", "wire-3"]);
    await client.close();
  });

  it("fails once after retry exhaustion and cleans the final accepted wire", async () => {
    let subscribes = 0;
    let cancels = 0;
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `exhaust-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancels++;
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    const error = await updates.next().catch((value: unknown) => value);
    await vi.waitFor(() => {
      expect(subscribes).toBe(2);
    });
    expect(cancels).toBe(2);
    for (let index = 0; index < 5; index++) await lifecycle.next();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "failed", error } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
    expect(cancels).toBe(2);
  });

  it("expires elapsed retry time after the scheduler wait with one failure and cleanup", async () => {
    let now = 0;
    let subscribes = 0;
    let cancels = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "elapsed" }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancels++;
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 5, delayMs: () => 1 },
          scheduler: {
            now: () => now,
            wait: () => {
              now = 5;
              return Promise.resolve();
            },
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    const error = await updates.next().catch((value: unknown) => value);
    expect(subscribes).toBe(1);
    expect(cancels).toBe(1);
    await lifecycle.next();
    await lifecycle.next();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "failed", error } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
    expect(cancels).toBe(1);
  });

  it("cancels unknown-subscription recovery during backoff without another RPC", async () => {
    const unknown = new ConnectError("Subscription is unknown.", Code.NotFound, undefined, [
      {
        desc: ErrorSchema,
        value: create(ErrorSchema, {
          type: "spine.client.SubscriptionValidationError",
          code: SubscriptionValidationError.UNKNOWN_SUBSCRIPTION,
        }),
      },
    ]);
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "cancelled-unknown-event-topic" }),
      target: [
        create(TargetSchema, {
          type: ProjectCreatedSchema.typeName,
          criterion: { case: "includeAll", value: true },
        }),
      ],
    });
    let subscribes = 0;
    let cancels = 0;
    let waiting: Promise<void> | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              Validate.check(TopicSchema, input as Topic);
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "waiting" }),
                topic: input as Topic,
              });
            }
            if (method.name === "Cancel") cancels++;
            return create(ResponseSchema, {
              status: create(StatusSchema, { status: { case: "ok", value: {} } }),
            });
          },
          undefined,
          () =>
            (async function* () {
              await Promise.resolve();
              yield* emptyUpdates();
              throw unknown;
            })(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: (_delay, signal) =>
              (waiting = new Promise<void>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("retry wait aborted"));
                  },
                  { once: true },
                );
              })),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(waiting).toBeDefined();
    });
    await subscription.cancel();
    expect(subscribes).toBe(1);
    expect(cancels).toBe(1);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await Promise.resolve();
    expect(subscribes).toBe(1);
    await client.close();
  });

  it("client close aborts a scheduler wait promptly without starting a later retry RPC", async () => {
    let subscribes = 0;
    let waiting: Promise<void> | undefined;
    let sourceCloses = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "close-wait" }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
        close: () => sourceCloses++,
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 2, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: (_delay, signal) =>
              (waiting = new Promise<void>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("retry wait aborted"));
                  },
                  { once: true },
                );
              })),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(waiting).toBeDefined();
    });
    await client.close();
    expect(subscribes).toBe(1);
    expect(sourceCloses).toBe(1);
    await lifecycle.next();
    await lifecycle.next();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await Promise.resolve();
    expect(subscribes).toBe(1);
  });

  it("rejects pending initial activation when cancellation aborts its retry wait", async () => {
    let waiting: Promise<void> | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method) => {
          if (method.name === "Subscribe") throw new Error("initial retry failure");
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: (_delay, signal) =>
              (waiting = new Promise<void>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("retry wait aborted"));
                  },
                  { once: true },
                );
              })),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const activation = subscription.activate();

    await vi.waitFor(() => {
      expect(waiting).toBeDefined();
    });
    await subscription.cancel();
    await expect(activation).rejects.toThrow("aborted");
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("fences an abort-ignoring retry wait after caller activation abort", async () => {
    let subscribes = 0;
    let releaseWait: (() => void) | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method) => {
          if (method.name === "Subscribe") {
            subscribes++;
            throw new Error("initial retry failure");
          }
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: () => new Promise<void>((resolve) => (releaseWait = resolve)),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const abort = new AbortController();
    const activation = subscription.activate({ abortOn: abort.signal });

    await vi.waitFor(() => {
      expect(releaseWait).toBeTypeOf("function");
    });
    abort.abort(new Error("activation interrupted"));
    releaseWait?.();
    await expect(activation).rejects.toThrow("activation interrupted");
    expect(subscribes).toBe(1);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    const failedLifecycle = await lifecycle.next();
    expect(failedLifecycle.done).toBe(false);
    if (failedLifecycle.done || failedLifecycle.value.state !== "failed")
      throw new Error("expected failed lifecycle notice");
    expect(failedLifecycle.value.error.message).toBe("activation interrupted");
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
    expect(subscribes).toBe(1);
  });

  it("settles an initial retry when its scheduler wait never observes caller abort", async () => {
    vi.useFakeTimers();
    let subscribes = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method) => {
          if (method.name === "Subscribe") {
            subscribes++;
            throw new Error("initial retry failure");
          }
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => never<undefined>() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const abort = new AbortController();
    const activation = subscription.activate({ abortOn: abort.signal });

    vi.runAllTicks();
    abort.abort(new Error("activation interrupted"));
    const deadline = new Promise<never>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error("activation did not settle"));
      }, 1),
    );
    const settlement = expect(Promise.race([activation, deadline])).rejects.toThrow(
      "activation interrupted",
    );
    await vi.advanceTimersByTimeAsync(1);
    await settlement;
    expect(subscribes).toBe(1);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    const failedLifecycle = await lifecycle.next();
    expect(failedLifecycle.done).toBe(false);
    if (failedLifecycle.done || failedLifecycle.value.state !== "failed")
      throw new Error("expected failed lifecycle notice");
    expect(failedLifecycle.value.error.message).toBe("activation interrupted");
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await expect(client.close()).resolves.toBeUndefined();
    vi.useRealTimers();
  });

  it("preserves binary event payloads while freezing a delivered update", async () => {
    let topic: Topic | undefined;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          topic = input as Topic;
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "binary" }),
            topic,
          });
        },
        undefined,
        () =>
          (async function* () {
            await Promise.resolve();
            yield create(SubscriptionUpdateSchema, {
              subscription: create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "binary" }),
                topic: requireValue(topic, "subscription topic"),
              }),
              update: {
                case: "eventUpdates",
                value: create(EventUpdatesSchema, {
                  event: [
                    create(EventSchema, {
                      id: create(EventIdSchema, { value: "event" }),
                      context: create(EventContextSchema),
                      message: { typeUrl: "type.example/Binary", value: new Uint8Array([1, 2]) },
                    }),
                  ],
                }),
              },
            });
          })(),
      ),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    await subscription.activate();
    const next = await subscription.updates[Symbol.asyncIterator]().next();
    if (
      next.done ||
      next.value.kind !== "update" ||
      next.value.update.update.case !== "eventUpdates"
    )
      throw new Error("expected binary event update");
    const value = next.value.update.update.value.event[0]?.message?.value;
    expect(value).toEqual(new Uint8Array([1, 2]));
    expect(Object.isFrozen(next.value)).toBe(true);
    await subscription.cancel();
    await client.close();
  });

  it("fails both streams deterministically when lifecycle capacity overflows", async () => {
    const client = Client.usingTransport(
      { transport: updateTransport() },
      { subscriptions: { lifecycleBufferCapacity: 1 } },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await expect(subscription.activate()).rejects.toThrow("lifecycle buffer overflow");
    const lifecycleError = await lifecycle.next().catch((error: unknown) => error);
    const updateError = await subscription.updates[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    expect(updateError).toBe(lifecycleError);
    expect((updateError as Error).message).toContain("lifecycle buffer overflow");
    await client.close();
  });

  beforeEach(() => browserFactories.connect.mockReset());
  beforeEach(() => browserFactories.grpcWeb.mockReset());

  it("selects each explicit protocol for post and read with fresh request metadata", async () => {
    const calls: BrowserCall[] = [];
    browserFactories.grpcWeb.mockImplementation((options: unknown) =>
      browserTransport("grpc-web", interceptorsFrom(options), calls),
    );
    browserFactories.connect.mockImplementation((options: unknown) =>
      browserTransport("connect", interceptorsFrom(options), calls),
    );
    let sequence = 0;
    const options: BrowserClientOptions = {
      onRequestMetadata: () => ({ "x-application-call": String(++sequence) }),
    };
    expectTypeOf(options).toExtend<BrowserClientOptions>();

    const grpcWeb = Client.forGrpcWeb("https://gateway.example", options);
    const connect = Client.forConnect("https://gateway.example", options);
    await grpcWeb.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" }));
    await grpcWeb.asGuest().send(create(QuerySchema));
    await connect.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" }));
    await connect.asGuest().send(create(QuerySchema));

    expect(calls).toEqual([
      { protocol: "grpc-web", method: "Post", metadata: "1" },
      { protocol: "grpc-web", method: "Read", metadata: "2" },
      { protocol: "connect", method: "Post", metadata: "3" },
      { protocol: "connect", method: "Read", metadata: "4" },
    ]);
    expect(browserFactories.grpcWeb).toHaveBeenCalledTimes(1);
    expect(browserFactories.connect).toHaveBeenCalledTimes(1);
    expect(browserFactories.grpcWeb).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://gateway.example",
        interceptors: [expect.any(Function)],
      }),
    );
    expect(browserFactories.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://gateway.example",
        interceptors: [expect.any(Function)],
        useBinaryFormat: true,
      }),
    );
    await Promise.all([grpcWeb.close(), connect.close()]);
  });

  it("rejects a metadata provider failure before its selected transport executes", async () => {
    const calls: BrowserCall[] = [];
    browserFactories.grpcWeb.mockImplementation((options: unknown) =>
      browserTransport("grpc-web", interceptorsFrom(options), calls),
    );
    const client = Client.forGrpcWeb("https://gateway.example", {
      onRequestMetadata: () => {
        throw new Error("metadata unavailable");
      },
    });

    await expect(client.asGuest().send(create(QuerySchema))).rejects.toThrow(
      "metadata unavailable",
    );
    expect(calls).toEqual([]);
    await client.close();
  });

  it("passes configured browser credentials to the explicitly selected transport", async () => {
    const browserFetch = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal("fetch", browserFetch);
    browserFactories.grpcWeb.mockReturnValue(source().transport);

    const client = Client.forGrpcWeb("https://gateway.example", { credentials: "include" });
    const factoryOptions = browserFactories.grpcWeb.mock.calls[0]?.[0] as {
      fetch?: typeof globalThis.fetch;
    };
    await factoryOptions.fetch?.("https://gateway.example/session", { credentials: "omit" });

    expect(browserFetch).toHaveBeenCalledWith(
      "https://gateway.example/session",
      expect.objectContaining({ credentials: "include" }),
    );
    await client.close();
  });

  it("rejects an invalid browser Fetch credential mode before constructing a transport", () => {
    expect(() =>
      Client.forGrpcWeb("https://gateway.example", {
        credentials: "invalid" as RequestCredentials,
      }),
    ).toThrow("credentials");
    expect(browserFactories.grpcWeb).not.toHaveBeenCalled();
  });

  it("uses an injected transport for post and send", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        calls.push(method.name);
        if (method.name === "Post") {
          const command = input as { readonly id?: { readonly uuid?: string } };
          return create(AckSchema, {
            messageId: AnyPacker.pack(
              CommandIdSchema,
              create(CommandIdSchema, { uuid: requireValue(command.id?.uuid, "command ID") }),
            ),
            status: create(StatusSchema, { status: { case: "ok", value: {} } }),
          });
        }
        return create(QueryResponseSchema, {
          response: create(ResponseSchema, {
            status: create(StatusSchema),
          }),
        });
      }),
    });

    await expect(
      client.asGuest().post(ActorContextSchema, create(ActorContextSchema)),
    ).resolves.toEqual({
      kind: "ok",
    });
    await client.onBehalfOf("alice").send(create(QuerySchema));

    expect(calls).toEqual(["Post", "Read"]);
    await client.close();
  });

  it("creates a subscription before activation and cancels it after activation", async () => {
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        calls.push(method.name);
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-1" }),
            topic: input as Topic,
          });
        return create(ResponseSchema);
      }),
    });

    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    expect(calls).toEqual([]);
    await subscription.activate();
    await subscription.cancel();

    expect(calls).toEqual(["Subscribe", "Cancel"]);
    await client.close();
  });

  it("closes admitted unary work and inactive subscriptions terminally", async () => {
    let resolveRead: (() => void) | undefined;
    let cancelled = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => {
          if (method.name === "Cancel") cancelled++;
          return create(ResponseSchema);
        },
        async () => {
          await new Promise<void>((resolve) => (resolveRead = resolve));
          return create(QueryResponseSchema);
        },
      ),
    });
    const scope = client.asGuest();
    const read = scope.send(create(QuerySchema));
    const readResult = expect(read).rejects.toThrow("client is closing");
    const subscription = await scope.createSubscription(eventTopic(), eventSubscription);

    const closed = client.close();
    resolveRead?.();
    await closed;
    await readResult;
    await subscription.cancel();
    expect(cancelled).toBe(0);
    await expect(subscription.activate()).rejects.toThrow("client is closing");
  });

  it("rejects invalid accepted and delivered subscription identities and cancels the wire subscription", async () => {
    const topic = eventTopic();
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport((method) => {
        calls.push(method.name);
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "" }),
            topic,
          });
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await expect(subscription.activate()).rejects.toThrow("subscription ID");
    expect(calls).toEqual(["Subscribe", "Cancel"]);
    await client.close();
    expect(calls).toEqual(["Subscribe", "Cancel"]);
  });

  it("exhausts EOF retries and does not re-cancel accepted wires during client close", async () => {
    let cancels = 0;
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method, input) => {
          if (method.name === "Subscribe")
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "s-done" }),
              topic: input as Topic,
            });
          if (method.name === "Cancel") cancels++;
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    await expect(subscription.updates[Symbol.asyncIterator]().next()).rejects.toThrow(
      "ended unexpectedly",
    );
    expect(cancels).toBe(2);
    await client.close();
    expect(cancels).toBe(2);
  });

  it("reconnects an event subscription after EOF through the injected scheduler", async () => {
    let subscribes = 0;
    let releaseRetry: (() => void) | undefined;
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `s-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: () => new Promise<void>((resolve) => (releaseRetry = resolve)),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(releaseRetry).toBeTypeOf("function");
    });
    releaseRetry?.();
    await vi.waitFor(() => {
      expect(subscribes).toBe(2);
    });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "gapPossible" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await subscription.cancel();
    await client.close();
  });

  it("starts a fresh retry episode after a stream remains healthy for the retry window", async () => {
    let now = 0;
    let subscribes = 0;
    const endings: PromiseWithResolvers<undefined>[] = [];
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `episode-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => {
            const ending = Promise.withResolvers<undefined>();
            endings.push(ending);
            return (async function* () {
              await ending.promise;
              yield* emptyUpdates();
            })();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 10, delayMs: () => 1 },
          scheduler: { now: () => now, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);

    await subscription.activate();
    now = 10;
    endings[0]?.resolve(undefined);
    await vi.waitFor(() => {
      expect(subscribes).toBe(2);
    });
    now = 20;
    endings[1]?.resolve(undefined);
    await vi.waitFor(() => {
      expect(subscribes).toBe(3);
    });

    await subscription.cancel();
    await client.close();
  });

  it("exhausts recovery retries after a stable stream when later Subscribe calls fail rapidly", async () => {
    let now = 0;
    let subscribes = 0;
    let endStream: ((value: undefined) => void) | undefined;
    let waits = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              if (subscribes > 1) throw new Error("recovery subscribe failed");
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "stable-then-failing" }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => {
            const ending = Promise.withResolvers<undefined>();
            endStream = ending.resolve;
            return (async function* () {
              await ending.promise;
              yield* emptyUpdates();
            })();
          },
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 10, delayMs: () => 1 },
          scheduler: {
            now: () => now,
            wait: () => {
              waits++;
              if (waits === 1) return Promise.resolve();
              return never<undefined>();
            },
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();

    await subscription.activate();
    now = 10;
    endStream?.(undefined);

    await expect(updates.next()).rejects.toThrow("recovery subscribe failed");
    expect(subscribes).toBe(2);
    expect(waits).toBe(1);
    await client.close();
  });

  it("reauthenticates with the live cancellation signal before reconnecting", async () => {
    let subscribes = 0;
    const reauthenticate = vi.fn((signal: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return Promise.resolve();
    });
    const topic = eventTopic();
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `reauth-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        onReauthenticateBeforeReconnect: reauthenticate,
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);

    await subscription.activate();
    await vi.waitFor(() => {
      expect(subscribes).toBe(2);
    });

    expect(reauthenticate).toHaveBeenCalledTimes(1);
    expect(reauthenticate.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
    await subscription.cancel();
    await client.close();
  });

  it("aborts an in-progress reauthentication hook on cancel and never starts a second Subscribe", async () => {
    let subscribes = 0;
    let releaseRetry: (() => void) | undefined;
    let hookSignal: AbortSignal | undefined;
    let rejectHook: ((error: Error) => void) | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `cancel-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        onReauthenticateBeforeReconnect: (signal) => {
          hookSignal = signal;
          return new Promise<void>((_resolve, reject) => (rejectHook = reject));
        },
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: () => new Promise<void>((resolve) => (releaseRetry = resolve)),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);

    await subscription.activate();
    await vi.waitFor(() => {
      expect(releaseRetry).toBeTypeOf("function");
    });
    releaseRetry?.();
    await vi.waitFor(() => {
      expect(hookSignal).toBeDefined();
    });
    await subscription.cancel();
    rejectHook?.(new Error("late hook rejection"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hookSignal?.aborted).toBe(true);
    expect(subscribes).toBe(1);
    await client.close();
  });

  it("ignores a late successful reauthentication hook after terminal cancellation", async () => {
    let subscribes = 0;
    let releaseRetry: (() => void) | undefined;
    let hookSignal: AbortSignal | undefined;
    let resolveHook: (() => void) | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `late-success-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        onReauthenticateBeforeReconnect: (signal) => {
          hookSignal = signal;
          return new Promise<void>((resolve) => (resolveHook = resolve));
        },
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: {
            now: () => 0,
            wait: () => new Promise<void>((resolve) => (releaseRetry = resolve)),
          },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    await vi.waitFor(() => {
      expect(releaseRetry).toBeTypeOf("function");
    });
    releaseRetry?.();
    await vi.waitFor(() => {
      expect(hookSignal).toBeDefined();
    });
    await subscription.cancel();
    resolveHook?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hookSignal?.aborted).toBe(true);
    expect(subscribes).toBe(1);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "closed" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("rechecks the scheduler deadline after a successful reauthentication before Subscribe", async () => {
    let now = 0;
    let subscribes = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `deadline-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        onReauthenticateBeforeReconnect: () => {
          now = 1;
          return Promise.resolve();
        },
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1, delayMs: () => 1 },
          scheduler: { now: () => now, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();

    await subscription.activate();
    await expect(updates.next()).rejects.toThrow("ended unexpectedly");

    expect(subscribes).toBe(1);
    await client.close();
  });

  it("exhausts a never-settling reauthentication hook without a second Subscribe", async () => {
    let subscribes = 0;
    let hookSignal: AbortSignal | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `timeout-${String(subscribes)}` }),
                topic: input as Topic,
              });
            }
            return create(ResponseSchema);
          },
          undefined,
          () => emptyUpdates(),
        ),
      },
      {
        onReauthenticateBeforeReconnect: (signal) => {
          hookSignal = signal;
          return never<undefined>();
        },
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();

    await subscription.activate();
    await expect(updates.next()).rejects.toThrow("reauthentication");

    expect(hookSignal?.aborted).toBe(true);
    expect(subscribes).toBe(1);
    await client.close();
  });

  it("normalizes a non-Error stream rejection into one failed lifecycle notice", async () => {
    let cancels = 0;
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe")
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "s-non-error" }),
              topic: input as Topic,
            });
          if (method.name === "Cancel") cancels++;
          return create(ResponseSchema);
        },
        undefined,
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve().then(() => {
                throw JSON.parse('"stream rejected without an Error"');
              }),
          }),
        }),
      ),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();

    await subscription.activate();
    const updateError = await updates.next().catch((error: unknown) => error);
    expect(updateError).toBeInstanceOf(Error);
    expect((updateError as Error).message).toBe("stream rejected without an Error");
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({
      value: { state: "failed", error: updateError },
    });
    expect(cancels).toBe(1);
    await client.close();
    expect(cancels).toBe(1);
  });

  it("waits for a validated idle subscription ACK before activation and connected", async () => {
    const releaseAck = Promise.withResolvers<undefined>();
    const streamStarted = Promise.withResolvers<undefined>();
    const topic = eventTopic();
    const subscriptionWire = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-idle-ack" }),
      topic,
    });
    let first = true;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => (method.name === "Subscribe" ? subscriptionWire : create(ResponseSchema)),
        undefined,
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (!first) return never<IteratorResult<Message>>();
              first = false;
              streamStarted.resolve(undefined);
              await releaseAck.promise;
              return {
                done: false,
                value: create(SubscriptionUpdateSchema, {
                  subscription: subscriptionWire,
                  response: create(ResponseSchema, {
                    status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                  }),
                }),
              };
            },
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        }),
        false,
      ),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const activation = subscription.activate();
    let activated = false;
    void activation.then(() => {
      activated = true;
    });
    try {
      await streamStarted.promise;
      await Promise.resolve();
      expect(activated).toBe(false);
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
      releaseAck.resolve(undefined);
      await activation;
      await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    } finally {
      releaseAck.resolve(undefined);
      await activation.catch(() => undefined);
      await client.close();
    }
  });

  it("rejects a second response-only activation ACK after readiness", async () => {
    const topic = eventTopic();
    const wire = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-duplicate-ack" }),
      topic,
    });
    const ack = create(SubscriptionUpdateSchema, {
      subscription: wire,
      response: create(ResponseSchema, {
        status: create(StatusSchema, { status: { case: "ok", value: {} } }),
      }),
    });
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => {
          if (method.name === "Subscribe") return wire;
          if (method.name === "Cancel") cancels++;
          return create(ResponseSchema);
        },
        undefined,
        () =>
          (async function* () {
            yield ack;
            await Promise.resolve();
            yield ack;
          })(),
        false,
      ),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const updates = subscription.updates[Symbol.asyncIterator]();
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await subscription.activate();
    await expect(updates.next()).rejects.toThrow("duplicate activation ACK");
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "failed" } });
    expect(cancels).toBe(1);
    await client.close();
  });

  it.each([
    [
      "missing response",
      (wire: Subscription) => create(SubscriptionUpdateSchema, { subscription: wire }),
    ],
    [
      "unsuccessful response",
      (wire: Subscription) =>
        create(SubscriptionUpdateSchema, {
          subscription: wire,
          response: create(ResponseSchema, {
            status: create(StatusSchema, {
              status: { case: "error", value: create(ErrorSchema) },
            }),
          }),
        }),
    ],
    [
      "mismatched ID",
      (wire: Subscription) =>
        create(SubscriptionUpdateSchema, {
          subscription: create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "other" }),
            topic: wire.topic,
          }),
          response: create(ResponseSchema, {
            status: create(StatusSchema, { status: { case: "ok", value: {} } }),
          }),
        }),
    ],
    [
      "business update before ACK",
      (wire: Subscription) =>
        create(SubscriptionUpdateSchema, {
          subscription: wire,
          response: create(ResponseSchema, {
            status: create(StatusSchema, { status: { case: "ok", value: {} } }),
          }),
          update: { case: "eventUpdates", value: create(EventUpdatesSchema) },
        }),
    ],
  ])("rejects an activation %s", async (_name, invalid) => {
    const topic = eventTopic();
    const wire = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-invalid-ack" }),
      topic,
    });
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method) => {
          if (method.name === "Subscribe") return wire;
          if (method.name === "Cancel") cancels++;
          return create(ResponseSchema);
        },
        undefined,
        () =>
          (async function* () {
            await Promise.resolve();
            yield invalid(wire);
          })(),
        false,
      ),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await expect(subscription.activate()).rejects.toThrow(/ACK|ID/);
    expect(cancels).toBe(1);
    await client.close();
  });

  it("never reports connected when every Activate stream ends before ACK", async () => {
    const topic = eventTopic();
    let subscribes = 0;
    let cancels = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method) => {
            if (method.name === "Subscribe") {
              subscribes++;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: `s-before-ack-${String(subscribes)}` }),
                topic,
              });
            }
            if (method.name === "Cancel") cancels++;
            return create(ResponseSchema);
          },
          undefined,
          emptyUpdates,
          false,
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: { now: () => 0, wait: () => Promise.resolve() },
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await expect(subscription.activate()).rejects.toThrow("before activation ACK");
    expect(subscribes).toBe(2);
    expect(cancels).toBe(2);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "failed" } });
    await client.close();
  });

  it("bounds a stalled remote cancellation", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport((method, input, signal) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-stall" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel")
          return new Promise<Message>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("cleanup timed out"));
              },
              {
                once: true,
              },
            );
          });
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const cancellation = subscription.cancel();
    const rejected = expect(cancellation).rejects.toThrow("cleanup timed out");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    vi.useRealTimers();
  });

  it("coalesces one failed Cancel attempt then retries from the same handle", async () => {
    const topic = eventTopic();
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-cancel-retry" }),
            topic,
          });
        if (method.name === "Cancel" && ++cancels === 1)
          throw new Error("temporary Cancel failure");
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const first = subscription.cancel();
    expect(subscription.cancel()).toBe(first);
    await expect(first).rejects.toThrow("temporary Cancel failure");
    await expect(subscription.cancel()).resolves.toBeUndefined();
    expect(cancels).toBe(2);
    await client.close();
    expect(cancels).toBe(2);
  });

  it("coalesces explicit Cancel, iterator return, and client close while stopping updates locally", async () => {
    const topic = eventTopic();
    const cancelGate = Promise.withResolvers<undefined>();
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(async (method) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-overlap" }),
            topic,
          });
        if (method.name === "Cancel") {
          cancels++;
          await cancelGate.promise;
        }
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const iterator = subscription.updates[Symbol.asyncIterator]();
    const next = iterator.next();
    const cancellation = subscription.cancel();
    const returned = iterator.return?.();
    const closing = client.close();
    await expect(next).resolves.toMatchObject({ done: true });
    await returned;
    await vi.waitFor(() => {
      expect(cancels).toBe(1);
    });
    cancelGate.resolve(undefined);
    await Promise.all([cancellation, closing]);
    expect(cancels).toBe(1);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("settles cancellation when a non-cooperative transport ignores abort", async () => {
    vi.useFakeTimers();
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-non-cooperative" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel") return never<Message>();
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const cancellation = subscription.cancel();
    const cancellationFailure = cancellation.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    await cancellationFailure.then((failure) => {
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) throw new Error("expected cancellation failure");
      expect(failure.message).toContain("timed out");
    });
    const closing = expect(client.close()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    expect(client.cleanupFailures).toHaveLength(1);
    vi.useRealTimers();
  });

  it("retains each failed cancellation and leaves the source available for retry", async () => {
    let closed = 0;
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-cleanup-failure" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel") throw new Error("cancel failed");
        return create(ResponseSchema);
      }),
      close: () => closed++,
    });
    const first = await client.asGuest().createSubscription(topic, eventSubscription);
    const second = await client.asGuest().createSubscription(topic, eventSubscription);
    await first.activate();
    await second.activate();
    await expect(client.close()).rejects.toThrow("cancel failed");
    expect(closed).toBe(0);
    expect(client.cleanupFailures).toHaveLength(2);
    await expect(client.close()).rejects.toThrow("cancel failed");
    expect(closed).toBe(0);
  });

  it("preserves an invalid activation failure when compensating cancellation fails", async () => {
    let cancels = 0;
    let closed = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel") {
          cancels++;
          throw new Error("compensating cancel failed");
        }
        return create(ResponseSchema);
      }),
      close: () => closed++,
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const failure = await subscription.activate().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ClientProtocolError);
    expect((failure as Error).message).toContain("subscription ID");
    expect(client.cleanupFailures).toHaveLength(1);
    expect(client.cleanupFailures[0]?.message).toBe("compensating cancel failed");
    expect(cancels).toBe(1);
    await expect(client.close()).rejects.toThrow("compensating cancel failed");
    expect(cancels).toBe(2);
    expect(closed).toBe(0);
  });

  it("serializes activation and cancels a late accepted subscription once", async () => {
    let resolveSubscribe: ((value: Message) => void) | undefined;
    let subscribes = 0;
    let cancels = 0;
    let subscribedTopic: Topic | undefined;
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport(async (method, input) => {
        if (method.name === "Subscribe") {
          subscribes++;
          subscribedTopic = input as Topic;
          return await new Promise<Message>((resolve) => (resolveSubscribe = resolve));
        }
        if (method.name === "Cancel") cancels++;
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const pendingUpdate = subscription.updates[Symbol.asyncIterator]().next();
    const activation = subscription.activate();
    const duplicate = subscription.activate();
    const activationError = activation.catch((error: unknown) => error);
    const duplicateError = duplicate.catch((error: unknown) => error);
    const cancellation = subscription.cancel();
    expect(subscription.cancel()).toBe(cancellation);
    resolveSubscribe?.(
      create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: "s-late" }),
        topic: requireValue(subscribedTopic, "subscribed topic"),
      }),
    );
    for (const failure of [await activationError, await duplicateError]) {
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) throw new Error("expected activation failure");
      expect(failure.message).toContain("aborted");
    }
    await cancellation;
    await expect(pendingUpdate).resolves.toMatchObject({ done: true });
    expect(subscribes).toBe(1);
    expect(cancels).toBe(1);
    await client.close();
    expect(cancels).toBe(1);
  });

  it("settles close while retaining a source needed for a late Subscribe response", async () => {
    let closed = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method) =>
        method.name === "Subscribe" ? never<Message>() : create(ResponseSchema),
      ),
      close: () => closed++,
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    void subscription.activate().catch(() => undefined);
    await Promise.resolve();

    await expect(client.close()).rejects.toThrow("late Subscribe response");
    expect(client.cleanupFailures).toHaveLength(1);
    expect(closed).toBe(0);
  });

  it("settles cancellation requested synchronously while Subscribe is dispatched", async () => {
    let cancellation: Promise<void> | undefined;
    const client = Client.usingTransport({
      transport: unaryTransport((method) => {
        if (method.name === "Subscribe") {
          cancellation = subscription.cancel();
          return never<Message>();
        }
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const activationError = subscription.activate().catch((error: unknown) => error);

    await expect(cancellation).resolves.toBeUndefined();
    await activationError.then((failure) => {
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) throw new Error("expected activation failure");
      expect(failure.message).toContain("aborted");
    });
    await expect(subscription.updates[Symbol.asyncIterator]().next()).resolves.toMatchObject({
      done: true,
    });
    await expect(client.close()).rejects.toThrow("late Subscribe response");
  });

  it("cancels a wire accepted after client close exactly once", async () => {
    let resolveSubscribe: ((value: Message) => void) | undefined;
    let topic: Topic | undefined;
    let cancels = 0;
    const client = Client.usingTransport({
      transport: unaryTransport(async (method, input) => {
        if (method.name === "Subscribe") {
          topic = input as Topic;
          return await new Promise<Message>((resolve) => (resolveSubscribe = resolve));
        }
        if (method.name === "Cancel") cancels++;
        return create(ResponseSchema);
      }),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    void subscription.activate().catch(() => undefined);
    await Promise.resolve();
    await expect(client.close()).rejects.toThrow("late Subscribe response");

    resolveSubscribe?.(
      create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: "after-close" }),
        topic: requireValue(topic, "subscription topic"),
      }),
    );
    await vi.waitFor(() => {
      expect(cancels).toBe(1);
    });
    await client.close();
    expect(cancels).toBe(1);
  });

  it("settles local streams when update next ignores cancellation", async () => {
    let nextCalls = 0;
    let closed = 0;
    const topic = eventTopic();
    const updates: AsyncIterable<Message> = {
      [Symbol.asyncIterator](): AsyncIterator<Message> {
        return {
          next: () => {
            nextCalls++;
            return never<IteratorResult<Message>>();
          },
        };
      },
    };
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) =>
          method.name === "Subscribe"
            ? create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "noncooperative-stream" }),
                topic: input as Topic,
              })
            : create(ResponseSchema),
        undefined,
        () => updates,
      ),
      close: () => closed++,
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    const localUpdates = subscription.updates[Symbol.asyncIterator]();
    await subscription.activate();
    await vi.waitFor(() => {
      expect(nextCalls).toBe(1);
    });

    await expect(client.close()).resolves.toBeUndefined();
    expect(closed).toBe(1);
    await expect(localUpdates.next()).resolves.toMatchObject({ done: true });
  });

  it("preserves a full lifecycle queue before one observable closed terminal notice", async () => {
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method, _input, signal) =>
          method.name === "Subscribe"
            ? new Promise<Message>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("activation aborted"));
                  },
                  { once: true },
                );
              })
            : create(ResponseSchema),
        ),
      },
      { subscriptions: { lifecycleBufferCapacity: 1 } },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    const activation = subscription.activate();
    await Promise.resolve();
    await subscription.cancel();
    await expect(activation).rejects.toThrow("aborted");
    await expect(lifecycle.next()).resolves.toMatchObject({
      done: false,
      value: { state: "connecting" },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({
      done: false,
      value: { state: "closed" },
    });
    await expect(lifecycle.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("rejects creation and activation through their caller-owned abort signals", async () => {
    let subscribes = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe") subscribes++;
        return create(SubscriptionSchema, {
          id: create(SubscriptionIdSchema, { value: "abort" }),
          topic: input as Topic,
        });
      }),
    });
    const creationAbort = new AbortController();
    creationAbort.abort(new Error("creation stopped"));
    await expect(
      client
        .asGuest()
        .createSubscription(eventTopic(), { kind: "event", abortOn: creationAbort.signal }),
    ).rejects.toThrow("creation stopped");

    const activationAbort = new AbortController();
    const subscription = await client
      .asGuest()
      .createSubscription(eventTopic(), { kind: "event", abortOn: activationAbort.signal });
    activationAbort.abort(new Error("subscription stopped"));
    await expect(subscription.activate({ abortOn: activationAbort.signal })).rejects.toThrow(
      "subscription stopped",
    );
    expect(subscribes).toBe(0);
    await subscription.cancel();
    await expect(subscription.activate()).rejects.toThrow("cancelled");
    await client.close();
  });

  it("defers source closure when remote cancellation fails", async () => {
    const topic = eventTopic();
    let closed = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "aggregate" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel") throw new Error("cancel failed");
        return create(ResponseSchema);
      }),
      close: () => {
        closed++;
        throw new Error("source close failed");
      },
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    await expect(client.close()).rejects.toThrow("cancel failed");
    expect(closed).toBe(0);
  });

  it("fails activation without attempting cleanup when Subscribe rejects before a wire exists", async () => {
    let cancels = 0;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method) => {
          if (method.name === "Subscribe") throw new Error("subscribe failed");
          if (method.name === "Cancel") cancels++;
          return create(ResponseSchema);
        }),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    await expect(subscription.activate()).rejects.toThrow("subscribe failed");
    expect(cancels).toBe(0);
    await client.close();
  });

  it("emits one connecting transition for concurrent activation calls", async () => {
    const client = Client.usingTransport({
      transport: updateTransport(0),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await Promise.all([subscription.activate(), subscription.activate()]);
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connecting" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await subscription.cancel();
    await client.close();
  });

  it("rejects a concurrent pending next without stranding the first call", async () => {
    const client = Client.usingTransport({
      transport: updateTransport(2, () => never<undefined>()),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    await subscription.activate();
    const updates = subscription.updates[Symbol.asyncIterator]();
    await updates.next();
    const first = updates.next();
    await expect(updates.next()).rejects.toThrow("one pending next");
    await subscription.cancel();
    await expect(first).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("settles a pending iterator locally when its transport ignores cancellation", async () => {
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) =>
          method.name === "Subscribe"
            ? create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "s-pending" }),
                topic: input as Topic,
              })
            : create(ResponseSchema),
        undefined,
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => never<IteratorResult<Message>>(),
          }),
        }),
      ),
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    const pending = subscription.updates[Symbol.asyncIterator]().next();
    await subscription.cancel();
    await expect(pending).resolves.toMatchObject({ done: true });
  });

  it("retains failed remote cleanup for a later explicit close retry", async () => {
    let closed = 0;
    let cancels = 0;
    const topic = eventTopic();
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe")
          return create(SubscriptionSchema, {
            id: create(SubscriptionIdSchema, { value: "s-fail" }),
            topic: input as Topic,
          });
        if (method.name === "Cancel" && ++cancels === 1) throw new Error("cancel failed");
        return create(ResponseSchema);
      }),
      close: () => closed++,
    });
    const subscription = await client.asGuest().createSubscription(topic, eventSubscription);
    await subscription.activate();
    await expect(client.close()).rejects.toThrow("cancel failed");
    expect(client.cleanupFailures).toHaveLength(1);
    expect(closed).toBe(0);
    await expect(client.close()).resolves.toBeUndefined();
    expect(client.cleanupFailures).toHaveLength(0);
    expect(cancels).toBe(2);
    expect(closed).toBe(1);
  });

  it("maps accepted, error, and rejection acknowledgements for the posted command", async () => {
    const statuses = [
      create(StatusSchema, { status: { case: "ok", value: {} } }),
      create(StatusSchema, { status: { case: "error", value: create(ErrorSchema) } }),
      create(StatusSchema, { status: { case: "rejection", value: create(EventSchema) } }),
    ];
    let index = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        expect(method.name).toBe("Post");
        const command = input as { id?: { uuid?: string } };
        return create(AckSchema, {
          messageId: AnyPacker.pack(
            CommandIdSchema,
            create(CommandIdSchema, { uuid: requireValue(command.id?.uuid, "command ID") }),
          ),
          status: statuses[index++],
        });
      }),
    });

    expect(
      (await client.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" }))).kind,
    ).toBe("ok");
    expect(
      (await client.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" }))).kind,
    ).toBe("error");
    expect(
      (await client.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" }))).kind,
    ).toBe("rejection");
    await client.close();
  });

  it("sends invalid commands so the server can return its validation result", async () => {
    let packedMessage: Parameters<typeof AnyPacker.unpack>[0] | undefined;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        expect(method.name).toBe("Post");
        const command = input as {
          readonly id?: { readonly uuid?: string };
          readonly message?: Parameters<typeof AnyPacker.unpack>[0];
        };
        packedMessage = command.message;
        return create(AckSchema, {
          messageId: AnyPacker.pack(
            CommandIdSchema,
            create(CommandIdSchema, {
              uuid: requireValue(command.id?.uuid, "command ID"),
            }),
          ),
          status: create(StatusSchema, {
            status: { case: "error", value: create(ErrorSchema) },
          }),
        });
      }),
    });

    await expect(client.asGuest().post(UserIdSchema, create(UserIdSchema))).resolves.toMatchObject({
      kind: "error",
    });
    expect(
      AnyPacker.tryUnpack(requireValue(packedMessage, "packed command"), UserIdSchema),
    ).toEqual(create(UserIdSchema));
    await client.close();
  });

  it("rejects malformed and mismatched command acknowledgements", async () => {
    let malformed = true;
    const client = Client.usingTransport({
      transport: unaryTransport((_method, input) => {
        const command = input as { id?: { uuid?: string } };
        return create(AckSchema, {
          messageId: malformed
            ? undefined
            : AnyPacker.pack(
                CommandIdSchema,
                create(CommandIdSchema, {
                  uuid: `${requireValue(command.id?.uuid, "command ID")}-other`,
                }),
              ),
          status: create(StatusSchema, { status: { case: "ok", value: {} } }),
        });
      }),
    });
    const scope = client.asGuest();
    await expect(
      scope.post(UserIdSchema, create(UserIdSchema, { value: "command" })),
    ).rejects.toThrow("acknowledgement");
    malformed = false;
    await expect(
      scope.post(UserIdSchema, create(UserIdSchema, { value: "command" })),
    ).rejects.toThrow("does not match");
    await client.close();
  });

  it("rejects an acknowledgement without an application outcome", async () => {
    const client = Client.usingTransport({
      transport: unaryTransport((_method, input) => {
        const command = input as { id?: { uuid?: string } };
        return create(AckSchema, {
          messageId: AnyPacker.pack(
            CommandIdSchema,
            create(CommandIdSchema, { uuid: requireValue(command.id?.uuid, "command ID") }),
          ),
        });
      }),
    });
    await expect(
      client.asGuest().post(UserIdSchema, create(UserIdSchema, { value: "command" })),
    ).rejects.toThrow("response status");
    await client.close();
  });

  it("validates and snapshots tenant, zone, and actor context for outbound work", async () => {
    expect(() => Client.usingTransport(source(), { tenant: "" })).toThrow(
      "tenant must not be empty",
    );
    expect(() => Client.usingTransport(source(), { zoneId: "" })).toThrow(
      "zoneId must not be empty",
    );
    expect(() => Client.usingTransport(source()).onBehalfOf("")).toThrow("actor must not be empty");
    expect(() => Client.usingTransport(source(), { tenant: create(TenantIdSchema) })).toThrow(
      "tenant",
    );
    expect(() => Client.usingTransport(source(), { zoneId: create(ZoneIdSchema) })).toThrow(
      "zoneId",
    );

    const tenant = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    const zoneId = create(ZoneIdSchema, { value: "Europe/Lisbon" });
    let received:
      | {
          context?: {
            tenantId?: { kind: { value?: string } };
            zoneId?: { value?: string };
            actor?: { value?: string };
          };
        }
      | undefined;
    const client = Client.usingTransport(
      {
        transport: unaryTransport((method, input) => {
          if (method.name === "Read") received = input as typeof received;
          return create(QueryResponseSchema);
        }),
      },
      { tenant, zoneId },
    );
    tenant.kind = { case: "value", value: "changed" };
    zoneId.value = "changed";
    await client.onBehalfOf("alice").send(create(QuerySchema));
    expect(received?.context?.tenantId?.kind.value).toBe("tenant-a");
    expect(received?.context?.zoneId?.value).toBe("Europe/Lisbon");
    expect(received?.context?.actor?.value).toBe("alice");
    await client.close();

    const stringClient = Client.usingTransport(
      {
        transport: unaryTransport((method, input) => {
          if (method.name === "Read") received = input as typeof received;
          return create(QueryResponseSchema);
        }),
      },
      { tenant: "tenant-string", zoneId: "Europe/Lisbon" },
    );
    await stringClient.asGuest().send(create(QuerySchema));
    expect(received?.context?.tenantId?.kind.value).toBe("tenant-string");
    await stringClient.close();
  });

  it("builds a query once, clones it, and rejects caller-aborted or closed sends", async () => {
    const query = create(QuerySchema);
    let reads = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Read") {
          reads++;
          expect(input).not.toBe(query);
        }
        return create(QueryResponseSchema);
      }),
    });
    let builds = 0;
    await client.asGuest().send({ build: () => (builds++, query) });
    expect(builds).toBe(1);
    const abort = new AbortController();
    abort.abort(new Error("caller stopped"));
    await expect(client.asGuest().send(query, { abortOn: abort.signal })).rejects.toThrow(
      "caller stopped",
    );
    expect(reads).toBe(1);
    await client.close();
    await expect(client.asGuest().send(query)).rejects.toThrow("client is closing");
  });

  it("exposes the server's structured invalid Query status from send", async () => {
    const detail = create(ErrorSchema, {
      type: "spine.client.QueryValidationError",
      code: 2,
      message: "query validation failed.",
    });
    const failure = new ConnectError("query validation failed.", Code.InvalidArgument, undefined, [
      { desc: ErrorSchema, value: detail },
    ]);
    const client = Client.usingTransport({
      transport: unaryTransport((method) => {
        if (method.name === "Read") throw failure;
        return create(ResponseSchema);
      }),
    });

    await expect(client.asGuest().send(create(QuerySchema))).rejects.toBe(failure);
    expect(failure.findDetails(ErrorSchema)).toEqual([detail]);
    await client.close();
  });

  it("infers the generated App Query response and preserves its Response envelope", async () => {
    const resultMessage = create(GetProjectOverview_ResponseSchema, {
      project: { id: "project-1", name: "Ready", priority: 2 },
    });
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name !== "Execute") return create(QueryResponseSchema);
        expect(input).toMatchObject({
          message: { typeUrl: `p/${GetProjectOverview_QuerySchema.typeName}` },
          context: { actor: { value: "reader-a" } },
        });
        return create(AppQueryResponseSchema, {
          response: create(ResponseSchema),
          message: [AnyPacker.pack(GetProjectOverview_ResponseSchema, resultMessage)],
        });
      }),
    });
    const result = await client.onBehalfOf("reader-a").query(
      create(GetProjectOverview.querySchema, {
        project: create(ProjectIdSchema, { value: "project-1" }),
      }),
    );
    expectTypeOf(result.message[0]).toEqualTypeOf<GetProjectOverview_Response | undefined>();
    expect(result.message[0]?.project?.name).toBe("Ready");
    expect(result.response).toBeDefined();
    await client.close();
  });

  it("keeps concurrent App Query envelopes separate while the caller reuses one request", async () => {
    const pending = Promise.withResolvers<Message>();
    const inputs: AppQuery[] = [];
    const transport = unaryTransport((method, input) => {
      if (method.name !== "Execute") return create(QueryResponseSchema);
      inputs.push(input as AppQuery);
      return pending.promise;
    });
    const first = Client.usingTransport({ transport });
    const second = Client.usingTransport({ transport });
    const request = create(GetProjectOverview.querySchema, {
      project: create(ProjectIdSchema, { value: "project-shared" }),
    });
    const results = [
      first.onBehalfOf("reader-a").query(request),
      second.onBehalfOf("reader-b").query(request),
    ];
    await vi.waitFor(() => {
      expect(inputs).toHaveLength(2);
    });
    request.project = create(ProjectIdSchema, { value: "project-changed" });
    expect(inputs.map((input) => input.context?.actor?.value)).toEqual(["reader-a", "reader-b"]);
    expect(inputs[0]?.id?.value).not.toBe(inputs[1]?.id?.value);
    for (const input of inputs) {
      if (input.message === undefined) throw new Error("Expected packed App Query.");
      expect(AnyPacker.unpack(input.message, GetProjectOverview_QuerySchema).project?.value).toBe(
        "project-shared",
      );
    }
    pending.resolve(
      create(AppQueryResponseSchema, {
        response: create(ResponseSchema),
        message: [
          AnyPacker.pack(
            GetProjectOverview_ResponseSchema,
            create(GetProjectOverview_ResponseSchema),
          ),
        ],
      }),
    );
    expect((await Promise.all(results)).map((result) => result.message)).toHaveLength(2);
    await first.close();
    await second.close();
  });

  it("accepts an empty App Query result and rejects extra, wrong, or undecodable results", async () => {
    const request = create(GetProjectOverview.querySchema, {
      project: create(ProjectIdSchema, { value: "project-1" }),
    });
    const paired = AnyPacker.pack(
      GetProjectOverview_ResponseSchema,
      create(GetProjectOverview_ResponseSchema, { project: { id: "project-1" } }),
    );
    const wrong = AnyPacker.pack(
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, { id: "project-1" }),
    );
    for (const [messages, expected] of [
      [[], undefined],
      [[paired, paired], "more than one"],
      [[wrong], "paired result"],
      [[{ ...paired, value: new Uint8Array([255]) }], "paired result"],
    ] as const) {
      const client = Client.usingTransport({
        transport: unaryTransport((method) =>
          method.name === "Execute"
            ? create(AppQueryResponseSchema, {
                response: create(ResponseSchema),
                message: [...messages],
              })
            : create(QueryResponseSchema),
        ),
      });
      try {
        const outcome = client.asGuest().query(request);
        if (expected === undefined) expect((await outcome).message).toEqual([]);
        else await expect(outcome).rejects.toThrow(expected);
      } finally {
        await client.close();
      }
    }
  });

  function rejectUnpairedAppQueryAtCompileTime(request: ReturnType<Client["asGuest"]>): void {
    // @ts-expect-error Entity state has no generated App Query response association.
    void request.query(create(ProjectOverviewSchema));
  }

  it("rejects an application response without its required Response status", async () => {
    const client = Client.usingTransport({
      transport: unaryTransport((method) =>
        method.name === "Execute" ? create(AppQueryResponseSchema) : create(QueryResponseSchema),
      ),
    });
    try {
      await expect(
        client.asGuest().query(
          create(GetProjectOverview.querySchema, {
            project: create(ProjectIdSchema, { value: "project-1" }),
          }),
        ),
      ).rejects.toThrow("missing Response");
    } finally {
      await client.close();
    }
  });
  void rejectUnpairedAppQueryAtCompileTime;

  function rejectMutableResultAtCompileTime(
    result: AppQueryClientResponse<GetProjectOverview_Query>,
  ): void {
    // @ts-expect-error Decoded App Query results are readonly.
    result.message[0] = create(GetProjectOverview_ResponseSchema);
  }
  void rejectMutableResultAtCompileTime;

  it("reuses one generated query in concurrent tenant-scoped sends", async () => {
    const shared = ProjectOverviewQuery.create().name().is("ready").build();
    const seen: { readonly tenant: string | undefined; readonly actor: string | undefined }[] = [];
    const clientFor = (tenant: string) =>
      Client.usingTransport(
        {
          transport: unaryTransport((method, input) => {
            if (method.name === "Read") {
              const query = input as Query;
              const tenant = query.context?.tenantId?.kind;
              seen.push({
                tenant: tenant?.case === "value" ? tenant.value : undefined,
                actor: query.context?.actor?.value,
              });
            }
            return create(QueryResponseSchema);
          }),
        },
        { tenant },
      );
    const first = clientFor("tenant-a");
    const second = clientFor("tenant-b");
    try {
      await Promise.all([
        first.onBehalfOf("alice").send(shared),
        second.onBehalfOf("bob").send(shared),
      ]);
      expect(seen).toEqual(
        expect.arrayContaining([
          { tenant: "tenant-a", actor: "alice" },
          { tenant: "tenant-b", actor: "bob" },
        ]),
      );
      expect(shared.build().context).toBeUndefined();
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("reuses one authoritative generated query across subscription tenants", async () => {
    const shared = ProjectOverviewQuery.create().build();
    const seen: Query[] = [];
    const attempts = new Map<string, { subscribes: number; streams: number }>();
    const clientFor = (tenant: string) => {
      const current = { subscribes: 0, streams: 0 };
      attempts.set(tenant, current);
      let acceptedTopic: Topic | undefined;
      return Client.usingTransport(
        {
          transport: unaryTransport(
            (method, input) => {
              if (method.name !== "Subscribe") return create(ResponseSchema);
              current.subscribes++;
              acceptedTopic = input as Topic;
              return create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, {
                  value: `${tenant}-${String(current.subscribes)}`,
                }),
                topic: acceptedTopic,
              });
            },
            (query) => {
              seen.push(query as Query);
              return create(QueryResponseSchema, {
                response: create(ResponseSchema, {
                  status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                }),
                message: [
                  create(EntityStateWithVersionSchema, {
                    state: AnyPacker.pack(
                      ProjectOverviewSchema,
                      create(ProjectOverviewSchema, {
                        id: tenant,
                        name: `recovered-${tenant}`,
                        priority: 7,
                      }),
                    ),
                  }),
                ],
              });
            },
            () => {
              current.streams++;
              if (current.streams === 1) return emptyUpdates();
              return (async function* () {
                yield create(SubscriptionUpdateSchema, {
                  subscription: create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: `${tenant}-2` }),
                    topic: requireValue(acceptedTopic, "accepted topic"),
                  }),
                  update: {
                    case: "entityUpdates",
                    value: create(EntityUpdatesSchema, {
                      update: [
                        create(EntityStateUpdateSchema, {
                          kind: {
                            case: "state",
                            value: AnyPacker.pack(
                              ProjectOverviewSchema,
                              create(ProjectOverviewSchema, {
                                id: tenant,
                                name: `live-${tenant}`,
                                priority: 8,
                              }),
                            ),
                          },
                        }),
                      ],
                    }),
                  },
                });
                await never<undefined>();
              })();
            },
          ),
        },
        {
          tenant,
          subscriptions: {
            retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
            scheduler: immediateScheduler(),
          },
        },
      );
    };
    const first = clientFor("tenant-a");
    const second = clientFor("tenant-b");
    const firstSubscription = await first
      .onBehalfOf("alice")
      .createSubscription(
        create(TopicSchema, { target: [requireValue(shared.build().target, "shared target")] }),
        {
          kind: "entity",
          queryOnReconnect: () => shared,
        },
      );
    const secondSubscription = await second
      .onBehalfOf("bob")
      .createSubscription(
        create(TopicSchema, { target: [requireValue(shared.build().target, "shared target")] }),
        {
          kind: "entity",
          queryOnReconnect: () => shared,
        },
      );
    try {
      await Promise.all([firstSubscription.activate(), secondSubscription.activate()]);
      const [firstUpdates, secondUpdates] = [
        firstSubscription.updates[Symbol.asyncIterator](),
        secondSubscription.updates[Symbol.asyncIterator](),
      ];
      for (const [tenant, updates] of [
        ["tenant-a", firstUpdates],
        ["tenant-b", secondUpdates],
      ] as const) {
        const recovered = await updates.next();
        if (recovered.done || recovered.value.kind !== "resynchronization")
          throw new Error(`Expected ${tenant} resynchronization`);
        const state = recovered.value.response.message[0]?.state;
        if (state === undefined) throw new Error(`Missing ${tenant} recovered state`);
        expect(AnyPacker.tryUnpack(state, ProjectOverviewSchema)).toEqual(
          create(ProjectOverviewSchema, {
            id: tenant,
            name: `recovered-${tenant}`,
            priority: 7,
          }),
        );
        const live = await updates.next();
        if (
          live.done ||
          live.value.kind !== "update" ||
          live.value.update.update.case !== "entityUpdates"
        )
          throw new Error(`Expected ${tenant} live Entity update`);
        const liveState = live.value.update.update.value.update[0]?.kind;
        if (liveState?.case !== "state") throw new Error(`Missing ${tenant} live state`);
        expect(AnyPacker.tryUnpack(liveState.value, ProjectOverviewSchema)).toEqual(
          create(ProjectOverviewSchema, { id: tenant, name: `live-${tenant}`, priority: 8 }),
        );
        expect(attempts.get(tenant)).toEqual({ subscribes: 2, streams: 2 });
      }
      await vi.waitFor(() => {
        expect(seen.some((query) => query.context?.actor?.value === "alice")).toBe(true);
        expect(seen.some((query) => query.context?.actor?.value === "bob")).toBe(true);
      });
      expect(
        seen.find((query) => query.context?.actor?.value === "alice")?.context?.tenantId?.kind,
      ).toMatchObject({ case: "value", value: "tenant-a" });
      expect(
        seen.find((query) => query.context?.actor?.value === "bob")?.context?.tenantId?.kind,
      ).toMatchObject({ case: "value", value: "tenant-b" });
      expect(shared.build().context).toBeUndefined();
    } finally {
      await Promise.all([firstSubscription.cancel(), secondSubscription.cancel()]);
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("allows pre-activation iteration and validates subscription topic and delivered identity", async () => {
    const requested = eventTopic();
    let phase = 0;
    let accepted: Topic | undefined;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          if (method.name === "Subscribe") {
            accepted = input as Topic;
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "sub-1" }),
              topic:
                phase === 0
                  ? create(TopicSchema, { id: create(TopicIdSchema, { value: "wrong-topic" }) })
                  : accepted,
            });
          }
          return create(ResponseSchema);
        },
        undefined,
        () =>
          (async function* () {
            await Promise.resolve();
            yield create(SubscriptionUpdateSchema, {
              subscription: create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "wrong-id" }),
                topic: requireValue(accepted, "accepted topic"),
              }),
            });
          })(),
      ),
    });
    const first = await client.asGuest().createSubscription(requested, eventSubscription);
    expect(() => first.updates[Symbol.asyncIterator]()).not.toThrow();
    await expect(first.activate()).rejects.toThrow("topic does not match");
    phase = 1;
    const second = await client.asGuest().createSubscription(requested, eventSubscription);
    await second.activate();
    await expect(second.updates[Symbol.asyncIterator]().next()).rejects.toThrow("does not match");
    await client.close();
  });

  it("accepts normalized subscription types and prefix-independent packed IDs", async () => {
    const id = AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: "project-1" }));
    const target = create(TargetSchema, {
      type: `other/${RegisteredProjectSchema.typeName}`,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          idFilter: create(IdFilterSchema, { id: [id] }),
        }),
      },
    });
    const topic = create(TopicSchema, { target: [target] });
    let reads = 0;
    let subscribes = 0;
    let queryId = "project-1";
    const client = Client.usingTransport(
      {
        transport: unaryTransport(
          (method, input) => {
            if (method.name !== "Subscribe") return create(ResponseSchema);
            subscribes++;
            const accepted = create(TopicSchema, input as Topic);
            const acceptedTarget = requireValue(accepted.target[0], "accepted target");
            acceptedTarget.type = RegisteredProjectSchema.typeName;
            const packed = acceptedTarget.criterion;
            if (packed.case !== "filters") throw new Error("Expected ID filters.");
            requireValue(packed.value.idFilter?.id[0], "accepted ID").typeUrl =
              `server/${ProjectIdSchema.typeName}`;
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: `accepted-${String(subscribes)}` }),
              topic: accepted,
            });
          },
          () => {
            reads++;
            return create(QueryResponseSchema, {
              response: create(ResponseSchema, {
                status: create(StatusSchema, { status: { case: "ok", value: {} } }),
              }),
            });
          },
          () => emptyUpdates(),
        ),
      },
      {
        subscriptions: {
          retryPolicy: { maxAttempts: 1, maxElapsedMs: 1_000, delayMs: () => 1 },
          scheduler: immediateScheduler(),
        },
      },
    );
    const subscription = await client.asGuest().createSubscription(topic, {
      kind: "entity",
      queryOnReconnect: () =>
        create(QuerySchema, {
          target: create(TargetSchema, {
            ...target,
            type: RegisteredProjectSchema.typeName,
            criterion: {
              case: "filters",
              value: create(TargetFiltersSchema, {
                idFilter: create(IdFilterSchema, {
                  id: [
                    {
                      ...AnyPacker.pack(
                        ProjectIdSchema,
                        create(ProjectIdSchema, { value: queryId }),
                      ),
                      typeUrl: `query/${ProjectIdSchema.typeName}`,
                    },
                  ],
                }),
              }),
            },
          }),
        }),
    });
    await subscription.activate();
    await vi.waitFor(() => {
      expect(reads).toBe(1);
    });
    expect(subscribes).toBe(2);
    await subscription.cancel();
    queryId = "project-2";
    const differentId = await client.asGuest().createSubscription(topic, {
      kind: "entity",
      queryOnReconnect: () =>
        create(QuerySchema, {
          target: create(TargetSchema, {
            ...target,
            criterion: {
              case: "filters",
              value: create(TargetFiltersSchema, {
                idFilter: create(IdFilterSchema, {
                  id: [
                    AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: queryId })),
                  ],
                }),
              }),
            },
          }),
        }),
    });
    await differentId.activate();
    await expect(differentId.updates[Symbol.asyncIterator]().next()).rejects.toThrow();
    expect(reads).toBe(1);
    await client.close();
  });

  it("delivers a matching subscription update and permits the caller to end iteration", async () => {
    let accepted: Topic | undefined;
    const calls: string[] = [];
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) => {
          calls.push(method.name);
          if (method.name === "Subscribe") {
            accepted = input as Topic;
            return create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "sub-deliver" }),
              topic: accepted,
            });
          }
          return create(ResponseSchema);
        },
        undefined,
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve({
                done: false,
                value: create(SubscriptionUpdateSchema, {
                  subscription: create(SubscriptionSchema, {
                    id: create(SubscriptionIdSchema, { value: "sub-deliver" }),
                    topic: requireValue(accepted, "accepted topic"),
                  }),
                }),
              }),
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        }),
      ),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    await subscription.activate();
    const iterator = subscription.updates[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await subscription.cancel();
    expect(calls).toContain("Cancel");
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await client.close();
  });

  it("suppresses only backend-unavailable loss notices before delivering healthy updates", async () => {
    let topic: Topic | undefined;
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, input) =>
          method.name === "Subscribe"
            ? ((topic = input as Topic),
              create(SubscriptionSchema, {
                id: create(SubscriptionIdSchema, { value: "fan-in" }),
                topic,
              }))
            : create(ResponseSchema),
        undefined,
        () =>
          (async function* () {
            await Promise.resolve();
            const subscription = create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "fan-in" }),
              topic: requireValue(topic, "subscription topic"),
            });
            yield create(SubscriptionUpdateSchema, {
              subscription,
              response: create(ResponseSchema, {
                status: create(StatusSchema, {
                  status: {
                    case: "error",
                    value: create(ErrorSchema, { type: "backend-unavailable" }),
                  },
                }),
              }),
            });
            yield create(SubscriptionUpdateSchema, { subscription });
            yield create(SubscriptionUpdateSchema, {
              subscription,
              response: create(ResponseSchema, {
                status: create(StatusSchema, {
                  status: {
                    case: "error",
                    value: create(ErrorSchema, { type: "application-error" }),
                  },
                }),
              }),
            });
          })(),
      ),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
    await subscription.activate();
    await lifecycle.next();
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "connected" } });
    await expect(lifecycle.next()).resolves.toMatchObject({ value: { state: "gapPossible" } });
    const updates = subscription.updates[Symbol.asyncIterator]();
    await expect(updates.next()).resolves.toMatchObject({ done: false });
    await expect(updates.next()).resolves.toMatchObject({
      value: { update: { response: { status: { status: { case: "error" } } } } },
    });
    await client.close();
  });

  it("honors an activation signal that was already aborted", async () => {
    let subscribes = 0;
    const client = Client.usingTransport({
      transport: unaryTransport((method, input) => {
        if (method.name === "Subscribe") subscribes++;
        return create(SubscriptionSchema, {
          id: create(SubscriptionIdSchema, { value: "should-not-subscribe" }),
          topic: input as Topic,
        });
      }),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const abort = new AbortController();
    abort.abort(new Error("activation stopped"));
    await expect(subscription.activate({ abortOn: abort.signal })).rejects.toThrow(
      "activation stopped",
    );
    expect(subscribes).toBe(0);
    await client.close();
  });

  it("aborts an in-flight activation and forwards its abort reason to Subscribe", async () => {
    let resolveStarted: (() => void) | undefined;
    let transportSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => (resolveStarted = resolve));
    const client = Client.usingTransport({
      transport: unaryTransport(
        (method, _input, signal) => {
          if (method.name !== "Subscribe") return create(ResponseSchema);
          transportSignal = signal;
          resolveStarted?.();
          return new Promise<Message>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("activation aborted"));
              },
              { once: true },
            );
          });
        },
        undefined,
        undefined,
      ),
    });
    const subscription = await client.asGuest().createSubscription(eventTopic(), eventSubscription);
    const abort = new AbortController();
    const activation = subscription.activate({ abortOn: abort.signal });
    await started;
    const reason = new Error("activation interrupted");
    abort.abort(reason);
    await expect(activation).rejects.toThrow("activation interrupted");
    expect(transportSignal?.reason).toBe(reason);
    await subscription.cancel();
    await client.close();
  });
});

function groupedTransport(
  calls: string[],
  topics: Topic[],
  postStatus: "ok" | "error" = "ok",
  failTypeName?: string,
  control?: {
    readonly failSubscribeTypeName?: string;
    readonly failCancelOnce?: boolean;
    readonly gapAfterActivation?: {
      readonly typeName: string;
      readonly deliver: Promise<undefined>;
    };
  },
): Transport {
  let cancels = 0;
  return {
    unary(method, _signal, _timeout, _headers, input) {
      calls.push(method.name);
      if (method.name === "Cancel" && control?.failCancelOnce && ++cancels === 1)
        return Promise.reject(new Error("selected Cancel failed"));
      let message: Message;
      if (method.name === "Subscribe") {
        const topic = input as Topic;
        topics.push(topic);
        if (
          control?.failSubscribeTypeName !== undefined &&
          topic.target.some((target) => target.type === control.failSubscribeTypeName)
        )
          return Promise.reject(new Error("selected Subscribe failed"));
        message = create(SubscriptionSchema, {
          id: create(SubscriptionIdSchema, { value: topic.id?.value ?? "missing" }),
          topic,
        });
      } else if (method.name === "Post") {
        const command = input as import("@spine-event-engine/proto").Command;
        message = create(AckSchema, {
          messageId: AnyPacker.pack(CommandIdSchema, command.id ?? create(CommandIdSchema)),
          status: create(StatusSchema, {
            status:
              postStatus === "ok"
                ? { case: "ok", value: {} }
                : { case: "error", value: create(ErrorSchema, { message: "refused" }) },
          }),
        });
      } else message = create(ResponseSchema);
      return Promise.resolve({
        stream: false,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never);
    },
    async stream(method, _signal, _timeout, _headers, input) {
      calls.push(method.name);
      const firstWire = await (input as AsyncIterable<Subscription>)[Symbol.asyncIterator]().next();
      if (firstWire.done) throw new Error("Expected a subscription request.");
      const wire = firstWire.value;
      let first = true;
      let sentGap = false;
      const message: AsyncIterable<Message> = {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              if (first) {
                first = false;
                return Promise.resolve({
                  done: false,
                  value: create(SubscriptionUpdateSchema, {
                    subscription: wire,
                    response: create(ResponseSchema, {
                      status: create(StatusSchema, {
                        status: { case: "ok", value: {} },
                      }),
                    }),
                  }),
                });
              }
              const gap = control?.gapAfterActivation;
              if (
                gap !== undefined &&
                !sentGap &&
                wire.topic?.target.some((target) => target.type === gap.typeName)
              ) {
                sentGap = true;
                return gap.deliver.then(() => ({
                  done: false,
                  value: create(SubscriptionUpdateSchema, {
                    subscription: wire,
                    response: create(ResponseSchema, {
                      status: create(StatusSchema, {
                        status: {
                          case: "error",
                          value: create(ErrorSchema, { type: "backend-unavailable" }),
                        },
                      }),
                    }),
                  }),
                }));
              }
              return failTypeName !== undefined &&
                wire.topic?.target.some((target) => target.type === failTypeName)
                ? Promise.reject(new ClientProtocolError("member failed"))
                : never<IteratorResult<Message>>();
            },
            return: () => Promise.resolve({ done: true, value: undefined }),
          };
        },
      };
      return {
        stream: true,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never;
    },
  };
}

function projectOutcome(wire: Subscription, id: string): SubscriptionUpdate {
  return create(SubscriptionUpdateSchema, {
    subscription: wire,
    update: {
      case: "eventUpdates",
      value: create(EventUpdatesSchema, {
        event: [
          create(EventSchema, {
            id: create(EventIdSchema, { value: id }),
            message: AnyPacker.pack(
              ProjectCreatedSchema,
              create(ProjectCreatedSchema, {
                id: `project-${id}`,
                name: id,
                priority: 1,
              }),
            ),
          }),
        ],
      }),
    },
  });
}

function stateOutcome(wire: Subscription, update: EntityStateUpdate): SubscriptionUpdate {
  return create(SubscriptionUpdateSchema, {
    subscription: wire,
    update: { case: "entityUpdates", value: create(EntityUpdatesSchema, { update: [update] }) },
  });
}

function acceptedAck(command: Command) {
  return create(AckSchema, {
    messageId: AnyPacker.pack(CommandIdSchema, requireValue(command.id, "posted Command ID")),
    status: create(StatusSchema, { status: { case: "ok", value: {} } }),
  });
}

function outcomeThenIdle(outcome: SubscriptionUpdate): AsyncIterable<Message> {
  return {
    [Symbol.asyncIterator]() {
      let first = true;
      return {
        next: () =>
          first
            ? ((first = false), Promise.resolve({ done: false as const, value: outcome }))
            : never<IteratorResult<Message>>(),
        return: () => Promise.resolve({ done: true as const, value: undefined }),
      };
    },
  };
}

function delayedOutcomeThenIdle(pending: Promise<SubscriptionUpdate>): AsyncIterable<Message> {
  return {
    [Symbol.asyncIterator]() {
      let first = true;
      return {
        next: () =>
          first
            ? ((first = false), pending.then((value) => ({ done: false as const, value })))
            : never<IteratorResult<Message>>(),
        return: () => Promise.resolve({ done: true as const, value: undefined }),
      };
    },
  };
}

function unaryTransport(
  handler: (
    method: { readonly name: string },
    input: Message,
    signal: AbortSignal,
  ) => Message | Promise<Message>,
  read?: (query: Message) => Message | Promise<Message>,
  updates?: () => AsyncIterable<Message>,
  acknowledge = true,
): Transport {
  let accepted: Subscription | undefined;
  return {
    async unary(method, signal, _timeoutMs, _header, input) {
      const message =
        method.name === "Read" && read !== undefined
          ? await read(input as Message)
          : await handler(method, input as Message, signal ?? new AbortController().signal);
      if (method.name === "Subscribe") accepted = message as Subscription;
      return {
        stream: false,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never;
    },
    stream(method) {
      const source = updates?.() ?? emptyUpdates();
      const subscription = accepted;
      const message =
        !acknowledge || method.name !== "Activate"
          ? source
          : (async function* () {
              if (subscription === undefined) throw new Error("Subscribe must precede Activate.");
              yield create(SubscriptionUpdateSchema, {
                subscription,
                response: create(ResponseSchema, {
                  status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                }),
              });
              yield* source;
            })();
      return Promise.resolve({
        stream: true,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never);
    },
  };
}

function source(): { transport: Transport } {
  return {
    transport: unaryTransport(() => create(QueryResponseSchema)),
  };
}

interface BrowserCall {
  readonly protocol: "connect" | "grpc-web";
  readonly method: string;
  readonly metadata: string | null;
}

function browserTransport(
  protocol: BrowserCall["protocol"],
  interceptors: readonly Interceptor[],
  calls: BrowserCall[],
): Transport {
  const invoke = runInterceptors(
    [...interceptors],
    (request: UnaryRequest): Promise<UnaryResponse> => {
      calls.push({
        protocol,
        method: request.method.name,
        metadata: request.header.get("x-application-call"),
      });
      return Promise.resolve({
        stream: false,
        method: request.method,
        header: new Headers(),
        trailer: new Headers(),
        service: request.service,
        message: browserResponse(
          request.method.name,
          request.message as unknown as { id?: { uuid?: string } },
        ),
      } as never);
    },
  );
  return {
    unary(method, signal, _timeoutMs, header, input) {
      return invoke({
        stream: false,
        method,
        service: method.parent,
        requestMethod: "POST",
        url: "https://gateway.example",
        signal: signal ?? new AbortController().signal,
        header: new Headers(header),
        contextValues: undefined,
        message: input,
      } as never) as never;
    },
    stream(method) {
      return Promise.resolve({
        stream: true,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message: emptyUpdates(),
      } as never);
    },
  };
}

function interceptorsFrom(options: unknown): readonly Interceptor[] {
  if (typeof options !== "object" || options === null || !("interceptors" in options)) return [];
  const { interceptors } = options as { readonly interceptors?: unknown };
  return Array.isArray(interceptors) ? (interceptors as readonly Interceptor[]) : [];
}

function runInterceptors(
  interceptors: readonly Interceptor[],
  next: (request: UnaryRequest) => Promise<UnaryResponse>,
): (request: UnaryRequest) => Promise<UnaryResponse> {
  return interceptors.reduceRight(
    (current, interceptor) => interceptor(current as never) as unknown as typeof current,
    next,
  );
}

function browserResponse(
  method: string,
  input: { readonly id?: { readonly uuid?: string } },
): Message {
  if (method !== "Post") return create(QueryResponseSchema);
  const command = input as { id?: { uuid?: string } };
  return create(AckSchema, {
    messageId: AnyPacker.pack(
      CommandIdSchema,
      create(CommandIdSchema, { uuid: requireValue(command.id?.uuid, "command ID") }),
    ),
    status: create(StatusSchema, { status: { case: "ok", value: {} } }),
  });
}

function updateTransport(count = 2, beforeSecond?: () => Promise<void>): Transport {
  let topic: Topic | undefined;
  return unaryTransport(
    (method, input) => {
      if (method.name !== "Subscribe") return create(ResponseSchema);
      topic = input as Topic;
      return create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: "updates" }),
        topic,
      });
    },
    undefined,
    () =>
      (async function* () {
        for (let index = 0; index < count; index++) {
          if (index === 1 && beforeSecond !== undefined) await beforeSecond();
          yield create(SubscriptionUpdateSchema, {
            subscription: create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "updates" }),
              topic: requireValue(topic, "subscription topic"),
            }),
          });
        }
      })(),
  );
}

function immediateScheduler(): { now(): number; wait(): Promise<void> } {
  return { now: () => 0, wait: () => Promise.resolve() };
}

function emptyUpdates(): AsyncIterable<Message> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
    }),
  };
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function requireValue<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} is missing`);
  return value;
}

function neverEndingUpdates(): AsyncIterable<Message> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Message> {
      return { next: () => never<IteratorResult<Message>>() };
    },
  };
}

function eventTopic(): Topic {
  return create(TopicSchema, {
    target: [
      create(TargetSchema, {
        type: ProjectCreatedSchema.typeName,
        criterion: { case: "includeAll", value: true },
      }),
    ],
  });
}
