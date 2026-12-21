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

import { create, toBinary } from "@bufbuild/protobuf";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import { FieldDescriptorProto_Type, FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it } from "vitest";

import { CommandDispatcherRegistry } from "../../src/bus/command-dispatcher-registry.js";
import { EventDispatcherRegistry } from "../../src/bus/event-dispatcher-registry.js";
import type { CommandDispatcher } from "../../src/bus/command-dispatcher.js";
import type { EventDispatcher } from "../../src/bus/event-dispatcher.js";
import { Stand } from "../../src/stand/stand.js";

function schema(messageName: string, fieldType: FieldDescriptorProto_Type) {
  const proto = create(FileDescriptorProtoSchema, {
    name: "orders.proto",
    package: "orders",
    syntax: "proto3",
    messageType: [
      {
        name: messageName,
        field: [{ name: "id", number: 1, type: fieldType }],
      },
    ],
  });
  return messageDesc(
    fileDesc(Buffer.from(toBinary(FileDescriptorProtoSchema, proto)).toString("base64")),
    0,
  );
}

const stringSchema = schema("OrderPlaced", FieldDescriptorProto_Type.STRING);
const equivalentSchema = schema("OrderPlaced", FieldDescriptorProto_Type.STRING);
const intSchema = schema("OrderPlaced", FieldDescriptorProto_Type.INT32);
const stringCommand = schema("PlaceOrder", FieldDescriptorProto_Type.STRING);
const equivalentCommand = schema("PlaceOrder", FieldDescriptorProto_Type.STRING);
const intCommand = schema("PlaceOrder", FieldDescriptorProto_Type.INT32);
const stringState = schema("Order", FieldDescriptorProto_Type.STRING);
const equivalentState = schema("Order", FieldDescriptorProto_Type.STRING);
const intState = schema("Order", FieldDescriptorProto_Type.INT32);

function eventDispatcher(...schemas: (typeof stringSchema)[]): EventDispatcher {
  return { messageSchemas: () => schemas, dispatch: () => Promise.resolve() };
}

function commandDispatcher(...schemas: (typeof stringSchema)[]): CommandDispatcher {
  return { messageSchemas: () => schemas, dispatch: () => Promise.resolve() };
}

describe("schema registration", () => {
  it("rejects incompatible event declarations without changing multicast routes", () => {
    const registry = new EventDispatcherRegistry();
    const first = eventDispatcher(stringSchema);
    registry.register(first);
    expect(() => {
      registry.register(eventDispatcher(intSchema));
    }).toThrow(/incompatible/i);
    expect(registry.find(stringSchema.typeName)).toEqual([first]);
    expect(registry.schema(stringSchema.typeName)).toBe(stringSchema);
    registry.register(eventDispatcher(equivalentSchema));
    expect(registry.find(stringSchema.typeName)).toHaveLength(2);
  });

  it("rejects conflicts within one event schema list and schema-only registration", () => {
    const registry = new EventDispatcherRegistry();
    expect(() => {
      registry.register(eventDispatcher(stringSchema, intSchema));
    }).toThrow(/incompatible/i);
    expect(registry.find(stringSchema.typeName)).toEqual([]);
    expect(() => {
      registry.registerSchemas([stringSchema, intSchema]);
    }).toThrow(/incompatible/i);
    expect(registry.schema(stringSchema.typeName)).toBeUndefined();
    registry.registerSchemas([stringSchema]);
    expect(() => {
      registry.register(eventDispatcher(intSchema));
    }).toThrow(/incompatible/i);
    expect(registry.find(stringSchema.typeName)).toEqual([]);
  });

  it("rejects an external Event declaration that differs from its dispatcher declaration", () => {
    const registry = new EventDispatcherRegistry();
    const dispatcher: EventDispatcher = {
      messageSchemas: () => [stringSchema],
      externalEventSchemas: () => [intSchema],
      dispatch: () => Promise.resolve(),
    };
    expect(() => {
      registry.register(dispatcher);
    }).toThrow(/incompatible/i);
    expect(registry.schema(stringSchema.typeName)).toBeUndefined();
  });

  it("rejects conflicting commands within one list while retaining duplicate dispatcher errors", () => {
    const registry = new CommandDispatcherRegistry();
    expect(() => {
      registry.register(commandDispatcher(stringCommand, intCommand));
    }).toThrow(/incompatible/i);
    expect(registry.find(stringCommand.typeName)).toBeUndefined();
    registry.register(commandDispatcher(stringCommand));
    expect(() => {
      registry.register(commandDispatcher(equivalentCommand));
    }).toThrow(/Duplicate command dispatcher/);
  });

  it("rejects a conflicting Stand state and accepts equivalent registration", () => {
    const stand = new Stand({
      context: { name: "Orders", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(stringState);
    expect(() => {
      stand.register(intState);
    }).toThrow(/incompatible/i);
    expect(() => {
      stand.register(equivalentState);
    }).not.toThrow();
    expect(stand.stateTypes()).toEqual([stringState.typeName]);
  });
});
