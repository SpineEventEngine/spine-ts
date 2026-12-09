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
