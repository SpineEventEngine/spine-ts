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

/**
 * Page size used by session, revocation, and tenant-index scans.
 * Scans continue across pages until they exhaust the matching records.
 */
export const defaultQueryCandidateLimit = 10_000;

/**
 * One materialized record with its identifier and queryable column values.
 *
 * @typeParam Id Record identifier type.
 * @typeParam Record Stored record type.
 */
export interface NormalizedQueryEntry<Id, Record> {
  // prettier-ignore

  /**
   * Identifies the stored row.
   */
  readonly id: Id;

  /**
   * Carries the materialized stored record.
   */
  readonly record: Record;

  /**
   * Maps normalized query columns to row values.
   */
  readonly columns: ReadonlyMap<string, unknown>;
}
