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

import { type Message } from "@bufbuild/protobuf";
import { ColumnTypes, RecordColumn, type StorageFactory } from "@spine-event-engine/storage";
import { type TenantId, type Version } from "@spine-event-engine/proto";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";

import { EntityRecords, entityStorageDescriptor } from "../src/entity/entity-storage-descriptor.js";
import { entityRecordSpec } from "../src/entity/entity-storage-descriptor.js";
import {
  describeEntityMetadata,
  type DescriptorMessageSchema,
} from "../src/entity/entity-metadata.js";

/**
 * Seeds current Entity storage for a registered repository without emitting an Event.
 *
 * @param factory The same storage factory configured for the Bounded Context.
 * @param schema State schema registered by the repository.
 * @param contextName Name of the repository's Bounded Context.
 * @param state State to store.
 * @param version Durable state version.
 * @param options Tenant and lifecycle metadata for the stored record.
 */
export async function seedRepositoryCurrent(
  factory: StorageFactory,
  schema: DescriptorMessageSchema,
  contextName: string,
  state: Message,
  version: bigint | Version = 1n,
  options: {
    readonly tenantId?: TenantId;
    readonly archived?: boolean;
    readonly deleted?: boolean;
  } = {},
): Promise<void> {
  const context =
    options.tenantId === undefined
      ? { name: contextName, multitenant: false as const }
      : { name: contextName, multitenant: true as const, tenantId: options.tenantId };
  const metadata = describeEntityMetadata(schema);
  const columns = metadata.columns.map(
    (field) =>
      new RecordColumn<Message>(
        field.name,
        ColumnTypes.fromField(field.descriptor),
        (value) => (value as Record<string, unknown>)[field.localName],
      ),
  );
  const descriptor = entityStorageDescriptor(
    context,
    entityRecordSpec(schema, columns, metadata),
    metadata,
  );
  const internalFactory = factory as StorageFactory & {
    createEntityStorage(input: unknown): unknown;
  };
  const storage = internalFactory.createEntityStorage(descriptor) as {
    readonly current: { write(record: EntityRecord): Promise<void> };
    close(): void | Promise<void>;
  };
  const id = (state as unknown as Record<string, unknown>)[metadata.idField.localName];
  try {
    await storage.current.write(
      EntityRecords.pack(schema, id, state, version, {
        archived: options.archived ?? false,
        deleted: options.deleted ?? false,
      }),
    );
  } finally {
    await storage.close();
  }
}
