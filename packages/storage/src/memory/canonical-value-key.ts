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
 * Encodes storage values with typed, unambiguous fields for identity and equality.
 */
export const CanonicalValueKey = {
  /**
   * Creates the canonical key for a raw value.
   *
   * @param value Value to encode.
   * @returns A typed key with unambiguous field boundaries.
   */
  of(value: unknown): string {
    return JSON.stringify(CanonicalValueKey.encoded(value));
  },

  /**
   * Converts a raw value to its tagged JSON representation.
   *
   * @param value Value to encode.
   * @returns The tagged JSON representation.
   */
  encoded(value: unknown): readonly unknown[] {
    if (value === undefined) return ["undefined"];
    if (value === null) return ["null"];
    if (typeof value === "boolean") return ["boolean", value];
    if (typeof value === "number") return ["number", String(value)];
    if (typeof value === "string") return ["string", value];
    if (typeof value === "bigint") return ["bigint", value.toString()];
    if (value instanceof Uint8Array) return ["bytes", [...value]];
    if (Array.isArray(value))
      return ["array", ...value.map((entry) => CanonicalValueKey.encoded(entry))];
    if (typeof value !== "object") return ["undefined"];

    // Evaluate fields in lexical order, then use native numeric-name enumeration.
    const entries = Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, CanonicalValueKey.encoded(Reflect.get(value, key))]),
    );
    return ["object", ...Object.entries(entries)];
  },
};
