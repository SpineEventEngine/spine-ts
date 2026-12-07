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

import { ScalarType, type Message } from "@bufbuild/protobuf";
import type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
export type { EntityRecord } from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import type { NormalizedQueryEntry } from "../query/query-execution.js";
import type {
  NormalizedQueryPlan,
  NormalizedQueryPredicate,
  QueryReadSignal,
} from "../query/query-policy.js";
import type { RecordSpec } from "../record/record-spec.js";

/**
 * Supplies lifecycle eligibility for public current-Entity queries.
 */
export const EntityCurrentPlans = {
  /**
   * Checks whether a current-record layout can narrow deleted rows in storage.
   *
   * @param spec Current Entity record specification.
   * @returns Whether the system deleted column is a declared boolean.
   * @typeParam I Entity identifier type.
   * @typeParam R Stored record type.
   */
  canPushDeleted<I, R extends Message>(spec: RecordSpec<I, R>): boolean {
    return spec.columns.some(
      (column) =>
        column.name === "deleted" &&
        column.type.kind === "scalar" &&
        column.type.scalar === ScalarType.BOOL,
    );
  },

  /**
   * Returns a plan requiring a live current Entity before sorting and limiting.
   *
   * @param plan Validated current-Entity query plan.
   * @returns A plan that excludes deleted records before its result limit.
   * @typeParam I Entity identifier type.
   */
  visible<I>(plan: NormalizedQueryPlan<I>): NormalizedQueryPlan<I> {
    if (plan.exhaustive) return plan;
    const active: NormalizedQueryPredicate<I> = {
      kind: "comparison",
      column: "deleted",
      operator: "equal",
      value: false,
    };
    return {
      ...plan,
      predicate:
        plan.predicate === undefined
          ? active
          : {
              kind: "all",
              predicates: [
                ...(plan.predicate.kind === "all" ? plan.predicate.predicates : [plan.predicate]),
                active,
              ],
            },
    };
  },
};

/**
 * Internal latest-state persistence port for one Entity identifier type.
 * @typeParam I Entity identifier type.
 */
export interface EntityRecordStorage<I> {
  // prettier-ignore

  /**
   * Reads the latest JVM EntityRecord for an entity ID.
   *
   * @param id The entity ID to read.
   * @returns The current EntityRecord, when present.
   */
  read(id: I): Promise<EntityRecord | undefined>;

  /**
   * Writes one JVM EntityRecord envelope.
   *
   * @param record The EntityRecord to persist.
   * @returns A promise that resolves once the record is persisted.
   */
  write(record: EntityRecord): Promise<void>;

  /**
   * Reads normalized current records with provider materialized columns.
   *
   * @param plan The normalized current-record query plan.
   * @param signal Optional cancellation for a paged read.
   * @returns Matching records and materialized columns.
   */
  query(
    plan: NormalizedQueryPlan<I>,
    signal?: QueryReadSignal,
  ): Promise<readonly NormalizedQueryEntry<I, EntityRecord>[]>;
}
