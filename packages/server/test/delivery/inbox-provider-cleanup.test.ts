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

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { StringifierRegistry } from "@spine-event-engine/core";
import { ShardIndexSchema, WorkerIdSchema } from "@spine-event-engine/proto/delivery";
import { Datastore } from "@google-cloud/datastore";
import { DatastoreStorageFactory } from "@spine-event-engine/storage-datastore";
import { PostgresStorageFactory } from "@spine-event-engine/storage-postgres";
import { MysqlStorageFactory } from "@spine-event-engine/storage-mysql";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Inbox } from "../../src/delivery/inbox.js";
import { Delivery } from "../../src/delivery/delivery.js";
import { InboxStorage } from "../../src/delivery/inbox-storage.js";
import { InboxRecords, inboxRecordSpec } from "../../src/delivery/inbox-records.js";
import {
  ShardedWorkRegistry,
  shardSessionRecordSpec,
} from "../../src/delivery/sharded-work-registry.js";
import { ShardIndex } from "../../src/delivery/shard-index.js";
import { createMessage } from "./inbox-message-fixture.js";
import { providerEnabled } from "./inbox-provider-selection.js";

const mysqlUrl = process.env.SPINE_TS_MYSQL_URL;
const postgresqlUrl = process.env.SPINE_TS_POSTGRESQL_URL;
const datastoreHost = process.env.DATASTORE_EMULATOR_HOST;
const datastoreProject = process.env.DATASTORE_PROJECT_ID ?? "spine-wave12";
const inboxProvider = process.env.SPINE_TS_INBOX_PROVIDER;
const mysqlEngine = process.env.SPINE_TS_MYSQL_ENGINE?.toUpperCase();

describe.skipIf(!providerEnabled(inboxProvider, "mysql", mysqlUrl !== undefined))(
  "MySQL Inbox cleanup",
  () => {
    let factory: MysqlStorageFactory;
    let secondFactory: MysqlStorageFactory;

    beforeAll(async () => {
      if (mysqlUrl === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
      const stringifiers = new StringifierRegistry();
      factory = await MysqlStorageFactory.newBuilder()
        .setOptions({ url: mysqlUrl })
        .setStringifierRegistry(stringifiers)
        .build();
      secondFactory = await MysqlStorageFactory.newBuilder()
        .setOptions({ url: mysqlUrl })
        .setStringifierRegistry(stringifiers)
        .build();
    });
    afterAll(async () => {
      await factory.close();
      await secondFactory.close();
    });

    it("orders adjacent nanosecond receipts in one shard", async () => {
      await adjacentReceipts(factory, `mysql_nanos_${randomUUID()}`);
    });

    it("deletes expired delivered messages with one shard predicate", async () => {
      const context = {
        name: `t0191_mysql_${randomUUID()}`,
        multitenant: false,
      } as const;
      await expect(removeExpired(factory, context)).resolves.toBeUndefined();
    });

    it("shares expired-delivery cleanup across independently opened factories", async () => {
      const context = {
        name: `t0191_mysql_two_factory_${randomUUID()}`,
        multitenant: false,
      } as const;
      await expect(
        removeExpiredAcrossFactories(factory, secondFactory, context, () =>
          mysqlCount(factory, context),
        ),
      ).resolves.toBeUndefined();
    });

    it.skipIf(mysqlEngine !== "MYISAM" && mysqlEngine !== "ARIA")(
      "deletes Inbox rows and updates shard sessions on physical nontransactional tables",
      async () => {
        if (mysqlUrl === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
        if (mysqlEngine === undefined) throw new Error("Expected a selected MySQL engine.");
        const context = {
          name: `t0191_mysql_physical_${randomUUID()}`,
          multitenant: false,
        } as const;
        const inboxStorage = factory.createRecordStorage(context, inboxRecordSpec);
        const inboxId = InboxRecords.write(createMessage(`${context.name}-init`, "init", 1n)).id;
        if (inboxId === undefined) throw new Error("Expected an Inbox ID.");
        await inboxStorage.read(inboxId);
        const inboxTable = (inboxStorage as unknown as { tableName: string }).tableName;
        inboxStorage.close();
        const sessionStorage = factory.createRecordStorage(context, shardSessionRecordSpec);
        await sessionStorage.read(create(ShardIndexSchema, { index: 0, ofTotal: 1 }));
        const sessionTable = (sessionStorage as unknown as { tableName: string }).tableName;
        sessionStorage.close();
        const connection = await createConnection(mysqlUrl);
        const originals = new Map<string, { engine: string; charset: string; collation: string }>();
        try {
          for (const table of [inboxTable, sessionTable]) {
            const [original] = await connection.query<(RowDataPacket & { engine: string })[]>(
              "SELECT ENGINE AS engine FROM information_schema.tables " +
                "WHERE table_schema = DATABASE() AND table_name = ?",
              [table],
            );
            const prior = original[0]?.engine.toUpperCase();
            if (prior === undefined || !["INNODB", "MYISAM", "ARIA"].includes(prior))
              throw new Error("Expected a supported physical table engine.");
            const [columns] = await connection.query<
              (RowDataPacket & { charset: string; collation: string })[]
            >(
              "SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation " +
                "FROM information_schema.columns WHERE table_schema = DATABASE() " +
                "AND table_name = ? AND column_name = 'ID'",
              [table],
            );
            const charset = columns[0]?.charset;
            const collation = columns[0]?.collation;
            if (
              charset === undefined ||
              collation === undefined ||
              !/^[a-z0-9_]+$/i.test(charset) ||
              !/^[a-z0-9_]+$/i.test(collation)
            )
              throw new Error("Expected a supported ID column collation.");
            originals.set(table, { engine: prior, charset, collation });
            await connection.query(
              `ALTER TABLE \`${table}\` MODIFY \`ID\` VARCHAR(512) ` +
                `CHARACTER SET latin1 COLLATE latin1_bin NOT NULL, ENGINE=${mysqlEngine}`,
            );
            const [rows] = await connection.query<(RowDataPacket & { engine: string })[]>(
              "SELECT ENGINE AS engine FROM information_schema.tables " +
                "WHERE table_schema = DATABASE() AND table_name = ?",
              [table],
            );
            expect(rows[0]?.engine.toUpperCase()).toBe(mysqlEngine);
          }
          await removeExpired(factory, context);
          const registry = new ShardedWorkRegistry({ context, storageFactory: factory });
          const shard = ShardIndex.single();
          const worker = create(WorkerIdSchema, { nodeId: { value: "node-1" }, value: "worker-1" });
          const session = await registry.pickUp(shard, worker);
          expect(session).toBeDefined();
          if (session === undefined) throw new Error("Expected a shard session.");
          await expect(registry.release(session)).resolves.toBe(true);

          let now = new Date("2026-07-01T00:00:00.000Z");
          const inbox = open(factory, context, () => now);
          const expired = createMessage(
            `${context.name}-expired`,
            "expired",
            3n,
            new Date("2026-07-01T00:00:00.000Z"),
          );
          const pending = createMessage(
            `${context.name}-pending`,
            "pending",
            4n,
            new Date("2026-07-01T01:00:00.000Z"),
          );
          await inbox.storage.write(expired);
          await inbox.markDelivered(expired);
          now = new Date(now.getTime() + 5_000);
          await inbox.storage.write(pending);
          const seen: string[] = [];
          const delivery = new Delivery({
            context,
            storageFactory: factory,
            pageSize: 1,
            inbox,
            workRegistry: registry,
          });
          await expect(
            delivery.drain(shard, {
              onMessage: (row) => {
                seen.push(row.id.value);
              },
            }),
          ).resolves.toMatchObject({ status: "DRAINED", delivered: 1 });
          expect(seen).toEqual([pending.id.value]);
          await expect(inbox.readMessage(expired.id)).resolves.toBeUndefined();
        } finally {
          for (const [table, original] of originals)
            await connection.query(
              `ALTER TABLE \`${table}\` MODIFY \`ID\` VARCHAR(512) ` +
                `CHARACTER SET ${original.charset} COLLATE ${original.collation} ` +
                `NOT NULL, ENGINE=${original.engine}`,
            );
          await connection.end();
        }
      },
    );
  },
);

describe.skipIf(!providerEnabled(inboxProvider, "postgresql", postgresqlUrl !== undefined))(
  "PostgreSQL Inbox cleanup",
  () => {
    let factory: PostgresStorageFactory;
    let secondFactory: PostgresStorageFactory;

    beforeAll(async () => {
      if (postgresqlUrl === undefined) throw new Error("SPINE_TS_POSTGRESQL_URL is required.");
      const stringifiers = new StringifierRegistry();
      factory = await PostgresStorageFactory.newBuilder()
        .setOptions({ url: postgresqlUrl })
        .setStringifierRegistry(stringifiers)
        .build();
      secondFactory = await PostgresStorageFactory.newBuilder()
        .setOptions({ url: postgresqlUrl })
        .setStringifierRegistry(stringifiers)
        .build();
    });
    afterAll(async () => {
      await factory.close();
      await secondFactory.close();
    });

    it("orders adjacent nanosecond receipts in one shard", async () => {
      await adjacentReceipts(factory, `postgres_nanos_${randomUUID()}`);
    });

    it("deletes expired delivered messages with one shard predicate", async () => {
      const context = {
        name: `t0230_postgresql_${randomUUID()}`,
        multitenant: false,
      } as const;
      await expect(removeExpired(factory, context)).resolves.toBeUndefined();
    });

    it("shares expired-delivery cleanup across independently opened factories", async () => {
      const context = {
        name: `t0230_postgresql_two_factory_${randomUUID()}`,
        multitenant: false,
      } as const;
      await expect(
        removeExpiredAcrossFactories(factory, secondFactory, context),
      ).resolves.toBeUndefined();
    });
  },
);

describe.skipIf(!providerEnabled(inboxProvider, "datastore", datastoreHost !== undefined))(
  "Datastore Inbox cleanup",
  () => {
    it("reports the unsupported cleanup predicate without deleting messages", async () => {
      const stringifiers = new StringifierRegistry();
      const factory = DatastoreStorageFactory.newBuilder()
        .setClient(new Datastore({ projectId: datastoreProject }))
        .setStringifierRegistry(stringifiers)
        .build();
      const context = {
        name: `t0191_datastore_${randomUUID()}`,
        multitenant: false,
      } as const;
      try {
        await expect(removeExpired(factory, context, false)).resolves.toBeUndefined();
      } finally {
        await factory.close();
      }
    });

    it("reads a whole shard and finds its newest waiting row beyond 1,000 candidates", async () => {
      const client = new Datastore({ projectId: datastoreProject });
      const stringifiers = new StringifierRegistry();
      const kind = `DeliveryInbox${randomUUID().replaceAll("-", "")}`;
      const factory = DatastoreStorageFactory.newBuilder()
        .setClient(client)
        .setStringifierRegistry(stringifiers)
        .organizeRecords(inboxRecordSpec.recordType, {
          kind,
        })
        .build();
      const context = { name: "DeliveryInboxPaging", multitenant: false } as const;
      const rows = Array.from({ length: 1_002 }, (_, i) =>
        createMessage(
          `task-${String(i)}`,
          `signal-${String(i)}`,
          BigInt(i),
          new Date(Date.UTC(2026, 6, 2, 8, 0, 0, i)),
        ),
      );
      const records = factory.createRecordStorage(context, inboxRecordSpec);
      const inbox = open(factory, context);
      try {
        for (let i = 0; i < rows.length; i += 200)
          await records.writeAll(rows.slice(i, i + 200).map((row) => InboxRecords.write(row)));
        const shard = ShardIndex.single();
        expect(
          (await inbox.read(shard, { limit: rows.length })).map((row) => row.id.value),
        ).toEqual(rows.map((row) => row.id.value));
        expect((await inbox.newestPending(shard))?.id.value).toBe(rows.at(-1)?.id.value);
      } finally {
        const [keys] = await client.runQuery(client.createQuery(kind).select("__key__"));
        for (let i = 0; i < keys.length; i += 200)
          await client.delete(
            keys
              .slice(i, i + 200)
              .map(
                (row: { [Datastore.KEY]: import("@google-cloud/datastore").Key }) =>
                  row[Datastore.KEY],
              ),
          );
        await inbox.storage.close();
        records.close();
        await factory.close();
      }
    }, 30_000);

    it("orders adjacent nanosecond inbox receipts before opposing versions and IDs", async () => {
      const stringifiers = new StringifierRegistry();
      const factory = DatastoreStorageFactory.newBuilder()
        .setClient(new Datastore({ projectId: datastoreProject, namespace: randomUUID() }))
        .setStringifierRegistry(stringifiers)
        .build();
      const context = {
        name: `datastore_order_${randomUUID()}`,
        multitenant: false,
      } as const;
      const inbox = open(factory, context);
      const earlier = {
        ...createMessage(`${context.name}-zeta`, "earlier-event", 100n),
        whenReceived: create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 100_000_001 }),
      };
      const later = {
        ...createMessage(`${context.name}-alpha`, "later-event", 1n),
        whenReceived: create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 100_000_002 }),
      };
      const shard = ShardIndex.single();
      try {
        await inbox.storage.write(earlier);
        await inbox.storage.write(later);
        // An unchecked Int32Value would wrap this request to a limit of one.
        expect(
          (await inbox.read(shard, { limit: 0x1_0000_0001 })).map((row) => row.id.value),
        ).toEqual([earlier.id.value, later.id.value]);
        expect((await inbox.read(shard, { limit: 1 })).map((row) => row.id.value)).toEqual([
          earlier.id.value,
        ]);
        expect(
          (
            await inbox.read(shard, {
              limit: 1,
              sinceWhen: earlier.whenReceived,
            })
          ).map((row) => row.id.value),
        ).toEqual([later.id.value]);
        expect((await inbox.newestPending(shard))?.id.value).toBe(later.id.value);
      } finally {
        await inbox.storage.close();
        await factory.close();
      }
    });

    it("counts the new retention deadline against the complete stored Inbox entity", async () => {
      const namespace = randomUUID();
      const client = new Datastore({ projectId: datastoreProject, namespace });
      const kind = "DeliverySize";
      const context = { name: "DeliverySize", multitenant: false } as const;
      const builder = () =>
        DatastoreStorageFactory.newBuilder()
          .setClient(client)
          .organizeRecords(inboxRecordSpec.recordType, { kind });
      const factory = builder().build();
      const inbox = open(factory, context);
      const message = createMessage(randomUUID(), "delivery-size", 1n);
      try {
        await inbox.storage.write(message);
        const [rows] = await client.runQuery(client.createQuery(kind), { wrapNumbers: true });
        const entity = rows[0] as {
          [Datastore.KEY]: import("@google-cloud/datastore").Key;
          bytes: Buffer;
        };
        const key = entity[Datastore.KEY];
        const text = (value: string) => Buffer.byteLength(value, "utf8") + 1;
        const keyBytes = 16 + text(namespace) + text(kind) + text(String(key.name));
        const names = Object.keys(entity).reduce((sum, name) => sum + text(name), 0);
        // Shard index, shard total, status, receive time, version and deadline each take eight bytes.
        const values = entity.bytes.length + text(message.id.value) + 6 * 8;
        const deliveredBytes = keyBytes + names + values + 32;
        for (const maximum of [deliveredBytes - 1, deliveredBytes]) {
          const limited = builder().setWriteLimits({ maxEntitySizeBytes: maximum }).build();
          const reader = open(limited, context);
          try {
            const [pending] = await reader.read(ShardIndex.single(), { limit: 1 });
            if (!pending) throw new Error("Expected the pending message.");
            const result = reader.markDelivered(pending);
            if (maximum < deliveredBytes) await expect(result).rejects.toThrow(/size limit/);
            else await expect(result).resolves.toMatchObject({ status: "DELIVERED" });
          } finally {
            await reader.storage.close();
            await limited.close();
          }
        }
      } finally {
        await inbox.storage.close();
        await factory.close();
      }
    });

    it.each([undefined, 900 * 1024])(
      "acknowledges an overwritten ID and preserves the first deadline with maximum %s",
      async (maximum) => {
        const builder = DatastoreStorageFactory.newBuilder().setClient(
          new Datastore({ projectId: datastoreProject, namespace: randomUUID() }),
        );
        if (maximum !== undefined) builder.setWriteLimits({ maxEntitySizeBytes: maximum });
        const factory = builder.build();
        const context = { name: `datastore_ack_${randomUUID()}`, multitenant: false } as const;
        let now = new Date("2026-07-01T00:00:00.000Z");
        const inbox = open(factory, context, () => now);
        const original = createMessage(`${context.name}-message`, "original", 1n);
        try {
          await inbox.storage.write(original);
          const page = await inbox.read(ShardIndex.single(), { limit: 1 });
          const pending = page[0];
          if (pending === undefined)
            throw new Error("Expected the pending Datastore inbox message.");
          expect(pending.id).toEqual(original.id);
          await inbox.storage.write(createMessage(original.id.value, "replacement", 2n));
          const first = await inbox.markDelivered(pending);
          expect(first?.keepUntil).toEqual(new Date(now.getTime() + 5_000));
          await expect(inbox.readMessage(original.id)).resolves.toMatchObject({
            signalId: "replacement",
            status: "DELIVERED",
          });
          now = new Date(now.getTime() + 1_000);
          const retried = await inbox.markDelivered(pending);
          expect(retried?.keepUntil).toEqual(first?.keepUntil);
          expect((await inbox.readMessage(original.id))?.keepUntil).toEqual(first?.keepUntil);
        } finally {
          await inbox.storage.close();
          await factory.close();
        }
      },
    );

    it("leaves expired messages visible across independently opened factories", async () => {
      const stringifiers = new StringifierRegistry();
      const firstFactory = DatastoreStorageFactory.newBuilder()
        .setClient(new Datastore({ projectId: datastoreProject }))
        .setStringifierRegistry(stringifiers)
        .build();
      const secondFactory = DatastoreStorageFactory.newBuilder()
        .setClient(new Datastore({ projectId: datastoreProject }))
        .setStringifierRegistry(stringifiers)
        .build();
      const context = {
        name: `t0191_datastore_two_factory_${randomUUID()}`,
        multitenant: false,
      } as const;
      try {
        await expect(
          removeExpiredAcrossFactories(
            firstFactory,
            secondFactory,
            context,
            (message) => datastoreCount(firstFactory, context, message),
            false,
          ),
        ).resolves.toBeUndefined();
      } finally {
        await firstFactory.close();
        await secondFactory.close();
      }
    });
  },
);

async function removeExpired(
  factory: Parameters<typeof open>[0],
  context: { readonly name: string; readonly multitenant: false },
  supported = true,
): Promise<void> {
  let now = new Date(Date.now() + 7_200_000);
  const inbox = open(factory, context, () => now);
  const seed = `${context.name}-${randomUUID()}`;
  const message = createMessage(`${seed}-delivered`, "direct", 1n);
  await inbox.storage.write(message);
  const recordStorage = factory.createRecordStorage(context, inboxRecordSpec);
  const id = InboxRecords.write(message).id;
  if (id === undefined) throw new Error("Expected an inbox storage ID.");
  const stalePending = await recordStorage.read(id);
  if (stalePending === undefined) throw new Error("Expected a pending inbox record.");
  const delivered = await inbox.markDelivered(message);
  if (delivered === undefined) throw new Error("Expected delivered provider row.");
  await expect(inbox.removeDuplicate(message)).resolves.toBe(false);
  await expect(inbox.readMessage(message.id)).resolves.toMatchObject({
    status: "DELIVERED",
    keepUntil: delivered.keepUntil,
  });
  await expect(recordStorage.compareAndSet(id, stalePending, undefined)).resolves.toBe(false);
  const current = await recordStorage.read(id);
  if (current === undefined) throw new Error("Expected a delivered inbox record.");
  await expect(recordStorage.compareAndSet(id, current, current)).resolves.toBe(true);
  recordStorage.close();
  now = new Date(now.getTime() + 1);
  const protectedMessage = createMessage(`${seed}-protected`, "protected", 2n);
  await inbox.storage.write(protectedMessage);
  const protectedDelivered = await inbox.markDelivered(protectedMessage);
  if (protectedDelivered === undefined) throw new Error("Expected protected provider row.");
  const pending = createMessage(`${seed}-pending`, "pending", 3n);
  await inbox.storage.write(pending);
  now = new Date(now.getTime() + 4_999);
  await expect(inbox.removeExpiredDelivered(ShardIndex.single())).resolves.toBe(supported);
  await expect(inbox.readMessage(message.id)).resolves.toEqual(supported ? undefined : delivered);
  await expect(inbox.readMessage(protectedMessage.id)).resolves.toMatchObject({
    status: "DELIVERED",
  });
  await expect(inbox.readMessage(pending.id)).resolves.toMatchObject({ status: "TO_DELIVER" });
}

async function removeExpiredAcrossFactories(
  firstFactory: MysqlStorageFactory | PostgresStorageFactory | DatastoreStorageFactory,
  secondFactory: MysqlStorageFactory | PostgresStorageFactory | DatastoreStorageFactory,
  context: { readonly name: string; readonly multitenant: false },
  count?: (message: Parameters<Inbox["markDelivered"]>[0]) => Promise<number>,
  supported = true,
): Promise<void> {
  let now = new Date(Date.now());
  const firstInbox = open(firstFactory, context, () => now);
  const secondInbox = open(secondFactory, context, () => now);
  const message = createMessage(`${context.name}-row`, "shared", 1n);
  await firstInbox.storage.write(message);
  const delivered = await firstInbox.markDelivered(message);
  if (delivered === undefined) throw new Error("Expected delivered provider row.");
  now = new Date(now.getTime() + 5_000);
  if (count !== undefined) await expect(count(delivered)).resolves.toBe(1);
  await expect(secondInbox.removeExpiredDelivered(ShardIndex.single())).resolves.toBe(supported);
  if (count !== undefined) await expect(count(delivered)).resolves.toBe(supported ? 0 : 1);
  await expect(firstInbox.readMessage(message.id)).resolves.toEqual(
    supported ? undefined : delivered,
  );
}

async function mysqlCount(
  factory: MysqlStorageFactory,
  context: { readonly name: string; readonly multitenant: false },
): Promise<number> {
  if (mysqlUrl === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
  const storage = factory.createRecordStorage(context, inboxRecordSpec) as unknown as {
    tableName: string;
    close(): void;
  };
  const table = storage.tableName.replaceAll("`", "``");
  const connection = await createConnection(mysqlUrl);
  try {
    const [rows] = await connection.query<(RowDataPacket & { count: number })[]>(
      `SELECT COUNT(*) AS count FROM \`${table}\` WHERE bytes LIKE ?`,
      [`%${context.name}-row%`],
    );
    return rows[0]?.count ?? 0;
  } finally {
    storage.close();
    await connection.end();
  }
}

async function datastoreCount(
  factory: DatastoreStorageFactory,
  context: { readonly name: string; readonly multitenant: false },
  message: Parameters<Inbox["markDelivered"]>[0],
): Promise<number> {
  const storage = factory.createRecordStorage(context, inboxRecordSpec) as unknown as {
    transactionEntity(value: ReturnType<typeof InboxRecords.write>): { key: unknown };
    close(): void;
  };
  const client = new Datastore({ projectId: datastoreProject });
  try {
    const [entities] = (await client.get(
      storage.transactionEntity(InboxRecords.write(message)).key as never,
      { wrapNumbers: true },
    )) as [unknown];
    return entities === undefined ? 0 : 1;
  } finally {
    storage.close();
  }
}

/**
 * Checks precise receive ordering and exclusive continuation on a live SQL provider.
 * @param factory Opens the provider storage.
 * @param name Isolates the test records.
 */
async function adjacentReceipts(
  factory: MysqlStorageFactory | PostgresStorageFactory,
  name: string,
): Promise<void> {
  const inbox = open(factory, { name, multitenant: false });
  const earlier = {
    ...createMessage(`${name}-zeta`, "earlier-event", 100n),
    whenReceived: create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 100_000_001 }),
  };
  const later = {
    ...createMessage(`${name}-alpha`, "later-event", 1n),
    whenReceived: create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 100_000_002 }),
  };
  try {
    await inbox.storage.write(earlier);
    await inbox.storage.write(later);
    const shard = ShardIndex.single();
    expect((await inbox.read(shard, { limit: 2 })).map((row) => row.id.value)).toEqual([
      earlier.id.value,
      later.id.value,
    ]);
    expect(
      (await inbox.read(shard, { sinceWhen: earlier.whenReceived })).map((row) => row.id.value),
    ).toEqual([later.id.value]);
    expect((await inbox.newestPending(shard))?.id.value).toBe(later.id.value);
  } finally {
    await inbox.storage.close();
  }
}

function open(
  factory: MysqlStorageFactory | PostgresStorageFactory | DatastoreStorageFactory,
  context: { readonly name: string; readonly multitenant: false },
  now?: () => Date,
): Inbox {
  return new Inbox(
    new InboxStorage({ context, storageFactory: factory, ...(now === undefined ? {} : { now }) }),
  );
}
