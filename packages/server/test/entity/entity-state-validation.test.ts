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

import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import "@spine-event-engine/core";
import { Validate } from "@spine-event-engine/validation";
import {
  ProjectOverviewSchema,
  PublishedProjectSchema,
  DraftProjectSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";

describe("Entity state validation", () => {
  it("rejects creation with an empty implicit Entity ID", () => {
    const result = Validate.message(
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, { name: "Draft", priority: 1 }),
    );

    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("Expected an implicit Entity ID violation.");
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].fieldPath?.fieldName).toEqual(["id"]);
  });

  it("keeps explicit required true authoritative and explicit false disabling", () => {
    const requiredResult = Validate.message(PublishedProjectSchema, create(PublishedProjectSchema));
    const optionalResult = Validate.message(DraftProjectSchema, create(DraftProjectSchema));

    expect(requiredResult.valid).toBe(false);
    if (requiredResult.valid) throw new Error("Expected explicit required validation.");
    expect(requiredResult.violations).toHaveLength(1);
    expect(requiredResult.violations[0].fieldPath?.fieldName).toEqual(["id"]);
    expect(optionalResult.valid).toBe(true);
  });
});
