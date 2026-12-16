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

import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
export type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import type { NormalizedQueryEntry } from "../query/query-execution.js";
import type { NormalizedQueryPlan, NormalizedQueryPredicate } from "../query/query-policy.js";

/**
 * Supplies lifecycle eligibility for public current-Entity queries.
 */
export const EntityCurrentPlans = {
  /**
   * Adds active lifecycle predicates when the caller did not select IDs or lifecycle state.
   *
   * @param plan Validated current-Entity query plan.
   * @returns A plan with the default lifecycle selection, when needed.
   * @typeParam I Entity identifier type.
   */
  visible<I>(plan: NormalizedQueryPlan<I>): NormalizedQueryPlan<I> {
    const pending = plan.predicate === undefined ? [] : [plan.predicate];
    const visited = new WeakSet<object>();
    for (let predicate = pending.pop(); predicate !== undefined; predicate = pending.pop()) {
      if (visited.has(predicate)) continue;
      visited.add(predicate);
      if (
        (predicate.kind === "ids" && predicate.ids.length > 0) ||
        (predicate.kind === "comparison" &&
          (predicate.column === "archived" || predicate.column === "deleted"))
      )
        return plan;
      if (predicate.kind === "all" || predicate.kind === "either")
        for (const child of predicate.predicates) pending.push(child);
    }
    const active: readonly NormalizedQueryPredicate<I>[] = ["archived", "deleted"].map(
      (column) => ({ kind: "comparison", column, operator: "equal", value: false }),
    );
    return {
      ...plan,
      predicate:
        plan.predicate === undefined
          ? { kind: "all", predicates: active }
          : {
              kind: "all",
              predicates: [
                ...(plan.predicate.kind === "all" && plan.predicate.predicates.length > 0
                  ? plan.predicate.predicates
                  : [plan.predicate]),
                ...active,
              ],
            },
    };
  },
};

/**
 * Internal latest-state persistence port for one Entity identifier type.
 * @typeParam I Entity identifier type.
 */
export abstract class EntityRecordStorage<I> {
  // prettier-ignore

  /**
   * Reads the latest JVM EntityRecord for an entity ID.
   *
   * @param id The entity ID to read.
   * @returns The current EntityRecord, when present.
   */
  abstract read(id: I): Promise<EntityRecord | undefined>;

  /**
   * Writes one JVM EntityRecord envelope.
   *
   * @param record The EntityRecord to persist.
   * @returns A promise that resolves once the record is persisted.
   */
  abstract write(record: EntityRecord): Promise<void>;

  /**
   * Reads normalized current records with provider materialized columns.
   * Ordinary collection reads select active records before ordering and limiting.
   *
   * @param plan The normalized current-record query plan.
   * @returns Matching records and materialized columns.
   */
  query(plan: NormalizedQueryPlan<I>): Promise<readonly NormalizedQueryEntry<I, EntityRecord>[]> {
    return this.executeQuery(EntityCurrentPlans.visible(plan));
  }

  /**
   * Executes a selection that already includes applicable lifecycle conditions.
   * @param plan Selection for this provider.
   * @returns Records and their materialized columns.
   */
  protected abstract executeQuery(
    plan: NormalizedQueryPlan<I>,
  ): Promise<readonly NormalizedQueryEntry<I, EntityRecord>[]>;
}
