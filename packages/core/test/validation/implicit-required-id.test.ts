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

import { create, toBinary, type Message } from "@bufbuild/protobuf";
import { fileDesc, messageDesc, type GenMessage } from "@bufbuild/protobuf/codegenv2";
import { FieldDescriptorProto_Type, FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { expect, it } from "vitest";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { validate } from "@spine-event-engine/validation";
import { ProjectSchema } from "../../test-fixtures/generated/project_states_pb.js";
import {
  Int32WrappedProjectSchema,
  UInt32WrappedProjectSchema,
  Int64WrappedProjectSchema,
  UInt64WrappedProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
} from "../../test-fixtures/generated/identity_states_pb.js";
import "../../src/index.js";

type CreateReviewProject = Message<"example.review.CreateReviewProject"> & {
  id: string;
  name: string;
};

const commandFile = fileDesc(
  base64Encode(
    toBinary(
      FileDescriptorProtoSchema,
      create(FileDescriptorProtoSchema, {
        name: "example/review_commands.proto",
        package: "example.review",
        syntax: "proto3",
        messageType: [
          {
            name: "CreateReviewProject",
            field: [
              { name: "id", number: 5, type: FieldDescriptorProto_Type.STRING },
              { name: "name", number: 1, type: FieldDescriptorProto_Type.STRING },
            ],
          },
        ],
      }),
    ),
    "std",
  ),
);
const CreateReviewProjectSchema = messageDesc(commandFile, 0) as GenMessage<CreateReviewProject>;

it("applies the core Command ID rule to a schema absent from the application catalog", () => {
  const invalid = create(CreateReviewProjectSchema, { name: "Catalog" });
  const valid = create(CreateReviewProjectSchema, { id: "P", name: "Catalog" });

  expect(
    validate(CreateReviewProjectSchema, invalid).map((item) => item.fieldPath?.fieldName),
  ).toEqual([["id"]]);
  expect(validate(CreateReviewProjectSchema, valid)).toEqual([]);
  const equivalent = { ...CreateReviewProjectSchema };
  expect(validate(equivalent, invalid)).toHaveLength(1);
  expect(validate(CreateReviewProjectSchema, invalid)).toHaveLength(1);
});

it("applies the same inferred ID rule to Entity states", () => {
  const invalid = create(ProjectSchema, { title: "Catalog" });
  const valid = create(ProjectSchema, { id: "P", title: "Catalog" });

  expect(validate(ProjectSchema, invalid).map((item) => item.fieldPath?.fieldName)).toEqual([
    ["id"],
  ]);
  expect(validate(ProjectSchema, valid)).toEqual([]);
});

it("accepts zero integer wrapper Entity IDs but still rejects missing wrappers", () => {
  const cases = [
    [Int32WrappedProjectSchema, { id: 0 }],
    [UInt32WrappedProjectSchema, { id: 0 }],
    [Int64WrappedProjectSchema, { id: 0n }],
    [UInt64WrappedProjectSchema, { projectKey: 0n }],
  ] as const;
  for (const [schema, fields] of cases) {
    expect(validate(schema, create(schema, fields as never))).toEqual([]);
    expect(validate(schema, create(schema)).map((item) => item.fieldPath?.fieldName)).toEqual([
      [schema.fields[0]?.name],
    ]);
  }
});

it("continues to reject the unspecified enum Entity ID", () => {
  expect(
    validate(PhaseProjectSchema, create(PhaseProjectSchema)).map(
      (item) => item.fieldPath?.fieldName,
    ),
  ).toEqual([["id"]]);
  expect(
    validate(
      PhaseProjectSchema,
      create(PhaseProjectSchema, {
        id: ProjectPhase.PREPARING,
      }),
    ),
  ).toEqual([]);
});
