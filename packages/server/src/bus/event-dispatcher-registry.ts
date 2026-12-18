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

import type { EventDispatcher } from "./event-dispatcher.js";
import { SchemaCompatibility } from "../shared/schema-compatibility.js";

/**
 * Internal multicast registry keyed by canonical Spine event type name.
 */
export class EventDispatcherRegistry {
  readonly #dispatchers = new Set<EventDispatcher>();

  readonly #snapshots = new Map<EventDispatcher, DispatcherOriginSnapshot>();

  readonly #byTypeName = new Map<string, EventDispatcher[]>();

  readonly #domesticByTypeName = new Map<string, EventDispatcher[]>();

  readonly #externalByTypeName = new Map<string, EventDispatcher[]>();

  readonly #dispatcherSchemasByTypeName = new Map<string, MessageSchema>();

  readonly #schemasByTypeName = new Map<string, MessageSchema>();

  /**
   * Registers a dispatcher and all of its distinct event schemas.
   *
   * @param dispatcher the dispatcher to register.
   */
  register(dispatcher: EventDispatcher): void {
    if (this.#dispatchers.has(dispatcher)) return;

    const snapshot = EventDispatcherRegistry.#snapshot(dispatcher);
    if (this.#dispatchers.has(dispatcher)) return;

    this.#checkRegisteredSchemas(snapshot.all);

    this.#dispatchers.add(dispatcher);
    this.#snapshots.set(dispatcher, snapshot);
    this.#addRoutes(dispatcher, snapshot);
  }

  /**
   * Adds the domestic and external routes declared by one dispatcher.
   *
   * @param dispatcher The dispatcher to route.
   * @param snapshot Its validated Event schema declarations.
   */
  #addRoutes(dispatcher: EventDispatcher, snapshot: DispatcherOriginSnapshot): void {
    for (const { schema, typeName } of snapshot.all) {
      const registered = this.#byTypeName.get(typeName);

      if (registered === undefined) {
        this.#byTypeName.set(typeName, [dispatcher]);
        this.#dispatcherSchemasByTypeName.set(typeName, schema);
        this.#schemasByTypeName.set(typeName, this.#schemasByTypeName.get(typeName) ?? schema);
        if (snapshot.external.has(typeName)) this.#externalByTypeName.set(typeName, [dispatcher]);
        if (snapshot.domestic.has(typeName)) this.#domesticByTypeName.set(typeName, [dispatcher]);
        continue;
      }

      registered.push(dispatcher);
      if (snapshot.external.has(typeName)) {
        const externalDispatchers = this.#externalByTypeName.get(typeName) ?? [];
        externalDispatchers.push(dispatcher);
        this.#externalByTypeName.set(typeName, externalDispatchers);
      }
      if (snapshot.domestic.has(typeName)) {
        const domesticDispatchers = this.#domesticByTypeName.get(typeName) ?? [];
        domesticDispatchers.push(dispatcher);
        this.#domesticByTypeName.set(typeName, domesticDispatchers);
      }
    }
  }

  /**
   * Removes dispatch routes while retaining schema admission for other routes and schema-only users.
   *
   * @param dispatcher Provides the dispatcher to remove.
   */
  unregister(dispatcher: EventDispatcher): void {
    const snapshot = this.#snapshots.get(dispatcher);
    if (snapshot === undefined) return;
    this.#dispatchers.delete(dispatcher);
    this.#snapshots.delete(dispatcher);
    for (const { typeName } of snapshot.all) {
      EventDispatcherRegistry.#remove(this.#byTypeName, typeName, dispatcher);
      if (snapshot.domestic.has(typeName))
        EventDispatcherRegistry.#remove(this.#domesticByTypeName, typeName, dispatcher);
      if (snapshot.external.has(typeName))
        EventDispatcherRegistry.#remove(this.#externalByTypeName, typeName, dispatcher);
      if ((this.#byTypeName.get(typeName)?.length ?? 0) === 0)
        this.#dispatcherSchemasByTypeName.delete(typeName);
    }
  }

  /**
   * Registers event schemas without adding dispatch routes.
   *
   * @param schemas the generated schemas to register.
   */
  registerSchemas(schemas: Iterable<MessageSchema>): void {
    const registrations = EventDispatcherRegistry.#schemaRegistrations(schemas);

    this.#checkRegisteredSchemas(registrations);

    for (const { schema, typeName } of registrations) {
      this.#schemasByTypeName.set(typeName, this.#schemasByTypeName.get(typeName) ?? schema);
    }
  }

  /**
   * Finds dispatchers registered for a canonical event type name.
   *
   * @param typeName the canonical event type name.
   * @param external whether the event was imported from another context.
   * @returns a frozen dispatcher snapshot.
   */
  find(typeName: string, external = false): readonly EventDispatcher[] {
    return Object.freeze([
      ...((external ? this.#externalByTypeName : this.#domesticByTypeName).get(typeName) ?? []),
    ]);
  }

  /**
   * Finds the generated schema registered for an event type name.
   *
   * @param typeName the canonical event type name.
   * @returns the registered event schema, if one exists.
   */
  schema(typeName: string): MessageSchema | undefined {
    return this.#schemasByTypeName.get(typeName);
  }

  /**
   * Lists every registered event schema, including produced-only schemas.
   *
   * @returns The registered schemas.
   */
  schemas(): readonly MessageSchema[] {
    return Object.freeze([...this.#schemasByTypeName.values()]);
  }

  /**
   * Checks incoming schemas against previously registered declarations.
   *
   * @param registrations The schemas to validate before changing registry maps.
   */
  #checkRegisteredSchemas(registrations: readonly EventDispatcherRegistration[]): void {
    for (const { schema, typeName } of registrations) {
      const registered = this.#schemasByTypeName.get(typeName);
      if (registered !== undefined) SchemaCompatibility.requireCompatible(registered, schema);
    }
  }

  /**
   * Captures the dispatcher's accepted schemas for local and external Events.
   *
   * @param dispatcher Event receiver to register.
   * @returns Stable schema registrations for both Event origins.
   */
  static #snapshot(dispatcher: EventDispatcher): DispatcherOriginSnapshot {
    const all = EventDispatcherRegistry.#schemaRegistrations(dispatcher.messageSchemas());
    const externalRegistrations = EventDispatcherRegistry.#schemaRegistrations(
      dispatcher.externalEventSchemas?.() ?? [],
    );
    const schemas = new Map(all.map(({ typeName, schema }) => [typeName, schema]));
    for (const external of externalRegistrations) {
      const known = schemas.get(external.typeName);
      if (known === undefined) {
        throw new Error(
          "EventDispatcher.externalEventSchemas() must be a subset of messageSchemas().",
        );
      }
      SchemaCompatibility.requireCompatible(known, external.schema);
    }
    const effectiveExternal = EventDispatcherRegistry.#schemaRegistrations(
      dispatcher.takesEventsOfOtherContexts?.() === false
        ? []
        : (dispatcher.externalEventSchemas?.() ?? all.map(({ schema }) => schema)),
    );
    const domesticRegistrations = all;
    for (const domestic of domesticRegistrations) {
      if (!schemas.has(domestic.typeName))
        throw new Error("Event dispatcher origin schemas must be a subset of messageSchemas().");
    }
    return Object.freeze({
      all,
      domestic: new Set(domesticRegistrations.map(({ typeName }) => typeName)),
      external: new Set(effectiveExternal.map(({ typeName }) => typeName)),
    });
  }

  static #schemaRegistrations(
    schemas: Iterable<MessageSchema>,
  ): readonly EventDispatcherRegistration[] {
    const registrations: EventDispatcherRegistration[] = [];
    const seen = new Map<string, MessageSchema>();

    for (const schema of schemas) {
      const typeName = schema.typeName;

      const previous = seen.get(typeName);
      if (previous !== undefined) SchemaCompatibility.requireCompatible(previous, schema);
      else {
        seen.set(typeName, schema);
        registrations.push({ schema, typeName });
      }
    }

    return Object.freeze(registrations);
  }

  static #remove(
    routes: Map<string, EventDispatcher[]>,
    typeName: string,
    dispatcher: EventDispatcher,
  ): void {
    const registered = routes.get(typeName);
    if (registered === undefined) return;
    const retained = registered.filter((candidate) => candidate !== dispatcher);
    if (retained.length === 0) routes.delete(typeName);
    else routes.set(typeName, retained);
  }
}

interface EventDispatcherRegistration {
  readonly schema: MessageSchema;
  readonly typeName: string;
}

interface DispatcherOriginSnapshot {
  readonly all: readonly EventDispatcherRegistration[];
  readonly domestic: ReadonlySet<string>;
  readonly external: ReadonlySet<string>;
}
