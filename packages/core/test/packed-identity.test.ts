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

import { create } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import { UserIdSchema } from "@spine-event-engine/proto";
import { AgentIdSchema } from "@spine-event-engine/proto/agent";
import { AnyPacker } from "../src/index.js";
import { PackedIdentity } from "../src/spi/packed-identity.js";

describe("PackedIdentity", () => {
  it("equates packed IDs with different Any prefixes", () => {
    const first = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const second = create(AnySchema, { ...first, typeUrl: `other/${UserIdSchema.typeName}` });
    expect(PackedIdentity.equal(first, second)).toBe(true);
    expect(PackedIdentity.key(first)).toBe(PackedIdentity.key(second));
  });

  it("normalizes nested Any values in declared identifier messages", () => {
    const firstId = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const secondId = create(AnySchema, { ...firstId, typeUrl: `other/${UserIdSchema.typeName}` });
    const first = AnyPacker.pack(
      AgentIdSchema,
      create(AgentIdSchema, { stateTypeName: "example.Agent", entityId: firstId }),
    );
    const second = create(AnySchema, {
      ...AnyPacker.pack(
        AgentIdSchema,
        create(AgentIdSchema, { stateTypeName: "example.Agent", entityId: secondId }),
      ),
      typeUrl: `other/${AgentIdSchema.typeName}`,
    });
    expect(PackedIdentity.equal(first, second)).toBe(true);
  });
});
