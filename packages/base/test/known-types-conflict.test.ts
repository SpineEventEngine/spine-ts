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

import { create, fromBinary, toBinary, type DescFile } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { UserIdSchema } from "@spine-event-engine/proto";
import { expect, it, vi } from "vitest";

it("rejects conflicting catalog files with the same Proto name", async () => {
  const file = UserIdSchema.file;
  const conflicting = {
    ...file,
    proto: create(FileDescriptorProtoSchema, { ...file.proto, package: "another.package" }),
  } as DescFile;
  vi.resetModules();
  vi.doMock("#spine-application-proto", () => ({ files: [file, conflicting] }));
  const { KnownTypes } = await import("../src/index.js");
  expect(() => KnownTypes.instance()).toThrow(
    `Conflicting Protobuf file descriptor for ${file.name}.`,
  );
});

it("keeps the first schema identity for equivalent catalog files", async () => {
  const file = UserIdSchema.file;
  const equivalent = {
    ...file,
    proto: fromBinary(FileDescriptorProtoSchema, toBinary(FileDescriptorProtoSchema, file.proto)),
  } as DescFile;
  vi.resetModules();
  vi.doMock("#spine-application-proto", () => ({ files: [file, equivalent] }));
  const { KnownTypes } = await import("../src/index.js");
  expect(KnownTypes.instance().getBySchema(UserIdSchema).schema).toBe(UserIdSchema);
  expect(KnownTypes.descriptors().getMessage(UserIdSchema.typeName)).toBe(UserIdSchema);
});

it("reports the missing build link when an unlinked program first asks for a type", async () => {
  vi.resetModules();
  vi.doMock("#spine-application-proto", () => ({ files: undefined }));
  const { AnyPacker, KnownTypes } = await import("../src/index.js");
  const user = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "reader" }));

  expect(() => AnyPacker.unpack(user)).toThrow("Build this program with spine-proto build");
  expect(() => KnownTypes.descriptors()).toThrow("Application Proto catalog is unavailable");
  expect(() => KnownTypes.files()).toThrow("Application Proto catalog is unavailable");
});
