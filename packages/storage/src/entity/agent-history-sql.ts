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

import { createHash } from "node:crypto";
import { AgentHistoryKeys, type AgentHistoryOrderKey } from "./agent-history.js";

/**
 * Produces the same physical entry identity for SQL appends, Agent commits and lookups.
 */
export const AgentHistorySql: Readonly<{
  /**
   * Returns the stable numeric rank of an entry kind.
   */
  kind(category: AgentHistoryOrderKey["category"]): number;

  /**
   * Returns the entry key for an instance, kind and original record ID.
   */
  entryKey(
    idText: string,
    category: AgentHistoryOrderKey["category"],
    recordId: string,
  ): Uint8Array;
}> = Object.freeze({
  kind: (category) => AgentHistoryKeys.kind(category),

  /**
   * Hashes the UTF-8 byte length of the instance ID, the ID, the entry kind and the record ID.
   * The length separates the variable-width fields even when an identifier contains a delimiter.
   *
   * @param idText Instance ID from the repository's configured conversion.
   * @param category Kind of stored history entry.
   * @param recordId Original immutable record ID.
   * @returns Raw SHA-256 bytes for the unique entry key.
   */
  entryKey(
    idText: string,
    category: AgentHistoryOrderKey["category"],
    recordId: string,
  ): Uint8Array {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength(idText));
    const kind = Buffer.alloc(2);
    kind.writeUInt16BE(AgentHistoryKeys.kind(category));
    return createHash("sha256")
      .update(length)
      .update(idText)
      .update(kind)
      .update(recordId)
      .digest();
  },
});
