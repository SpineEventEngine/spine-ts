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

import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { clone, create, ScalarType, type Message, type MessageShape } from "@bufbuild/protobuf";
import type { Any } from "@bufbuild/protobuf/wkt";
import {
  AnySchema,
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker, type MessageSchema } from "@spine-event-engine/base";
import {
  EventSchema,
  ResponseSchema,
  StatusSchema,
  TenantIdSchema,
  VersionSchema,
  type Event,
  type TenantId,
  type Version,
} from "@spine-event-engine/proto";
import { TenantBoundary } from "@spine-event-engine/storage/provider";
import {
  EntityStateUpdateSchema,
  EntityUpdatesSchema,
  EventUpdatesSchema,
  type CompositeFilter,
  type Filter,
  Filter_Operator,
  CompositeFilter_CompositeOperator,
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  type Subscription,
  type SubscriptionUpdate,
} from "@spine-event-engine/proto/client";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";

import { eventBusAccess, type EventBus, type EventSubscription } from "../bus/event-bus.js";
import { EventOriginFilters } from "./event-origin-filter.js";

/* eslint-disable @typescript-eslint/no-extraneous-class */

/**
 * Preserves committed metadata and detached domain values before public filtering.
 *
 * @typeParam Schema The registered state schema.
 */
interface StandUpdate<Schema extends MessageSchema = MessageSchema> {
  /**
   * Registered state type name.
   */
  readonly typeName: string;

  /**
   * Typed Entity identifier from the committed update.
   */
  readonly id: unknown;

  /**
   * Committed current state before filtering.
   */
  readonly state: MessageShape<Schema>;

  /**
   * Committed prior state when the update replaced one.
   */
  readonly previousState?: MessageShape<Schema>;

  /**
   * Committed state version when supplied.
   */
  readonly version?: Version;

  /**
   * Tenant recorded with the committed state.
   */
  readonly tenantId?: TenantId;
}

/**
 * Describes a state type that a Stand can observe for a canonical definition.
 *
 * @internal
 */
export interface StandObservedState {
  // prettier-ignore

  /**
   * The state schema used for filtering and packing.
   */
  readonly schema: MessageSchema;

  /**
   * The local state property containing the entity ID.
   */
  readonly idField: string;
}

/**
 * Tests an Entity state update and classifies it as matching, newly excluded, or irrelevant.
 */
interface StateMatcher {
  /**
   * Determines state delivery or removal from the update and topic filters.
   *
   * @param update The complete state change to inspect.
   * @returns The delivery kind, or nothing when the update does not match.
   */
  match(update: StandUpdate): "state" | "noLongerMatching" | undefined;
}

/**
 * Contains local field names resolved from a filter path and metadata for its leaf field.
 */
interface ResolvedPath {
  readonly local: readonly {
    readonly localName: string;
    readonly oneof?: { readonly localName: string };
  }[];
  readonly leaf:
    | {
        readonly localName: string;
        readonly message?: MessageSchema;
        readonly oneof?: { readonly localName: string };
      }
    | undefined;
}

/**
 * Represents decoded entity lifecycle payload fields used to construct state subscription updates.
 */
interface LifecycleMessage extends Message {
  readonly entity?: { readonly id?: Any; readonly typeName: string };
  readonly state?: Any;
  readonly lastState?: Any;
  readonly version?: import("@spine-event-engine/proto").Version;
}

/**
 * Stores a compiled Entity state comparison group.
 */
interface StateFilterNode {
  kind: "all" | "either";
  parts: (StateFilterNode | ((state: Message) => boolean))[];
}

/**
 * Groups the internal operations that observe and render canonical Stand
 * subscription definitions.
 *
 * @internal
 */
export class SubscriptionObservers {
  // prettier-ignore

  /**
   * Observes one domain event target through the domain EventBus.
   *
   * Entity-state targets are intentionally not inferred here: callers must use
   * {@link observeState} after classifying the target against domain Stand
   * metadata, so one definition cannot attach to both buses.
   *
   * @param subscription Defines the event target and tenant filter.
   * @param domainEventBus Delivers accepted domain events.
   * @param onUpdate Receives the rendered client update.
   * @param targetIndex Index of this target in the canonical Topic.
   * @returns Returns an attachment when the target is valid.
   * @internal
   */
  static observeEvent(
    subscription: Subscription,
    domainEventBus: EventBus | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex = 0,
  ): EventSubscription | undefined {
    const target = subscription.topic?.target[targetIndex];
    const typeName = target?.type;
    if (typeName === undefined || typeName.length === 0 || domainEventBus === undefined)
      return undefined;
    const criterion = target?.criterion;
    const matches = criterion?.case === "filters"
      ? EventOriginFilters.compile(criterion.value, eventBusAccess.schema(domainEventBus, typeName))
      : undefined;
    const tenantId = SubscriptionObservers.#tenantValue(subscription.topic?.context?.tenantId);
    return eventBusAccess.subscribe(domainEventBus, typeName, {
      /**
       * Applies tenant and origin filters to a domain Event, then forwards its rendered subscription update.
       */
      onEvent(event) {
        if (event.context?.external === true) return;
        if (
          tenantId !== undefined &&
          !SubscriptionObservers.#sameTenant(SubscriptionObservers.#eventTenant(event), tenantId)
        )
          return;
        if (matches !== undefined && !matches(event)) return;
        onUpdate(SubscriptionObservers.#createEventUpdate(subscription, event, targetIndex));
      },
    });
  }

  /**
   * Observes one known entity-state target through the paired System EventBus.
   *
   * @param subscription Defines the state target and tenant filter.
   * @param state Supplies registered entity-state metadata.
   * @param systemEventBus Delivers Entity state and lifecycle System events.
   * @param onUpdate Receives the rendered client update.
   * @param targetIndex Index of this target in the canonical Topic.
   * @returns Returns an attachment when the System bus is available.
   * @internal
   */
  static observeState(
    subscription: Subscription,
    state: StandObservedState,
    systemEventBus: EventBus | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex = 0,
  ): EventSubscription | undefined {
    if (systemEventBus === undefined) return undefined;
    const tenantId = SubscriptionObservers.#tenantValue(subscription.topic?.context?.tenantId);
    const matcher = SubscriptionObservers.#createMatcher(subscription, state, targetIndex);
    const render = this.#createStateRenderer(subscription, state, targetIndex, matcher);
    const subscriptions = [this.#observeChange(systemEventBus, state, tenantId, render, onUpdate)];
    for (const schema of [EntityLog.EntityArchivedSchema, EntityLog.EntityDeletedSchema])
      subscriptions.push(
        this.#observeRemoval(
          systemEventBus,
          schema,
          subscription,
          state,
          tenantId,
          onUpdate,
          targetIndex,
          matcher,
        ),
      );
    for (const schema of [EntityLog.EntityUnarchivedSchema, EntityLog.EntityRestoredSchema])
      subscriptions.push(
        this.#observeRestoration(systemEventBus, schema, state, tenantId, render, onUpdate),
      );
    return this.#groupStateSubscriptions(subscriptions);
  }

  /**
   * Attaches a state-change observer to the System bus.
   * @param bus Paired System bus.
   * @param state Observed state metadata.
   * @param tenantId Topic tenant.
   * @param render Target-specific update renderer.
   * @param onUpdate Receives rendered updates.
   * @returns Attached Event subscription.
   */
  static #observeChange(
    bus: EventBus,
    state: StandObservedState,
    tenantId: TenantId | undefined,
    render: (update: StandUpdate) => SubscriptionUpdate | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
  ): EventSubscription {
    return eventBusAccess.subscribe(bus, EntityLog.EntityStateChangedSchema.typeName, {
      /**
       * Converts a matching state change into one target update.
       */
      onEvent(event) {
        const update = SubscriptionObservers.#stateChangeUpdate(event, state, tenantId);
        if (update === undefined) return;
        const rendered = render(update);
        if (rendered !== undefined) onUpdate(rendered);
      },
    });
  }

  /**
   * Attaches an archive or delete observer to the System bus.
   * @param bus Paired System bus.
   * @param schema Lifecycle Event payload schema.
   * @param subscription Canonical subscription.
   * @param state Observed state metadata.
   * @param tenantId Topic tenant.
   * @param onUpdate Receives rendered updates.
   * @param targetIndex Index of this target.
   * @param matcher Compiled target matcher shared with state changes.
   * @returns Attached Event subscription.
   */
  static #observeRemoval(
    bus: EventBus,
    schema: MessageSchema,
    subscription: Subscription,
    state: StandObservedState,
    tenantId: TenantId | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex: number,
    matcher: StateMatcher,
  ): EventSubscription {
    return eventBusAccess.subscribe(bus, schema.typeName, {
      /**
       * Emits a removal when the previous state matched this target.
       */
      onEvent(event) {
        SubscriptionObservers.#lifecycleRemoval(
          event,
          state,
          tenantId,
          schema,
          subscription,
          onUpdate,
          targetIndex,
          matcher,
        );
      },
    });
  }

  /**
   * Attaches an unarchive or restore observer to the System bus.
   * @param bus Paired System bus.
   * @param schema Lifecycle Event payload schema.
   * @param state Observed state metadata.
   * @param tenantId Topic tenant.
   * @param render Target-specific update renderer.
   * @param onUpdate Receives rendered updates.
   * @returns Attached Event subscription.
   */
  static #observeRestoration(
    bus: EventBus,
    schema: MessageSchema,
    state: StandObservedState,
    tenantId: TenantId | undefined,
    render: (update: StandUpdate) => SubscriptionUpdate | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
  ): EventSubscription {
    return eventBusAccess.subscribe(bus, schema.typeName, {
      /**
       * Renders the restored state when it matches this target.
       */
      onEvent(event) {
        SubscriptionObservers.#lifecycleState(event, state, tenantId, schema, render, onUpdate);
      },
    });
  }

  /**
   * Groups System observers behind one target attachment.
   * @param subscriptions Attached System observers.
   * @returns One handle that detaches every observer.
   */
  static #groupStateSubscriptions(subscriptions: readonly EventSubscription[]): EventSubscription {
    return {
      /**
       * Reports whether this subscription has stopped receiving events.
       */
      get closed() {
        return subscriptions.every((subscription) => subscription.closed);
      },

      /**
       * Detaches every System Event subscription and aggregates failures so all detach attempts run.
       */
      unsubscribe() {
        const errors: unknown[] = [];
        for (const subscription of subscriptions) {
          try {
            subscription.unsubscribe();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(errors, "Entity subscription observer detach failed.");
      },
    };
  }

  /**
   * Decodes a lifecycle Event's domain payload when present.
   * @param event Stored lifecycle Event.
   * @param schema Generated lifecycle payload schema.
   * @returns Decoded lifecycle payload, if available.
   */
  static #lifecycle(event: Event, schema: MessageSchema): LifecycleMessage | undefined {
    return event.message === undefined ? undefined : AnyPacker.tryUnpack(event.message, schema);
  }

  /**
   * Checks an Event against an optional subscription tenant.
   * @param event Observed Event.
   * @param tenantId Subscription tenant, when scoped.
   * @returns Whether the Event is eligible for this tenant.
   */
  static #matchesTenant(event: Event, tenantId: TenantId | undefined): boolean {
    return (
      tenantId === undefined ||
      SubscriptionObservers.#sameTenant(SubscriptionObservers.#eventTenant(event), tenantId)
    );
  }

  /**
   * Emits a no-longer-matching update when an archived or deleted entity’s last state matched the subscription.
   *
   * @param event Lifecycle Event from the System Context.
   * @param state Entity state type under observation.
   * @param tenantId Tenant selected by the Topic.
   * @param schema Schema of the lifecycle Event.
   * @param subscription Client subscription receiving this update.
   * @param onUpdate Receives a removal for a previously matching state.
   * @param targetIndex Position of this target in the Topic.
   * @param matcher Compiled target matcher shared with state changes.
   */
  static #lifecycleRemoval(
    event: Event,
    state: StandObservedState,
    tenantId: TenantId | undefined,
    schema: MessageSchema,
    subscription: Subscription,
    onUpdate: (update: SubscriptionUpdate) => void,
    targetIndex: number,
    matcher: StateMatcher,
  ): void {
    if (!SubscriptionObservers.#matchesTenant(event, tenantId)) return;
    const lifecycle = SubscriptionObservers.#lifecycle(event, schema);
    if (
      !lifecycle?.entity ||
      AnyPacker.typeNameFrom(lifecycle.entity.typeName) !== state.schema.typeName ||
      lifecycle.entity.id === undefined
    )
      return;
    const id = SubscriptionObservers.#entityId(state, lifecycle.entity.id);
    if (id === undefined) return;
    const lastState =
      lifecycle.lastState === undefined
        ? undefined
        : AnyPacker.tryUnpack(lifecycle.lastState, state.schema);
    if (
      lastState === undefined ||
      matcher.match({
        typeName: state.schema.typeName,
        id,
        state: lastState,
      }) === undefined
    )
      return;
    onUpdate(SubscriptionObservers.#removalUpdate(id, state, subscription, targetIndex));
  }

  /**
   * Unpacks an unarchived or restored entity state and emits it when it satisfies the subscription filters.
   */
  static #lifecycleState(
    event: Event,
    state: StandObservedState,
    tenantId: TenantId | undefined,
    schema: MessageSchema,
    render: (update: StandUpdate) => SubscriptionUpdate | undefined,
    onUpdate: (update: SubscriptionUpdate) => void,
  ): void {
    if (!SubscriptionObservers.#matchesTenant(event, tenantId)) return;
    const lifecycle = SubscriptionObservers.#lifecycle(event, schema);
    if (
      !lifecycle?.entity ||
      AnyPacker.typeNameFrom(lifecycle.entity.typeName) !== state.schema.typeName ||
      lifecycle.entity.id === undefined ||
      lifecycle.state === undefined
    )
      return;
    const id = SubscriptionObservers.#entityId(state, lifecycle.entity.id);
    const entityState = AnyPacker.tryUnpack(lifecycle.state, state.schema);
    if (id === undefined || entityState === undefined) return;
    const rendered = render(
      Object.freeze({
        typeName: state.schema.typeName,
        id,
        state: entityState,
        ...(lifecycle.version === undefined
          ? {}
          : { version: clone(VersionSchema, lifecycle.version) }),
        ...(tenantId === undefined ? {} : { tenantId: clone(TenantIdSchema, tenantId) }),
      }),
    );
    if (rendered !== undefined) onUpdate(rendered);
  }

  /**
   * Creates a successful entity update that marks the specified entity ID as no longer matching.
   */
  static #removalUpdate(
    id: unknown,
    state: StandObservedState,
    subscription: Subscription,
    targetIndex: number,
  ): SubscriptionUpdate {
    return create(SubscriptionUpdateSchema, {
      subscription: clone(SubscriptionSchema, subscription),
      response: SubscriptionObservers.#okResponse(),
      targetIndex,
      update: {
        case: "entityUpdates",
        value: create(EntityUpdatesSchema, {
          update: [
            create(EntityStateUpdateSchema, {
              id: SubscriptionObservers.#packEntityId(state, id),
              kind: { case: "noLongerMatching", value: true },
            }),
          ],
        }),
      },
    });
  }

  /**
   * Builds a renderer that filters state changes and encodes matching or removal updates for the client.
   *
   * @param subscription Client subscription receiving this update.
   * @param state Entity state type under observation.
   * @param targetIndex Position of this target in the Topic.
   * @param matcher Compiled target matcher shared with lifecycle removals.
   * @returns Renderer for a state change matching this target.
   */
  static #createStateRenderer(
    subscription: Subscription,
    state: StandObservedState,
    targetIndex: number,
    matcher: StateMatcher,
  ): (update: StandUpdate) => SubscriptionUpdate | undefined {
    return (update) => {
      const match = matcher.match(update);
      if (match === undefined) return undefined;
      return create(SubscriptionUpdateSchema, {
        subscription: clone(SubscriptionSchema, subscription),
        response: SubscriptionObservers.#okResponse(),
        targetIndex,
        update: {
          case: "entityUpdates",
          value: create(EntityUpdatesSchema, {
            update: [
              create(EntityStateUpdateSchema, {
                id: SubscriptionObservers.#packEntityId(state, update.id),
                kind:
                  match === "state"
                    ? {
                        case: "state",
                        value: AnyPacker.pack(state.schema, update.state),
                      }
                    : { case: "noLongerMatching", value: true },
              }),
            ],
          }),
        },
      });
    };
  }

  /**
   * Wraps a cloned domain Event in a successful event subscription update.
   */
  static #createEventUpdate(
    subscription: Subscription,
    event: Event,
    targetIndex: number,
  ): SubscriptionUpdate {
    return create(SubscriptionUpdateSchema, {
      subscription: clone(SubscriptionSchema, subscription),
      response: SubscriptionObservers.#okResponse(),
      targetIndex,
      update: {
        case: "eventUpdates",
        value: create(EventUpdatesSchema, {
          event: [SubscriptionObservers.#cloneClientEvent(event)],
        }),
      },
    });
  }

  /**
   * Decodes a System state-change event into a Stand update after checking tenant, Entity type, state, and ID.
   */
  static #stateChangeUpdate(
    event: Event,
    state: StandObservedState,
    tenantId: TenantId | undefined,
  ): StandUpdate | undefined {
    if (!SubscriptionObservers.#matchesTenant(event, tenantId)) return undefined;
    const change =
      event.message && AnyPacker.tryUnpack(event.message, EntityLog.EntityStateChangedSchema);
    if (
      !change?.entity ||
      AnyPacker.typeNameFrom(change.entity.typeName) !== state.schema.typeName ||
      change.newState === undefined
    )
      return undefined;
    const newState = AnyPacker.tryUnpack(change.newState, state.schema);
    const id = SubscriptionObservers.#entityId(state, change.entity.id);
    if (newState === undefined || id === undefined) return undefined;
    const oldState =
      change.oldState === undefined
        ? undefined
        : AnyPacker.tryUnpack(change.oldState, state.schema);
    return Object.freeze({
      typeName: state.schema.typeName,
      id,
      ...(oldState === undefined ? {} : { previousState: oldState }),
      state: newState,
      ...(change.newVersion === undefined
        ? {}
        : { version: clone(VersionSchema, change.newVersion) }),
      ...(tenantId === undefined ? {} : { tenantId: clone(TenantIdSchema, tenantId) }),
    });
  }

  /**
   * Creates the successful Response included in rendered subscription updates.
   */
  static #okResponse() {
    return create(ResponseSchema, {
      status: create(StatusSchema, { status: { case: "ok", value: {} } }),
    });
  }

  /**
   * Builds the state matcher from optional ID and field filters in a subscription target.
   */
  static #createMatcher(
    subscription: Subscription,
    state: StandObservedState,
    targetIndex: number,
  ): StateMatcher {
    const target = subscription.topic?.target[targetIndex];
    if (target?.criterion.case !== "filters") return { match: () => "state" };
    const filters = target.criterion.value;
    const idField = SubscriptionObservers.#findField(state.schema, state.idField);
    const identifiers = filters.idFilter?.id.map((value) => {
      const id = SubscriptionObservers.#decodeId(value, idField?.message);
      return SubscriptionObservers.#idKey(id, idField?.message);
    });
    const idKeys = identifiers === undefined ? undefined : new Set(identifiers);
    const predicate = SubscriptionObservers.#createPredicate(filters.filter, state.schema);
    return {
      /**
       * Returns state when the new state matches, removal when only the previous state matched, or undefined otherwise.
       */
      match(update) {
        if (
          idKeys !== undefined &&
          !idKeys.has(SubscriptionObservers.#idKey(update.id, idField?.message))
        ) {
          return undefined;
        }
        if (predicate(update.state)) return "state";
        return update.previousState !== undefined && predicate(update.previousState)
          ? "noLongerMatching"
          : undefined;
      },
    };
  }

  /**
   * Combines all top-level composite filters with AND semantics.
   */
  static #createPredicate(
    filters: readonly CompositeFilter[],
    schema: MessageSchema,
  ): (state: Message) => boolean {
    const predicates = filters.map((filter) =>
      SubscriptionObservers.#compositePredicate(filter, schema),
    );
    return (state) => predicates.every((predicate) => predicate(state));
  }

  /**
   * Builds a predicate for nested filters, applying EITHER as any-match and the default operator as all-match.
   */
  static #compositePredicate(
    filter: CompositeFilter,
    schema: MessageSchema,
  ): (state: Message) => boolean {
    const root: StateFilterNode = { kind: "all", parts: [] };
    const pending: { source: CompositeFilter; result: StateFilterNode }[] = [
      { source: filter, result: root },
    ];
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      frame.result.kind =
        frame.source.operator === CompositeFilter_CompositeOperator.EITHER ? "either" : "all";
      for (const value of frame.source.filter)
        frame.result.parts.push(SubscriptionObservers.#simplePredicate(value, schema));
      for (const child of frame.source.compositeFilter) {
        const result: StateFilterNode = { kind: "all", parts: [] };
        frame.result.parts.push(result);
        pending.push({ source: child, result });
      }
    }
    return (state) => SubscriptionObservers.#matchesComposite(root, state);
  }

  /**
   * Evaluates a compiled Entity state filter in declared order.
   *
   * @param root Compiled filter.
   * @param state State to test.
   * @returns Whether the state matches.
   */
  static #matchesComposite(root: StateFilterNode, state: Message): boolean {
    const frames: { node: StateFilterNode; next: number }[] = [{ node: root, next: 0 }];
    let result = false;
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      if (
        frame.next > 0 &&
        ((frame.node.kind === "all" && !result) || (frame.node.kind === "either" && result))
      ) {
        frames.pop();
      } else if (frame.next < frame.node.parts.length) {
        const part = frame.node.parts[frame.next++];
        if (part === undefined) throw new TypeError("Compiled state filter is incomplete.");
        if (typeof part === "function") result = part(state);
        else frames.push({ node: part, next: 0 });
      } else {
        result = frame.node.kind === "all";
        frames.pop();
      }
    }
    return result;
  }

  /**
   * Builds an equality predicate for a resolved state field path; unsupported operators or missing values never match.
   */
  static #simplePredicate(filter: Filter, schema: MessageSchema): (state: Message) => boolean {
    if (filter.operator !== Filter_Operator.EQUAL || filter.value === undefined) return () => false;
    const path = SubscriptionObservers.#resolvePath(schema, filter.fieldPath?.fieldName ?? []);
    const expected = SubscriptionObservers.#unpackValue(filter.value, path.leaf?.message);
    return (state) =>
      SubscriptionObservers.#equals(
        SubscriptionObservers.#readPath(state, path.local),
        expected,
        path.leaf?.message,
      );
  }

  /**
   * Resolves descriptor field names through nested message schemas and returns local property names plus leaf metadata.
   */
  static #resolvePath(schema: MessageSchema, names: readonly string[]): ResolvedPath {
    let current: MessageSchema | undefined = schema;
    let leaf: ResolvedPath["leaf"];
    const local: NonNullable<ResolvedPath["leaf"]>[] = [];
    for (const name of names) {
      leaf = SubscriptionObservers.#findField(current, name);
      if (leaf === undefined) return { local: [], leaf: undefined };
      local.push(leaf);
      current = leaf.message;
    }
    return { local, leaf };
  }

  /**
   * Finds a schema field by protobuf name or local property name.
   */
  static #findField(schema: MessageSchema | undefined, name: string): ResolvedPath["leaf"] {
    return (
      schema?.fields as
        | readonly {
            readonly name: string;
            readonly localName: string;
            readonly message?: MessageSchema;
            readonly oneof?: { readonly localName: string };
          }[]
        | undefined
    )?.find((field) => field.name === name || field.localName === name);
  }

  /**
   * Reads a nested property path safely, returning undefined when an intermediate value is not an object.
   */
  static #readPath(value: unknown, path: ResolvedPath["local"]): unknown {
    let current = value;
    for (const part of path) {
      if (typeof current !== "object" || current === null) return undefined;
      if (part.oneof === undefined) {
        current = Reflect.get(current, part.localName);
      } else {
        const selected: unknown = Reflect.get(current, part.oneof.localName);
        if (typeof selected !== "object" || selected === null) return undefined;
        if (Reflect.get(selected, "case") !== part.localName) return undefined;
        current = Reflect.get(selected, "value");
      }
    }
    return current;
  }

  /**
   * Decodes an Any identifier using its known field schema, preserving Any when that is the declared type.
   */
  static #decodeId(value: Any, schema: MessageSchema | undefined): unknown {
    return schema === undefined
      ? SubscriptionObservers.#unpackValue(value)
      : schema.typeName === AnySchema.typeName
        ? value
        : AnyPacker.tryUnpack(value, schema);
  }

  /**
   * Decodes the ID from a lifecycle or state change using the observed Entity schema.
   *
   * @param state Observed Entity metadata.
   * @param packed Identifier carried by the Event.
   * @returns The decoded identifier when available.
   */
  static #entityId(state: StandObservedState, packed: Any | undefined): unknown {
    if (packed === undefined) return undefined;
    const schema = SubscriptionObservers.#findField(state.schema, state.idField)?.message;
    return SubscriptionObservers.#unpackValue(packed, schema);
  }

  /**
   * Unpacks a typed Any value when possible, then tries supported protobuf wrapper schemas before
   * returning the original Any.
   */
  static #unpackValue(value: Any, schema?: MessageSchema): unknown {
    if (schema !== undefined) {
      if (schema.typeName === AnySchema.typeName) return value;
      const message = AnyPacker.tryUnpack(value, schema);
      if (message !== undefined) return message;
    }
    for (const decoder of SubscriptionObservers.#valueDecoders) {
      const decoded = decoder(value);
      if (decoded !== undefined) return decoded;
    }
    return value;
  }

  static readonly #valueDecoders = Object.freeze([
    (value: Any) => AnyPacker.tryUnpack(value, StringValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, BoolValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, Int32ValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, UInt32ValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, Int64ValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, UInt64ValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, FloatValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, DoubleValueSchema)?.value,
    (value: Any) => AnyPacker.tryUnpack(value, BytesValueSchema)?.value,
  ]);

  /**
   * Builds a membership key with the same typed comparisons as Entity ID equality.
   *
   * @param value Decoded Entity ID.
   * @param schema Declared message ID schema, when present.
   * @returns A stable key for membership lookup.
   */
  static #idKey(value: unknown, schema?: MessageSchema): unknown {
    if (schema !== undefined && SubscriptionObservers.#isMessage(value))
      return `message:${PackedIdentity.key(AnyPacker.pack(schema, value))}`;
    if (SubscriptionObservers.#isAny(value)) return `any:${PackedIdentity.key(value)}`;
    if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString("hex")}`;
    if (typeof value === "string") return `string:${value}`;
    if (typeof value === "number" && Object.is(value, -0)) return "number:-0";
    return value;
  }

  /**
   * Compares protobuf messages and Any values by wire bytes, byte arrays by contents, and other values with Object.is.
   */
  static #equals(left: unknown, right: unknown, schema?: MessageSchema): boolean {
    if (
      schema !== undefined &&
      SubscriptionObservers.#isMessage(left) &&
      SubscriptionObservers.#isMessage(right)
    ) {
      return PackedIdentity.equal(AnyPacker.pack(schema, left), AnyPacker.pack(schema, right));
    }
    if (SubscriptionObservers.#isAny(left) && SubscriptionObservers.#isAny(right)) {
      return PackedIdentity.equal(left, right);
    }
    if (left instanceof Uint8Array && right instanceof Uint8Array) {
      return SubscriptionObservers.#sameBytes(left, right);
    }
    return Object.is(left, right);
  }

  /**
   * Packs supported Entity identifier values into Any using the state ID field schema or matching protobuf wrapper.
   */
  static #packEntityId(state: StandObservedState, id: unknown): Any | undefined {
    if (SubscriptionObservers.#isAny(id)) return clone(AnySchema, id);
    const field = state.schema.fields.find(
      (candidate) => candidate.name === state.idField || candidate.localName === state.idField,
    );
    if (field?.fieldKind === "message") {
      return SubscriptionObservers.#isMessage(id)
        ? AnyPacker.pack(field.message as MessageSchema, id)
        : undefined;
    }
    if (field?.fieldKind !== "scalar") return undefined;
    return SubscriptionObservers.#packScalarId(field.scalar, id);
  }

  /**
   * Packs an Entity ID with the wrapper prescribed by its declared scalar type.
   *
   * @param scalar The declared ID scalar type.
   * @param id The ID value to pack.
   * @returns The packed ID, or nothing when the value does not match the type.
   */
  static #packScalarId(scalar: ScalarType, id: unknown): Any | undefined {
    if (scalar === ScalarType.STRING && typeof id === "string")
      return AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }));
    if (scalar === ScalarType.BOOL && typeof id === "boolean")
      return AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: id }));
    if (scalar === ScalarType.BYTES && id instanceof Uint8Array)
      return AnyPacker.pack(BytesValueSchema, create(BytesValueSchema, { value: id }));
    if (typeof id === "number") return SubscriptionObservers.#packNumberId(scalar, id);
    if (typeof id === "bigint") return SubscriptionObservers.#packBigIntId(scalar, id);
    return undefined;
  }

  /**
   * Packs a 32-bit or floating-point Entity ID with its declared scalar wrapper.
   *
   * @param scalar The declared ID scalar type.
   * @param id The numeric ID value.
   * @returns The packed ID, or nothing when this is not a numeric scalar type.
   */
  static #packNumberId(scalar: ScalarType, id: number): Any | undefined {
    if (scalar === ScalarType.DOUBLE)
      return AnyPacker.pack(DoubleValueSchema, create(DoubleValueSchema, { value: id }));
    if (scalar === ScalarType.FLOAT)
      return AnyPacker.pack(FloatValueSchema, create(FloatValueSchema, { value: id }));
    if (scalar === ScalarType.UINT32 || scalar === ScalarType.FIXED32)
      return AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: id }));
    if (
      scalar === ScalarType.INT32 ||
      scalar === ScalarType.SINT32 ||
      scalar === ScalarType.SFIXED32
    )
      return AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: id }));
    return undefined;
  }

  /**
   * Packs a 64-bit Entity ID with its declared signedness.
   *
   * @param scalar The declared ID scalar type.
   * @param id The 64-bit ID value.
   * @returns The packed ID, or nothing when this is not a 64-bit scalar type.
   */
  static #packBigIntId(scalar: ScalarType, id: bigint): Any | undefined {
    if (scalar === ScalarType.UINT64 || scalar === ScalarType.FIXED64)
      return AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: id }));
    if (
      scalar === ScalarType.INT64 ||
      scalar === ScalarType.SINT64 ||
      scalar === ScalarType.SFIXED64
    )
      return AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: id }));
    return undefined;
  }

  /**
   * Clones the Event for client delivery and removes command and stacktrace details from rejection context.
   */
  static #cloneClientEvent(event: Event): Event {
    const client = clone(EventSchema, event);
    const rejection = client.context?.rejection;
    if (rejection !== undefined) {
      rejection.command = undefined;
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      rejection.commandMessage = undefined;
      rejection.stacktrace = "";
    }
    return client;
  }

  /**
   * Extracts tenant identity from import or past-message Event origin metadata.
   */
  static #eventTenant(event: Event): TenantId | undefined {
    switch (event.context?.origin.case) {
      case "importContext":
        return event.context.origin.value.tenantId;
      case "pastMessage":
        return event.context.origin.value.actorContext?.tenantId;
      default:
        return undefined;
    }
  }

  /**
   * Returns a defensive clone of an optional tenant identifier.
   */
  static #tenantValue(tenant: TenantId | undefined): TenantId | undefined {
    return tenant === undefined ? undefined : clone(TenantIdSchema, tenant);
  }

  /**
   * Compares tenant IDs using their normalized TenantBoundary keys.
   */
  static #sameTenant(left: TenantId | undefined, right: TenantId): boolean {
    return left !== undefined && TenantBoundary.from(left).key === TenantBoundary.from(right).key;
  }

  /**
   * Checks whether a value is a non-null object with a protobuf message type name.
   */
  static #isMessage(value: unknown): value is Message {
    return typeof value === "object" && value !== null && "$typeName" in value;
  }

  /**
   * Checks whether a protobuf message has the google.protobuf.Any type name.
   */
  static #isAny(value: unknown): value is Any {
    return SubscriptionObservers.#isMessage(value) && value.$typeName === "google.protobuf.Any";
  }

  /**
   * Compares two byte arrays by length and byte content.
   */
  static #sameBytes(left: Uint8Array, right: Uint8Array): boolean {
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
}
