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

import { getOption, hasOption } from "@bufbuild/protobuf";
import type { MessageSchema } from "@spine-event-engine/core";
import { SPI_type, entity } from "@spine-event-engine/proto";
import * as AgentInteraction from "@spine-event-engine/proto/agent";

import { MessageAccess } from "../entity/entity-metadata.js";
import { RejectionSources } from "../handler/rejection-source.js";

const agentSystemTypes = new Set<string>([
  AgentInteraction.AgentAiOperationStartedSchema.typeName,
  AgentInteraction.AgentModelAttemptStartedSchema.typeName,
  AgentInteraction.AgentModelAttemptFinishedSchema.typeName,
  AgentInteraction.AgentAiResultAdmittedSchema.typeName,
  AgentInteraction.AgentAiOperationFailedSchema.typeName,
  AgentInteraction.AgentToolCallStartedSchema.typeName,
  AgentInteraction.AgentToolCallFinishedSchema.typeName,
  AgentInteraction.AgentModelSelectionChangedSchema.typeName,
  AgentInteraction.AgentInvocationTerminatedSchema.typeName,
]);

/**
 * Checks whether a schema defines a framework System Event, including Agent interactions.
 *
 * @param schema Event payload schema.
 * @returns Whether the Event is delivered through the System bus.
 */
export const isSystemEventSchema = (schema: MessageSchema): boolean =>
  schema.typeName.startsWith("spine.system.") || agentSystemTypes.has(schema.typeName);

/**
 * Checks which generated descriptors application Event buses may use as model fallbacks.
 */
interface DomainEventSchemaOperations {
  /**
   * Checks a generated Event or rejection without admitting Entity, System, internal, or SPI types.
   * @param schema Generated payload schema.
   * @returns Whether the application may emit or observe this Event type.
   */
  isVisible(schema: MessageSchema): boolean;
}

/**
 * Classifies generated Event descriptors visible to application subscriptions and local emission.
 * @internal
 */
export const DomainEventSchemas: Readonly<DomainEventSchemaOperations> = Object.freeze({
  /**
   * Checks a generated Event or rejection without admitting Entity, System, internal, or SPI types.
   *
   * @param schema Generated payload schema.
   * @returns Whether the application may emit or observe this Event type.
   */
  isVisible(schema: MessageSchema): boolean {
    const fileName = schema.file.name.split(/[\\/]/u).at(-1);
    const eventFile =
      fileName === "events" ||
      fileName === "events.proto" ||
      fileName?.endsWith("_events") === true ||
      fileName?.endsWith("_events.proto") === true ||
      fileName === "rejections" ||
      fileName?.endsWith("_rejections") === true ||
      RejectionSources.matches(schema.file.name);
    return (
      eventFile &&
      !isSystemEventSchema(schema) &&
      !hasOption(schema, entity) &&
      !MessageAccess.isInternal(schema) &&
      !(hasOption(schema, SPI_type) && getOption(schema, SPI_type))
    );
  },
});
