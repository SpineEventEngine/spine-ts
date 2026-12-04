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
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";
import { TypeUrls, AnyPacker } from "@spine-event-engine/core";
import { ActorContextSchema, CommandSchema, UserIdSchema } from "@spine-event-engine/proto";
import { CommandService } from "@spine-event-engine/proto/client";
import { TargetFiltersSchema, TargetSchema } from "@spine-event-engine/proto/client";
import { QueryIdSchema, QuerySchema } from "@spine-event-engine/proto/client";
import { QueryService } from "@spine-event-engine/proto/client";
import { TopicIdSchema, TopicSchema } from "@spine-event-engine/proto/client";
import { SubscriptionService } from "@spine-event-engine/proto/client";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { Application, Server, SignalMetadata } from "@spine-event-engine/server";
import type { Datastore } from "@google-cloud/datastore";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  CreateOrderSchema,
  RegisterSkuSchema,
} from "../generated/spine/examples/orders/commands_pb.js";
import { OrderSummarySchema } from "../generated/spine/examples/orders/read_models_pb.js";
import { SkuSalesManagerSchema } from "../generated/spine/examples/orders/read_models_pb.js";

const metadata = new SignalMetadata();

describe("datastore orders test app", () => {
  it("closes the endpoint and its Application before the explicit setup", async () => {
    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const closeApplication = vi.spyOn(Application.prototype, "close");
    const server = await startOrdersServer(setup, { port: 0 });
    let setupClosed = false;
    try {
      await server.close();
      await setup.close();
      setupClosed = true;
      expect(closeApplication).toHaveBeenCalledOnce();
    } finally {
      closeApplication.mockRestore();
      if (!setupClosed) await setup.close();
    }
  });

  it("retains Application cleanup through setup after listener startup fails", async () => {
    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const startFailure = new Error("listener unavailable");
    const cleanupFailure = new Error("listener cleanup unavailable");
    const start = vi.spyOn(Server.prototype, "start").mockRejectedValue(startFailure);
    const close = vi.spyOn(Application.prototype, "close").mockRejectedValueOnce(cleanupFailure);
    try {
      await expect(startOrdersServer(setup)).rejects.toThrow();
      await setup.close();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      start.mockRestore();
      close.mockRestore();
    }
  });

  it("provides the generated-domain runtime", () => {
    expect(existsSync(fileURLToPath(new URL("../dist/src/index.js", import.meta.url)))).toBe(true);
  });

  it("registers exactly two aggregates, two process managers, and ten projections", async () => {
    const { createOrdersContext, ordersTopology, configureOrdersEnvironment, ordersTenants } =
      await import("../dist/src/index.js");
    expect(ordersTopology.aggregates).toHaveLength(2);
    expect(ordersTopology.processManagers).toHaveLength(2);
    expect(ordersTopology.projections).toHaveLength(10);
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const application = await Application.newBuilder()
      .setServerEnvironment(setup.environment)
      .setTenantIndex(setup.tenantIndex)
      .add(createOrdersContext())
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    try {
      expect(context.registeredRepositories()).toHaveLength(14);
    } finally {
      await application.close();
      await setup.close();
    }
  });

  it("uses generic storage composition and real gRPC command, query, and subscription paths", async () => {
    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const server = await startOrdersServer(setup, {
      host: "127.0.0.1",
      port: 0,
    });
    const session = new Http2SessionManager(server.baseUrl);
    const transport = createGrpcTransport({ baseUrl: server.baseUrl, sessionManager: session });
    const commands = createClient(CommandService, transport);
    const queries = createClient(QueryService, transport);
    const subscriptions = createClient(SubscriptionService, transport);
    const id = "order-grpc";
    const actorContext = create(ActorContextSchema, {
      ...metadata.actorContext({
        actor: create(UserIdSchema, { value: "orders-user" }),
        tenantId: ordersTenants.northwind,
      }),
      timestamp: metadata.timestamp(),
    });
    const subscription = await subscriptions.subscribe(topic(id, actorContext));
    const controller = new AbortController();
    const updates = subscriptions
      .activate(subscription, { signal: controller.signal })
      [Symbol.asyncIterator]();
    const ready = await updates.next();
    expect(ready.done).toBe(false);
    if (ready.done) throw new Error("Expected subscription activation acknowledgement.");
    expect(ready.value.subscription?.id?.value).toBe(subscription.id?.value);
    expect(ready.value.response?.status?.status.case).toBe("ok");
    expect(ready.value.update.case).toBeUndefined();
    const nextUpdate = updates.next();
    try {
      const acknowledgement = await commands.post(
        create(CommandSchema, {
          id: metadata.commandId(),
          context: metadata.commandContext({ actorContext }),
          message: AnyPacker.pack(
            CreateOrderSchema,
            create(CreateOrderSchema, { id, skuId: "sku-1" }),
          ),
        }),
      );
      expect(acknowledgement.status?.status.case).toBe("ok");
      const skuAcknowledgement = await commands.post(
        create(CommandSchema, {
          id: metadata.commandId(),
          context: metadata.commandContext({ actorContext }),
          message: AnyPacker.pack(
            RegisterSkuSchema,
            create(RegisterSkuSchema, { id: "sku-1", displayName: "SKU one" }),
          ),
        }),
      );
      expect(skuAcknowledgement.status?.status.case).toBe("ok");
      const response = await readEventually(queries, id, actorContext);
      expect(
        response.message.some(
          (row) =>
            row.state !== undefined &&
            AnyPacker.tryUnpack(row.state, OrderSummarySchema)?.id === id,
        ),
      ).toBe(true);
      const update = await nextUpdate;
      expect(update.done).toBe(false);
      if (update.done) throw new Error("Expected an OrderSummary update.");
      expect(update.value.update.case).toBe("entityUpdates");
      if (update.value.update.case === "entityUpdates")
        expect(
          update.value.update.value.update.some(
            (row) =>
              row.kind.case === "state" &&
              AnyPacker.tryUnpack(row.kind.value, OrderSummarySchema)?.id === id,
          ),
        ).toBe(true);
    } finally {
      controller.abort();
      await updates.return?.();
      session.abort();
      await server.close();
      await setup.close();
    }
  }, 15_000);

  it("routes a posted SKU registration to the saved sales counter", async () => {
    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const server = await startOrdersServer(setup, { host: "127.0.0.1", port: 0 });
    const session = new Http2SessionManager(server.baseUrl);
    const transport = createGrpcTransport({ baseUrl: server.baseUrl, sessionManager: session });
    const commands = createClient(CommandService, transport);
    const queries = createClient(QueryService, transport);
    const id = "sku-routed-manager";
    const actorContext = create(ActorContextSchema, {
      ...metadata.actorContext({
        actor: create(UserIdSchema, { value: "orders-user" }),
        tenantId: ordersTenants.northwind,
      }),
      timestamp: metadata.timestamp(),
    });
    try {
      const acknowledgement = await commands.post(
        create(CommandSchema, {
          id: metadata.commandId(),
          context: metadata.commandContext({ actorContext }),
          message: AnyPacker.pack(
            RegisterSkuSchema,
            create(RegisterSkuSchema, { id, displayName: "Routed SKU" }),
          ),
        }),
      );
      expect(acknowledgement.status?.status.case).toBe("ok");
      const response = await readEventually(queries, id, actorContext, SkuSalesManagerSchema);
      expect(
        response.message.some(
          (row) =>
            row.state !== undefined &&
            AnyPacker.tryUnpack(row.state, SkuSalesManagerSchema)?.updates === 1,
        ),
      ).toBe(true);
    } finally {
      session.abort();
      await server.close();
      await setup.close();
    }
  });

  it("updates both sales managers from their reacted domain events", async () => {
    const { OrderSalesManager, SkuSalesManager } = await import("../dist/src/index.js");
    const order = manager(OrderSalesManager, "order-sales");
    const sku = manager(SkuSalesManager, "sku-sales");

    order.onOrderCreated(createOrderCreated("order-manager", "sku-manager"));
    sku.onSkuRegistered(createSkuRegistered("sku-manager", "SKU manager"));

    expect(order.state).toMatchObject({ id: "order-sales", updates: 1 });
    expect(sku.state).toMatchObject({ id: "sku-sales", updates: 1 });
  });

  it("starts the in-memory orders server with default network options", async () => {
    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const server = await startOrdersServer(setup);
    await server.close();
    await setup.close();
  });

  it("keeps Datastore composition available through the explicit environment bootstrap", async () => {
    const { DatastoreStorageFactory } = await import("@spine-event-engine/storage-datastore");
    expect(
      DatastoreStorageFactory.newBuilder().setClient(disconnectedDatastore()).build(),
    ).toBeDefined();
  });

  it("exposes exactly 10, 100, and 1000 independent-user load scenarios", async () => {
    const { ordersLoadLevels, runOrdersLoad } = await import("../dist/src/load-runner.js");
    expect(ordersLoadLevels).toEqual([10, 100, 1000]);

    const { configureOrdersEnvironment, ordersTenants, startOrdersServer } =
      await import("../dist/src/index.js");
    const setup = await configureOrdersEnvironment({
      storageFactory: new InMemoryStorageFactory(),
      tenants: [ordersTenants.northwind, ordersTenants.contoso],
    });
    const server = await startOrdersServer(setup, {
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const result = await runOrdersLoad({
        baseUrl: server.baseUrl,
        users: 10,
        tenants: [ordersTenants.northwind, ordersTenants.contoso],
      });
      expect(result.failedUsers).toBe(0);
      expect(result.commandAcknowledgements).toBe(10);
      expect(result.queryVisibilities).toBe(10);
      expect(result.subscriptionDeliveries).toBe(10);
      expect(result.throughputPerSecond).toBeGreaterThan(0);
    } finally {
      await server.close();
      await setup.close();
    }
  }, 30_000);
});

async function readEventually(
  queries: ReturnType<typeof createClient<typeof QueryService>>,
  id: string,
  actorContext: ReturnType<typeof metadata.actorContext>,
  schema: typeof OrderSummarySchema | typeof SkuSalesManagerSchema = OrderSummarySchema,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await queries.read(
      create(QuerySchema, {
        id: create(QueryIdSchema, { value: `query-${id}-${String(Date.now())}` }),
        target: target(id, schema),
        context: actorContext,
      }),
    );
    if (response.response?.status?.status.case === "ok" && response.message.length > 0)
      return response;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${schema.typeName} ${id} was not visible within 5000ms.`);
}

function topic(id: string, actorContext: ReturnType<typeof metadata.actorContext>) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: `order-topic-${id}` }),
    target: [target(id)],
    context: actorContext,
  });
}

function target(
  id: string,
  schema: typeof OrderSummarySchema | typeof SkuSalesManagerSchema = OrderSummarySchema,
) {
  return create(TargetSchema, {
    type: TypeUrls.derive(schema),
    criterion: {
      case: "filters",
      value: create(TargetFiltersSchema, {
        idFilter: {
          id: [AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }))],
        },
      }),
    },
  });
}

function manager(type: { readonly prototype: object }, id: string) {
  const instance = Object.create(type.prototype) as {
    id: string;
    state: { id: string; updates: number };
    update(change: (state: { id: string; updates: number }) => void): void;
    onOrderCreated(event: unknown): undefined;
    onSkuRegistered(event: unknown): void;
  };
  Object.defineProperty(instance, "id", { value: id });
  Object.defineProperty(instance, "state", { value: { id, updates: 0 } });
  Object.defineProperty(instance, "update", {
    value: (change: (state: { id: string; updates: number }) => void) => {
      change(instance.state);
    },
  });
  return instance;
}

function disconnectedDatastore(): Datastore {
  const query = {
    filter() {
      return this;
    },
    limit() {
      return this;
    },
    order() {
      return this;
    },
    select() {
      return this;
    },
  };
  return {
    key: ({ path }: { path: readonly (string | number)[] }) => path,
    createQuery: () => query,
    runQuery: () => Promise.resolve([[]]),
  } as unknown as Datastore;
}

function createOrderCreated(id: string, skuId: string) {
  return { id, skuId };
}

function createSkuRegistered(id: string, displayName: string) {
  return { id, displayName };
}
