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

import { fromBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import type { FileDescriptorProto } from "@bufbuild/protobuf/wkt";
import { join } from "node:path";

/**
 * Diagnoses explicit legacy Entity visibility declarations in authored Proto.
 */
export const LegacyVisibilityWarning: Readonly<{
  read(binary: Uint8Array, protoRoot: string, authored: readonly string[]): string[];
  messageName(file: FileDescriptorProto, path: readonly number[]): string | undefined;
  advice(file: FileDescriptorProto, messagePath: readonly number[]): string;
}> = Object.freeze({
  /**
   * Reads warnings from Buf's descriptor source locations.
   *
   * @param binary A Buf FileDescriptorSet with source information.
   * @param protoRoot The authored Proto directory.
   * @param authored Proto paths declared by the current package.
   * @returns Diagnostics suitable for build stderr.
   */
  read(binary: Uint8Array, protoRoot: string, authored: readonly string[]): string[] {
    const selected = new Set(authored);
    const warnings: string[] = [];
    for (const file of fromBinary(FileDescriptorSetSchema, binary).file) {
      if (!selected.has(file.name) || file.sourceCodeInfo === undefined) continue;
      for (const location of file.sourceCodeInfo.location) {
        const path = location.path;
        if (path.length < 5 || path.slice(-3).join(",") !== "7,73903,2") continue;
        const messagePath = path.slice(0, -3);
        const messageName = this.messageName(file, messagePath);
        if (messageName === undefined || location.span.length < 2) continue;
        const line = String((location.span[0] ?? 0) + 1);
        const column = String((location.span[1] ?? 0) + 1);
        const advice = this.advice(file, messagePath);
        warnings.push(
          `${join(protoRoot, file.name)}:${line}:${column}: ${messageName}: ` +
            `(entity).visibility is unsupported and ignored. ${advice}`,
        );
      }
    }
    return warnings;
  },

  /**
   * Resolves a descriptor message path, including nested messages.
   *
   * @param file A decoded file descriptor.
   * @param path Source location path before the message option.
   * @returns The dotted message name, if the path is valid.
   */
  messageName(file: FileDescriptorProto, path: readonly number[]): string | undefined {
    if (path.length === 0 || path.length % 2 !== 0) return undefined;
    let messages = file.messageType;
    const names: string[] = [];
    for (let i = 0; i < path.length; i += 2) {
      if (path[i] !== (i === 0 ? 4 : 3)) return undefined;
      const message = messages[path[i + 1] ?? -1];
      if (message === undefined) return undefined;
      names.push(message.name);
      messages = message.nestedType;
    }
    return names.join(".");
  },

  /**
   * Explains the current internal Entity options based on declared options.
   *
   * @param file A decoded file descriptor.
   * @param messagePath Source location path for the Entity message.
   * @returns Actionable replacement option advice.
   */
  advice(file: FileDescriptorProto, messagePath: readonly number[]): string {
    const locations = file.sourceCodeInfo?.location ?? [];
    const has = (path: readonly number[]) =>
      locations.some(
        (location) =>
          location.path.length === path.length &&
          location.path.every((part, index) => part === path[index]),
      );
    if (has([...messagePath, 7, 73911]))
      return "This message already sets (internal_type); remove the legacy visibility setting.";
    if (has([8, 73942]))
      return "This file already sets (internal_all); use (internal_type) for a different setting.";
    return "Use (internal_type) = true or false on this message, or (internal_all) for the file.";
  },
});
