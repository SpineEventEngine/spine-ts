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

import type { Message, MessageShape } from "@bufbuild/protobuf";
import { describe, expect, expectTypeOf, it } from "vitest";
import { CommandSchema, EventSchema, UserIdSchema } from "@spine-event-engine/proto";
import { MessageInterfaces } from "../src/index.js";

type SignalMessage = Message & { readonly $typeName: string };

describe("MessageInterfaces", () => {
  it("creates immutable nominal tokens with copied, deduplicated membership", () => {
    const schemas = [CommandSchema, EventSchema, CommandSchema] as const;
    const token = MessageInterfaces.define<SignalMessage, typeof schemas>(schemas);

    expect(token.schemas).toEqual([CommandSchema, EventSchema]);
    expect(token.schemas).not.toBe(schemas);
    expect(Object.isFrozen(token)).toBe(true);
    expect(Object.isFrozen(token.schemas)).toBe(true);
    expect(MessageInterfaces.is(token)).toBe(true);

    const copies = [
      { ...token },
      Object.assign({}, token),
      Object.create(token),
      JSON.parse(
        JSON.stringify({ schemas: token.schemas.map((schema) => ({ typeName: schema.typeName })) }),
      ),
      { schemas: token.schemas },
    ];
    for (const copy of copies) expect(MessageInterfaces.is(copy)).toBe(false);
  });

  it("rejects empty and malformed runtime membership", () => {
    expect(() => MessageInterfaces.define([] as never)).toThrow("at least one schema");
    expect(() => MessageInterfaces.define([{}] as never)).toThrow("generated message schema");
    const dynamic: unknown[] = [CommandSchema, CommandSchema, EventSchema];
    const token = MessageInterfaces.define(dynamic as never);
    expect(token.schemas).toEqual([CommandSchema, EventSchema]);
  });

  it("rejects forged descriptor-shaped runtime membership before token registration", () => {
    const excessiveDescriptorRoots = Array.from({ length: 1_001 }, () => ({}));
    const deeplyNestedDescriptor = (() => {
      const descriptor = {
        kind: "message",
        typeName: "example.Deep",
        file: {
          kind: "file",
          messages: [] as unknown[],
          proto: { $typeName: "google.protobuf.FileDescriptorProto" },
        },
        proto: { $typeName: "google.protobuf.DescriptorProto" },
      };
      let root: object = descriptor;
      for (let depth = 0; depth <= 10_000; depth += 1) root = { nestedMessages: [root] };
      descriptor.file.messages.push(root);
      return descriptor;
    })();
    const descriptorWithMessages = (messages: unknown[]) => ({
      kind: "message",
      typeName: "example.Malicious",
      file: {
        kind: "file",
        messages,
        proto: { $typeName: "google.protobuf.FileDescriptorProto" },
      },
      proto: { $typeName: "google.protobuf.DescriptorProto" },
    });
    const cyclicDescriptorNode: { nestedMessages?: unknown[] } = {};
    cyclicDescriptorNode.nestedMessages = [cyclicDescriptorNode];
    const forged = [
      42,
      { kind: "message" },
      {
        kind: "message",
        typeName: "example.Forged",
        file: { kind: "file", messages: [] },
      },
      (() => {
        const descriptor = {
          kind: "message",
          typeName: "example.Forged",
          file: { kind: "file", messages: [] as unknown[] },
          proto: { $typeName: "google.protobuf.DescriptorProto" },
        };
        descriptor.file.messages.push(descriptor);
        return descriptor;
      })(),
      new Proxy(
        {
          kind: "message",
          typeName: "example.Proxy",
          file: { kind: "file", messages: [] },
        },
        {
          get() {
            throw new Error("forged getter");
          },
        },
      ),
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error("forged reflection trap");
          },
        },
      ),
      Object.create(null, {
        kind: { value: "message" },
        typeName: { get: () => "example.Accessor" },
        file: { value: { kind: "file", messages: [] } },
      }),
      {
        kind: "message",
        typeName: "example.Excessive",
        file: {
          kind: "file",
          messages: excessiveDescriptorRoots,
          proto: { $typeName: "google.protobuf.FileDescriptorProto" },
        },
        proto: { $typeName: "google.protobuf.DescriptorProto" },
      },
      deeplyNestedDescriptor,
      descriptorWithMessages([{}]),
      descriptorWithMessages([cyclicDescriptorNode]),
      descriptorWithMessages([{ nestedMessages: {} }]),
    ];

    for (const schema of forged) {
      expect(() => MessageInterfaces.define([schema] as never)).toThrow(TypeError);
      expect(() => MessageInterfaces.define([schema] as never)).toThrow(
        "A message interface requires generated message schemas.",
      );
    }
  });

  it("accepts genuine descriptor membership without invoking an array iterator", () => {
    const schema = {
      kind: "message",
      typeName: "example.IteratorSafe",
      file: {
        kind: "file",
        messages: [] as unknown[],
        proto: { $typeName: "google.protobuf.FileDescriptorProto" },
      },
      proto: { $typeName: "google.protobuf.DescriptorProto" },
    };
    schema.file.messages.push(schema);
    Object.defineProperty(schema.file.messages, Symbol.iterator, {
      value() {
        throw new Error("must not invoke descriptor iterator");
      },
    });

    expect(MessageInterfaces.define([schema] as never).schemas).toEqual([schema]);
  });

  it("accepts a genuine generated schema even when its message requires populated fields", () => {
    const token = MessageInterfaces.define<
      MessageShape<typeof UserIdSchema>,
      readonly [typeof UserIdSchema]
    >([UserIdSchema]);

    expect(token.schemas).toEqual([UserIdSchema]);
  });

  it("enforces non-empty compatible schema tuples at compile time", () => {
    const compatible = MessageInterfaces.define<SignalMessage, readonly [typeof CommandSchema]>([
      CommandSchema,
    ]);
    expectTypeOf(compatible.schemas).toEqualTypeOf<
      readonly [typeof CommandSchema, ...(typeof CommandSchema)[]]
    >();

    const duplicate = MessageInterfaces.define<
      SignalMessage,
      readonly [typeof CommandSchema, typeof CommandSchema]
    >([CommandSchema, CommandSchema]);
    expectTypeOf(duplicate.schemas).toEqualTypeOf<
      readonly [typeof CommandSchema, ...(typeof CommandSchema)[]]
    >();

    const compileFailures = () => {
      // @ts-expect-error Public factory members are immutable.
      MessageInterfaces.define = () => compatible;
      // @ts-expect-error Public guard members are immutable.
      MessageInterfaces.is = () => true;
      // @ts-expect-error Interface membership cannot be empty.
      MessageInterfaces.define<SignalMessage, readonly []>([]);
      // @ts-expect-error Interface membership contains generated message schemas only.
      MessageInterfaces.define<SignalMessage, readonly [object]>([{}]);
      // @ts-expect-error Every member shape must implement the declared interface.
      MessageInterfaces.define<{ readonly absent: string }, readonly [typeof CommandSchema]>([
        CommandSchema,
      ]);

      type MixedSchemas = readonly [typeof UserIdSchema, typeof CommandSchema];
      MessageInterfaces.define<Message, MixedSchemas>([UserIdSchema, CommandSchema]);
      type MixedMember = MessageShape<MixedSchemas[number]>;
      const mixedMember = undefined as unknown as MixedMember;
      // @ts-expect-error `value` is absent from one concrete member of the interface tuple.
      void mixedMember.value;
    };
    void compileFailures;
  });
});
