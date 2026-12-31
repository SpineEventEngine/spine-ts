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

import { StringifierRegistry } from "@spine-event-engine/base";
import { describe, it } from "vitest";
import { checkAgentCurrentMatrix } from "../../storage/test/entity/agent-live-fixtures.js";
import { PostgresStorageFactory } from "../src/index.js";

const url = process.env.SPINE_TS_POSTGRESQL_URL;

describe.skipIf(url === undefined)("PostgreSQL independent Agent records", () => {
  it("reads absent, current-only, active-only, and paired records", async () => {
    if (url === undefined) throw new Error("Task PostgreSQL URL is required.");
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url })
      .setStringifierRegistry(new StringifierRegistry())
      .build();
    try {
      await checkAgentCurrentMatrix(
        factory,
        `pg-matrix-${String(Date.now())}-${String(process.pid)}`,
      );
    } finally {
      await factory.close();
    }
  });
});
