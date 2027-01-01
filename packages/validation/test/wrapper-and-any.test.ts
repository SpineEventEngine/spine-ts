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

import { create, fromBinary, setExtension, toBinary, type Message } from "@bufbuild/protobuf";
import { fileDesc, messageDesc, type GenMessage } from "@bufbuild/protobuf/codegenv2";
import { base64Encode } from "@bufbuild/protobuf/wire";
import {
  AnySchema,
  Int32ValueSchema,
  type Int32Value,
  type StringValue,
  StringValueSchema,
  anyPack,
  anyUnpack,
  type Any,
  FieldDescriptorProto_Label,
  FieldDescriptorProto_Type,
  FileDescriptorProtoSchema,
  file_google_protobuf_any,
  file_google_protobuf_wrappers,
} from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import { FieldPathSchema, TemplateStringSchema } from "@spine-event-engine/proto";
import {
  file_spine_options,
  required,
  validate as validateOption,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { FieldViolation, Validate, ValidatorRegistry, validate } from "../src/index.js";
import { SchemaRules } from "../src/spi/schema-rules.js";
import { ViolationFactory } from "../src/violation/contract.js";
import {
  LeafSchema,
  file_test_validate_types,
} from "../test-fixtures/generated/test_validate_types_pb.js";

type WrapperCarrier = Message<"validation.review.WrapperCarrier"> & {
  text?: string;
  count?: number;
  texts: StringValue[];
  selection: { case: "selectedText"; value: StringValue } | { case: undefined; value?: never };
  mappedCounts: Record<string, Int32Value>;
};

type PackedChild = Message<"validation.review.PackedChild"> & {
  selection: { case: "packed"; value: Any } | { case: undefined; value?: never };
  plain?: Any;
};

type PackedParent = Message<"validation.review.PackedParent"> & {
  children: PackedChild[];
  mapped: Record<string, PackedChild>;
};

const wrapperRequired = create(FileDescriptorProtoSchema, {
  name: "validation/review_wrappers.proto",
  package: "validation.review",
  syntax: "proto3",
  dependency: ["google/protobuf/wrappers.proto", "spine/options.proto"],
  messageType: [
    {
      name: "WrapperCarrier",
      oneofDecl: [{ name: "selection" }],
      nestedType: [
        {
          name: "MappedCountsEntry",
          options: { mapEntry: true },
          field: [
            { name: "key", number: 1, type: FieldDescriptorProto_Type.STRING },
            {
              name: "value",
              number: 2,
              type: FieldDescriptorProto_Type.MESSAGE,
              typeName: ".google.protobuf.Int32Value",
            },
          ],
        },
      ],
      field: [
        {
          name: "text",
          number: 1,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.StringValue",
          options: {},
        },
        {
          name: "count",
          number: 2,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.Int32Value",
          options: {},
        },
        {
          name: "texts",
          number: 3,
          label: FieldDescriptorProto_Label.REPEATED,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.StringValue",
          options: {},
        },
        {
          name: "selected_text",
          number: 4,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.StringValue",
          oneofIndex: 0,
          options: {},
        },
        {
          name: "mapped_counts",
          number: 5,
          label: FieldDescriptorProto_Label.REPEATED,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".validation.review.WrapperCarrier.MappedCountsEntry",
          options: {},
        },
      ],
    },
  ],
});
for (const field of wrapperRequired.messageType[0]?.field ?? []) {
  if (field.options === undefined) throw new Error("Missing wrapper field options.");
  if (["text", "count", "texts"].includes(field.name)) setExtension(field.options, required, true);
  if (field.name === "text") setExtension(field.options, validateOption, true);
}
const wrapperFile = fileDesc(base64Encode(toBinary(FileDescriptorProtoSchema, wrapperRequired)), [
  file_google_protobuf_wrappers,
  file_spine_options,
]);
const WrapperCarrierSchema = messageDesc(wrapperFile, 0) as GenMessage<WrapperCarrier>;

const nested = create(FileDescriptorProtoSchema, {
  name: "validation/review_any.proto",
  package: "validation.review",
  syntax: "proto3",
  dependency: ["google/protobuf/any.proto", "test_validate_types.proto", "spine/options.proto"],
  messageType: [
    {
      name: "PackedChild",
      oneofDecl: [{ name: "selection" }],
      field: [
        {
          name: "packed",
          number: 1,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.Any",
          oneofIndex: 0,
          options: {},
        },
        {
          name: "plain",
          number: 2,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".google.protobuf.Any",
          options: {},
        },
      ],
    },
    {
      name: "PackedParent",
      nestedType: [
        {
          name: "MappedEntry",
          options: { mapEntry: true },
          field: [
            { name: "key", number: 1, type: FieldDescriptorProto_Type.STRING },
            {
              name: "value",
              number: 2,
              type: FieldDescriptorProto_Type.MESSAGE,
              typeName: ".validation.review.PackedChild",
            },
          ],
        },
      ],
      field: [
        {
          name: "children",
          number: 1,
          label: FieldDescriptorProto_Label.REPEATED,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".validation.review.PackedChild",
          options: {},
        },
        {
          name: "mapped",
          number: 2,
          label: FieldDescriptorProto_Label.REPEATED,
          type: FieldDescriptorProto_Type.MESSAGE,
          typeName: ".validation.review.PackedParent.MappedEntry",
          options: {},
        },
      ],
    },
  ],
});
for (const field of [
  ...(nested.messageType[0]?.field ?? []),
  ...(nested.messageType[1]?.field ?? []),
]) {
  if (field.options === undefined) throw new Error("Missing nested field options.");
  setExtension(field.options, validateOption, true);
}
const nestedFile = fileDesc(base64Encode(toBinary(FileDescriptorProtoSchema, nested)), [
  file_google_protobuf_any,
  file_test_validate_types,
  file_spine_options,
]);
const PackedChildSchema = messageDesc(nestedFile, 0) as GenMessage<PackedChild>;
const PackedParentSchema = messageDesc(nestedFile, 1) as GenMessage<PackedParent>;

describe("wrapper presence", () => {
  it("packs original wrapper messages from a oneof, list, and map", () => {
    const text = create(StringValueSchema, { value: "selected" });
    const count = create(Int32ValueSchema, { value: 9 });
    const oneof = ViolationFactory.packFieldValue(WrapperCarrierSchema.field.selectedText, text);
    const list = ViolationFactory.packFieldValue(WrapperCarrierSchema.field.texts, text);
    const map = ViolationFactory.packFieldValue(WrapperCarrierSchema.field.mappedCounts, count);
    expect(oneof && anyUnpack(oneof, StringValueSchema)).toEqual(text);
    expect(list && anyUnpack(list, StringValueSchema)).toEqual(text);
    expect(map && anyUnpack(map, Int32ValueSchema)).toEqual(count);
  });

  it("packs a custom violation for an unwrapped singular integer and sanitizes it", () => {
    ValidatorRegistry.add(WrapperCarrierSchema, {
      validate(message) {
        return message.count === 7
          ? [
              new FieldViolation(
                create(TemplateStringSchema, {
                  withPlaceholders: "Count ${raw} rejected.",
                  placeholderValue: { raw: "private" },
                }),
                create(FieldPathSchema, { fieldName: ["count"] }),
                message.count,
              ),
            ]
          : [];
      },
    });
    const candidate = create(WrapperCarrierSchema, {
      text: "ready",
      count: 7,
      texts: [{ value: "ready" }],
    });
    const raw = validate(WrapperCarrierSchema, candidate).find(
      (violation) => violation.message?.withPlaceholders === "Count ${raw} rejected.",
    );
    expect(raw?.fieldPath?.fieldName).toEqual(["count"]);
    expect(raw?.fieldValue?.typeUrl).toContain("google.protobuf.Int32Value");
    expect(raw?.fieldValue && anyUnpack(raw.fieldValue, Int32ValueSchema)?.value).toBe(7);

    const sanitized = Validate.message(WrapperCarrierSchema, candidate).violations.find(
      (violation) => violation.message?.withPlaceholders === "Count ${raw} rejected.",
    );
    expect(sanitized?.fieldValue).toBeUndefined();
    expect(sanitized?.message?.placeholderValue).toEqual({ raw: "[redacted]" });
  });

  it("passes the message to a registered validator of a singular wrapper", () => {
    const checked: string[] = [];
    ValidatorRegistry.add(StringValueSchema, {
      validate(wrapper) {
        checked.push(wrapper.value);
        return [];
      },
    });
    validate(WrapperCarrierSchema, create(WrapperCarrierSchema, { text: "ready" }));
    validate(WrapperCarrierSchema, create(WrapperCarrierSchema, { text: "" }));
    validate(WrapperCarrierSchema, create(WrapperCarrierSchema));
    expect(checked).toEqual(["ready", ""]);
  });

  it("checks unwrapped string and integer values in explicit and implicit required paths", () => {
    const text = WrapperCarrierSchema.field.text;
    const count = WrapperCarrierSchema.field.count;
    for (const [value, expected] of [
      [create(WrapperCarrierSchema), ["text", "count", "texts"]],
      [
        create(WrapperCarrierSchema, { text: "", count: 0, texts: [{ value: "" }] }),
        ["text", "count", "texts"],
      ],
      [create(WrapperCarrierSchema, { text: "ready", count: 4, texts: [{ value: "ready" }] }), []],
    ] satisfies [WrapperCarrier, string[]][]) {
      const decoded = fromBinary(WrapperCarrierSchema, toBinary(WrapperCarrierSchema, value));
      expect(validate(WrapperCarrierSchema, decoded).map((v) => v.fieldPath?.fieldName[0])).toEqual(
        expected,
      );
      expect(SchemaRules.checkRequiredValue(decoded, text).length).toBe(
        expected.includes("text") ? 1 : 0,
      );
      expect(SchemaRules.checkRequiredValue(decoded, count).length).toBe(
        expected.includes("count") ? 1 : 0,
      );
    }
  });
});

describe("unresolved Any traversal", () => {
  ValidatorRegistry.add(PackedChildSchema, {
    validate(_message, context) {
      const violations: FieldViolation[] = [];
      for (const field of [PackedChildSchema.field.packed, PackedChildSchema.field.plain]) {
        const name = context.unresolvedTypeName(field);
        if (name !== undefined)
          violations.push(
            new FieldViolation(
              create(TemplateStringSchema, { withPlaceholders: `Unresolved ${name}.` }),
              create(FieldPathSchema, { fieldName: [field.name] }),
            ),
          );
      }
      return violations;
    },
  });

  it("isolates plain Any names across list and map children", () => {
    const unknown = create(PackedChildSchema, {
      plain: create(AnySchema, { typeUrl: "type.googleapis.com/validation.review.Unknown" }),
    });
    const known = create(PackedChildSchema, {
      plain: anyPack(LeafSchema, create(LeafSchema, { value: "valid", quantity: 1 })),
    });
    for (const next of [known, create(PackedChildSchema)]) {
      const candidate = create(PackedParentSchema, {
        children: [unknown, next],
        mapped: { first: unknown, second: next },
      });
      expect(validate(PackedParentSchema, candidate).map((v) => v.fieldPath?.fieldName)).toEqual([
        ["children", "plain"],
        ["mapped", "plain"],
      ]);
    }
  });

  it("reads a selected oneof Any for nested object validators", () => {
    const unknown = create(PackedChildSchema, {
      selection: {
        case: "packed",
        value: create(AnySchema, { typeUrl: "type.googleapis.com/validation.review.Unknown" }),
      },
    });
    const known = create(PackedChildSchema, {
      selection: {
        case: "packed",
        value: anyPack(LeafSchema, create(LeafSchema, { value: "valid", quantity: 1 })),
      },
    });
    const absent = create(PackedChildSchema);
    for (const next of [known, absent]) {
      const candidate = create(PackedParentSchema, {
        children: [unknown, next],
        mapped: { first: unknown, second: next },
      });
      expect(
        validate(PackedParentSchema, candidate).map((v) => [
          v.fieldPath?.fieldName,
          v.message?.withPlaceholders,
        ]),
      ).toEqual([
        [["children", "packed"], "Unresolved validation.review.Unknown."],
        [["mapped", "packed"], "Unresolved validation.review.Unknown."],
      ]);
    }
  });
});
