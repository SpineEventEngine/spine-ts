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

import { describe, expect, it } from "vitest";
import { EntityCurrentPlans } from "../../src/entity/entity-record.js";

describe("EntityCurrentPlans", () => {
  it("adds both active lifecycle predicates to an ordinary query", () => {
    expect(EntityCurrentPlans.visible({ limit: 1 })).toEqual({
      limit: 1,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "comparison", column: "archived", operator: "equal", value: false },
          { kind: "comparison", column: "deleted", operator: "equal", value: false },
        ],
      },
    });
  });

  it("keeps an invalid empty group for provider validation", () => {
    const plan = { predicate: { kind: "all" as const, predicates: [] } };
    const visible = EntityCurrentPlans.visible(plan);
    expect(visible.predicate?.kind).toBe("all");
    expect(
      visible.predicate && "predicates" in visible.predicate
        ? visible.predicate.predicates[0]
        : undefined,
    ).toEqual(plan.predicate);
  });

  it("preserves a nonempty explicit ID selection", () => {
    const plan = { predicate: { kind: "ids" as const, ids: ["A", "B", "C"] } };
    expect(EntityCurrentPlans.visible(plan)).toBe(plan);
  });

  it("preserves lifecycle selection nested in a predicate", () => {
    const plan = {
      predicate: {
        kind: "either" as const,
        predicates: [
          {
            kind: "comparison" as const,
            column: "archived",
            operator: "equal" as const,
            value: true,
          },
          { kind: "ids" as const, ids: ["A"] },
        ],
      },
    };
    expect(EntityCurrentPlans.visible(plan)).toBe(plan);
  });
});
