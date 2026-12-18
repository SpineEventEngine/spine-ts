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

import { isMessage } from "@bufbuild/protobuf";
import { reflect, type ReflectMessage } from "@bufbuild/protobuf/reflect";
import { AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, KnownTypes, type MessageSchema } from "@spine-event-engine/core";
import { EventSchema, MessageIdSchema, type Event } from "@spine-event-engine/proto";
import { AgentOperationRefSchema } from "@spine-event-engine/proto/agent";
import { isSystemEventSchema } from "../bus/event-bus.js";
import { isEntitySchema, MessageAccess } from "../entity/entity-metadata.js";

/**
 * Resolves a state registered in the Bounded Context serving an outward read or publication.
 *
 * @param typeName Canonical URL of the Entity state.
 * @returns Its registered schema, if available.
 */
export type FindRegisteredState = (typeName: string) => MessageSchema | undefined;

/**
 * Checks the Entity references in a System Event before exposing it outside its Bounded Context.
 * Domain Events carry the information their model explicitly makes observable.
 */
class SystemEventReferences {
  /**
   * Checks System Event references, including nested dispatch reports.
   *
   * @param event The emitted or retained Event envelope.
   * @param registered State descriptors registered in the serving Bounded Context.
   * @param eventSchema The Event descriptor already known to the dispatcher.
   * @returns Whether the System Event contains an internal state or identifies an internal Entity.
   */
  contains(event: Event, registered?: FindRegisteredState, eventSchema?: MessageSchema): boolean {
    const packed = event.message;
    if (packed === undefined) return false;
    const schema =
      eventSchema ?? KnownTypes.instance().findByFullName(AnyPacker.typeName(packed))?.schema;
    if (schema === undefined || !isSystemEventSchema(schema)) return false;
    const pending = [reflect(schema, AnyPacker.unpack(packed, schema))];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current !== undefined && this.#referencesInternal(current, pending, registered))
        return true;
    }
    return false;
  }

  /**
   * Checks typed Entity references and queues nested System Event payloads.
   *
   * @param message The current System Event or its operation reference.
   * @param pending Nested messages to inspect.
   * @param registered State descriptors available locally.
   * @returns Whether this message directly identifies an internal Entity.
   */
  #referencesInternal(
    message: ReflectMessage,
    pending: ReflectMessage[],
    registered?: FindRegisteredState,
  ): boolean {
    for (const field of message.fields) {
      if (field.fieldKind !== "message" || !message.isSet(field)) continue;
      const child = message.get(field);
      const value = child.message;
      if (
        isMessage(value, MessageIdSchema) &&
        this.#internal(AnyPacker.typeNameFrom(value.typeName), registered)
      )
        return true;
      if (isMessage(value, AnySchema) && this.#internal(AnyPacker.typeName(value), registered))
        return true;
      if (isMessage(value, EventSchema)) this.#nested(value.message, pending);
      if (isMessage(value, AgentOperationRefSchema)) pending.push(child);
    }
    return false;
  }

  /**
   * Queues the System Event enclosed in a dispatch report. A domain Event needs no inspection.
   *
   * @param packed The nested Event payload.
   * @param pending Messages still to inspect.
   */
  #nested(packed: Any | undefined, pending: ReflectMessage[]): void {
    if (packed === undefined) return;
    const schema = KnownTypes.instance().findByFullName(AnyPacker.typeName(packed))?.schema;
    if (schema !== undefined && isSystemEventSchema(schema))
      pending.push(reflect(schema, AnyPacker.unpack(packed, schema)));
  }

  /**
   * Resolves Entity references using both the local registration and the application catalog.
   *
   * @param typeName Canonical URL in the reference or packed state.
   * @param registered Local state descriptor lookup.
   * @returns Whether the referenced type is an internal Entity.
   */
  #internal(typeName: string, registered?: FindRegisteredState): boolean {
    const schema = registered?.(typeName) ?? KnownTypes.instance().findByFullName(typeName)?.schema;
    return schema !== undefined && isEntitySchema(schema) && MessageAccess.isInternal(schema);
  }
}

/**
 * Checks the typed Entity references carried by outward System Events.
 */
export const InternalEntityEvents: SystemEventReferences = new SystemEventReferences();
