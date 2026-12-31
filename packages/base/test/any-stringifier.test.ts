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

import { create, fromJson, toBinary } from "@bufbuild/protobuf";
import { AnySchema, OptionSchema, StructSchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import {
  EnrichmentSchema,
  Enrichment_ContainerSchema,
  EventContextSchema,
  UserIdSchema,
} from "@spine-event-engine/proto";
import { IdFilterSchema } from "@spine-event-engine/proto/client";
import {
  AnyPacker,
  defaultStringifierRegistry,
  StringifierRegistry,
  Stringifiers,
} from "../src/index.js";

const userId = create(UserIdSchema, { value: "user-42" });
const typed = (prefix: string) =>
  create(AnySchema, {
    typeUrl: `${prefix}/${UserIdSchema.typeName}`,
    value: toBinary(UserIdSchema, userId),
  });

describe("Any JSON URL preservation", () => {
  it("uses known descriptors on the first conversion", () => {
    const converter = defaultStringifierRegistry.forMessage(AnySchema);
    const packed = typed("custom");
    expect(converter.fromString(converter.toString(packed))).toEqual(packed);
  });

  it("pins a shared converter choice once a message mapping is requested", () => {
    defaultStringifierRegistry.forMessage(UserIdSchema);
    expect(() => {
      defaultStringifierRegistry.register(UserIdSchema, {
        toString: (value) => value.value,
        fromString: (value) => create(UserIdSchema, { value }),
      });
    }).toThrow(/already in use/u);
  });

  it("keeps copied custom converters isolated", () => {
    const custom = new StringifierRegistry();
    const copied = new StringifierRegistry(custom);
    custom.register(UserIdSchema, {
      toString: (value) => `changed:${value.value}`,
      fromString: (value) => create(UserIdSchema, { value: value.slice(8) }),
    });
    expect(copied.forMessage(UserIdSchema).toString(userId)).toBe('{"value":"user-42"}');
  });

  it("restores different prefixes for repeated identifiers with a native registry", () => {
    const value = create(IdFilterSchema, { id: [typed("first"), typed("second")] });
    const stringifier = Stringifiers.forMessage(IdFilterSchema);
    expect(stringifier.fromString(stringifier.toString(value))).toEqual(value);
  });

  it("restores nested packed map and oneof Any values with a Spine registry", () => {
    const stringifiers = new StringifierRegistry();
    const container = create(Enrichment_ContainerSchema, {
      items: { first: typed("first"), second: typed("second") },
    });
    const enrichment = create(EnrichmentSchema, { mode: { case: "container", value: container } });
    const packed = AnyPacker.pack(EnrichmentSchema, enrichment);
    const stringifier = stringifiers.forMessage(AnySchema);
    expect(stringifier.fromString(stringifier.toString(packed))).toEqual(packed);
  });

  it("accepts a proto field name while preserving the original Any URL", () => {
    const stringifier = Stringifiers.forMessage(EventContextSchema);
    const json = JSON.stringify({
      producer_id: { "@type": `first/${UserIdSchema.typeName}`, value: "user-42" },
    });
    expect(stringifier.fromString(json).producerId?.typeUrl).toBe(`first/${UserIdSchema.typeName}`);
  });

  it("ignores a null optional packed field in Proto JSON", () => {
    const stringifier = Stringifiers.forMessage(EventContextSchema);
    const restored = stringifier.fromString('{"producer_id":null}');
    expect(restored.producerId).toBeUndefined();
    expect(stringifier.fromString(stringifier.toString(restored))).toEqual(restored);
  });

  it("leaves arbitrary Struct @type data untouched", () => {
    const struct = fromJson(StructSchema, {
      "@type": "ordinary-data",
      nested: { "@type": "also-data" },
    });
    const packed = AnyPacker.pack(StructSchema, struct);
    const stringifier = Stringifiers.forMessage(AnySchema);
    expect(stringifier.fromString(stringifier.toString(packed))).toEqual(packed);
  });

  it("restores an ordinary google.protobuf.Option value field", () => {
    const option = create(OptionSchema, { name: "example.option", value: typed("custom") });
    const packed = AnyPacker.pack(OptionSchema, option);
    const stringifier = Stringifiers.forMessage(AnySchema);
    expect(stringifier.fromString(stringifier.toString(packed))).toEqual(packed);
  });

  it("restores an Any wrapped inside a raw binary Any fixture", () => {
    const inner = typed("inner");
    const outer = create(AnySchema, {
      typeUrl: "outer/google.protobuf.Any",
      value: toBinary(AnySchema, inner),
    });
    const stringifier = Stringifiers.forMessage(AnySchema);
    expect(stringifier.fromString(stringifier.toString(outer))).toEqual(outer);
  });

  it("round-trips byte fields using canonical standard base64", () => {
    const bytesField = AnySchema.fields.find((field) => field.name === "value");
    if (bytesField === undefined) throw new Error("Any.value descriptor is missing.");
    const stringifier = Stringifiers.forField(bytesField);
    const bytes = new Uint8Array([0, 255, 128]);
    expect(stringifier.toString(bytes)).toBe("AP+A");
    expect(stringifier.fromString("AP+A")).toEqual(bytes);
    expect(() => stringifier.fromString("AP-A")).toThrow(/canonical base64/);
    expect(() => stringifier.fromString("AP+A=")).toThrow(/canonical base64/);
  });
});
