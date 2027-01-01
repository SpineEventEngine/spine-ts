/*
 * Copyright 2027, CodeMatters. All rights reserved.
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

import { hasOption, isFieldSet, type DescMessage } from "@bufbuild/protobuf";
import {
  Int32ValueSchema,
  Int64ValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { entity } from "@spine-event-engine/proto";
import { required } from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidatorRegistry } from "@spine-event-engine/validation";
import { SchemaRules } from "@spine-event-engine/validation/spi/schema-rules";

/**
 * Integer wrappers can identify an Entity even when their value is zero.
 */
const integerWrappers = new Set<string>([
  Int32ValueSchema.typeName,
  UInt32ValueSchema.typeName,
  Int64ValueSchema.typeName,
  UInt64ValueSchema.typeName,
]);

/**
 * Adds the first-field ID convention when a Command or Entity schema is first checked.
 */
const IdRules = {
  /**
   * Adds the first-field convention to an eligible schema.
   *
   * @param schema The message type being checked.
   */
  onSchema(schema: DescMessage): void {
    const first = schema.fields[0];
    if (first === undefined || hasOption(first, required) || !SchemaRules.supportsRequired(first))
      return;

    const file = schema.file.proto.name.split("/").at(-1);
    const command = file === "commands.proto" || file?.endsWith("_commands.proto") === true;
    if (!command && !hasOption(schema, entity)) return;
    const integerWrapper =
      first.fieldKind === "message" && integerWrappers.has(first.message.typeName);

    ValidatorRegistry.add(schema, {
      /**
       * Checks the inferred ID with the explicit required-value rule.
       *
       * @param message Validated Command or Entity state.
       * @returns A violation for an absent ID, otherwise no violations.
       */
      validate(message) {
        if (integerWrapper && isFieldSet(message, first)) return [];
        return SchemaRules.checkRequiredValue(message, first);
      },
    });
  },
};

SchemaRules.register((schema) => {
  IdRules.onSchema(schema);
});
