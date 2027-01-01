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

import { seedRepositoryCurrent } from "../../../../packages/server/test-fixtures/seed-repository-current.js";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { Client } from "@spine-event-engine/client-node";
import { AnyPacker } from "@spine-event-engine/base";
import { Time } from "@spine-event-engine/time";
import { ActorContextSchema } from "@spine-event-engine/proto";
import {
  QueryIdSchema,
  QuerySchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { EnvironmentType, ServerEnvironment } from "@spine-event-engine/server";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadBoardStats } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/board_queries_app_query.js";
import { BoardMessageViewQuery } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_query.js";
import {
  AnnouncementBoardViewSchema,
  BoardIdSchema,
  BoardMessageSchema,
  BoardMessageViewSchema,
  BoardStatisticsViewSchema,
  MessageIdSchema,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
import { UserIdSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/user_pb.js";
import { PostMessageSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/commands_pb.js";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { ComposedBoardApplication } from "../src/index.js";
import { ReadBoardStatsHandler } from "../src/board-query-handler.js";

describe("multi-package Message Board", () => {
  it("assembles both Bounded Contexts in one Application", async () => {
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({
          storageFactory: new InMemoryStorageFactory(),
        });
      })
      .build();
    const board = await new ComposedBoardApplication().create(environment);
    expect(board.application.contexts()).toEqual([board.messages, board.announcements]);
    await board.application.close();
  });

  it("closes a selected environment when a registry factory rejects assembly", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const close = vi.spyOn(storageFactory, "close");
    const selected = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({ storageFactory });
      })
      .build();
    await expect(
      new ComposedBoardApplication().create(selected, {
        registryFactory: () => {
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the selected environment when the native listener host is invalid", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const close = vi.spyOn(storageFactory, "close");
    const selected = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({ storageFactory });
      })
      .build();
    await expect(new ComposedBoardApplication().create(selected, { host: " " })).rejects.toThrow(
      "Server host must not be blank",
    );
    expect(close).toHaveBeenCalledOnce();
  });

  let environment: ServerEnvironment;
  let storageFactory: InMemoryStorageFactory;
  beforeEach(() => {
    storageFactory = new InMemoryStorageFactory();
    environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({
          storageFactory,
        });
      })
      .build();
  });
  afterEach(async () => environment.close());

  it("reports cumulative per-board posts and distinct authors from accepted Events", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    try {
      for (const [id, board, author, username] of [
        ["first", "general", "user-1", "Old name"],
        ["second", "general", "user-1", "New name"],
        ["third", "general", "user-2", "Another author"],
        ["fourth", "announcements", "user-2", "Another author"],
      ] as const) {
        await expect(
          client.asGuest().post(
            PostMessageSchema,
            create(PostMessageSchema, {
              id: create(MessageIdSchema, { value: id }),
              board: create(BoardIdSchema, { value: board }),
              author: create(UserIdSchema, { value: author }),
              username,
              text: id,
              whenPosted: create(TimestampSchema, { seconds: 1n }),
            }),
          ),
        ).resolves.toEqual({ kind: "ok" });
      }
      const query = create(ReadBoardStats.querySchema, {
        board: create(BoardIdSchema, { value: "general" }),
      });
      const actorContext = create(ActorContextSchema, {
        actor: { value: "reader-1" },
        timestamp: create(TimestampSchema, { seconds: 1n }),
      });
      await vi.waitFor(async () => {
        const result = await application.server.query(query, { actorContext });
        expect(result.board?.messageCount).toBe(3n);
        expect(result.board?.authorCount).toBe(2n);
        expect(result.announcements?.messageCount).toBe(1n);
        expect(result.announcements?.authorCount).toBe(1n);
        expect(result.board?.whenFirstPosted?.seconds).toBeGreaterThan(1n);
      });
    } finally {
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("retains the earliest accepted Event time across seconds and nanoseconds", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    let occurred = { seconds: 30n, nanos: 500_000_000 };
    const previousTime = Time.setProvider({
      currentTime: () => create(TimestampSchema, occurred),
    });
    const query = create(ReadBoardStats.querySchema, {
      board: create(BoardIdSchema, { value: "announcements" }),
    });
    const actorContext = create(ActorContextSchema, {
      actor: { value: "reader" },
      timestamp: create(TimestampSchema, { seconds: 1n }),
    });
    try {
      for (const [index, [id, author, timestamp]] of (
        [
          ["later", "writer-1", { seconds: 30n, nanos: 500_000_000 }],
          ["earlier-second", "writer-1", { seconds: 10n, nanos: 800_000_000 }],
          ["earlier-nanos", "writer-2", { seconds: 10n, nanos: 200_000_000 }],
          ["later-nanos", "writer-2", { seconds: 10n, nanos: 900_000_000 }],
          ["last", "writer-2", { seconds: 20n, nanos: 100_000_000 }],
        ] as const
      ).entries()) {
        occurred = timestamp;
        await expect(
          client.asGuest().post(
            PostMessageSchema,
            create(PostMessageSchema, {
              id: create(MessageIdSchema, { value: id }),
              board: create(BoardIdSchema, { value: "announcements" }),
              author: create(UserIdSchema, { value: author }),
              username: author,
              text: id,
              whenPosted: create(TimestampSchema, { seconds: 1n }),
            }),
          ),
        ).resolves.toEqual({ kind: "ok" });
        await vi.waitFor(async () => {
          const response = await application.server.query(query, { actorContext });
          expect(response.board?.messageCount).toBe(BigInt(index + 1));
          expect(response.announcements?.messageCount).toBe(BigInt(index + 1));
        });
      }
      await vi.waitFor(async () => {
        const response = await application.server.query(query, { actorContext });
        expect(response.board?.messageCount).toBe(5n);
        expect(response.board?.authorCount).toBe(2n);
        expect(response.board?.whenFirstPosted).toMatchObject({
          seconds: 10n,
          nanos: 200_000_000,
        });
        expect(response.announcements?.messageCount).toBe(5n);
        expect(response.announcements?.authorCount).toBe(2n);
        expect(response.announcements?.whenFirstPosted).toMatchObject({
          seconds: 10n,
          nanos: 200_000_000,
        });
      });
      await expect(
        application.announcements
          .stand()
          .queryVersioned(AnnouncementBoardViewSchema, {
            ids: [create(BoardIdSchema, { value: "announcements" })],
          })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ text: "last" });
    } finally {
      Time.setProvider(previousTime);
      try {
        await client.close();
      } finally {
        await running.close();
        await application.application.close();
      }
    }
  });

  it("hides restricted totals without a verified grant and strips contributor directories", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    try {
      await client.asGuest().post(
        PostMessageSchema,
        create(PostMessageSchema, {
          id: create(MessageIdSchema, { value: "restricted-stat" }),
          board: create(BoardIdSchema, { value: "restricted" }),
          author: create(UserIdSchema, { value: "private-writer" }),
          username: "Private writer",
          text: "Hidden",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      const query = create(ReadBoardStats.querySchema, {
        board: create(BoardIdSchema, { value: "restricted" }),
      });
      const actorContext = create(ActorContextSchema, {
        actor: { value: "private-writer" },
        timestamp: create(TimestampSchema, { seconds: 1n }),
      });
      await vi.waitFor(async () => {
        const trusted = await application.server.query(query, {
          actorContext,
          principal: { id: "verified-reader" },
          authorityFacts: { canReadRestricted: true },
        });
        expect(trusted.board?.messageCount).toBe(1n);
        expect(trusted.board?.authorCount).toBe(1n);
      });
      await expect(
        application.server.query(query, {
          actorContext,
          authorityFacts: { canReadRestricted: true },
        }),
      ).rejects.toThrow("Public reader cannot carry authenticated authority facts");
      expect(
        (
          await application.server.query(query, {
            actorContext,
            principal: { id: "verified-reader" },
          })
        ).board,
      ).toBeUndefined();
      const response = await client.asGuest().query(query);
      expect(response.message[0]?.board).toBeUndefined();
      const rows = await client.asGuest().send(
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "statistics-directory" }),
          target: create(TargetSchema, {
            type: BoardStatisticsViewSchema.typeName,
            criterion: { case: "includeAll", value: true },
          }),
        }),
      );
      expect(rows.message).toHaveLength(0);
    } finally {
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("reads an individual Entity with public name redaction", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    try {
      const id = create(MessageIdSchema, { value: "message-1" });
      await seedRepositoryCurrent(
        storageFactory,
        BoardMessageViewSchema,
        application.messages.name.value,
        create(BoardMessageViewSchema, {
          id,
          board: create(BoardIdSchema, { value: "general" }),
          author: create(UserIdSchema, { value: "author-1" }),
          username: "A writer",
          text: "Hello",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      await seedRepositoryCurrent(
        storageFactory,
        BoardMessageSchema,
        application.messages.name.value,
        create(BoardMessageSchema, {
          id,
          board: create(BoardIdSchema, { value: "general" }),
          author: create(UserIdSchema, { value: "author-1" }),
          username: "A writer",
          text: "Hello",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      const external = await client.asGuest().send(BoardMessageViewQuery.create().byId(id).build());
      expect(external.message).toHaveLength(1);
      const view = external.message[0]?.state;
      if (view === undefined) throw new Error("Expected an individual message view.");
      expect(AnyPacker.unpack(view, BoardMessageViewSchema)).toMatchObject({
        text: "Hello",
        username: "Anonymous",
      });
      const aggregate = await client.asGuest().send(
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "public-aggregate" }),
          target: create(TargetSchema, {
            type: BoardMessageSchema.typeName,
            criterion: { case: "includeAll", value: true },
          }),
        }),
      );
      expect(aggregate.message).toHaveLength(1);
      const state = aggregate.message[0]?.state;
      expect(state).toBeDefined();
      if (state === undefined) throw new Error("Expected aggregate state.");
      expect(AnyPacker.unpack(state, BoardMessageSchema).username).toBe("Anonymous");
    } finally {
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("delivers real Entity and Event RPC subscriptions from handlers in dependency packages", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    const target = create(TargetSchema, {
      type: BoardMessageViewSchema.typeName,
      criterion: { case: "includeAll", value: true },
    });
    const entity = await client.asGuest().createSubscription(
      create(TopicSchema, {
        id: create(TopicIdSchema, { value: "board-messages" }),
        target: [target],
      }),
      {
        kind: "entity",
        queryOnReconnect: () =>
          create(QuerySchema, {
            id: create(QueryIdSchema, { value: "board-messages-query" }),
            target,
          }),
      },
    );
    const events = await client
      .asGuest()
      .createSubscription([MessagePostedSchema], { kind: "event" });
    try {
      await entity.activate();
      await events.activate();
      const entityUpdate = entity.updates[Symbol.asyncIterator]().next();
      const eventUpdate = events.updates[Symbol.asyncIterator]().next();
      await expect(
        client.asGuest().post(
          PostMessageSchema,
          create(PostMessageSchema, {
            id: create(MessageIdSchema, { value: "subscription-message" }),
            board: create(BoardIdSchema, { value: "announcements" }),
            author: create(UserIdSchema, { value: "author-1" }),
            username: "A writer",
            text: "A real event",
            whenPosted: create(TimestampSchema, { seconds: 1n }),
          }),
        ),
      ).resolves.toEqual({ kind: "ok" });
      const entityDelivery = await entityUpdate;
      if (
        entityDelivery.done ||
        entityDelivery.value.kind !== "update" ||
        entityDelivery.value.update.update.case !== "entityUpdates"
      )
        throw new Error("Expected a domain Entity update.");
      const state = entityDelivery.value.update.update.value.update[0]?.kind;
      if (state?.case !== "state") throw new Error("Expected the Projection state.");
      expect(AnyPacker.unpack(state.value, BoardMessageViewSchema)).toMatchObject({
        text: "A real event",
        username: "Anonymous",
      });
      const eventDelivery = await eventUpdate;
      if (
        eventDelivery.done ||
        eventDelivery.value.kind !== "update" ||
        eventDelivery.value.update.update.case !== "eventUpdates"
      )
        throw new Error("Expected a domain Event update.");
      const payload = eventDelivery.value.update.update.value.event[0]?.message;
      if (payload === undefined) throw new Error("Expected a posted-message payload.");
      expect(AnyPacker.unpack(payload, MessagePostedSchema)).toMatchObject({
        text: "A real event",
        username: "Anonymous",
      });
      await vi.waitFor(async () => {
        expect(
          await application.announcements
            .stand()
            .queryVersioned(AnnouncementBoardViewSchema, {
              ids: [create(BoardIdSchema, { value: "announcements" })],
            })
            .then((rows) => rows[0]?.state),
        ).toMatchObject({ text: "A real event", message: { value: "subscription-message" } });
      });
    } finally {
      await entity.cancel();
      await events.cancel();
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("removes restricted messages for public reads and admits verified authority facts", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    try {
      const id = create(MessageIdSchema, { value: "restricted-message" });
      await seedRepositoryCurrent(
        storageFactory,
        BoardMessageViewSchema,
        application.messages.name.value,
        create(BoardMessageViewSchema, {
          id,
          board: create(BoardIdSchema, { value: "restricted" }),
          author: create(UserIdSchema, { value: "author-1" }),
          username: "A writer",
          text: "Restricted details",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      await seedRepositoryCurrent(
        storageFactory,
        BoardMessageSchema,
        application.messages.name.value,
        create(BoardMessageSchema, {
          id,
          board: create(BoardIdSchema, { value: "restricted" }),
          author: create(UserIdSchema, { value: "author-1" }),
          username: "A writer",
          text: "Restricted details",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      const entityResult = await client
        .asGuest()
        .send(BoardMessageViewQuery.create().byId(id).build());
      expect(entityResult.message).toHaveLength(0);
      const aggregateResult = await client.asGuest().send(
        create(QuerySchema, {
          id: create(QueryIdSchema, { value: "restricted-aggregate" }),
          target: create(TargetSchema, {
            type: BoardMessageSchema.typeName,
            criterion: { case: "includeAll", value: true },
          }),
        }),
      );
      expect(aggregateResult.message).toHaveLength(0);
    } finally {
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("rejects a missing required query field before invoking the application handler", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    const execute = vi.spyOn(ReadBoardStatsHandler.prototype, "execute");
    try {
      const result = await client
        .asGuest()
        .query(create(ReadBoardStats.querySchema))
        .catch((error: unknown) => error);
      expect(result).toBeInstanceOf(ConnectError);
      expect((result as ConnectError).code).toBe(Code.InvalidArgument);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("suppresses restricted Event payloads while preserving the next public Event", async () => {
    const application = await new ComposedBoardApplication().create(environment);
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    const events = await client
      .asGuest()
      .createSubscription([MessagePostedSchema], { kind: "event" });
    try {
      await events.activate();
      const next = events.updates[Symbol.asyncIterator]().next();
      for (const [id, board] of [
        ["hidden-event", "restricted"],
        ["visible-event", "general"],
      ] as const) {
        await expect(
          client.asGuest().post(
            PostMessageSchema,
            create(PostMessageSchema, {
              id: create(MessageIdSchema, { value: id }),
              board: create(BoardIdSchema, { value: board }),
              author: create(UserIdSchema, { value: "author-1" }),
              username: "A writer",
              text: id,
              whenPosted: create(TimestampSchema, { seconds: 1n }),
            }),
          ),
        ).resolves.toEqual({ kind: "ok" });
      }
      const delivery = await next;
      if (
        delivery.done ||
        delivery.value.kind !== "update" ||
        delivery.value.update.update.case !== "eventUpdates"
      )
        throw new Error("Expected a public Event update.");
      const payload = delivery.value.update.update.value.event[0]?.message;
      if (payload === undefined) throw new Error("Expected the public Event payload.");
      expect(AnyPacker.unpack(payload, MessagePostedSchema).id?.value).toBe("visible-event");
    } finally {
      await events.cancel();
      await client.close();
      await running.close();
      await application.application.close();
    }
  });

  it("uses native authentication for restricted Events, Entity reads, and App Queries", async () => {
    const authenticate = vi.fn(() => ({
      reader: {
        principal: { id: "fixture-reader" },
        authorityFacts: { canReadRestricted: true },
      },
    }));
    const application = await new ComposedBoardApplication({ direct: { authenticate } }).create(
      environment,
    );
    const running = await application.server.start();
    const client = Client.connectTo(running.baseUrl);
    const events = await client
      .asGuest()
      .createSubscription([MessagePostedSchema], { kind: "event" });
    try {
      await events.activate();
      const next = events.updates[Symbol.asyncIterator]().next();
      const id = create(MessageIdSchema, { value: "authenticated-event" });
      await expect(
        client.asGuest().post(
          PostMessageSchema,
          create(PostMessageSchema, {
            id,
            board: create(BoardIdSchema, { value: "restricted" }),
            author: create(UserIdSchema, { value: "author-1" }),
            username: "A writer",
            text: "For verified readers",
            whenPosted: create(TimestampSchema, { seconds: 1n }),
          }),
        ),
      ).resolves.toEqual({ kind: "ok" });
      const delivery = await next;
      if (
        delivery.done ||
        delivery.value.kind !== "update" ||
        delivery.value.update.update.case !== "eventUpdates"
      )
        throw new Error("Expected a verified reader's Event update.");
      const payload = delivery.value.update.update.value.event[0]?.message;
      if (payload === undefined) throw new Error("Expected the restricted Event payload.");
      expect(AnyPacker.unpack(payload, MessagePostedSchema).username).toBe("A writer");
      await vi.waitFor(async () => {
        const result = await client.asGuest().send(BoardMessageViewQuery.create().byId(id).build());
        const state = result.message[0]?.state;
        if (state === undefined) throw new Error("Expected authenticated message state.");
        expect(AnyPacker.unpack(state, BoardMessageViewSchema)).toMatchObject({
          text: "For verified readers",
          username: "A writer",
        });
      });
      await vi.waitFor(async () => {
        const result = await client.asGuest().query(
          create(ReadBoardStats.querySchema, {
            board: create(BoardIdSchema, { value: "restricted" }),
          }),
        );
        expect(result.message[0]?.board?.messageCount).toBe(1n);
      });
      expect(authenticate).toHaveBeenCalledWith(expect.objectContaining({ method: "Read" }));
      expect(authenticate).toHaveBeenCalledWith(expect.objectContaining({ method: "Execute" }));
    } finally {
      await events.cancel();
      await client.close();
      await running.close();
      await application.application.close();
    }
  });
});
