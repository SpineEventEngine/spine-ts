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

import { equals } from "@bufbuild/protobuf";
import { DescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import type { MessageSchema } from "@spine-event-engine/core";

/**
 * Checks duplicate declarations of one Protobuf message name.
 */
export const SchemaCompatibility: Readonly<{
  requireCompatible(registered: MessageSchema, candidate: MessageSchema): void;
}> = Object.freeze({
  /**
   * Rejects incompatible declarations before registration changes routing state.
   *
   * @param registered The declaration already selected for the name.
   * @param candidate The declaration being registered.
   */
  requireCompatible(registered: MessageSchema, candidate: MessageSchema): void {
    if (
      registered === candidate ||
      equals(DescriptorProtoSchema, registered.proto, candidate.proto)
    )
      return;
    throw new Error(`Incompatible Protobuf declarations for "${candidate.typeName}".`);
  },
});
