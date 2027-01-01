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

import type { MessageShape } from "@bufbuild/protobuf";
import { type MessageInterface, type MessageSchema } from "@spine-event-engine/base";
import type { EventContext } from "@spine-event-engine/proto";
import type {
  RepositoryEntityType,
  RepositoryReadQueries,
  RepositoryEntityId,
} from "./repository.js";
import {
  RoutingDeclarations,
  type InterfaceRouteSchemas,
  type InterfaceRouteMessage,
  type RoutingDeclarationSnapshot,
  type RoutingDeclarationState,
} from "./routing-declarations.js";

/**
 * Calculates target Entity IDs for one Event admission.
 *
 * The route must be deterministic and side-effect-free. It runs once for an
 * accepted admission; durable Inbox delivery uses stored targets instead.
 *
 * @typeParam Id Entity ID type used by the receiving repository.
 * @typeParam Schema Generated Event message schema.
 * @typeParam EntityType Registered application Entity class for repository reads.
 * @param message Unpacked Event message.
 * @param context Normalized Event context. When the signal omits its context,
 *   the framework supplies the default generated `EventContext` value.
 * @param repository Invocation-scoped read-only access to the receiving repository.
 * @returns All target Entity IDs. The framework validates the complete
 *   result, copies and stable-deduplicates its IDs, and freezes the accepted
 *   plan. An empty array deliberately suppresses delivery to this repository.
 */
export type EventRoute<
  Id,
  Schema extends MessageSchema = MessageSchema,
  EntityType extends RepositoryEntityType = RepositoryEntityType,
> = (
  message: MessageShape<Schema>,
  context: EventContext,
  repository: RepositoryReadQueries<EntityType>,
) => readonly Id[] | Promise<readonly Id[]>;

/**
 * Stores mutable Event declarations before repository construction.
 *
 * @typeParam Id Target Entity ID type.
 */
type State<Id> = RoutingDeclarationState<EventRoute<Id>>;
const states = new WeakMap<object, State<unknown>>();
const routingEntityTypes = new WeakMap<object, RepositoryEntityType>();

/**
 * Mutable Event route declarations snapshotted by repository construction.
 *
 * @typeParam Id Entity ID type used by the receiving repository.
 * @typeParam EntityType Registered application Entity class for repository reads.
 */
export class EventRouting<Id, EntityType extends RepositoryEntityType = RepositoryEntityType> {
  /**
   * Records the selected Entity class in emitted declarations so a different
   * repository class fails type checking. This adds no runtime field.
   *
   * @param entity Entity class type checked at assignment.
   * @returns The same Entity class type for the assignment check.
   */
  declare protected readonly entityClassType: (entity: EntityType) => EntityType;
  // prettier-ignore

  /**
   * Creates empty mutable Event route declarations.
   *
   * @param entityType Application Entity constructor, when class-aware.
   */
  private constructor(entityType?: EntityType) {
    states.set(this, RoutingDeclarations.create<EventRoute<Id>>());
    if (entityType !== undefined) routingEntityTypes.set(this, entityType);
  }

  /**
   * Creates empty Event route declarations.
   *
   * @typeParam EntityType Registered application Entity class inferred from the supplied constructor.
   * @param entityType Application Entity constructor for typed repository reads.
   * @returns Mutable Event route declarations.
   */
  static create<EntityType extends RepositoryEntityType>(
    entityType: EntityType,
  ): EventRouting<RepositoryEntityId<EntityType>, EntityType>;

  /**
   * Creates ID-only Event route declarations.
   *
   * @typeParam Id Target Entity ID type.
   * @returns Mutable route declarations.
   */
  static create<Id>(): EventRouting<Id>;

  /**
   * Creates mutable Event route declarations for either factory overload.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param entityType Application Entity constructor, when class-aware.
   * @returns Mutable route declarations.
   */
  static create<Id, EntityType extends RepositoryEntityType = RepositoryEntityType>(
    entityType?: EntityType,
  ): EventRouting<Id, EntityType> {
    return new EventRouting<Id, EntityType>(entityType);
  }

  /**
   * Registers a route for one exact generated Event schema.
   *
   * @typeParam Schema Generated Event schema.
   * @param schemaOrToken Generated Event schema.
   * @param via Route that calculates target Entity IDs.
   * @returns These mutable route declarations.
   */
  route<Schema extends MessageSchema>(
    schemaOrToken: Schema,
    via: EventRoute<Id, Schema, EntityType>,
  ): this;

  /**
   * Registers a route for a nominal Event message-interface token.
   *
   * @typeParam TInterface Declared Event interface.
   * @typeParam Schemas Schemas implementing the interface.
   * @param schemaOrToken Generated Event message-interface token.
   * @param via Route that calculates target Entity IDs.
   * @returns These mutable route declarations.
   */
  route<TInterface extends object, Schemas extends InterfaceRouteSchemas>(
    schemaOrToken: MessageInterface<TInterface, Schemas>,
    via: (
      message: InterfaceRouteMessage<TInterface, Schemas>,
      context: EventContext,
      repository: RepositoryReadQueries<EntityType>,
    ) => readonly Id[] | Promise<readonly Id[]>,
  ): this;

  /**
   * Registers an exact generated Event-schema route or a nominal message-interface route.
   *
   * A schema route receives its exact message shape. An interface route receives
   * {@link InterfaceRouteMessage}, the member-message union intersected with
   * the declared interface. Routing selects an exact schema route first, then
   * the first matching interface token in registration order, then the
   * replacement/default route.
   *
   * Copied or malformed tokens fail during declaration. Every token member must
   * be registered by the repository, or construction fails. The selected route
   * runs once for an accepted admission; durable Inbox delivery uses stored targets and
   * does not run routing again.
   *
   * @param schemaOrToken Generated Event schema or nominal message-interface token.
   * @param via Route that calculates target Entity IDs.
   * @returns These mutable route declarations.
   */
  route(
    schemaOrToken: MessageSchema | MessageInterface<object, InterfaceRouteSchemas>,
    via: (...args: never[]) => unknown,
  ): this {
    if (typeof via !== "function") throw new TypeError("Event routing requires a route function.");
    const state = EventRoutingInternals.state(this);
    if (RoutingDeclarations.isInterfaceTokenCandidate(schemaOrToken)) {
      RoutingDeclarations.routeInterface(
        state,
        schemaOrToken,
        via as EventRoute<Id>,
        "Event routing",
      );
    } else {
      RoutingDeclarations.exact(
        state,
        schemaOrToken,
        via as EventRoute<Id>,
        "Event routing has a duplicate exact event route.",
      );
    }
    return this;
  }

  /**
   * Replaces the producer-aware default Event route.
   *
   * @param via Route that calculates target Entity IDs.
   * @returns These mutable route declarations.
   */
  replaceDefault(via: EventRoute<Id, MessageSchema, EntityType>): this {
    if (typeof via !== "function") throw new TypeError("Event routing requires a route function.");
    RoutingDeclarations.default(EventRoutingInternals.state(this), via);
    return this;
  }
}

/**
 * Internal access to Event-routing declaration state.
 *
 * @internal
 */
export const EventRoutingInternals: Readonly<{
  /**
   * Returns the Entity constructor selected for class-aware declarations, if any.
   *
   * @param routing Route declarations, when configured.
   * @returns Selected Entity constructor, if any.
   */
  entityType(routing: object | undefined): RepositoryEntityType | undefined;

  /**
   * Finds mutable Event declaration state.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations.
   * @returns Mutable declaration state.
   */
  state<Id, EntityType extends RepositoryEntityType>(
    routing: EventRouting<Id, EntityType>,
  ): State<Id>;

  /**
   * Copies declarations for repository construction.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations, when configured.
   * @returns Immutable declaration snapshot.
   */
  snapshot<Id, EntityType extends RepositoryEntityType>(
    routing: EventRouting<Id, EntityType> | EventRouting<Id> | undefined,
  ): RoutingDeclarationSnapshot<EventRoute<Id>>;
}> = Object.freeze({
  /**
   * Returns the Entity constructor selected for class-aware declarations, if any.
   *
   * @param routing Route declarations, when configured.
   * @returns Selected Entity constructor, if any.
   */
  entityType(routing: object | undefined): RepositoryEntityType | undefined {
    return routing === undefined ? undefined : routingEntityTypes.get(routing);
  },

  /**
   * Finds mutable Event declaration state.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations.
   * @returns Mutable declaration state.
   */
  state<Id, EntityType extends RepositoryEntityType>(
    routing: EventRouting<Id, EntityType>,
  ): State<Id> {
    return states.get(routing) as State<Id>;
  },

  /**
   * Copies declarations for repository construction.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations, when configured.
   * @returns Immutable declaration snapshot.
   */
  snapshot<Id, EntityType extends RepositoryEntityType>(
    routing: EventRouting<Id, EntityType> | EventRouting<Id> | undefined,
  ): RoutingDeclarationSnapshot<EventRoute<Id>> {
    if (routing === undefined) {
      return RoutingDeclarations.snapshot(RoutingDeclarations.create<EventRoute<Id>>());
    }
    return RoutingDeclarations.snapshot(states.get(routing) as State<Id>);
  },
});
