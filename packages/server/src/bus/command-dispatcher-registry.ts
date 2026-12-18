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

import { type MessageSchema } from "@spine-event-engine/core";

import type { CommandDispatcher } from "./command-dispatcher.js";
import { SchemaCompatibility } from "../shared/schema-compatibility.js";

interface RegisteredCommandDispatcher {
  readonly dispatcher: CommandDispatcher;
  readonly schema: MessageSchema;
}

/**
 * Internal unicast registry keyed by canonical Spine command type name.
 */
export class CommandDispatcherRegistry {
  readonly #dispatchers = new Set<CommandDispatcher>();

  readonly #byTypeName = new Map<string, RegisteredCommandDispatcher>();

  /**
   * Registers a dispatcher and all of its distinct command schemas.
   *
   * @param dispatcher the dispatcher to register.
   */
  register(dispatcher: CommandDispatcher): void {
    if (this.#dispatchers.has(dispatcher)) {
      return;
    }

    const registrations = CommandDispatcherRegistry.#registrations(dispatcher);

    for (const registration of registrations) {
      const registered = this.#byTypeName.get(registration.typeName);

      if (registered !== undefined && registered.dispatcher !== dispatcher) {
        throw new Error(`Duplicate command dispatcher for "${registration.typeName}".`);
      }
    }

    this.#dispatchers.add(dispatcher);

    for (const registration of registrations) {
      this.#byTypeName.set(registration.typeName, {
        dispatcher,
        schema: registration.schema,
      });
    }
  }

  /**
   * Finds the dispatcher registered for a canonical command type name.
   *
   * @param typeName the canonical command type name.
   * @returns the registration, when one exists.
   */
  find(typeName: string): RegisteredCommandDispatcher | undefined {
    return this.#byTypeName.get(typeName);
  }

  /**
   * Lists the canonical command type names accepted by this registry.
   *
   * @returns the registered type names.
   */
  acceptedTypeNames(): readonly string[] {
    return Object.freeze([...this.#byTypeName.keys()]);
  }

  /**
   * Builds one registration per Command type accepted by the dispatcher.
   *
   * @param dispatcher Dispatcher supplying the Command schemas.
   * @returns Schemas and their type names.
   */
  static #registrations(
    dispatcher: CommandDispatcher,
  ): readonly { readonly typeName: string; readonly schema: MessageSchema }[] {
    const registrations: { typeName: string; schema: MessageSchema }[] = [];
    const seen = new Map<string, MessageSchema>();

    for (const schema of dispatcher.messageSchemas()) {
      const typeName = schema.typeName;

      const previous = seen.get(typeName);
      if (previous !== undefined) SchemaCompatibility.requireCompatible(previous, schema);
      else {
        seen.set(typeName, schema);
        registrations.push({ typeName, schema });
      }
    }

    return Object.freeze(registrations);
  }
}
