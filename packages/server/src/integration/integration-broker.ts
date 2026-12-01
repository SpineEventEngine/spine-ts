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

import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import type { Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, TypeUrls, type MessageSchema } from "@spine-event-engine/core";
import {
  BoundedContextOnlineSchema,
  ChannelIdSchema,
  ExternalEventsWantedSchema,
  type BoundedContextName,
  type BoundedContextOnline,
  type Event,
  type ExternalEventsWanted,
  type ExternalMessage,
} from "@spine-event-engine/proto";
import type {
  ConsumerHandle,
  Publisher,
  Subscriber,
  TransportFactory,
} from "@spine-event-engine/transport";

import { eventBusAccess, EventBus, isSystemEventSchema } from "../bus/event-bus.js";
// prettier-ignore
import {
  EntityStateChangedSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { emitServerError } from "../server/server-log.js";
import type { ILogLayer } from "loglayer";
import type { EventDispatcher } from "../bus/event-dispatcher.js";
import {
  unpackExternalEvent,
  toExternalEvent,
  wrapBoundedContextOnline,
  wrapExternalEvent,
  wrapExternalEventsWanted,
} from "./external-messages.js";

const onlineType = typeUrl(BoundedContextOnlineSchema);
const wantedType = typeUrl(ExternalEventsWantedSchema);
const stateUpdateType = typeUrl(EntityStateChangedSchema);

/**
 * Coordinates private context-owned integration exchanges.
 *
 * @internal
 */
export class IntegrationBroker {
  // prettier-ignore

  /**
   * Context assembly inputs.
   */
  readonly #input: IntegrationBrokerInput;

  /**
   * Accepted external Event types by origin.
   */
  readonly #wantedByOrigin = new Map<string, ReadonlySet<string>>();

  /**
   * Registered publishers by target type.
   */
  readonly #publishers = new Map<string, DomesticPublisher>();

  /**
   * Active transport resources.
   */
  readonly #resources: Closeable[] = [];

  /**
   * Resources whose close must be retried.
   */
  readonly #retainedCloseables: Closeable[] = [];

  /**
   * Schemas accepted from external contexts.
   */
  readonly #externalSchemas: readonly MessageSchema[];

  /**
   * Entity states whose updates this context takes from other Bounded Contexts.
   */
  readonly #stateUpdateSchemas: readonly MessageSchema[];

  /**
   * Entity state types served by this context.
   */
  readonly #providedStateTypeUrls: ReadonlySet<string>;

  /**
   * Imported Event callbacks still in flight.
   */
  readonly #acceptedCallbacks = new Set<Promise<void>>();

  /**
   * First imported Event delivery failure awaiting close reporting.
   */
  #firstImportFailure: unknown;

  /**
   * Number of imported Event delivery failures awaiting close reporting.
   */
  #importFailureCount = 0;

  /**
   * Serialized lifecycle transition.
   */
  #transition = Promise.resolve();

  /**
   * Pending open transition.
   */
  #open: Promise<void> | undefined;

  /**
   * Pending close transition.
   */
  #close: Promise<void> | undefined;

  /**
   * Whether admission has ended.
   */
  #closed = false;

  /**
   * Whether the empty wanted frame has been published.
   */
  #emptyWantedPublished = false;

  /**
   * Creates an exchange coordinator from context-owned integration resources.
   *
   * @param input Provides the context assembly inputs.
   */
  constructor(input: IntegrationBrokerInput) {
    this.#input = input;
    this.#externalSchemas = Object.freeze(
      [...input.externalEventSchemas].filter(
        (schema, index, schemas) =>
          schemas.findIndex(
            (candidate) => TypeUrls.derive(candidate) === TypeUrls.derive(schema),
          ) === index,
      ),
    );
    this.#stateUpdateSchemas = Object.freeze([
      ...new Map(
        [...(input.stateUpdateSchemas ?? [])].map((schema) => [typeUrl(schema), schema]),
      ).values(),
    ]);
    this.#providedStateTypeUrls = new Set(input.providedStateTypeUrls ?? []);
  }

  /**
   * Starts the three exchanges once; callers share the same readiness promise.
   *
   * @returns Completes when all exchanges are ready.
   */
  open(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("IntegrationBroker is closed."));
    this.#open ??= this.#openOnce();
    return this.#open;
  }

  /**
   * Stops intake, withdraws interests, drains accepted work, and attempts every cleanup.
   *
   * @returns Completes when all retained resources close.
   */
  close(): Promise<void> {
    this.#close ??= this.#closeOnce();
    return this.#close;
  }

  /**
   * Publishes a third-party imported event through this context's private broker.
   *
   * @param event Contains the original event envelope to publish.
   * @returns Completes after publication is accepted or rejects when the broker is closed or the
   * event has no message type URL.
   * @internal
   */
  async publishImported(event: Event): Promise<void> {
    if (this.#closed) throw new Error("IntegrationBroker is closed.");
    const targetType = event.message?.typeUrl;
    if (targetType === undefined || targetType.length === 0) {
      throw new Error("Imported event requires event.message.typeUrl.");
    }
    if (![...this.#wantedByOrigin.values()].some((types) => types.has(targetType))) {
      return;
    }
    const publisher = await this.#input.transportFactory.createPublisher(channel(targetType));
    try {
      const frame = wrapExternalEvent(event, this.#input.contextName);
      await publisher.publish(frame.id, frame);
    } finally {
      await this.#closeEphemeral(publisher);
    }
  }

  async #openOnce(): Promise<void> {
    try {
      const factory = this.#input.transportFactory;
      const status = await this.#attach(factory, onlineType, (message) => this.#onOnline(message));
      this.#resources.push(status);
      const config = await this.#attach(factory, wantedType, (message) => this.#onWanted(message));
      this.#resources.push(config);
      for (const schema of this.#externalSchemas) {
        const targetType = typeUrl(schema);
        this.#resources.push(
          await this.#attach(factory, targetType, (message) => this.#onEvent(message), true),
        );
      }
      for (const schema of this.#wantedStateSchemas()) {
        const targetType = typeUrl(schema);
        this.#resources.push(
          await this.#attach(
            factory,
            targetType,
            (message) => this.#onEvent(message, targetType),
            true,
          ),
        );
      }
      await this.#publishOnline();
      await this.#publishWanted();
    } catch (error) {
      const failures = await closeRetained(this.#resources);
      this.#open = undefined;
      if (failures.length)
        throw new AggregateError([error, ...failures], "IntegrationBroker open failed.");
      throw error;
    }
  }

  async #attach(
    factory: TransportFactory,
    targetType: string,
    consumer: (message: ExternalMessage) => Promise<void>,
    detached = false,
  ): Promise<Closeable> {
    const subscriber = await factory.createSubscriber(channel(targetType));
    try {
      const handle = await subscriber.addConsumer((message) => {
        const accepted = this.#acceptCallback(() => consumer(message));
        if (!detached) return accepted;
        // spine-log-boundary: server.integration_import_failure
        void accepted.catch((error: unknown) => {
          this.#recordImportFailure(message, error);
        });
        return Promise.resolve();
      });
      return new SubscriberResource(subscriber, handle);
    } catch (error) {
      try {
        await subscriber.close();
      } catch (closeError) {
        throw new AggregateError([error, closeError], "Integration subscriber setup failed.");
      }
      throw error;
    }
  }

  #acceptCallback(work: () => Promise<void>): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const accepted = Promise.resolve().then(work);
    this.#acceptedCallbacks.add(accepted);
    void accepted.then(
      () => this.#acceptedCallbacks.delete(accepted),
      () => this.#acceptedCallbacks.delete(accepted),
    );
    return accepted;
  }

  /**
   * Logs an imported Event failure after transport acknowledgement.
   *
   * @param message Failed transport frame.
   * @param error Receiver failure.
   */
  #recordImportFailure(message: ExternalMessage, error: unknown): void {
    if (this.#importFailureCount === 0) this.#firstImportFailure = error;
    this.#importFailureCount += 1;
    if (this.#input.logger !== undefined)
      emitServerError(this.#input.logger, "Imported Event delivery failed.", {
        contextName: this.#input.contextName.value,
        eventType: message.originalMessage?.typeUrl ?? "unknown",
        operation: "external-event-intake",
        reasonCode: "imported_delivery_failed",
      });
  }

  async #onOnline(message: ExternalMessage): Promise<void> {
    if (this.#closed) return;
    const online = unpackOnline(message);
    if (online.context?.value !== message.boundedContextName?.value)
      throw new Error("Malformed integration control message.");
    if (!this.#accepts(online.context)) return;
    await this.#publishWanted();
  }

  async #onWanted(message: ExternalMessage): Promise<void> {
    if (this.#closed) return;
    if (!this.#accepts(message.boundedContextName)) return;
    const wanted = unpackWanted(message);
    const requested = new Set<string>(
      wanted.type.map((entry: { typeUrl: string }) => entry.typeUrl).filter(Boolean),
    );
    const origin = message.boundedContextName.value;
    await this.#enqueueTransition(async () => this.#replaceWanted(origin, requested));
  }

  async #onEvent(message: ExternalMessage, channelType?: string): Promise<void> {
    if (this.#closed) return;
    if (!this.#accepts(message.boundedContextName)) return;
    let decoded: { readonly event: Event; readonly system: boolean };
    try {
      decoded = this.#decodeExternalEvent(message, channelType);
    } catch {
      if (this.#input.logger !== undefined)
        emitServerError(this.#input.logger, "Dropped corrupt external event.", {
          contextName: message.boundedContextName.value,
          eventType: message.originalMessage?.typeUrl ?? "unknown",
          operation: "external-event-intake",
          reasonCode: "corrupt_external_event",
        });
      return;
    }
    if (this.#input.acceptImported?.(decoded.event) === false) return;
    if (decoded.system) {
      if (this.#input.postImportedState === undefined)
        throw new Error("IntegrationBroker requires postImportedState for System Events.");
      await this.#input.postImportedState(decoded.event);
    } else {
      await this.#input.postImported(decoded.event);
    }
  }

  /**
   * Decodes and validates an imported Event against its transport channel.
   *
   * @param message External transport envelope.
   * @param channelType Typed state channel, when used.
   * @returns Imported Event and its System bus routing decision.
   */
  #decodeExternalEvent(
    message: ExternalMessage,
    channelType?: string,
  ): { readonly event: Event; readonly system: boolean } {
    const original = unpackExternalEvent(message);
    const messageTypeUrl = original.message?.typeUrl;
    const stateChannel =
      channelType !== undefined &&
      this.#wantedStateSchemas().some((schema) => typeUrl(schema) === channelType);
    const schema = stateChannel
      ? EntityStateChangedSchema
      : messageTypeUrl === undefined
        ? undefined
        : (eventBusAccess.schema(this.#input.eventBus, messageTypeUrl) ??
          (this.#input.systemEventBus === undefined
            ? undefined
            : eventBusAccess.schema(this.#input.systemEventBus, messageTypeUrl)) ??
          (messageTypeUrl === stateUpdateType ? EntityStateChangedSchema : undefined) ??
          (messageTypeUrl === TypeUrls.derive(StringValueSchema) ? StringValueSchema : undefined));
    if (schema === undefined || original.message === undefined)
      throw new Error("External event message type is not accepted.");
    AnyPacker.unpack(original.message, schema);
    if (stateChannel) {
      const changed = AnyPacker.unpack(original.message, EntityStateChangedSchema);
      if (changed.newState?.typeUrl !== channelType || changed.entity?.typeUrl !== channelType)
        throw new Error("External state update does not match its channel.");
    }
    return {
      event: toExternalEvent(original),
      system: stateChannel || isSystemEventSchema(schema),
    };
  }

  async #replaceWanted(origin: string, next: ReadonlySet<string>): Promise<void> {
    const previous = this.#wantedByOrigin.get(origin) ?? new Set<string>();
    const add = this.#publishersToAdd(origin, next, previous);
    const removals = [...this.#publishers].filter(
      ([type]) => previous.has(type) && !next.has(type) && !this.#wantedElsewhere(type, origin),
    );
    const acquired = await this.#acquirePublishers(add);
    const errors: unknown[] = [];
    for (const [, publisher] of removals) await collect(() => publisher.close(), errors);
    if (errors.length) {
      const failures = await this.#rollbackAcquired(acquired);
      throw new AggregateError([...errors, ...failures], "Failed to remove domestic publisher.");
    }
    this.#wantedByOrigin.set(origin, new Set(next));
    for (const [targetType] of removals) this.#publishers.delete(targetType);
    for (const publisher of acquired) this.#publishers.set(publisher.targetType, publisher);
  }

  /**
   * Selects requested Event and typed state publishers that no other receiver needs.
   *
   * @param origin Requesting Bounded Context name.
   * @param next Latest requested type URLs.
   * @param previous Prior requested type URLs.
   * @returns Publisher targets and their source schemas.
   */
  #publishersToAdd(
    origin: string,
    next: ReadonlySet<string>,
    previous: ReadonlySet<string>,
  ): readonly (readonly [string, MessageSchema, string | undefined])[] {
    return [...next].flatMap((type) => {
      const stateType = this.#providedStateTypeUrls.has(type) ? type : undefined;
      const schema =
        stateType === undefined
          ? (eventBusAccess.schema(this.#input.eventBus, type) ??
            (this.#input.systemEventBus === undefined
              ? undefined
              : eventBusAccess.schema(this.#input.systemEventBus, type)) ??
            (type === stateUpdateType && this.#providedStateTypeUrls.size > 0
              ? EntityStateChangedSchema
              : undefined))
          : EntityStateChangedSchema;
      if (previous.has(type) || this.#wantedElsewhere(type, origin) || schema === undefined)
        return [];
      return [[type, schema, stateType] as const];
    });
  }

  /**
   * Opens requested publishers and rolls them back if acquisition fails.
   *
   * @param add Publisher targets selected from a wanted document.
   * @returns Open publisher adapters.
   */
  async #acquirePublishers(
    add: readonly (readonly [string, MessageSchema, string | undefined])[],
  ): Promise<DomesticPublisher[]> {
    const acquired: DomesticPublisher[] = [];
    try {
      for (const [targetType, schema, stateType] of add) {
        const publisher = await DomesticPublisher.create(
          stateType !== undefined || isSystemEventSchema(schema)
            ? (this.#input.systemEventBus ?? this.#input.eventBus)
            : this.#input.eventBus,
          this.#input.transportFactory,
          targetType,
          this.#input.contextName,
          schema,
          stateType,
        );
        acquired.push(publisher);
      }
    } catch (error) {
      const failures = await this.#rollbackAcquired(acquired);
      if (failures.length)
        throw new AggregateError([error, ...failures], "Integration publisher acquisition failed.");
      throw error;
    }
    return acquired;
  }

  #wantedElsewhere(targetType: string, exceptOrigin: string): boolean {
    return [...this.#wantedByOrigin.entries()].some(
      ([origin, types]) => origin !== exceptOrigin && types.has(targetType),
    );
  }

  async #rollbackAcquired(acquired: readonly DomesticPublisher[]): Promise<unknown[]> {
    const settled = await Promise.all(
      acquired.map(async (publisher) => {
        try {
          await publisher.rollback();
        } catch (reason) {
          return { publisher, reason };
        }
        return undefined;
      }),
    );
    const failures: unknown[] = [];
    for (const failure of settled) {
      if (failure === undefined) continue;
      this.#retainedCloseables.push(failure.publisher);
      failures.push(failure.reason);
    }
    return failures;
  }

  #enqueueTransition(work: () => Promise<void>): Promise<void> {
    const accepted = this.#transition.then(work);
    // spine-log-boundary: server.integration_transition_recovery
    this.#transition = accepted.catch(() => undefined);
    return accepted;
  }

  async #publishOnline(): Promise<void> {
    const publisher = await this.#input.transportFactory.createPublisher(channel(onlineType));
    try {
      const frame = wrapBoundedContextOnline(
        create(BoundedContextOnlineSchema, { context: this.#input.contextName }),
      );
      await publisher.publish(frame.id, frame);
    } finally {
      await this.#closeEphemeral(publisher);
    }
  }

  async #publishWanted(): Promise<void> {
    const types = [
      ...new Set([
        ...this.#externalSchemas.map(typeUrl),
        ...this.#wantedStateSchemas().map(typeUrl),
      ]),
    ].sort();
    const publisher = await this.#input.transportFactory.createPublisher(channel(wantedType));
    try {
      const frame = wrapExternalEventsWanted(
        create(ExternalEventsWantedSchema, { type: types.map((typeUrl) => ({ typeUrl })) }),
        this.#input.contextName,
      );
      await publisher.publish(frame.id, frame);
    } finally {
      await this.#closeEphemeral(publisher);
    }
  }

  /**
   * Uses the broad System Event channel when the context takes all state updates.
   *
   * @returns State schemas that need individual transport channels.
   */
  #wantedStateSchemas(): readonly MessageSchema[] {
    return this.#externalSchemas.some((schema) => typeUrl(schema) === stateUpdateType)
      ? []
      : this.#stateUpdateSchemas;
  }

  #accepts(
    origin: BoundedContextName | undefined,
  ): origin is BoundedContextName & { readonly value: string } {
    const value = origin?.value;
    return Boolean(
      value &&
      value !== this.#input.contextName.value &&
      value !== this.#input.pairedContextName?.value,
    );
  }

  async #closeOnce(): Promise<void> {
    this.#closed = true;
    const errors: unknown[] = [];
    const opening = this.#open;
    if (opening !== undefined) await collect(() => opening, errors);
    await Promise.allSettled([...this.#acceptedCallbacks]);
    if (this.#importFailureCount > 0) {
      errors.push(
        new Error(`${String(this.#importFailureCount)} imported Event deliveries failed.`, {
          cause: this.#firstImportFailure,
        }),
      );
      this.#firstImportFailure = undefined;
      this.#importFailureCount = 0;
    }
    await this.#transition;
    await collect(() => this.#publishEmptyWanted(), errors);
    const publisherFailures = await closeRetained(this.#retainedCloseables);
    errors.push(...publisherFailures);
    for (const [type, publisher] of this.#publishers) {
      const failures: unknown[] = [];
      await collect(() => publisher.close(), failures);
      if (failures.length === 0) this.#publishers.delete(type);
      else errors.push(...failures);
    }
    errors.push(...(await closeRetained(this.#resources)));
    if (errors.length) {
      this.#close = undefined;
      throw new AggregateError(errors, "IntegrationBroker close failed.");
    }
  }

  async #publishEmptyWanted(): Promise<void> {
    if (this.#emptyWantedPublished) return;
    const publisher = await this.#input.transportFactory.createPublisher(channel(wantedType));
    try {
      const frame = wrapExternalEventsWanted(
        create(ExternalEventsWantedSchema),
        this.#input.contextName,
      );
      await publisher.publish(frame.id, frame);
      this.#emptyWantedPublished = true;
    } finally {
      await this.#closeEphemeral(publisher);
    }
  }

  async #closeEphemeral(publisher: Publisher): Promise<void> {
    try {
      await publisher.close();
    } catch (error) {
      this.#retainedCloseables.push(publisher);
      throw error;
    }
  }
}

/**
 * Provides the minimal context-assembly handoff; it is not a public application API.
 *
 * @internal
 */
export interface IntegrationBrokerInput {
  // prettier-ignore

  /**
   * Name of the owning bounded context.
   */
  readonly contextName: BoundedContextName;

  /**
   * Optional system context whose frames share this broker's transport.
   */
  readonly pairedContextName?: BoundedContextName;

  /**
   * Transport resource factory owned by the context environment.
   */
  readonly transportFactory: TransportFactory;

  /**
   * Receives diagnostics for corrupt imported Event frames.
   */
  readonly logger?: ILogLayer;

  /**
   * Local EventBus used for domestic publication and schema lookup.
   */
  readonly eventBus: EventBus;

  /**
   * Local System Event Bus that emits Entity state updates.
   */
  readonly systemEventBus?: EventBus;

  /**
   * Entity state schemas accepted from other Bounded Contexts.
   */
  readonly stateUpdateSchemas?: Iterable<MessageSchema>;

  /**
   * State type URLs served by this Bounded Context.
   */
  readonly providedStateTypeUrls?: Iterable<string>;

  /**
   * Schemas whose external event channels this context consumes.
   */
  readonly externalEventSchemas: Iterable<MessageSchema>;

  /**
   * Checks whether an imported Event can enter this Bounded Context's tenant mode.
   *
   * @param event Decoded imported Event.
   * @returns Whether local Event admission should run.
   */
  readonly acceptImported?: (event: Event) => boolean;

  /**
   * Posts a validated imported Event through the owning context.
   *
   * @param event Provides the imported Event.
   * @returns Completes when the context has accepted the Event.
   */
  readonly postImported: (event: Event) => Promise<void>;

  /**
   * Posts an imported System Event, including a state update, on the local System Event Bus.
   *
   * @param event Imported System Event.
   * @returns Completion after local System Event dispatch.
   */
  readonly postImportedState?: (event: Event) => Promise<void>;
}

/**

 * Connects domestic Events to an external publisher.

 */
class DomesticPublisher implements Closeable {
  // prettier-ignore

  /**
   * External Event type accepted by this publisher.
   */
  readonly targetType: string;

  /**
   * Domestic Event bus.
   */
  readonly #eventBus: EventBus;

  /**
   * Registered Event dispatcher.
   */
  readonly #dispatcher: EventDispatcher;

  /**
   * External transport publisher.
   */
  readonly #publisher: Publisher;

  /**
   * Whether the dispatcher has been removed.
   */
  #detached = false;

  /**
   * Connects a publisher to a domestic dispatcher.
   *
   * @param eventBus Domestic Event bus.
   * @param publisher External transport publisher.
   * @param targetType Accepted external Event type.
   * @param origin Source context name.
   * @param schema Generated Event schema.
   * @param stateType Entity state type for a typed state channel, when present.
   */
  private constructor(
    eventBus: EventBus,
    publisher: Publisher,
    targetType: string,
    origin: BoundedContextName,
    schema: MessageSchema,
    stateType?: string,
  ) {
    this.#eventBus = eventBus;
    this.#publisher = publisher;
    this.targetType = targetType;
    this.#dispatcher = {
      messageSchemas: () => [schema],
      takesEventsOfOtherContexts: () => false,
      dispatch: async (event) => {
        if (event.context?.external === true) return;
        if (stateType !== undefined) {
          const changed =
            event.message === undefined
              ? undefined
              : AnyPacker.tryUnpack(event.message, EntityStateChangedSchema);
          if (changed?.newState?.typeUrl !== stateType || changed.entity?.typeUrl !== stateType)
            return;
        }
        const frame = wrapExternalEvent(event, origin);
        await publisher.publish(frame.id, frame);
      },
    };
  }

  /**
   * Creates and registers a publisher for the Event type.
   *
   * @param eventBus Domestic Event bus.
   * @param factory External transport factory.
   * @param targetType Accepted external Event type.
   * @param origin Source context name.
   * @param schema Generated Event schema.
   * @param stateType Entity state type for a typed state channel, when present.
   * @returns Registered publisher.
   */
  static async create(
    eventBus: EventBus,
    factory: TransportFactory,
    targetType: string,
    origin: BoundedContextName,
    schema: MessageSchema,
    stateType?: string,
  ): Promise<DomesticPublisher> {
    const publisher = await factory.createPublisher(channel(targetType));
    const domestic = new DomesticPublisher(
      eventBus,
      publisher,
      targetType,
      origin,
      schema,
      stateType,
    );
    eventBus.register(domestic.#dispatcher);
    return domestic;
  }

  /**
   * Closes the publisher and removes its dispatcher.
   *
   * @returns Completion after transport close.
   */
  async close(): Promise<void> {
    await this.#publisher.close();
    this.#detach();
  }

  /**
   * Removes the dispatcher and closes a partially acquired publisher.
   *
   * @returns Completion after rollback.
   */
  async rollback(): Promise<void> {
    this.#detach();
    await this.#publisher.close();
  }

  /**

   * Removes the registered dispatcher once.

   */
  #detach(): void {
    if (this.#detached) return;
    this.#detached = true;
    eventBusAccess.unregister(this.#eventBus, this.#dispatcher);
  }
}

interface Closeable {
  /**
   * Closes a retained integration resource.
   *
   * @returns Completion after close.
   */
  close(): Promise<void>;
}

/**
 * Holds a subscriber and its consumer handle for joint close.
 */
class SubscriberResource implements Closeable {
  /**
   * Creates a subscriber resource with its consumer handle.
   *
   * @param subscriber External transport subscriber.
   * @param handle Registered consumer handle.
   */
  constructor(
    readonly subscriber: Subscriber,
    readonly handle: ConsumerHandle,
  ) {}

  /**
   * Closes both subscriber resources and reports their failures.
   *
   * @returns Completion after both close attempts.
   */
  async close(): Promise<void> {
    const errors: unknown[] = [];
    await collect(() => this.handle.close(), errors);
    await collect(() => this.subscriber.close(), errors);
    if (errors.length) throw new AggregateError(errors, "Integration subscriber close failed.");
  }
}
async function closeRetained(resources: Closeable[]): Promise<unknown[]> {
  const settled = await Promise.allSettled(resources.map((resource) => resource.close()));
  const retained = resources.filter((_, index) => settled[index]?.status === "rejected");
  resources.splice(0, resources.length, ...retained);
  const failures: unknown[] = [];
  for (const result of settled) if (result.status === "rejected") failures.push(result.reason);
  return failures;
}
async function collect(work: () => Promise<void>, errors: unknown[]): Promise<void> {
  try {
    await work();
  } catch (error) {
    errors.push(error);
  }
}
function channel(targetType: string) {
  return create(ChannelIdSchema, { targetType });
}
function typeUrl(schema: MessageSchema): string {
  return TypeUrls.derive(schema);
}
function unpackOnline(message: ExternalMessage): BoundedContextOnline {
  const originalMessage = controlPayload(BoundedContextOnlineSchema, message);
  try {
    return AnyPacker.unpack(originalMessage, BoundedContextOnlineSchema);
  } catch {
    throw new Error("Malformed integration control message.");
  }
}
function unpackWanted(message: ExternalMessage): ExternalEventsWanted {
  try {
    return AnyPacker.unpack(
      controlPayload(ExternalEventsWantedSchema, message),
      ExternalEventsWantedSchema,
    );
  } catch {
    throw new Error("Malformed integration control message.");
  }
}
function controlPayload(schema: MessageSchema, message: ExternalMessage): Any {
  const originalMessage = message.originalMessage;
  if (
    !message.boundedContextName?.value ||
    originalMessage?.typeUrl !== typeUrl(schema) ||
    !isControlIdentity(message.id)
  )
    throw new Error("Malformed integration control message.");
  return originalMessage;
}

function isControlIdentity(identity: Any | undefined): boolean {
  if (identity?.typeUrl !== typeUrl(StringValueSchema)) return false;
  try {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      AnyPacker.unpack(identity, StringValueSchema).value,
    );
  } catch {
    return false;
  }
}
