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
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { expect, it } from "vitest";

import { LegacyVisibilityWarning } from "../src/generation/legacy-visibility-warning.js";

it("reports every explicit visibility leaf with nested names and source lines", () => {
  const descriptor = create(FileDescriptorSetSchema, {
    file: [
      {
        name: "orders/entities.proto",
        messageType: [
          {
            name: "Catalog",
            nestedType: [{ name: "Sku" }],
          },
        ],
        sourceCodeInfo: {
          location: [
            { path: [4, 0, 7, 73903, 2], span: [3, 2, 37] },
            { path: [4, 0, 3, 0, 7, 73903, 2], span: [8, 4, 44] },
            { path: [4, 0, 7, 73911], span: [2, 2, 31] },
            { path: [4, 0], span: [1, 0, 0] },
          ],
        },
      },
    ],
  });
  const warnings = LegacyVisibilityWarning.read(
    toBinary(FileDescriptorSetSchema, descriptor),
    "/model/proto",
    ["orders/entities.proto"],
  );

  expect(warnings).toEqual([
    expect.stringContaining("/model/proto/orders/entities.proto:4:3: Catalog"),
    expect.stringContaining("/model/proto/orders/entities.proto:9:5: Catalog.Sku"),
  ]);
  expect(warnings[0]).toContain("internal_type");
  expect(warnings[0]).toContain("already");
});
