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

import { Time } from "@spine-event-engine/time";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  Client,
  type Subscription,
  type SubscriptionDelivery,
} from "@spine-event-engine/client-node";
import { KnownTypes, AnyPacker } from "@spine-event-engine/base";
import {
  BoardMessageSchema,
  BoardMessageViewSchema,
  AnnouncementBoardViewSchema,
  BoardIdSchema,
  MessageIdSchema,
  type BoardId,
  type BoardMessageView,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
import { PostMessageSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/commands_pb.js";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { MessageAlreadyPostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/rejections_pb.js";
import {
  UserIdSchema,
  type UserId,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/user_pb.js";
import {
  ActorContextSchema,
  ErrorSchema,
  ValidationErrorSchema,
  EventStreamQuerySchema,
  type Event,
} from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  CompositeFilterSchema,
  Filter_Operator,
  FilterSchema,
  QueryIdSchema,
  QuerySchema,
  TargetFiltersSchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
  type Query,
} from "@spine-event-engine/proto/client";
import {
  Application,
  BoundedContext,
  EnvironmentType,
  Server,
  ServerEnvironment,
} from "@spine-event-engine/server";
import { EventStore, InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, vi } from "vitest";

const browserHost = vi.hoisted(() => ({ open: vi.fn(), run: vi.fn() }));

vi.mock("@spine-event-engine/server/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@spine-event-engine/server/browser")>();
  browserHost.open.mockImplementation(actual.BrowserServer.open);
  browserHost.run.mockImplementation(actual.BrowserServer.run);
  return { ...actual, BrowserServer: { open: browserHost.open, run: browserHost.run } };
});

import { MessageBoardApplication, BoardMessageAggregate } from "../dist/src/index.js";

describe("MessageBoard Projection backend", () => {
  const application = new MessageBoardApplication();

  it("decodes every MessageBoard model value from the single model package", () => {
    const user = create(UserIdSchema, { value: "ada" });
    const message = create(BoardMessageSchema, {
      id: create(MessageIdSchema, { value: "message-1" }),
      board: create(BoardIdSchema, { value: "board-1" }),
      author: user,
      username: "Ada",
      text: "hello",
      whenPosted: create(TimestampSchema, { seconds: 1n }),
    });
    expect(AnyPacker.tryUnpack(AnyPacker.pack(BoardMessageSchema, message))?.$typeName).toBe(
      BoardMessageSchema.typeName,
    );
    expect(AnyPacker.tryUnpack(AnyPacker.pack(UserIdSchema, user))).toEqual(user);
    expect(KnownTypes.instance().findByFullName(UserIdSchema.typeName)?.schema).toBe(UserIdSchema);
  });

  it("starts an in-memory server on loopback by default", async () => {
    const closeApplication = vi.spyOn(Application.prototype, "close");
    const server = await application.start();
    try {
      expect(new URL(server.baseUrl).hostname).toBe("127.0.0.1");
    } finally {
      await server.close();
    }
    expect(closeApplication).toHaveBeenCalledOnce();
    closeApplication.mockRestore();
  });

  it("assembles the same message and announcement contexts for the native app", async () => {
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (setting) => {
        setting.use({
          storageFactory: new InMemoryStorageFactory(),
        });
      })
      .build();
    const composed = await application.create(environment);
    const running = await composed.server.start();
    try {
      expect(composed.messages.name.value).toBe("ComposedMessages");
      expect(composed.announcements.name.value).toBe("ComposedAnnouncements");
      expect(new URL(running.baseUrl).hostname).toBe("127.0.0.1");
    } finally {
      await running.close();
      await composed.application.close();
    }
  });

  it("persists a message-valued aggregate ID as the event producer ID", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const composed = await createApplication(storageFactory);
    const server = await composed.server.start();
    const client = Client.connectTo(server.baseUrl);
    const eventStore = new EventStore(
      { name: "ComposedMessages", multitenant: false },
      storageFactory,
    );
    try {
      await expect(
        client
          .asGuest()
          .post(
            PostMessageSchema,
            post("producer-id", "general", create(UserIdSchema, { value: "ada" }), "hello"),
          ),
      ).resolves.toEqual({ kind: "ok" });
      const event = (await waitForStoredEvents(eventStore, 1))[0];
      const producerId = event?.context?.producerId;
      if (producerId === undefined) throw new Error("Expected stored event producer ID.");
      expect(AnyPacker.tryUnpack(producerId, MessageIdSchema)).toEqual(
        create(MessageIdSchema, { value: "producer-id" }),
      );
    } finally {
      await closeResources([
        () => eventStore.close(),
        () => client.close(),
        () => server.close(),
        () => composed.application.close(),
      ]);
    }
  });

  it("creates one board-filtered Projection row and subscription update per message", async () => {
    const composed = await createApplication();
    const server = await composed.server.start();
    const client = Client.connectTo(server.baseUrl);
    const author = create(UserIdSchema, { value: "ada" });
    let subscription: Subscription | undefined;
    try {
      subscription = await client.asGuest().createSubscription(createBoardTopic("general"), {
        kind: "entity",
        queryOnReconnect: () => createBoardQuery("general"),
      });
      await subscription.activate();
      const updates = subscription.updates[Symbol.asyncIterator]();
      const update = updates.next();
      await expect(
        client.asGuest().post(PostMessageSchema, post("message-a", "general", author, "hello")),
      ).resolves.toEqual({ kind: "ok" });
      const rows = await readRows(() => client.asGuest().send(createBoardQuery("general")));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: { value: "message-a" },
        board: { value: "general" },
        text: "hello",
      });
      await expect(nextView(update)).resolves.toMatchObject({
        id: { value: "message-a" },
        board: { value: "general" },
      });
      const foreignRoomUpdate = updates.next();
      await expect(
        client
          .asGuest()
          .post(PostMessageSchema, post("message-b", "restricted", author, "private")),
      ).resolves.toEqual({ kind: "ok" });
      await expectNoView(foreignRoomUpdate);
    } finally {
      await closeResources([
        () => subscription?.cancel(),
        () => client.close(),
        () => server.close(),
        () => composed.application.close(),
      ]);
    }
  }, 15_000);

  it("routes only matching announcements to the board-wide Projection", async () => {
    const composed = await createApplication();
    const server = await composed.server.start();
    const client = Client.connectTo(server.baseUrl);
    const author = create(UserIdSchema, { value: "ada" });
    try {
      await expect(
        client.asGuest().post(PostMessageSchema, post("general-1", "general", author, "hello")),
      ).resolves.toEqual({ kind: "ok" });
      await expect(
        client
          .asGuest()
          .post(
            PostMessageSchema,
            post("announcement-1", "announcements", author, "System maintenance"),
          ),
      ).resolves.toEqual({ kind: "ok" });

      await expect(
        waitForAnnouncement(
          composed.announcements,
          create(BoardIdSchema, { value: "announcements" }),
        ),
      ).resolves.toMatchObject({
        state: {
          id: { value: "announcements" },
          message: { value: "announcement-1" },
          text: "System maintenance",
        },
      });
      await expect(
        composed.announcements
          .stand()
          .queryVersioned(AnnouncementBoardViewSchema, {
            ids: [create(BoardIdSchema, { value: "general" })],
          })
          .then((rows) => rows[0]),
      ).resolves.toBeUndefined();
    } finally {
      await closeResources([
        () => client.close(),
        () => server.close(),
        () => composed.application.close(),
      ]);
    }
  });

  it("rejects a reused MessageId without overwriting its Projection", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const composed = await createApplication(storageFactory);
    const context = composed.messages;
    const server = await composed.server.start();
    const client = Client.connectTo(server.baseUrl);
    const eventStore = new EventStore(
      { name: "ComposedMessages", multitenant: false },
      storageFactory,
    );
    const author = create(UserIdSchema, { value: "ada" });
    let subscription: Subscription | undefined;
    try {
      subscription = await client.asGuest().createSubscription(createBoardTopic("general"), {
        kind: "entity",
        queryOnReconnect: () => createBoardQuery("general"),
      });
      await subscription.activate();
      const updates = subscription.updates[Symbol.asyncIterator]();
      const firstUpdate = updates.next();
      await expect(
        client.asGuest().post(PostMessageSchema, post("duplicate", "general", author, "first")),
      ).resolves.toEqual({ kind: "ok" });
      await expect(
        context
          .stand()
          .queryVersioned(BoardMessageSchema, {
            ids: [create(MessageIdSchema, { value: "duplicate" })],
          })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        state: { board: { value: "general" }, text: "first" },
        version: { number: 1 },
      });
      await expect(nextView(firstUpdate)).resolves.toMatchObject({ id: { value: "duplicate" } });
      const rejectedUpdate = updates.next();
      await expect(
        client.asGuest().post(PostMessageSchema, post("duplicate", "restricted", author, "second")),
      ).resolves.toEqual({ kind: "ok" });
      const events = await waitForStoredEvents(eventStore, 2);
      const normalEvents = events.filter((event) => event.context?.rejection === undefined);
      expect(normalEvents).toHaveLength(1);
      const message = normalEvents[0]?.message;
      if (message === undefined) throw new Error("Expected stored message.");
      const winner = AnyPacker.tryUnpack(message, MessagePostedSchema);
      expect(winner?.text).toBe("first");
      const producerId = normalEvents[0]?.context?.producerId;
      if (producerId === undefined) throw new Error("Expected stored event producer ID.");
      expect(AnyPacker.tryUnpack(producerId, MessageIdSchema)).toEqual(
        create(MessageIdSchema, { value: "duplicate" }),
      );
      expect(
        events.filter(
          (event) => AnyPacker.typeName(event.message) === MessageAlreadyPostedSchema.typeName,
        ),
      ).toHaveLength(1);
      await expectNoView(rejectedUpdate);
      await expect(
        context
          .stand()
          .queryVersioned(BoardMessageSchema, {
            ids: [create(MessageIdSchema, { value: "duplicate" })],
          })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({ state: { board: { value: "general" }, text: "first" } });
    } finally {
      await closeResources([
        () => eventStore.close(),
        () => subscription?.cancel(),
        () => client.close(),
        () => server.close(),
        () => composed.application.close(),
      ]);
    }
  });

  it("atomically rejects one of two concurrent posts sharing a MessageId", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const composed = await createApplication(storageFactory);
    const context = composed.messages;
    const server = await composed.server.start();
    const client = Client.connectTo(server.baseUrl);
    const eventStore = new EventStore(
      { name: "ComposedMessages", multitenant: false },
      storageFactory,
    );
    const author = create(UserIdSchema, { value: "ada" });
    let subscription: Subscription | undefined;
    try {
      subscription = await client.asGuest().createSubscription(createBoardTopic("general"), {
        kind: "entity",
        queryOnReconnect: () => createBoardQuery("general"),
      });
      await subscription.activate();
      const updates = subscription.updates[Symbol.asyncIterator]();
      const firstUpdate = updates.next();
      const results = await Promise.all([
        client.asGuest().post(PostMessageSchema, post("raced", "general", author, "first")),
        client.asGuest().post(PostMessageSchema, post("raced", "general", author, "second")),
      ]);
      expect(results).toEqual([{ kind: "ok" }, { kind: "ok" }]);
      const events = await waitForStoredEvents(eventStore, 2);
      const normalEvents = events.filter((event) => event.context?.rejection === undefined);
      expect(normalEvents).toHaveLength(1);
      const message = normalEvents[0]?.message;
      if (message === undefined) throw new Error("Expected stored message.");
      const winner = AnyPacker.tryUnpack(message, MessagePostedSchema);
      expect(["first", "second"]).toContain(winner?.text);
      expect(
        events.filter(
          (event) => AnyPacker.typeName(event.message) === MessageAlreadyPostedSchema.typeName,
        ),
      ).toHaveLength(1);
      await expect(nextView(firstUpdate)).resolves.toMatchObject({ id: { value: "raced" } });
      await expectNoView(updates.next());
      await expect(
        context
          .stand()
          .queryVersioned(BoardMessageSchema, {
            ids: [create(MessageIdSchema, { value: "raced" })],
          })
          .then((rows) => rows[0]),
      ).resolves.toMatchObject({
        state: { board: { value: "general" }, text: winner?.text },
        version: { number: 1 },
      });
    } finally {
      await closeResources([
        () => eventStore.close(),
        () => subscription?.cancel(),
        () => client.close(),
        () => server.close(),
        () => composed.application.close(),
      ]);
    }
  });

  it("rejects a missing required MessageId before invoking the MessageBoard handler", async () => {
    const handler = vi.spyOn(BoardMessageAggregate.prototype, "postMessage");
    let subscription: Subscription | undefined;
    let client: ReturnType<typeof Client.connectTo> | undefined;
    let server: Awaited<ReturnType<Server["start"]>> | undefined;
    let closeApplication: (() => Promise<void>) | undefined;
    try {
      const composed = await createApplication();
      closeApplication = () => composed.application.close();
      const context = composed.messages;
      server = await composed.server.start();
      client = Client.connectTo(server.baseUrl);
      subscription = await client.asGuest().createSubscription(createBoardTopic("general"), {
        kind: "entity",
        queryOnReconnect: () => createBoardQuery("general"),
      });
      await subscription.activate();
      const rejectedUpdate = subscription.updates[Symbol.asyncIterator]().next();
      const outcome = await client.asGuest().post(
        PostMessageSchema,
        create(PostMessageSchema, {
          board: create(BoardIdSchema, { value: "general" }),
          author: create(UserIdSchema, { value: "ada" }),
          username: "Ada",
          text: "hello",
          whenPosted: create(TimestampSchema, { seconds: 1n }),
        }),
      );
      expect(outcome).toMatchObject({
        kind: "error",
        error: { type: "spine.core.CommandValidationError" },
      });
      if (outcome.kind !== "error") throw new Error("Expected a validation error.");
      if (outcome.error.$typeName !== ErrorSchema.typeName)
        throw new Error("Expected a Spine error.");
      const validationError = outcome.error as MessageShape<typeof ErrorSchema>;
      if (validationError.details === undefined)
        throw new Error("Expected validation error details.");
      expect(
        AnyPacker.tryUnpack(
          validationError.details,
          ValidationErrorSchema,
        )?.constraintViolation.some((violation) => violation.fieldPath?.fieldName[0] === "id"),
      ).toBe(true);
      expect(handler).not.toHaveBeenCalled();
      await expectNoView(rejectedUpdate);
      await expect(
        context
          .stand()
          .queryVersioned(BoardMessageSchema, {
            ids: [create(MessageIdSchema, { value: "valid-message" })],
          })
          .then((rows) => rows[0]),
      ).resolves.toBeUndefined();
    } finally {
      handler.mockRestore();
      await closeResources([
        () => subscription?.cancel(),
        () => client?.close(),
        () => server?.close(),
        () => closeApplication?.(),
      ]);
    }
  });
});

async function createApplication(storageFactory = new InMemoryStorageFactory()) {
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (setting) => {
      setting.use({ storageFactory });
    })
    .build();
  return new MessageBoardApplication().create(environment);
}

function post(
  id: string,
  board: string,
  author: UserId,
  text: string,
  whenPosted = create(TimestampSchema, { seconds: 1n }),
) {
  return create(PostMessageSchema, {
    id: create(MessageIdSchema, { value: id }),
    board: create(BoardIdSchema, { value: board }),
    author,
    username: "Ada",
    text,
    whenPosted,
  });
}
function createBoardQuery(board: string): Query {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: `messages-${board}` }),
    target: create(TargetSchema, {
      type: BoardMessageViewSchema.typeName,
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.ALL,
              filter: [
                create(FilterSchema, {
                  fieldPath: { fieldName: ["board"] },
                  value: AnyPacker.pack(BoardIdSchema, create(BoardIdSchema, { value: board })),
                  operator: Filter_Operator.EQUAL,
                }),
              ],
            }),
          ],
        }),
      },
    }),
    context: create(ActorContextSchema),
  });
}
function createBoardTopic(board: string) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: `topic-${board}` }),
    target: [createBoardQuery(board).target].filter((target) => target !== undefined),
    context: create(ActorContextSchema),
  });
}
async function readRows(
  read: () => Promise<{ readonly message: readonly { readonly state?: unknown }[] }>,
): Promise<readonly BoardMessageView[]> {
  for (let attempts = 0; attempts < 250; attempts += 1) {
    const response = await read();
    const rows = response.message.flatMap((entry) =>
      entry.state === undefined
        ? []
        : [
            AnyPacker.tryUnpack(
              entry.state as Parameters<typeof AnyPacker.unpack>[0],
              BoardMessageViewSchema,
            ),
          ].filter((row): row is BoardMessageView => row !== undefined),
    );
    if (rows.length === 1) return rows;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Board projection was not visible.");
}
async function nextView(
  next: Promise<IteratorResult<SubscriptionDelivery>>,
): Promise<BoardMessageView> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      next,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("Timed out waiting for Projection update."));
        }, 2_000);
      }),
    ]);
    const update = result.done ? undefined : result.value;
    if (update?.kind !== "update" || update.update.update.case !== "entityUpdates")
      throw new Error("Expected Projection update.");
    const kind = update.update.update.value.update[0]?.kind;
    const value = kind?.case === "state" ? kind.value : undefined;
    const row =
      value === undefined ? undefined : AnyPacker.tryUnpack(value, BoardMessageViewSchema);
    if (row === undefined) throw new Error("Expected BoardMessageView.");
    return row;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
async function expectNoView(next: Promise<IteratorResult<SubscriptionDelivery>>): Promise<void> {
  const result = await Promise.race([
    next.then(() => "update"),
    new Promise<"quiet">((resolve) => {
      setTimeout(() => {
        resolve("quiet");
      }, 150);
    }),
  ]);
  expect(result).toBe("quiet");
}

async function waitForStoredEvents(
  eventStore: EventStore,
  count: number,
): Promise<readonly Event[]> {
  const read = async () => {
    const events: Event[] = [];
    await eventStore.read(create(EventStreamQuerySchema), {
      onNext(event) {
        events.push(event);
      },
      onCompleted: () => undefined,
    });
    return events;
  };
  const deadline = Time.currentTimeMillis() + 500;
  while (Time.currentTimeMillis() < deadline) {
    const events = await read();
    if (events.length >= count) return events;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return read();
}

async function waitForAnnouncement(context: BoundedContext, id: BoardId) {
  const deadline = Time.currentTimeMillis() + 1_000;
  while (Time.currentTimeMillis() < deadline) {
    const record = await context
      .stand()
      .queryVersioned(AnnouncementBoardViewSchema, { ids: [id] })
      .then((rows) => rows[0]);
    if (record !== undefined) return record;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return context
    .stand()
    .queryVersioned(AnnouncementBoardViewSchema, { ids: [id] })
    .then((rows) => rows[0]);
}

async function closeResources(operations: readonly (() => unknown)[]): Promise<void> {
  const failures: unknown[] = [];
  for (const operation of operations) {
    try {
      await operation();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "MessageBoard integration cleanup failed.");
  }
}
