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

import { clone, create } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import type { Any } from "@bufbuild/protobuf/wkt";
import { ChannelIdSchema, ExternalMessageSchema } from "@spine-event-engine/proto";
import type { ChannelId, ExternalMessage } from "@spine-event-engine/proto";
import type {
  ConsumerHandle,
  ExternalMessageConsumer,
  Publisher,
  Subscriber,
  TransportFactory,
} from "../internal/message-channel.js";
import { isCanonicalChannelType } from "../internal/message-channel.js";

/**
 * Provides an in-process typed transport factory for local and test environments.
 */
export class InMemoryTransportFactory implements TransportFactory {
  readonly #state = new MemoryTransportState();

  /**
   * Checks local factory readiness without creating a channel.
   *
   * @returns Completion when the factory remains open.
   */
  initialize(): Promise<void> {
    return this.#state.initialize();
  }

  /**
   * Creates a publisher for a validated channel identity.
   *
   * @param id Identifies the typed channel.
   * @returns A publisher for the channel.
   */
  createPublisher(id: ChannelId): Promise<Publisher> {
    return this.#state.createPublisher(id);
  }

  /**
   * Creates a subscriber for a validated channel identity.
   *
   * @param id Identifies the typed channel.
   * @returns A subscriber for the channel.
   */
  createSubscriber(id: ChannelId): Promise<Subscriber> {
    return this.#state.createSubscriber(id);
  }

  /**
   * Closes this factory idempotently and waits for accepted messages.
   *
   * @returns The shared close completion for all racing callers.
   */
  close(): Promise<void> {
    return this.#state.close();
  }
}

/**
 * Coordinates local publishers and subscribers for one factory lifetime.
 */
class MemoryTransportState {
  readonly #subscribers = new Map<string, Set<MemorySubscriber>>();

  readonly #publishers = new Set<MemoryPublisher>();

  readonly #tails = new Map<string, Promise<void>>();

  readonly #pendingMessages = new Set<Promise<void>>();

  readonly #failures: unknown[] = [];

  #closed = false;

  #close: Promise<void> | undefined;

  /**
   * Checks the local factory state without opening a channel.
   * @returns Completion when the factory remains open.
   */
  initialize(): Promise<void> {
    try {
      this.#assertOpen();
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new Error("Transport initialization failed.", { cause: error }),
      );
    }
  }

  /**
   * Creates and retains a publisher for a channel.
   * @param id Identifies the channel.
   * @returns The new publisher.
   */
  createPublisher(id: ChannelId): Promise<Publisher> {
    return Promise.resolve().then(() => {
      this.#assertOpen();
      const publisher = new MemoryPublisher(copyChannel(id), this);
      this.#publishers.add(publisher);
      return publisher;
    });
  }

  /**
   * Creates and retains a subscriber for a channel.
   * @param id Identifies the channel.
   * @returns The new subscriber.
   */
  createSubscriber(id: ChannelId): Promise<Subscriber> {
    return Promise.resolve().then(() => {
      this.#assertOpen();
      const subscriber = new MemorySubscriber(copyChannel(id), this);
      const group = this.#subscribers.get(subscriber.targetType) ?? new Set<MemorySubscriber>();
      group.add(subscriber);
      this.#subscribers.set(subscriber.targetType, group);
      return subscriber;
    });
  }

  /**
   * Closes the factory after accepted messages and handles settle.
   * @returns Completion after all accepted messages and handles settle.
   */
  close(): Promise<void> {
    if (this.#close) return this.#close;
    this.#closed = true;
    this.#close = this.#closeAll();
    return this.#close;
  }

  /**
   * Closes every retained handle and records all failures.
   * @returns Completion after every retained handle closes.
   */
  async #closeAll(): Promise<void> {
    const publishers = [...this.#publishers];
    const subscribers = [...this.#subscribers.values()].flatMap((group) => [...group]);
    await Promise.allSettled([
      ...publishers.map((publisher) => publisher.close()),
      ...subscribers.map((subscriber) => subscriber.close()),
    ]);
    await this.pendingMessages();
    this.#publishers.clear();
    this.#subscribers.clear();
    if (this.#failures.length > 0)
      throw new AggregateError(this.#failures, "Failed to close in-memory message transport.");
  }

  /**
   * Accepts one copied frame for ordered receiver processing.
   * @param targetType Selects the channel subscribers.
   * @param id Identifies the external message.
   * @param message Contains the external message.
   * @param publisher Publisher accepting the frame.
   */
  enqueue(publisher: MemoryPublisher, targetType: string, id: Any, message: ExternalMessage): void {
    validateFrame(id, message);
    const snapshot = clone(ExternalMessageSchema, message);
    const subscribers = [...(this.#subscribers.get(targetType) ?? [])];
    const receivers = subscribers.flatMap((subscriber) => subscriber.receivers());
    const previous = this.#tails.get(targetType) ?? Promise.resolve();
    const processing = previous.then(async () => {
      const failures: unknown[] = [];
      for (const receive of receivers) {
        try {
          await receive(clone(ExternalMessageSchema, snapshot));
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0)
        throw new AggregateError(failures, "Accepted message processing failed.");
    });
    publisher.track(processing);
    for (const subscriber of subscribers) subscriber.track(processing);
    const settled = processing.then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof AggregateError) this.#failures.push(...(error.errors as unknown[]));
        else this.#failures.push(error);
      },
    );
    this.#tails.set(targetType, settled);
    this.#pendingMessages.add(settled);
    void settled.then(() => {
      this.#pendingMessages.delete(settled);
      if (this.#tails.get(targetType) === settled) this.#tails.delete(targetType);
    });
  }

  /**
   * Waits for the currently accepted message queue.
   * @returns Completion after queued receiver work settles.
   */
  async pendingMessages(): Promise<void> {
    while (this.#pendingMessages.size > 0) await Promise.all([...this.#pendingMessages]);
  }

  /**
   * Removes a publisher after it completes close.
   * @param publisher Publisher that completed its close.
   */
  removePublisher(publisher: MemoryPublisher): void {
    this.#publishers.delete(publisher);
  }

  /**
   * Removes a subscriber after it completes close.
   * @param subscriber Subscriber that completed its close.
   */
  removeSubscriber(subscriber: MemorySubscriber): void {
    const group = this.#subscribers.get(subscriber.targetType);
    if (!group) return;
    group.delete(subscriber);
    if (group.size === 0) this.#subscribers.delete(subscriber.targetType);
  }

  /**
   * Rejects admission after factory close begins.
   */
  #assertOpen(): void {
    if (this.#closed) throw new Error("In-memory message transport is closed.");
  }
}

/**
 * Serializes publication for one local channel.
 */
class MemoryPublisher implements Publisher {
  #closing = false;

  readonly #pendingMessages = new Set<Promise<void>>();

  readonly #failures: unknown[] = [];

  #close: Promise<void> | undefined;

  readonly #targetType: string;

  readonly #factory: MemoryTransportState;

  /**
   * Returns the generated channel identity.
   * @returns The generated channel identity.
   */
  get id(): ChannelId {
    return create(ChannelIdSchema, { targetType: this.#targetType });
  }

  /**
   * Captures the channel and its retaining factory state.
   * @param id Identifies the channel.
   * @param factory Coordinates publications and close.
   */
  constructor(id: ChannelId, factory: MemoryTransportState) {
    this.#targetType = id.targetType;
    this.#factory = factory;
  }

  /**
   * Returns the canonical target type URL.
   * @returns The canonical target type URL.
   */
  get targetType(): string {
    return this.#targetType;
  }

  /**
   * Checks whether close fenced new publications.
   * @returns True after close fences new publications.
   */
  isStale(): boolean {
    return this.#closing;
  }

  /**
   * Publishes a copied external frame into the channel queue.
   * @param id Identifies the external message.
   * @param message Contains the external message.
   * @returns Completion after queue acceptance.
   */
  publish(id: Any, message: ExternalMessage): Promise<void> {
    try {
      if (this.#closing) throw new Error("Message publisher is closed.");
      const copiedId = create(AnySchema, { typeUrl: id.typeUrl, value: new Uint8Array(id.value) });
      const copiedMessage = clone(ExternalMessageSchema, message);
      this.#factory.enqueue(this, this.#targetType, copiedId, copiedMessage);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error("Message publication failed.", { cause: error }),
      );
    }
  }

  /**
   * Records processing accepted through this publisher.
   * @param processing Receiver processing for one message.
   */
  track(processing: Promise<void>): void {
    const settled = processing.then(
      () => undefined,
      (error: unknown) => {
        this.#failures.push(error);
      },
    );
    this.#pendingMessages.add(settled);
    void settled.then(() => {
      this.#pendingMessages.delete(settled);
    });
  }

  /**
   * Closes this publisher after its accepted messages finish processing.
   * @returns Completion after accepted receiver work settles.
   */
  close(): Promise<void> {
    if (this.#close) return this.#close;
    this.#closing = true;
    this.#close = this.#closeAfterDrain();
    return this.#close;
  }

  /**
   * Waits for accepted messages and reports receiver failures.
   * @returns Completion after accepted messages settle.
   */
  async #closeAfterDrain(): Promise<void> {
    try {
      await Promise.all([...this.#pendingMessages]);
      if (this.#failures.length > 0)
        throw new AggregateError(this.#failures, "Accepted message processing failed.");
    } finally {
      this.#factory.removePublisher(this);
    }
  }
}

/**
 * Delivers local channel messages to its registered consumers.
 */
class MemorySubscriber implements Subscriber {
  readonly #consumers = new Set<ExternalMessageConsumer>();

  readonly #pendingMessages = new Set<Promise<void>>();

  #close: Promise<void> | undefined;

  #closed = false;

  readonly #targetType: string;

  readonly #factory: MemoryTransportState;

  /**
   * Returns the generated channel identity.
   * @returns The generated channel identity.
   */
  get id(): ChannelId {
    return create(ChannelIdSchema, { targetType: this.#targetType });
  }

  /**
   * Captures the channel and its retaining factory state.
   * @param id Identifies the channel.
   * @param factory Coordinates subscribers and close.
   */
  constructor(id: ChannelId, factory: MemoryTransportState) {
    this.#targetType = id.targetType;
    this.#factory = factory;
  }

  /**
   * Returns the canonical target type URL.
   * @returns The canonical target type URL.
   */
  get targetType(): string {
    return this.#targetType;
  }

  /**
   * Checks whether this subscriber is closed or lacks consumers.
   * @returns True when closed or without active consumers.
   */
  isStale(): boolean {
    return this.#closed || this.#consumers.size === 0;
  }

  /**
   * Registers one consumer until its returned handle closes.
   * @param consumer Receives matching external messages.
   * @returns A handle for removing the consumer.
   */
  addConsumer(consumer: ExternalMessageConsumer): Promise<ConsumerHandle> {
    return Promise.resolve().then(() => {
      if (this.#closed) throw new Error("Message subscriber is closed.");
      this.#consumers.add(consumer);
      let removed = false;
      return {
        close: () => {
          if (removed) return Promise.resolve();
          removed = true;
          this.#consumers.delete(consumer);
          return Promise.resolve();
        },
      };
    });
  }

  /**
   * Captures current consumers for an accepted frame.
   * @returns Receiver callbacks for the accepted frame.
   */
  receivers(): readonly ExternalMessageConsumer[] {
    return this.#closed ? [] : [...this.#consumers];
  }

  /**
   * Records a message accepted for this subscriber.
   * @param processing Receiver processing for one message.
   */
  track(processing: Promise<void>): void {
    const settled = processing.then(
      () => undefined,
      () => undefined,
    );
    this.#pendingMessages.add(settled);
    void settled.then(() => {
      this.#pendingMessages.delete(settled);
    });
  }

  /**
   * Closes this subscriber after accepted receiver work settles.
   * @returns Completion after accepted receiver work settles.
   */
  close(): Promise<void> {
    if (this.#closed) return this.#close ?? Promise.resolve();
    this.#closed = true;
    this.#consumers.clear();
    this.#factory.removeSubscriber(this);
    return (this.#close = Promise.all([...this.#pendingMessages]).then(() => undefined));
  }
}

function copyChannel(id: ChannelId): ChannelId {
  if (!isCanonicalChannelType(id.targetType))
    throw new Error("Message channel targetType must be a canonical type URL.");
  return create(ChannelIdSchema, { targetType: id.targetType });
}

function validateFrame(id: Any, message: ExternalMessage): void {
  if (!id.typeUrl || id.value.length === 0)
    throw new Error("External message identity must contain a type URL and bytes.");
  const messageId = message.id;
  if (
    messageId === undefined ||
    !message.originalMessage?.typeUrl ||
    !message.boundedContextName?.value
  )
    throw new Error(
      "External message must contain identity, original message, and source context.",
    );
  if (messageId.typeUrl !== id.typeUrl || !bytesEqual(messageId.value, id.value))
    throw new Error("External message identity must match the supplied identity.");
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
