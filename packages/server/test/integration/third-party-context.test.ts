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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AnySchema, TimestampSchema, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, Time } from "@spine-event-engine/core";
import {
  AgentAiOperationStartedSchema,
  AgentOperationRefSchema,
} from "@spine-event-engine/proto/agent";
import { InternalProjectQueueSchema } from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { AssignReviewTaskSchema } from "../../test-fixtures/generated/handler-registry/commands_pb.js";
import { ReviewTaskAssignedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";
import {
  ActorContextSchema,
  BoundedContextNameSchema,
  ChannelIdSchema,
  CommandContextSchema,
  CommandIdSchema,
  CommandSchema,
  ExternalEventsWantedSchema,
  type Event,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  TenantIdSchema,
  UserIdSchema,
} from "@spine-event-engine/proto";
import {
  BoundedContext,
  EnvironmentType,
  HandlerRegistryIngestor,
  Aggregate,
  Projection,
} from "@spine-event-engine/server";
import { registerSpineMetadata } from "@spine-event-engine/server/spi/handler-registry";
import { InMemoryTransportFactory } from "@spine-event-engine/transport";
import { describe, expect, it, vi } from "vitest";

import { ThirdPartyContext as DirectSourceThirdPartyContext } from "../../src/integration/third-party-context.js";
import { Application as DirectSourceApplication } from "../../src/server/application.js";
import { BoundedContext as DirectSourceBoundedContext } from "../../src/context/bounded-context.js";
import { ServerEnvironment as DirectSourceServerEnvironment } from "../../src/server/server-environment.js";
import { TestTenantIndex, requireTenantDirectory } from "../tenant-index-fixture.js";
import { RecordingTransportFactory } from "./wave13-red-support.js";
import { expectWave13ContractToCompile } from "./wave13-compile-contract.js";
import {
  ProjectStateSchema,
  ProjectOverviewStateSchema,
  type ProjectState,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import type { GeneratedHandlerRegistry } from "../../src/handler/generated-handler-registry.js";

const StateSchema = ProjectOverviewStateSchema;
const SubscribedStateSchema = ProjectStateSchema;
class ExternalStateProjection extends Projection<string, typeof StateSchema> {
  onExternalState(state: ProjectState): void {
    void state;
  }
}
class MissingStateProjection extends Projection<string, typeof StateSchema> {
  onExternalState(state: ProjectState): void {
    void state;
  }
}
class RemoteStateProjection extends Projection<string, typeof StateSchema> {
  onExternalState(state: ProjectState): void {
    void state;
  }
}
class QueryStateAggregate extends Aggregate<string, typeof SubscribedStateSchema> {}
class QueryStateSubscriber extends Projection<string, typeof StateSchema> {
  onExternalState(state: ProjectState): void {
    void state;
  }
}
function generatedStateRegistryRoot(
  receiverType:
    | typeof ExternalStateProjection
    | typeof MissingStateProjection
    | typeof RemoteStateProjection
    | typeof QueryStateSubscriber = ExternalStateProjection,
  sourceType?: typeof QueryStateAggregate,
): {
  readonly clear: () => void;
  readonly registry: GeneratedHandlerRegistry;
  readonly root: URL;
} {
  const root = mkdtempSync(join(tmpdir(), "spine-wave13-state-registry-"));
  const directory = join(root, "generated/handler");
  const slot = `__spineWave13State_${Math.random().toString(36).slice(2)}`;
  mkdirSync(directory, { recursive: true });
  const registry = {
    receivers: [
      {
        receiverKind: "entity",
        receiverType,
        stateSchema: StateSchema,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onExternalState",
            input: { schema: SubscribedStateSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      ...(sourceType === undefined
        ? []
        : [
            {
              receiverKind: "entity" as const,
              receiverType: sourceType,
              stateSchema: SubscribedStateSchema,
              handlers: [],
            },
          ]),
    ],
  } satisfies GeneratedHandlerRegistry;
  registerSpineMetadata(registry, slot);
  (globalThis as Record<string, unknown>)[slot] = registry;
  writeFileSync(
    join(directory, "generated-handler-registry.js"),
    `export const generatedHandlerRegistry = globalThis[${JSON.stringify(slot)}];\n`,
  );
  return {
    root: pathToFileURL(root),
    registry,
    clear: () => {
      Reflect.deleteProperty(globalThis, slot);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("Wave 13 ThirdPartyContext", () => {
  it("checks source registration before publishing an imported Event", async () => {
    const transport = new RecordingTransportFactory();
    const index = new TestTenantIndex();
    const source = DirectSourceThirdPartyContext.multiTenant("SourceAdmission");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(
        DirectSourceServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({ integrationChannelFactory: transport });
          })
          .build(),
      )
      .setTenantIndex(index)
      .add(source)
      .build();
    const tenantId = create(TenantIdSchema, { kind: { case: "value", value: "absent" } });
    const actor = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "importer" }),
      tenantId,
    });
    const publishedBeforeImport = transport.published.length;
    try {
      await expect(source.emittedEvent(reviewEvent("absent"), actor)).rejects.toMatchObject({
        type: "TENANT_UNKNOWN",
      });
      expect(transport.published).toHaveLength(publishedBeforeImport);
      await index.keep(tenantId);
      await expect(source.emittedEvent(reviewEvent("present"), actor)).resolves.toBeUndefined();
    } finally {
      await application.close();
    }
  });
  it("allows a foreign typed state subscription to a public Aggregate", async () => {
    const server = await import("@spine-event-engine/server");
    const stateRegistry = generatedStateRegistryRoot(QueryStateSubscriber, QueryStateAggregate);
    const environment = server.ServerEnvironment.newBuilder().build();
    try {
      const application = await server.Application.newBuilder()
        .setServerEnvironment(environment)
        .add(server.BoundedContext.singleTenant("QueryStateSource").add(QueryStateAggregate))
        .add(server.BoundedContext.singleTenant("QueryStateReceiver").add(QueryStateSubscriber))
        .build();
      await application.close();
    } finally {
      stateRegistry.clear();
    }
  });
  it("rejects a typed state subscription without a source in a private Application", async () => {
    const server = await import("@spine-event-engine/server");
    const stateRegistry = generatedStateRegistryRoot(MissingStateProjection);
    const environment = server.ServerEnvironment.newBuilder().build();
    try {
      await expect(
        server.Application.newBuilder()
          .setServerEnvironment(environment)
          .add(
            server.BoundedContext.singleTenant("MissingStateReceiver").add(MissingStateProjection),
          )
          .build(),
      ).rejects.toThrow(/MissingStateReceiver.*ProjectState/u);
      await expect(environment.close()).resolves.toBeUndefined();
    } finally {
      stateRegistry.clear();
    }
  });

  it("reports an unresolved local state source while listening on configured transport", async () => {
    const server = await import("@spine-event-engine/server");
    const stateRegistry = generatedStateRegistryRoot(RemoteStateProjection);
    const transport = new RecordingTransportFactory();
    const warn = vi.fn();
    const withMetadata = vi.fn(() => ({ warn }));
    try {
      const application = await server.Application.newBuilder()
        .setServerEnvironment(
          server.ServerEnvironment.newBuilder()
            .under(EnvironmentType.Local, (setting) => {
              setting.use({
                integrationChannelFactory: transport,
                logger: { child: () => ({ withMetadata }) } as never,
              });
            })
            .build(),
        )
        .add(server.BoundedContext.singleTenant("RemoteStateReceiver").add(RemoteStateProjection))
        .build();
      try {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("RemoteStateReceiver subscribes to Entity state"),
        );
        expect(withMetadata).toHaveBeenCalledWith(
          expect.objectContaining({
            contextName: "RemoteStateReceiver",
            entityType: SubscribedStateSchema.typeName,
            reasonCode: "external_source_unresolved",
          }),
        );
        expect(
          transport.created.some(
            ({ channel }) =>
              (channel as { targetType?: string }).targetType === SubscribedStateSchema.typeName,
          ),
        ).toBe(true);
      } finally {
        await application.close();
      }
      expect(transport.operations).toContain("factory:close");
    } finally {
      stateRegistry.clear();
    }
  });

  it("publishes generated events through its direct-source broker and closes idempotently", async () => {
    const context = DirectSourceThirdPartyContext.singleTenant("DirectSourceThirdParty");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(DirectSourceServerEnvironment.newBuilder().build())
      .add(context)
      .build();
    const event = reviewEvent("direct-source");
    const user = create(UserIdSchema, { value: "actor" });

    try {
      await context.emittedEvent(event, user);
      expect(context.isOpen()).toBe(true);
    } finally {
      await context.close();
      await context.close();
      await application.close();
    }

    expect(context.isOpen()).toBe(false);
    await expect(context.emittedEvent(event, user)).rejects.toThrow("ThirdPartyContext is closed.");
  });

  it("rejects Agent System Events at the third-party API before transport publication", async () => {
    const transport = new RecordingTransportFactory();
    const source = DirectSourceThirdPartyContext.singleTenant("AgentSystemImportSource");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(
        DirectSourceServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({ integrationChannelFactory: transport });
          })
          .build(),
      )
      .add(source)
      .build();
    const actor = create(UserIdSchema, { value: "importer" });
    try {
      await expect(source.emittedEvent(reviewEvent("ordinary"), actor)).resolves.toBeUndefined();
      const publishedBeforeSystemImport = [...transport.published];
      await expect(
        source.emittedEvent(
          create(AgentAiOperationStartedSchema, {
            operation: create(AgentOperationRefSchema, {
              agent: create(MessageIdSchema, {
                typeName: InternalProjectQueueSchema.typeName,
              }),
            }),
          }),
          actor,
        ),
      ).rejects.toThrow(/cannot emit.*AgentAiOperationStarted/u);
      expect(transport.published).toEqual(publishedBeforeSystemImport);
    } finally {
      await application.close();
    }
  });

  it("acknowledges an imported Event before a receptor finishes and drains it on close", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const receiver = DirectSourceBoundedContext.singleTenant(
      "GatedImportReceiver",
    ).addEventDispatcher({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      externalEventSchemas: () => [ReviewTaskAssignedSchema],
      dispatch: async () => {
        started.resolve(undefined);
        await release.promise;
      },
    });
    const source = DirectSourceThirdPartyContext.singleTenant("GatedImportSource");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(DirectSourceServerEnvironment.newBuilder().build())
      .add(receiver)
      .add(source)
      .build();
    try {
      const emission = source.emittedEvent(
        reviewEvent("gated"),
        create(UserIdSchema, { value: "actor" }),
      );
      await started.promise;
      await expect(emission).resolves.toBeUndefined();
      const closing = application.close();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      release.resolve(undefined);
      await closing;
    } finally {
      release.resolve(undefined);
      await application.close();
    }
  });

  it("fences public Commands when close starts while an accepted import drains", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const commands: string[] = [];
    let imported = 0;
    const factory = new InMemoryTransportFactory();
    const preceding = await factory.createSubscriber(
      create(ChannelIdSchema, { targetType: ReviewTaskAssignedSchema.typeName }),
    );
    await preceding.addConsumer(async () => {
      started.resolve(undefined);
      await release.promise;
    });
    const receiver = DirectSourceBoundedContext.singleTenant("ClosingImportReceiver")
      .addCommandDispatcher({
        messageSchemas: () => [AssignReviewTaskSchema],
        dispatch: (command) => {
          commands.push(command.id?.uuid ?? "");
          return Promise.resolve();
        },
      })
      .addEventDispatcher({
        messageSchemas: () => [ReviewTaskAssignedSchema],
        externalEventSchemas: () => [ReviewTaskAssignedSchema],
        dispatch: () => {
          imported += 1;
          return Promise.resolve();
        },
      });
    const source = DirectSourceThirdPartyContext.singleTenant("ClosingImportSource");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(
        DirectSourceServerEnvironment.newBuilder()
          .under(EnvironmentType.Local, (setting) => {
            setting.use({ integrationChannelFactory: factory });
          })
          .build(),
      )
      .add(receiver)
      .add(source)
      .build();
    const receiving = application
      .contexts()
      .find((context) => context.name.value === "ClosingImportReceiver");
    if (receiving === undefined) throw new Error("Receiving Bounded Context is missing.");
    try {
      await receiving.commandBus().post(reviewCommand("before-close"));
      const emission = source.emittedEvent(
        reviewEvent("accepted"),
        create(UserIdSchema, { value: "actor" }),
      );
      await started.promise;
      await emission;
      const closing = receiving.close();
      await expect(receiving.commandBus().post(reviewCommand("after-close"))).rejects.toMatchObject(
        {
          state: "closing",
        },
      );
      await expect(receiving.eventBus().post(reviewEnvelope("after-close"))).rejects.toThrow(
        "server runtime is closed",
      );
      expect(commands).toEqual(["before-close"]);
      release.resolve(undefined);
      await closing;
      expect(imported).toBe(1);
    } finally {
      release.resolve(undefined);
      await application.close();
    }
  });

  it("reports a failed third-party receptor during Application close", async () => {
    const failure = new Error("imported Event receptor failed");
    const receiver = DirectSourceBoundedContext.singleTenant(
      "FailedImportReceiver",
    ).addEventDispatcher({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      externalEventSchemas: () => [ReviewTaskAssignedSchema],
      dispatch: () => Promise.reject(failure),
    });
    const source = DirectSourceThirdPartyContext.singleTenant("FailedImportSource");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(DirectSourceServerEnvironment.newBuilder().build())
      .add(receiver)
      .add(source)
      .build();
    await expect(
      source.emittedEvent(reviewEvent("failed"), create(UserIdSchema, { value: "actor" })),
    ).resolves.toBeUndefined();
    await expect(source.close()).resolves.toBeUndefined();
    await expect(source.close()).resolves.toBeUndefined();
    const error = await application.close().catch((reason: unknown) => reason);
    expect(containsError(error, failure)).toBe(true);
  });

  it("copies a current UserId actor timestamp into the imported event context", async () => {
    const received: Event[] = [];
    const receiver = DirectSourceBoundedContext.singleTenant(
      "DirectSourceTimestampReceiver",
    ).addEventDispatcher({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      externalEventSchemas: () => [ReviewTaskAssignedSchema],
      dispatch: (event: Event) => {
        received.push(event);
        return Promise.resolve();
      },
    });
    const context = DirectSourceThirdPartyContext.singleTenant("DirectSourceTimestampSource");
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(DirectSourceServerEnvironment.newBuilder().build())
      .add(receiver)
      .add(context)
      .build();
    const before = Date.now();
    const precise = create(TimestampSchema, {
      seconds: BigInt(Math.floor(before / 1_000)),
      nanos: (before % 1_000) * 1_000_000 + 456_000,
    });
    const previousProvider = Time.setProvider({ currentTime: () => precise });

    try {
      await context.emittedEvent(
        reviewEvent("timestamp"),
        create(UserIdSchema, { value: "actor" }),
      );
      await expect.poll(() => received.length).toBe(1);
      const eventContext = received[0]?.context;
      const actorContext =
        eventContext?.origin.case === "importContext" ? eventContext.origin.value : undefined;
      expect(actorContext?.timestamp).toEqual(eventContext?.timestamp);
      const timestamp = eventContext?.timestamp;
      expect(timestamp).toEqual(precise);
      expect(timestamp?.seconds).toBeGreaterThan(0n);
      const millis =
        Number(timestamp?.seconds ?? 0n) * 1_000 + Math.floor((timestamp?.nanos ?? 0) / 1_000_000);
      expect(millis).toBeGreaterThanOrEqual(before);
      expect(millis).toBeLessThanOrEqual(Date.now());
    } finally {
      Time.setProvider(previousProvider);
      await application.close();
    }
  });

  it("routes direct-source multitenant imports and rejects unsupported actor and message forms", async () => {
    const received: Event[] = [];
    const receiverBuilder = DirectSourceBoundedContext.multiTenant(
      "DirectSourceReceiver",
    ).addEventDispatcher({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      externalEventSchemas: () => [ReviewTaskAssignedSchema],
      dispatch: (event: Event) => {
        received.push(event);
        return Promise.resolve();
      },
    });
    const single = DirectSourceThirdPartyContext.singleTenant("DirectSourceSingle");
    const multi = DirectSourceThirdPartyContext.multiTenant("DirectSourceMulti");
    const index = new TestTenantIndex();
    const singleReceiverBuilder = DirectSourceBoundedContext.singleTenant(
      "DirectSourceSingleReceiver",
    ).addEventDispatcher({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      takesEventsOfOtherContexts: () => false,
      dispatch: () => Promise.resolve(),
    });
    const application = await DirectSourceApplication.newBuilder()
      .setServerEnvironment(DirectSourceServerEnvironment.newBuilder().build())
      .setTenantIndex(index)
      .add(receiverBuilder)
      .add(single)
      .add(multi)
      .add(singleReceiverBuilder)
      .build();
    const [receiver, , , singleReceiver] = application.contexts();
    if (receiver === undefined || singleReceiver === undefined)
      throw new Error("Missing test context.");
    const event = reviewEvent("multitenant");
    const user = create(UserIdSchema, { value: "actor" });
    const tenantId = create(TenantIdSchema, { kind: { case: "value", value: "tenant" } });
    const tenantActor = create(ActorContextSchema, {
      actor: user,
      tenantId,
    });
    await requireTenantDirectory(receiver.tenantIndex).keep(tenantId);
    const actorWithoutTenant = create(ActorContextSchema, { actor: user });
    const missingTenantEvent = create(EventSchema, {
      id: create(EventIdSchema, { value: "missing-tenant" }),
      message: AnyPacker.pack(ReviewTaskAssignedSchema, event),
      context: create(EventContextSchema),
    });
    const tenantEvent = create(EventSchema, {
      id: create(EventIdSchema, { value: "single-tenant" }),
      message: AnyPacker.pack(ReviewTaskAssignedSchema, event),
      context: create(EventContextSchema, {
        origin: { case: "importContext", value: tenantActor },
      }),
    });

    try {
      await expect(receiver.eventBus().post(missingTenantEvent)).rejects.toThrow(
        'Multitenant context "DirectSourceReceiver" requires tenantId.',
      );
      await expect(singleReceiver.eventBus().post(tenantEvent)).rejects.toThrow(
        'Single-tenant context "DirectSourceSingleReceiver" does not accept tenantId.',
      );
      await multi.emittedEvent(event, tenantActor);
      await expect.poll(() => received.length).toBe(1);
      expect(received[0]?.context?.external).toBe(true);
      await expect(multi.emittedEvent(event, user)).rejects.toThrow(
        "Multitenant ThirdPartyContext requires ActorContext.",
      );
      await expect(multi.emittedEvent(event, actorWithoutTenant)).rejects.toThrow(
        "Multitenant ThirdPartyContext requires actor tenantId.",
      );
      await expect(single.emittedEvent(event, tenantActor)).rejects.toThrow(
        "Single-tenant ThirdPartyContext forbids actor tenantId.",
      );
      await expect(single.emittedEvent({ $typeName: "" }, user)).rejects.toThrow(
        "ThirdPartyContext requires a generated event message.",
      );
      await expect(single.emittedEvent(create(ActorContextSchema), user)).rejects.toThrow(
        "ThirdPartyContext cannot emit spine.core.ActorContext as an Event.",
      );
      await receiver.close();
      await expect(receiver.eventBus().post(tenantEvent)).rejects.toThrow(
        "server runtime is closed",
      );
    } finally {
      await application.close();
    }
  });

  // prettier-ignore
  it(
    "RED-20 classifies every supported external receptor, keeps system/state subsets out of wanted" +
      " documents, and preserves ThirdPartyContext import semantics",
    async () => {
    expectWave13ContractToCompile(thirdPartyPublicContract);
    const server = await import("@spine-event-engine/server");
    const ThirdPartyContext = server.ThirdPartyContext;
    expect(
      ThirdPartyContext,
      "Wave 13 requires the JVM-equivalent ThirdPartyContext.",
    ).toBeDefined();
    const factory = new RecordingTransportFactory();
    const index = new TestTenantIndex();
    const stateRegistry = generatedStateRegistryRoot();
    const ingestor = new HandlerRegistryIngestor();
    expect(() => ingestor.ingest({ version: 2, entities: [] })).toThrow(/regenerate/u);
    expect(() =>
      ingestor.ingest({
        ...stateRegistry.registry,
        receivers: stateRegistry.registry.receivers.map((receiver) => ({
          ...receiver,
          handlers: receiver.handlers.map((handler) => ({
            ...handler,
            input: { ...handler.input, origin: "foreign" },
          })),
        })),
      }),
    ).toThrow(/origin/u);
    expect(ingestor.ingest(stateRegistry.registry)[0]?.stateSubscriptions[0]?.schema).toBe(
      SubscribedStateSchema,
    );
    const stateBuilder = BoundedContext.singleTenant("Wave13ExternalState")
      .add(ExternalStateProjection);
    const received: Event[] = [];
    const singleBuilder = BoundedContext.singleTenant("Wave13ThirdPartyReceiver")
      .addEventDispatcher({
        messageSchemas: () => [ReviewTaskAssignedSchema],
        externalEventSchemas: () => [ReviewTaskAssignedSchema],
        dispatch: (event: Event) => {
          received.push(event);
          return Promise.resolve();
        },
      });
    const imported = reviewEvent("external");
    const singleActor = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "actor" }),
    });
    const multiTenantId = create(TenantIdSchema, { kind: { case: "value", value: "tenant" } });
    const multiActor = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "actor" }),
      tenantId: multiTenantId,
    });
    const single = ThirdPartyContext.singleTenant("Wave13ThirdPartySingle");
    const multi = ThirdPartyContext.multiTenant("Wave13ThirdPartyMulti");
    const application = await server.Application.newBuilder()
      .setServerEnvironment(server.ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (setting) => { setting.use({
          integrationChannelFactory: factory,
        }); })
        .build())
      .setTenantIndex(index)
      .add(stateBuilder)
      .add(singleBuilder)
      .add(single)
      .add(multi)
      .build();
    try {
      await single.emittedEvent(imported, singleActor);
      await single.emittedEvent(imported, create(UserIdSchema, { value: "actor" }));
      await expect(single.emittedEvent(imported, multiActor)).rejects.toThrow();
      await expect(multi.emittedEvent(imported, singleActor)).rejects.toThrow();
      await expect(
        multi.emittedEvent(imported, create(UserIdSchema, { value: "actor" })),
      ).rejects.toThrow();
      await index.keep(multiTenantId);
      await expect(multi.emittedEvent(imported, multiActor)).resolves.toBeUndefined();
      await expect.poll(() => received.length).toBe(2);
      expect(received).toHaveLength(2);
      expect(received.every((event) => event.context?.external === true)).toBe(true);
      expect(
        received.map(
          (event) => AnyPacker.unpack(requiredProducerId(event), BoundedContextNameSchema).value,
        ),
      ).toEqual(["Wave13ThirdPartySingle", "Wave13ThirdPartySingle"]);
      expect(single.isOpen()).toBe(true);
      expect(
        factory.published.filter(
          (entry) =>
            typeof entry.message === "object" && entry.message !== null && "type" in entry.message,
        ),
      ).toEqual([]);
      const wanted = factory.published.flatMap(({ message }) => {
        const original = (message as { originalMessage?: { typeUrl?: string; value?: Uint8Array } })
          .originalMessage;
        if (
          original?.typeUrl !== "p/spine.server.integration.ExternalEventsWanted" ||
          original.value === undefined
        )
          return [];
        return [AnyPacker.unpack(create(AnySchema, original), ExternalEventsWantedSchema)];
      });
      const wantedTypes = wanted.flatMap((document) => document.type);
      expect(wantedTypes).toContainEqual(
        expect.objectContaining({ typeName: SubscribedStateSchema.typeName }),
      );
    } finally {
      await application.close();
      stateRegistry.clear();
    }
    expect(single.isOpen()).toBe(false);
    await expect(single.emittedEvent(imported, singleActor)).rejects.toThrow();
  });
});

function requiredProducerId(event: Event): Any {
  const value = event.context?.producerId;
  if (value === undefined) throw new Error("Imported event is missing producer identity.");
  return value;
}

function containsError(reason: unknown, expected: Error): boolean {
  if (reason === expected) return true;
  return (
    reason instanceof AggregateError &&
    reason.errors.some((error) => containsError(error, expected))
  );
}

const thirdPartyPublicContract = `
  import type { Message } from "@bufbuild/protobuf";
  import type { ActorContext, UserId } from "@spine-event-engine/proto";
  import { ThirdPartyContext } from "@spine-event-engine/server";

  type Emit = {
    (event: Message, actor: ActorContext): Promise<void>;
    (event: Message, actor: UserId): Promise<void>;
  };
  type StaticApi = {
    singleTenant(name: string): ThirdPartyContext;
    multiTenant(name: string): ThirdPartyContext;
  };
  declare const context: ThirdPartyContext;
  declare const emit: Emit;
  const exactEmitForward: Emit = context.emittedEvent.bind(context);
  const exactEmitBackward: ThirdPartyContext["emittedEvent"] = emit;
  const staticApi: StaticApi = ThirdPartyContext;
  const open: boolean = context.isOpen();
  const close: Promise<void> = context.close();
  void exactEmitForward;
  void exactEmitBackward;
  void staticApi;
  void open;
  void close;
`;

function reviewEvent(id: string) {
  return create(ReviewTaskAssignedSchema, { id, name: id });
}

function reviewCommand(id: string) {
  return create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: id }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "actor" }),
      }),
    }),
    message: AnyPacker.pack(
      AssignReviewTaskSchema,
      create(AssignReviewTaskSchema, { id, name: id }),
    ),
  });
}

function reviewEnvelope(id: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(
        BoundedContextNameSchema,
        create(BoundedContextNameSchema, { value: "ClosingImportReceiver" }),
      ),
    }),
    message: AnyPacker.pack(ReviewTaskAssignedSchema, reviewEvent(id)),
  });
}
