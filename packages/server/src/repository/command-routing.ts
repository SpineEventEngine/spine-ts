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

import type { MessageShape } from "@bufbuild/protobuf";
import { type MessageInterface, type MessageSchema } from "@spine-event-engine/base";
import type { CommandContext } from "@spine-event-engine/proto";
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
 * Calculates one Entity ID for a Command message.
 *
 * @typeParam Id Entity ID type used by the receiving repository.
 * @typeParam Schema Generated Command message schema.
 * @typeParam EntityType Registered application Entity class for repository reads.
 * @param message Unpacked Command message.
 * @param context Normalized Command context. When the signal omits its context,
 *   the framework supplies the default generated `CommandContext` value.
 * @param repository Invocation-scoped read-only access to the receiving repository.
 * The route must be deterministic and side-effect-free. The framework invokes
 * it once for each accepted admission, and durable Inbox delivery uses the stored
 * target instead of invoking it again.
 *
 * @returns Target Entity ID.
 */
export type CommandRoute<
  Id,
  Schema extends MessageSchema = MessageSchema,
  EntityType extends RepositoryEntityType = RepositoryEntityType,
> = (
  message: MessageShape<Schema>,
  context: CommandContext,
  repository: RepositoryReadQueries<EntityType>,
) => Id | Promise<Id>;

/**
 * Stores mutable Command declarations before repository construction.
 *
 * @typeParam Id Target Entity ID type.
 */
type CommandRoutingState<Id> = RoutingDeclarationState<CommandRoute<Id>>;

const routingStates = new WeakMap<object, CommandRoutingState<unknown>>();
const routingEntityTypes = new WeakMap<object, RepositoryEntityType>();

/**
 * Mutable Command route declarations that repositories snapshot at construction.
 *
 * @typeParam Id Entity ID type used by the receiving repository.
 * @typeParam EntityType Registered application Entity class for repository reads.
 */
export class CommandRouting<Id, EntityType extends RepositoryEntityType = RepositoryEntityType> {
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
   * Creates empty mutable Command route declarations.
   *
   * @param entityType Application Entity constructor, when class-aware.
   */
  private constructor(entityType?: EntityType) {
    routingStates.set(this, RoutingDeclarations.create<CommandRoute<Id>>());
    if (entityType !== undefined) routingEntityTypes.set(this, entityType);
  }

  /**
   * Creates empty Command route declarations.
   *
   * @typeParam EntityType Registered application Entity class inferred from the supplied constructor.
   * @param entityType Application Entity constructor for typed repository reads.
   * @returns Mutable Command route declarations.
   */
  static create<EntityType extends RepositoryEntityType>(
    entityType: EntityType,
  ): CommandRouting<RepositoryEntityId<EntityType>, EntityType>;

  /**
   * Creates ID-only Command route declarations.
   *
   * @typeParam Id Target Entity ID type.
   * @returns Mutable route declarations.
   */
  static create<Id>(): CommandRouting<Id>;

  /**
   * Creates mutable Command route declarations for either factory overload.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param entityType Application Entity constructor, when class-aware.
   * @returns Mutable route declarations.
   */
  static create<Id, EntityType extends RepositoryEntityType = RepositoryEntityType>(
    entityType?: EntityType,
  ): CommandRouting<Id, EntityType> {
    return new CommandRouting<Id, EntityType>(entityType);
  }

  /**
   * Registers a route for one exact generated Command schema.
   *
   * @typeParam Schema Generated Command schema.
   * @param schemaOrToken Generated Command schema.
   * @param via Route that calculates the target Entity ID.
   * @returns These mutable route declarations.
   */
  route<Schema extends MessageSchema>(
    schemaOrToken: Schema,
    via: CommandRoute<Id, Schema, EntityType>,
  ): this;

  /**
   * Registers a route for a nominal Command message-interface token.
   *
   * @typeParam TInterface Declared Command interface.
   * @typeParam Schemas Schemas implementing the interface.
   * @param schemaOrToken Generated Command message-interface token.
   * @param via Route that calculates the target Entity ID.
   * @returns These mutable route declarations.
   */
  route<TInterface extends object, Schemas extends InterfaceRouteSchemas>(
    schemaOrToken: MessageInterface<TInterface, Schemas>,
    via: (
      message: InterfaceRouteMessage<TInterface, Schemas>,
      context: CommandContext,
      repository: RepositoryReadQueries<EntityType>,
    ) => Id | Promise<Id>,
  ): this;

  /**
   * Registers an exact generated Command-schema route or a nominal message-interface route.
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
   * @param schemaOrToken Generated Command schema or nominal message-interface token.
   * @param via Route that calculates the target Entity ID.
   * @returns These mutable route declarations.
   */
  route(
    schemaOrToken: MessageSchema | MessageInterface<object, InterfaceRouteSchemas>,
    via: (...args: never[]) => unknown,
  ): this {
    if (typeof via !== "function")
      throw new TypeError("Command routing requires a route function.");
    const state = CommandRoutingInternals.state(this);
    if (RoutingDeclarations.isInterfaceTokenCandidate(schemaOrToken)) {
      RoutingDeclarations.routeInterface(
        state,
        schemaOrToken,
        via as CommandRoute<Id>,
        "Command routing",
      );
    } else {
      RoutingDeclarations.exact(
        state,
        schemaOrToken,
        via as CommandRoute<Id>,
        "Command routing has a duplicate exact command route.",
      );
    }
    return this;
  }

  /**
   * Replaces the declaration-first default Command route.
   *
   * @param via Route that calculates the target Entity ID.
   * @returns These mutable route declarations.
   */
  replaceDefault(via: CommandRoute<Id, MessageSchema, EntityType>): this {
    if (typeof via !== "function")
      throw new TypeError("Command routing requires a route function.");
    RoutingDeclarations.default(CommandRoutingInternals.state(this), via);
    return this;
  }
}

/**
 * Internal access to Command-routing declaration state.
 *
 * @internal
 */
export const CommandRoutingInternals: Readonly<{
  /**
   * Returns the Entity constructor selected for class-aware declarations, if any.
   *
   * @param routing Route declarations, when configured.
   * @returns Selected Entity constructor, if any.
   */
  entityType(routing: object | undefined): RepositoryEntityType | undefined;

  /**
   * Finds mutable Command declaration state.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations.
   * @returns Mutable declaration state.
   */
  state<Id, EntityType extends RepositoryEntityType>(
    routing: CommandRouting<Id, EntityType>,
  ): CommandRoutingState<Id>;

  /**
   * Copies declarations for repository construction.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations, when configured.
   * @returns Immutable declaration snapshot.
   */
  snapshot<Id, EntityType extends RepositoryEntityType>(
    routing: CommandRouting<Id, EntityType> | CommandRouting<Id> | undefined,
  ): RoutingDeclarationSnapshot<CommandRoute<Id>>;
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
   * Finds mutable Command declaration state.
   *
   * @typeParam Id Target Entity ID type.
   * @typeParam EntityType Selected application Entity class.
   * @param routing Route declarations.
   * @returns Mutable declaration state.
   */
  state<Id, EntityType extends RepositoryEntityType>(
    routing: CommandRouting<Id, EntityType>,
  ): CommandRoutingState<Id> {
    return routingStates.get(routing) as CommandRoutingState<Id>;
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
    routing: CommandRouting<Id, EntityType> | CommandRouting<Id> | undefined,
  ): RoutingDeclarationSnapshot<CommandRoute<Id>> {
    if (routing === undefined) {
      return RoutingDeclarations.snapshot(RoutingDeclarations.create<CommandRoute<Id>>());
    }
    return RoutingDeclarations.snapshot(routingStates.get(routing) as CommandRoutingState<Id>);
  },
});
