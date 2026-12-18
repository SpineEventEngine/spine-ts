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

import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS,
  SUBSCRIPTION_RECONCILIATION_MS,
  SubscriptionCleanupRetry,
} from "@spine-event-engine/core/spi/subscription-lifecycle";
import {
  ReaderIdentities,
  snapshotTrustedReader,
  type ReaderIdentity,
  type TrustedReaderContext,
} from "@spine-event-engine/core/spi/trusted-reader";
import { ActorContextSchema, TenantIdSchema, type ActorContext } from "@spine-event-engine/proto";
import {
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import type { ILogLayer } from "loglayer";
import type {
  AuthorizedRequestContext,
  AuthorizationPolicy,
  Clock,
  ContextResolver,
  IncomingRequest,
  RequestCredential,
  TransportRequestContext,
} from "../index.js";
import type { GatewayAdmission } from "../gateway/index.js";
import { IncomingRequests, SourceRequests } from "../request/index.js";

declare const setTimeout: (callback: () => void, milliseconds: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

/**
 * Lifecycle of an admitted subscription binding.
 */
type BindingState = "inactive" | "active" | "cancelling" | "closed";

/**
 * Captured definition, reader, expiry, and serialized work for one subscription.
 */
interface Binding {
  readonly definition: Uint8Array;
  readonly context: ActorContext;
  readonly reader: ReaderIdentity;
  readonly expiresAtMs: number | undefined;
  state: BindingState;
  controller: AbortController;
  tail: Promise<void>;
  effectTail: Promise<void>;
  pending: number;
  expiring: boolean;
  cancelRequested: boolean;
}

/**
 * Owned raw Topic protobuf bytes for the `SubscriptionService.Subscribe` RPC. The gateway copies them on admission.
 */
export interface SubscriptionTopicWire {
  // prettier-ignore

  /**
   * Identifies raw bytes as a subscription topic.
   */
  readonly kind: "subscription-topic";

  /**
   * Carries the owned serialized topic.
   */
  readonly bytes: Uint8Array;
}

/**
 * Owned raw Subscription protobuf bytes for the public Activate and Cancel RPCs.
 * The gateway copies them on admission.
 */
export interface PublicSubscriptionWire {
  // prettier-ignore

  /**
   * Identifies raw bytes as a public subscription.
   */
  readonly kind: "public-subscription";

  /**
   * Carries the owned serialized subscription.
   */
  readonly bytes: Uint8Array;

  /**
   * Verified invocation reader, attached only by trusted gateway infrastructure.
   */
  readonly reader?: TrustedReaderContext;
}

/**
 * Owned serialized public update bytes admitted by the B4 relay.
 */
export interface SubscriptionUpdateWire {
  // prettier-ignore

  /**
   * Identifies raw bytes as a public update.
   */
  readonly kind: "subscription-update";

  /**
   * Carries the owned serialized update.
   */
  readonly bytes: Uint8Array;
}

/**
 * Delivers one public update to an asynchronous stream.
 * @param update Supplies the copied public update.
 * @returns Completes after the update is handled.
 */
export type SubscriptionUpdateSink = (update: SubscriptionUpdateWire) => Promise<void>;

/**
 * Trusted-infrastructure-only raw backend envelope.
 * It is never returned in a gateway result or decoded browser result.
 */
export interface BackendSubscriptionEnvelope {
  // prettier-ignore

  /**
   * Identifies raw bytes as a trusted backend envelope.
   */
  readonly kind: "backend-subscription-envelope";

  /**
   * Carries the owned serialized backend envelope.
   */
  readonly bytes: Uint8Array;

  /**
   * Verified reader for the native child, retained only by trusted infrastructure.
   */
  readonly reader?: TrustedReaderContext;
}

/**
 * Standard event-capable cancellation signal supplied to every backend callback.
 */
export type SubscriptionAbortSignal = AbortSignal;

/**
 * Processes a fresh canonical subscription definition copy.
 *
 * @param definition Supplies the copied canonical subscription definition.
 * @param signal Cancels the backend effect.
 * @returns Completes after the backend effect ends.
 */
export type OnSubscriptionDefinition = (
  definition: PublicSubscriptionWire,
  signal: SubscriptionAbortSignal,
) => Promise<void>;

/**
 * Opaque result of an ownership transition.
 */
export interface SubscriptionBindingTransition {
  // prettier-ignore

  /**
   * Identifies the ownership transition outcome.
   */
  readonly kind: "activated" | "closed" | "denied";
}

/**
 * Subscription request kind admitted by the Gateway.
 */
type SubscriptionOperation = "subscribe" | "activate" | "cancel";

/**
 * Verified subscription request awaiting a binding transition.
 */
interface PreparedOperation {
  readonly source: Extract<IncomingRequest, { readonly kind: SubscriptionOperation }>;
  readonly context: ActorContext;
  readonly reader: TrustedReaderContext;
  readonly expiresAtMs: number | undefined;
  readonly nowMs: number;
  readonly invalidated?: AbortSignal;
}

/**
 * Session facts retained only while the Gateway prepares one operation.
 */
interface GatewaySession {
  readonly principal: Parameters<AuthorizationPolicy["authorize"]>[0];
  readonly expiresAt?: { readonly seconds: bigint; readonly nanos: number };
  readonly invalidated?: AbortSignal;
}

/**
 * Optional B3 operation limits. Every supplied value must be a positive safe integer.
 */
export interface SubscriptionGatewayLimits {
  // prettier-ignore

  /**
   * Limits admitted public request bytes.
   */
  readonly maxRequestBytes?: number;

  /**
   * Limits each ephemeral native backend envelope.
   */
  readonly maxBackendEnvelopeBytes?: number;

  /**
   * Limits queued work per binding.
   */
  readonly pendingOperationLimit?: number;

  /**
   * Limits finite backend operations and setup in milliseconds; it never limits an acknowledged active callback.
   */
  readonly operationTimeoutMs?: number;

  /**
   * Limits shutdown cleanup duration in milliseconds.
   */
  readonly shutdownTimeoutMs?: number;
}

/**
 * Trusted infrastructure store for logical subscription ownership. Results expose only transition state;
 * canonical definitions enter at creation and reach only the gateway-supplied transition callback as copies.
 */
export interface SubscriptionBindings {
  // prettier-ignore

  /**
   * Creates and retains an inactive canonical subscription from a trusted topic.
   *
   * @param input Supplies the rewritten trusted topic and expiry.
   * @returns Returns the retained public subscription wire.
   */
  create(input: {
    readonly topic: SubscriptionTopicWire;
    readonly whenExpires?: number;
    readonly reader: ReaderIdentity;
  }): Promise<PublicSubscriptionWire>;

  /**
   * Activates an owned logical binding.
   *
   * @param input Supplies trusted context and the definition callback.
   * @returns Returns the ownership transition outcome.
   */
  activate(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;

    /**
     * Active-effect cancellation signal. A pre-aborted signal starts no backend work.
     */
    readonly signal: AbortSignal;
  }): Promise<SubscriptionBindingTransition>;

  /**
   * Cancels an owned logical binding.
   *
   * @param input Supplies ownership facts and the definition callback.
   * @returns Returns the ownership transition outcome.
   */
  cancel(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;
  }): Promise<SubscriptionBindingTransition>;

  /**
   * Removes bindings expired at the supplied time.
   *
   * @param nowMs Supplies the current time in milliseconds.
   * @returns Completes after expired bindings are removed.
   */
  purgeExpired(nowMs: number): Promise<void>;

  /**
   * Restores active durable definitions after a Gateway restart when supported.
   * Implementations without durable storage may omit this operation.
   *
   * @param input Supplies the restart time and logical-definition callback.
   * @returns Completes after all live definitions have been restored.
   */
  recoverActive?(input: {
    readonly nowMs: number;

    /**
     * Restores one definition and its expiry.
     *
     * @param definition Supplies the retained public subscription.
     * @param whenExpires Supplies its expiry in epoch milliseconds.
     * @returns Completes after the definition is restored.
     */
    readonly onDefinition: (
      definition: PublicSubscriptionWire,
      whenExpires: number,
    ) => Promise<void>;
  }): Promise<void>;

  /**
   * Closes all retained bindings.
   *
   * @returns Completes after retained bindings close.
   */
  close(): Promise<void>;
}

/**
 * In-memory reference store. It serializes transitions, copies all ingress/egress bytes, and makes close terminal.
 */
export class InMemorySubscriptionBindings implements SubscriptionBindings {
  readonly #bindings = new Map<string, Binding>();

  readonly #nextId: () => string;

  readonly #disposeCallback: OnSubscriptionDefinition;

  readonly #expiryRetry: SubscriptionCleanupRetry;

  #closed = false;

  readonly #limits: SubscriptionGatewayLimits;

  /**
   * Creates the in-memory binding store.
   *
   * @param options Supplies identifiers, process limits, and disposal behavior.
   */
  constructor(options: {
    readonly nextId: () => string;
    readonly limits?: SubscriptionGatewayLimits;
    readonly dispose: OnSubscriptionDefinition;
  }) {
    this.#nextId = options.nextId;
    this.#limits = SubscriptionGatewayValues.limits(options.limits);
    this.#disposeCallback = options.dispose;
    this.#expiryRetry = new SubscriptionCleanupRetry((cutoff) => this.purgeExpired(cutoff));
  }

  /**
   * Returns the number of retained private bindings for lifecycle observability.
   *
   * @returns Returns the retained binding count.
   */
  get size(): number {
    return this.#bindings.size;
  }

  /**
   * Removes already-expired logical bindings without a background timer.
   *
   * @param nowMs Supplies the current time in milliseconds.
   * @returns Completes after expired envelopes are removed.
   */
  purgeExpired(nowMs: number): Promise<void> {
    for (const [id, binding] of this.#bindings)
      if (binding.expiresAtMs !== undefined && binding.expiresAtMs <= nowMs)
        this.#expire(id, binding);
    return Promise.resolve();
  }

  /**
   * Closes the store by aborting work and waiting for cleanup.
   * Cooperative callbacks allow cleanup to complete before this method resolves.
   * When `shutdownTimeoutMs` is supplied, non-cooperative callbacks cause an
   * `AggregateError` after that interval; disposal remains queued until they settle.
   *
   * @returns Completes after cleanup, or rejects with an AggregateError.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#expiryRetry.close();
    const closing = [...this.#bindings.entries()];
    for (const [, binding] of closing) binding.controller.abort();
    const results = await Promise.allSettled(
      closing.map(([id, binding]) => this.#waitForShutdown(this.#disposeAfterWork(id, binding))),
    );
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result): unknown => result.reason);
    if (failures.length > 0)
      throw new AggregateError(failures, "subscription shutdown cleanup failed");
  }

  /**
   * Creates an inactive binding from a trusted rewritten topic.
   *
   * @param input Supplies the topic and expiry.
   * @returns Returns the retained public subscription wire.
   */
  create(input: {
    readonly topic: SubscriptionTopicWire;
    readonly whenExpires?: number;
    readonly reader: ReaderIdentity;
  }): Promise<PublicSubscriptionWire> {
    try {
      if (this.#closed) throw new Error("subscription bindings are closed");
      const id = this.#nextId();
      if (id.length === 0 || this.#bindings.has(id))
        throw new Error("subscription ID must be unique");
      const topic = fromBinary(TopicSchema, input.topic.bytes);
      if (topic.context === undefined) throw new Error("subscription topic has no trusted context");
      const wire = SubscriptionGatewayValues.subscribed(id, input.topic.bytes);
      if (wire.kind !== "subscribed") throw new Error("subscription wire creation failed");
      this.#bindings.set(id, {
        definition: wire.wire.bytes.slice(),
        context: clone(ActorContextSchema, topic.context),
        reader: input.reader,
        expiresAtMs: input.whenExpires,
        state: "inactive",
        controller: new AbortController(),
        tail: Promise.resolve(),
        effectTail: Promise.resolve(),
        pending: 0,
        expiring: false,
        cancelRequested: false,
      });
      return Promise.resolve(SubscriptionGatewayValues.copyPublic(wire.wire));
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error("subscription binding creation failed"),
      );
    }
  }

  /**
   * Activates only an owned inactive binding and restores retry state after callback failure.
   *
   * @param input Supplies ownership facts and the backend callback.
   * @returns Returns the ownership transition outcome.
   */
  async activate(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;
    readonly signal: AbortSignal;
  }): Promise<SubscriptionBindingTransition> {
    if (input.signal.aborted) return { kind: "denied" };
    if (this.#precheck(input) !== "owned") return { kind: "denied" };
    return this.#coordinate(input.id, async () => {
      const binding = await this.#owned(input);
      if (input.signal.aborted || binding?.state !== "inactive") return { kind: "denied" };
      binding.state = "active";
      binding.controller = new AbortController();

      /**
       * Cancels this activation when the caller aborts.
       */
      const abort = () => {
        binding.controller.abort();
      };
      input.signal.addEventListener("abort", abort, { once: true });
      try {
        await this.#runActiveEffect(binding, input.onDefinition);
      } catch (error) {
        if (binding.cancelRequested) return { kind: "activated" };
        binding.state = "inactive";
        throw error;
      } finally {
        input.signal.removeEventListener("abort", abort);
      }
      return { kind: "activated" };
    });
  }

  /**
   * Cancels an owned binding and retains retry state after failed cleanup.
   *
   * @param input Supplies ownership facts and the backend callback.
   * @returns Returns the ownership transition outcome.
   */
  async cancel(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
    readonly onDefinition: OnSubscriptionDefinition;
  }): Promise<SubscriptionBindingTransition> {
    const admission = this.#precheck(input);
    if (admission === "absent") return { kind: "closed" };
    if (admission !== "owned") return { kind: "denied" };
    const active = this.#bindings.get(input.id);
    if (active?.state === "active") {
      active.cancelRequested = true;
      active.controller.abort();
    }
    return this.#coordinate(input.id, async () => {
      const binding = await this.#owned(input);
      if (binding === undefined) return { kind: "closed" };
      if (binding.state === "closed") return { kind: "closed" };
      binding.state = "cancelling";
      binding.controller = new AbortController();
      await this.#runEffect(binding, input.onDefinition);
      this.#dispose(input.id, binding);
      return { kind: "closed" };
    });
  }

  /**
   * Checks whether the retained binding still matches its current ID slot.
   *
   * @param input Retained binding and current lifecycle state.
   * @returns Whether this binding is still current.
   */ #owned(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
  }): Promise<Binding | undefined> {
    const binding = this.#bindings.get(input.id);
    if (binding === undefined) return Promise.resolve(undefined);
    if (binding.expiresAtMs !== undefined && binding.expiresAtMs <= input.nowMs) {
      this.#expire(input.id, binding);
      return Promise.resolve(undefined);
    }
    return SubscriptionGatewayValues.contextsEqual(binding.context, input.context) &&
      ReaderIdentities.matches(binding.reader, input.reader)
      ? Promise.resolve(binding)
      : Promise.resolve(undefined);
  }

  /**
   * Checks retained binding state before an asynchronous effect.
   *
   * @param input Retained binding and current lifecycle state.
   * @returns Whether the effect may proceed.
   */ #precheck(input: {
    readonly id: string;
    readonly context: ActorContext;
    readonly reader: ReaderIdentity;
    readonly nowMs: number;
  }): "owned" | "absent" | "denied" {
    const binding = this.#bindings.get(input.id);
    if (binding === undefined) return "absent";
    if (
      !SubscriptionGatewayValues.contextsEqual(binding.context, input.context) ||
      !ReaderIdentities.matches(binding.reader, input.reader)
    )
      return "denied";
    if (
      binding.expiring ||
      (binding.expiresAtMs !== undefined && binding.expiresAtMs <= input.nowMs)
    ) {
      this.#expire(input.id, binding);
      return "denied";
    }
    return "owned";
  }

  /**
   * Expires one retained binding only if it is still current.
   *
   * @param id The stable identifier for this record.
   * @param binding Retained subscription binding.
   */ #expire(id: string, binding: Binding): void {
    if (binding.expiring || this.#bindings.get(id) !== binding) return;
    binding.expiring = true;
    binding.controller.abort();
    // spine-log-boundary: auth.subscription_expiry_cleanup
    void this.#disposeAfterWork(id, binding).catch(() => {
      if (this.#bindings.get(id) === binding) {
        binding.expiring = false;
        if (binding.expiresAtMs !== undefined) this.#expiryRetry.retry(binding.expiresAtMs);
      }
    });
  }

  /**
   * Clears retained definition bytes and releases binding state.
   *
   * @param id The stable identifier for this record.
   * @param binding Retained subscription binding.
   */ #dispose(id: string, binding: Binding): void {
    binding.definition.fill(0);
    binding.state = "closed";
    this.#bindings.delete(id);
  }

  /**
   * Starts one retained definition effect and tracks its completion.
   *
   * @param binding Retained subscription binding.
   * @param callback Definition or lifecycle callback.
   * @returns Completion after the operation settles.
   */ async #runEffect(binding: Binding, callback: OnSubscriptionDefinition): Promise<void> {
    const effect = this.#startEffect(binding, callback);
    await SubscriptionGatewayValues.withTimeout(
      effect,
      this.#limits.operationTimeoutMs,
      binding.controller,
    );
  }

  /**
   * Runs a retained binding effect while observing cancellation.
   *
   * @param binding Retained subscription binding.
   * @param callback Definition or lifecycle callback.
   * @returns Completion after the operation settles.
   */ async #runActiveEffect(binding: Binding, callback: OnSubscriptionDefinition): Promise<void> {
    let observeAbort = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      observeAbort = () => {
        resolve("aborted");
      };
      binding.controller.signal.addEventListener("abort", observeAbort, { once: true });
    });
    try {
      if (binding.controller.signal.aborted) throw new Error("subscription operation aborted");
      const effect = this.#startEffect(binding, callback);
      const result = await Promise.race([effect.then(() => "settled" as const), aborted]);
      if (result === "settled" || binding.cancelRequested) return;
    } finally {
      binding.controller.signal.removeEventListener("abort", observeAbort);
    }
    throw new Error("subscription operation aborted");
  }

  /**
   * Builds the public definition callback effect for a retained binding.
   *
   * @param binding Retained subscription binding.
   * @param callback Definition or lifecycle callback.
   * @returns Completion after the operation settles.
   */ #startEffect(binding: Binding, callback: OnSubscriptionDefinition): Promise<void> {
    const definition = SubscriptionGatewayValues.copyPublic({
      kind: "public-subscription",
      bytes: binding.definition,
    });
    let effect: Promise<void>;
    try {
      effect = Promise.resolve(callback(definition, binding.controller.signal));
    } catch (error) {
      effect = Promise.reject(
        error instanceof Error
          ? error
          : new Error("Subscription backend callback threw a non-Error value.", { cause: error }),
      );
    }
    // spine-log-boundary: auth.subscription_effect_settlement
    const settled = effect.then(
      () => undefined,
      () => undefined,
    );
    binding.effectTail = binding.effectTail.then(() => settled);
    void settled.then(() => definition.bytes.fill(0));
    return effect;
  }

  /**
   * Waits for active callback work before clearing a binding.
   *
   * @param id The stable identifier for this record.
   * @param binding Retained subscription binding.
   * @returns Completion after the operation settles.
   */ #disposeAfterWork(id: string, binding: Binding): Promise<void> {
    const cleanup = binding.tail
      .then(() => binding.effectTail)
      .then(() => this.#disposeWithCallback(id, binding));
    // spine-log-boundary: auth.subscription_cleanup_tail
    binding.tail = cleanup.catch(() => undefined);
    // spine-log-boundary: auth.subscription_cleanup_observer
    void cleanup.catch(() => undefined);
    return cleanup;
  }

  /**
   * Waits for accepted binding effects before disposal.
   *
   * @param cleanup Resource cleanup operation.
   * @returns Completion after the operation settles.
   */ #waitForShutdown(cleanup: Promise<void>): Promise<void> {
    return SubscriptionGatewayValues.withTimeout(
      cleanup,
      this.#limits.shutdownTimeoutMs,
      new AbortController(),
    );
  }

  /**
   * Detaches a retained binding and invokes its cleanup callback.
   *
   * @param id The stable identifier for this record.
   * @param binding Retained subscription binding.
   * @returns Completion after the operation settles.
   */ async #disposeWithCallback(id: string, binding: Binding): Promise<void> {
    if (this.#bindings.get(id) !== binding) return;
    const definition = SubscriptionGatewayValues.copyPublic({
      kind: "public-subscription",
      bytes: binding.definition,
    });
    const controller = new AbortController();
    try {
      await SubscriptionGatewayValues.withTimeout(
        this.#disposeCallback(definition, controller.signal),
        this.#limits.shutdownTimeoutMs,
        controller,
      );
      this.#dispose(id, binding);
    } finally {
      definition.bytes.fill(0);
    }
  }

  /**
   * Serializes a logical binding operation behind its current tail.
   *
   * @typeParam T The operation result.
   * @param id The logical subscription identifier.
   * @param operation The operation to serialize.
   * @returns The operation result after preceding work settles.
   */
  async #coordinate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const binding = this.#bindings.get(id);
    if (binding === undefined) return operation();
    if (
      this.#limits.pendingOperationLimit !== undefined &&
      binding.pending > this.#limits.pendingOperationLimit
    )
      throw new Error("binding-busy");
    binding.pending++;
    const previous = binding.tail;
    let release: () => void = () => undefined;
    binding.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.#closed) throw new Error("subscription bindings are closed");
      return await operation();
    } finally {
      binding.pending--;
      release();
    }
  }
}

/**
 * Admission input for one of the three SubscriptionService RPCs.
 * `wire` is copied immediately and credential is never forwarded.
 */
export interface SubscriptionGatewayRequest {
  // prettier-ignore

  /**
   * Identifies the receiving RPC service.
   */
  readonly service: string;

  /**
   * Identifies the invoked RPC method.
   */
  readonly method: string;

  /**
   * Carries copied public request bytes.
   */
  readonly wire: SubscriptionTopicWire | PublicSubscriptionWire;

  /**
   * Carries the credential used for this admission.
   */
  readonly credential?: RequestCredential | undefined;

  /**
   * Carries allowlisted transport facts.
   */
  readonly transport: TransportRequestContext;

  /**
   * B4 public update admission seam; ignored for Subscribe and Cancel.
   */
  readonly updates?: SubscriptionUpdateSink;

  /**
   * B4 downstream cancellation signal, copied only as a control capability.
   */
  readonly signal?: AbortSignal;
}

/**
 * B4-mappable backend seam.
 * It receives copied wire values and requires cleanup of every backend subscription.
 */
export interface SubscriptionCreator {
  // prettier-ignore

  /**
   * Creates one per-node native subscription.
   *
   * @param request Supplies the copied canonical subscription definition.
   * @param signal Cancels the backend operation.
   * @returns Returns the trusted backend envelope.
   */
  subscribe(
    request: PublicSubscriptionWire,
    signal: SubscriptionAbortSignal,
  ): Promise<BackendSubscriptionEnvelope>;

  /**
   * Activates a backend subscription and validates relayed updates.
   * A custom creator checks every forwarded update's subscription ID and Topic
   * against the Subscription accepted by its backend. The envelope remains opaque.
   *
   * @param request Supplies the copied private backend envelope and update sink.
   * @param signal Cancels the backend operation.
   * @returns Completes after activation ends.
   */
  activate(
    request: {
      readonly wire: BackendSubscriptionEnvelope;
      readonly updates: SubscriptionUpdateSink;
    },
    signal: SubscriptionAbortSignal,
  ): Promise<void>;

  /**
   * Cancels a backend subscription.
   *
   * @param request Supplies copied canonical subscription bytes.
   * @param signal Cancels the backend operation.
   * @returns Completes after cancellation ends.
   */
  cancel(
    request: { readonly wire: PublicSubscriptionWire },
    signal: SubscriptionAbortSignal,
  ): Promise<void>;

  /**
   * Removes one per-node native subscription.
   *
   * @param envelope Supplies the copied backend envelope.
   * @param signal Cancels the backend operation.
   * @returns Completes after disposal ends.
   */
  dispose(envelope: BackendSubscriptionEnvelope, signal: SubscriptionAbortSignal): Promise<void>;
}

/**
 * Coordinates one logical public subscription without retaining native child envelopes.
 *
 * A coordinator may fan one definition out to several native application nodes. It
 * compensates any partially created native children before it rejects creation.
 */
export interface SubscriptionCoordinator {
  // Creation finishes before a browser activation starts native update streams.

  /**
   * Creates every current native child for a logical definition.
   *
   * @param request Supplies the copied canonical definition.
   * @param signal Cancels logical creation.
   * @param maxBackendEnvelopeBytes Limits each native child envelope.
   * @returns Completes only after all current children are installed.
   */
  subscribe(
    request: PublicSubscriptionWire,
    signal: SubscriptionAbortSignal,
    maxBackendEnvelopeBytes?: number,
  ): Promise<void>;

  /**
   * Activates the native children and relays their updates until cancellation.
   *
   * @param request Supplies the definition and update sink.
   * @param signal Cancels the active logical subscription.
   * @returns Completes after activation ends.
   */
  activate(
    request: { readonly wire: PublicSubscriptionWire; readonly updates: SubscriptionUpdateSink },
    signal: SubscriptionAbortSignal,
  ): Promise<void>;

  /**
   * Cancels every native child for one logical definition.
   *
   * @param request Supplies the definition to cancel.
   * @param signal Cancels the cleanup operation.
   * @returns Completes after child cleanup settles.
   */
  cancel(
    request: { readonly wire: PublicSubscriptionWire },
    signal: SubscriptionAbortSignal,
  ): Promise<void>;
}

/**
 * Common collaborators for every subscription Gateway admission mode.
 *
 * Pair these with exactly one {@link GatewayAdmission} to form
 * {@link SubscriptionGatewayOptions}.
 */
export interface SubscriptionGatewayCollaborators {
  // prettier-ignore

  /**
   * Stores opaque subscription ownership bindings.
   */
  readonly bindings: SubscriptionBindings;

  /**
   * Allows or rejects an admitted principal for each decoded request.
   */
  readonly authorize: AuthorizationPolicy["authorize"];

  /**
   * Independently resolves trusted actor and tenant context after authorization.
   */
  readonly contexts: ContextResolver;

  /**
   * Supplies trusted timestamps.
   */
  readonly clock: Clock;

  /**
   * Coordinates logical subscriptions across the current native membership.
   */
  readonly creator: SubscriptionCoordinator;

  /**
   * Configures optional gateway limits.
   */
  readonly limits?: SubscriptionGatewayLimits;

  /**
   * Application-owned logger reserved for component-local records. The component
   * does not retain or close the supplied logger.
   */
  readonly logger?: ILogLayer;
}

/**
 * Collaborators for independently admitted and authorized subscription operations.
 */
export type SubscriptionGatewayOptions = SubscriptionGatewayCollaborators & GatewayAdmission;

/**
 * Opaque browser-facing operation result.
 * Only subscribed contains a copied public Subscription wire, never backend bytes.
 */
export type SubscriptionGatewayResult =
  | {
      // prettier-ignore

      /**
       * Identifies successful subscription creation.
       */ readonly kind: "subscribed";

      /**
       * Carries copied public subscription bytes.
       */ readonly wire: PublicSubscriptionWire;
    }
  | {
      // prettier-ignore

      /**
       * Identifies successful activation.
       */
      readonly kind: "activated";
    }
  | {
      // prettier-ignore

      /**
       * Identifies successful cancellation.
       */
      readonly kind: "cancelled";
    }
  | {
      // prettier-ignore

      /**
       * Identifies a rejected operation.
       */
      readonly kind: "rejected";

      /**
       * Explains why the operation was rejected.
       */
      readonly reason:
        | "unknown-operation"
        | "malformed-request"
        | "unauthenticated"
        | "forbidden"
        | "denied"
        | "request-too-large"
        | "backend-envelope-too-large"
        | "binding-busy";
    };

/**
 * B3 gateway.
 * It serializes operations, admits one transport snapshot, and never reveals backend envelopes.
 */
export class SubscriptionGateway {
  readonly #options: SubscriptionGatewayOptions;

  readonly #limits: SubscriptionGatewayLimits;

  readonly #expiryTimers = new Set<unknown>();

  readonly #expiryRetry: SubscriptionCleanupRetry;

  readonly #publicPendingTimers = new Map<string, unknown>();

  readonly #cancellations = new Map<
    string,
    { context: ActorContext; reader: ReaderIdentity; promise: Promise<SubscriptionGatewayResult> }[]
  >();

  #closed = false;

  readonly #operations = new Set<AbortController>();

  /**
   * Creates the subscription gateway.
   *
   * @param options Supplies admission, authorization, binding, and backend collaborators.
   */
  constructor(options: SubscriptionGatewayOptions) {
    if ((options.sessions === undefined) === (options.publicAccess !== true))
      throw new Error("Subscription gateway requires exactly one of sessions or publicAccess.");
    this.#options = options;
    this.#expiryRetry = new SubscriptionCleanupRetry((cutoff) =>
      this.#options.bindings.purgeExpired(cutoff),
    );
    this.#limits = SubscriptionGatewayValues.limits(options.limits);
  }

  /**
   * Handles one admitted subscription RPC request.
   *
   * @param request Supplies the copied request admission facts.
   * @returns Returns the opaque operation result.
   */
  async handle(request: SubscriptionGatewayRequest): Promise<SubscriptionGatewayResult> {
    if (this.#closed) return SubscriptionGatewayValues.rejected("denied");
    const admitted = SubscriptionGatewayValues.admit(request, this.#limits);
    if (admitted === undefined) return SubscriptionGatewayValues.rejected("request-too-large");
    try {
      return await this.#handleOperation(admitted);
    } finally {
      admitted.wire.bytes.fill(0);
    }
  }

  /**
   * Closes admission and closes retained bindings.
   *
   * @returns Completes after retained bindings close.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#expiryRetry.close();
    for (const operation of this.#operations) operation.abort();
    for (const timer of this.#expiryTimers) clearTimeout(timer);
    this.#expiryTimers.clear();
    for (const timer of this.#publicPendingTimers.values()) clearTimeout(timer);
    this.#publicPendingTimers.clear();
    await this.#options.bindings.close();
  }

  /**
   * Schedules finite local expiry cleanup for a recovered durable definition.
   *
   * @param whenExpires Supplies the retained expiry in epoch milliseconds.
   */
  scheduleExpiry(whenExpires: number): void {
    this.#scheduleExpiry(whenExpires);
  }

  /**
   * Retains one finite cleanup timer and exposes its handle for admission rollback.
   *
   * @param whenExpires Retained definition expiry in epoch milliseconds.
   * @returns Scheduled timer, or nothing when scheduling is unavailable.
   */
  #scheduleExpiry(whenExpires: number): (() => void) | undefined {
    if (this.#closed) return;
    return this.#scheduleDeadline(whenExpires, () => {
      // spine-log-boundary: auth.subscription_timer_purge
      void this.#options.bindings.purgeExpired(whenExpires).catch(() => {
        this.#expiryRetry.retry(whenExpires);
      });
    });
  }

  /**
   * Rechecks the gateway clock until a deadline is reached, using supported timer intervals.
   *
   * @param deadline Expiry in epoch milliseconds.
   * @param onExpire Runs once when the deadline is reached.
   * @param onClockFailure Stops activation on an invalid clock. Cleanup waits for the next check.
   * @returns Cancels the pending deadline timer.
   */
  #scheduleDeadline(
    deadline: number,
    onExpire: () => void,
    onClockFailure?: () => void,
  ): () => void {
    let timer: unknown;
    const schedule = () => {
      if (this.#closed) return;
      const now = this.#nowMs();
      if (now === undefined && onClockFailure) {
        onClockFailure();
        return;
      }
      if (now !== undefined && now >= deadline) {
        onExpire();
        return;
      }
      const delay =
        now === undefined
          ? SUBSCRIPTION_RECONCILIATION_MS
          : Math.min(Math.ceil(deadline - now), 2_147_483_647);
      timer = setTimeout(() => {
        this.#expiryTimers.delete(timer);
        schedule();
      }, delay);
      this.#expiryTimers.add(timer);
    };
    schedule();
    return () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#expiryTimers.delete(timer);
      }
    };
  }

  /**
   * Rejects stale or malformed gateway operations before binding mutations.
   *
   * @param request The request being processed.
   * @returns Authorized result or a structured rejection.
   */ async #handleOperation(
    request: SubscriptionGatewayRequest,
  ): Promise<SubscriptionGatewayResult> {
    const operation = new AbortController();
    const onAbort = () => {
      operation.abort();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) onAbort();
    this.#operations.add(operation);
    let invalidated: AbortSignal | undefined;
    try {
      const prepared = await this.#prepareOperation(request, operation.signal);
      if ("kind" in prepared) return prepared;
      invalidated = prepared.invalidated;
      invalidated?.addEventListener("abort", onAbort, { once: true });
      if (invalidated?.aborted) onAbort();
      if (operation.signal.aborted) return SubscriptionGatewayValues.rejected("denied");
      const result = await this.#perform(prepared, request.updates, operation.signal);
      // The admitted operation can end while #perform settles.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (operation.signal.aborted) return await this.#rejectLate(prepared, result);
      if (result.kind === "subscribed") {
        const finished = this.#finishCreated(prepared, result, operation.signal);
        return finished instanceof Promise ? await finished : finished;
      }
      return result;
    } finally {
      operation.abort();
      this.#operations.delete(operation);
      request.signal?.removeEventListener("abort", onAbort);
      invalidated?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Schedules a confirmed result and returns it without an additional success await.
   *
   * @param prepared Captured actor, reader and expiry facts.
   * @param result Confirmed created definition.
   * @param signal Effective operation lifetime.
   * @returns Result, denial or failure after any required cleanup.
   */
  #finishCreated(
    prepared: PreparedOperation,
    result: Extract<SubscriptionGatewayResult, { kind: "subscribed" }>,
    signal: AbortSignal,
  ): SubscriptionGatewayResult | Promise<SubscriptionGatewayResult> {
    try {
      this.#scheduleCreated(prepared, result, signal);
    } catch (error) {
      return this.#failCreated(prepared, result, error);
    }
    if (signal.aborted) return this.#rejectLate(prepared, result);
    return result;
  }

  /**
   * Starts local maintenance only after a Subscribe result passes final admission.
   *
   * @param prepared Captured actor, reader and expiry facts.
   * @param result Confirmed created definition.
   * @param signal Effective operation lifetime.
   */
  #scheduleCreated(
    prepared: PreparedOperation,
    result: Extract<SubscriptionGatewayResult, { kind: "subscribed" }>,
    signal: AbortSignal,
  ): void {
    const id = fromBinary(SubscriptionSchema, result.wire.bytes).id?.value;
    if (id === undefined || id.length === 0) throw new Error("retained subscription has no ID");
    if (this.#options.publicAccess === true) this.#schedulePublicPending(id, prepared.context);
    if (prepared.expiresAtMs !== undefined) {
      const cancelTimer = this.#scheduleExpiry(prepared.expiresAtMs);
      if (signal.aborted) cancelTimer?.();
    }
    if (signal.aborted) this.#clearPublicPending(id);
  }

  /**
   * Preserves a scheduling failure and any subsequent definition cleanup failure.
   *
   * @param prepared Captured actor and reader facts.
   * @param result Confirmed created definition.
   * @param error Scheduling failure.
   * @returns Rejected completion after cleanup is attempted.
   */
  async #failCreated(
    prepared: PreparedOperation,
    result: SubscriptionGatewayResult,
    error: unknown,
  ): Promise<never> {
    try {
      await this.#rejectLate(prepared, result);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Subscription scheduling cleanup failed.");
    }
    throw error;
  }

  /**
   * Denies an outcome completed after operation invalidation and clears confirmed creation.
   *
   * @param prepared Captured actor and reader facts.
   * @param result Completed operation outcome.
   * @returns Denial after any confirmed definition is removed.
   */
  async #rejectLate(
    prepared: PreparedOperation,
    result: SubscriptionGatewayResult,
  ): Promise<SubscriptionGatewayResult> {
    if (result.kind === "subscribed") {
      const id = fromBinary(SubscriptionSchema, result.wire.bytes).id?.value;
      if (id === undefined || id.length === 0) throw new Error("retained subscription has no ID");
      await this.#discardCreated(
        id,
        prepared.context,
        prepared.reader,
        this.#nowMs() ?? prepared.nowMs,
        { ...result.wire, reader: prepared.reader },
        new AbortController(),
      );
      this.#clearPublicPending(id);
    }
    return SubscriptionGatewayValues.rejected("denied");
  }

  /**
   * Validates request and security before the selected operation mutates state.
   *
   * @param request Copied admission facts.
   * @param signal Host-managed operation cancellation.
   * @returns Prepared operation or rejection.
   */
  async #prepareOperation(
    request: SubscriptionGatewayRequest,
    signal: AbortSignal,
  ): Promise<PreparedOperation | SubscriptionGatewayResult> {
    const kind = SubscriptionGatewayValues.operationFor(request);
    if (kind === undefined) return SubscriptionGatewayValues.rejected("unknown-operation");
    const nowMs = this.#nowMs();
    if (nowMs === undefined) return SubscriptionGatewayValues.rejected("denied");
    if (signal.aborted) return SubscriptionGatewayValues.rejected("denied");
    return this.#prepareSecurity(kind, request, signal);
  }

  /**
   * Resolves the session and policy decision for one subscription operation.
   *
   * @param kind Requested subscription operation.
   * @param request The request being processed.
   * @param signal Host-managed operation cancellation.
   * @returns Prepared operation or an authentication/policy rejection.
   */ async #prepareSecurity(
    kind: SubscriptionOperation,
    request: SubscriptionGatewayRequest,
    signal: AbortSignal,
  ): Promise<PreparedOperation | SubscriptionGatewayResult> {
    const source = SubscriptionGatewayValues.decode(
      kind,
      request.wire.bytes,
      request.transport,
      SourceRequests,
    );
    if (source === undefined) return SubscriptionGatewayValues.rejected("malformed-request");
    const session =
      this.#options.publicAccess === true
        ? { principal: SubscriptionGatewayValues.publicPrincipal }
        : request.credential === undefined
          ? undefined
          : await this.#options.sessions.resolve(request.credential, signal);
    if (session === undefined) return SubscriptionGatewayValues.rejected("unauthenticated");
    const verified = this.#snapshotSession(session);
    if (signal.aborted || verified.invalidated?.aborted)
      return SubscriptionGatewayValues.rejected("denied");
    const authorization = SubscriptionGatewayValues.decode(
      kind,
      request.wire.bytes,
      request.transport,
    );
    if (authorization === undefined || !(await this.#authorized(verified.principal, authorization)))
      return SubscriptionGatewayValues.rejected("forbidden");
    // Authorization can suspend while either signal changes.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (signal.aborted || verified.invalidated?.aborted)
      return SubscriptionGatewayValues.rejected("denied");
    return this.#resolveTrusted(kind, request, source, verified);
  }

  /**
   * Checks each target before admitting a topic. Every policy call receives a detached
   * single-target view so a policy cannot change the targets considered by later calls.
   *
   * @param principal The authenticated reader.
   * @param request The decoded subscription operation.
   * @returns Whether every requested target or the lifecycle operation is permitted.
   */
  async #authorized(
    principal: GatewaySession["principal"],
    request: Extract<IncomingRequest, { readonly kind: SubscriptionOperation }>,
  ): Promise<boolean> {
    if (request.kind !== "subscribe") return this.#options.authorize(principal, request);
    if (request.targets.length === 0) return false;
    const { target: targets, ...envelope } = request.topic;
    for (const target of targets) {
      const topic = clone(TopicSchema, create(TopicSchema, { ...envelope, target: [target] }));
      const allowed = await this.#options.authorize(principal, {
        ...request,
        topic,
        targets: topic.target,
        transport: { ...request.transport },
        requestedContext: clone(ActorContextSchema, request.requestedContext),
      });
      if (!allowed) return false;
    }
    return true;
  }

  /**
   * Captures session identity, expiry and invalidation before downstream awaits.
   *
   * @param session Resolver result or explicit public session.
   * @returns Detached immutable admission facts with the original signal.
   */
  #snapshotSession(session: GatewaySession): GatewaySession {
    const principal = snapshotTrustedReader({ principal: session.principal }).principal;
    if (principal === undefined) throw new Error("Resolved session has no principal.");
    const expiresAt = session.expiresAt;
    const invalidated = session.invalidated;
    return Object.freeze({
      principal,
      ...(expiresAt === undefined
        ? {}
        : { expiresAt: Object.freeze({ seconds: expiresAt.seconds, nanos: expiresAt.nanos }) }),
      ...(invalidated === undefined ? {} : { invalidated }),
    });
  }

  /**
   * Builds detached trusted reader and actor facts after policy admission.
   *
   * @param kind Requested subscription operation.
   * @param request The request being processed.
   * @param source Decoded incoming subscription request.
   * @param session Resolved gateway session or explicit public principal.
   * @returns Prepared operation or a structured context rejection.
   */ async #resolveTrusted(
    kind: SubscriptionOperation,
    request: SubscriptionGatewayRequest,
    source: Extract<IncomingRequest, { readonly kind: SubscriptionOperation }>,
    session: GatewaySession,
  ): Promise<PreparedOperation | SubscriptionGatewayResult> {
    const contextRequest = SubscriptionGatewayValues.decode(
      kind,
      request.wire.bytes,
      request.transport,
    );
    if (contextRequest === undefined)
      return SubscriptionGatewayValues.rejected("malformed-request");
    const resolved = await this.#options.contexts.resolve(
      session.principal,
      contextRequest,
      this.#options.clock,
    );
    const context = SubscriptionGatewayValues.trustedContext(resolved);
    const reader = this.#trustedReader(session.principal, resolved);
    const nowMs = this.#nowMs();
    const expiresAtMs = this.#expiresAtMs(session.expiresAt);
    if (nowMs === undefined || !this.#validContext(source, context, nowMs, expiresAtMs))
      return SubscriptionGatewayValues.rejected("denied");
    return {
      source,
      context,
      reader,
      expiresAtMs,
      nowMs,
      ...(session.invalidated === undefined ? {} : { invalidated: session.invalidated }),
    };
  }

  /**
   * Converts a verified session expiry into the gateway clock's millisecond unit.
   *
   * @param value Verified session expiry timestamp, if present.
   * @returns The expiry in epoch milliseconds.
   */
  #expiresAtMs(value: { readonly seconds: bigint; readonly nanos: number } | undefined) {
    return value === undefined
      ? undefined
      : SubscriptionGatewayValues.timestampMs(value.seconds, value.nanos);
  }

  /**
   * Detaches the verified principal and current authority facts from the resolver.
   *
   * @param principal Verified principal from session resolution.
   * @param resolved Resolved context and authority facts.
   * @returns The detached verified reader facts.
   */
  #trustedReader(
    principal: Parameters<AuthorizationPolicy["authorize"]>[0],
    resolved: AuthorizedRequestContext,
  ): TrustedReaderContext {
    return snapshotTrustedReader({
      ...(this.#options.publicAccess === true ? {} : { principal }),
      ...(this.#options.publicAccess === true || resolved.authorityFacts === undefined
        ? {}
        : { authorityFacts: resolved.authorityFacts }),
    });
  }

  /**
   * Checks session time and the resolver's trusted actor/tenant against the request.
   *
   * @param source Decoded incoming subscription request.
   * @param context The trusted context for this operation.
   * @param nowMs The current time in milliseconds.
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @returns The validated actor context.
   */
  #validContext(
    source: PreparedOperation["source"],
    context: ActorContext,
    nowMs: number,
    expiresAtMs: number | undefined,
  ): boolean {
    return (
      (this.#options.publicAccess === true || expiresAtMs !== undefined) &&
      (expiresAtMs === undefined || expiresAtMs > nowMs) &&
      SubscriptionGatewayValues.matches(source.requestedContext, context)
    );
  }

  /**
   * Reads the configured clock as finite epoch milliseconds.
   *
   * @returns Current epoch milliseconds, if valid.
   */ #nowMs(): number | undefined {
    const now = this.#options.clock.now();
    return SubscriptionGatewayValues.timestampMs(now.seconds, now.nanos);
  }

  /**
   * Runs the prepared subscription operation after security checks.
   *
   * @param prepared Policy-admitted subscription operation.
   * @param updates The admitted subscription update sink.
   * @param signal The cancellation signal for this operation.
   * @returns The admitted subscription outcome.
   */ async #perform(
    prepared: PreparedOperation,
    updates: SubscriptionUpdateSink | undefined,
    signal: AbortSignal,
  ): Promise<SubscriptionGatewayResult> {
    const { source, context, reader, expiresAtMs, nowMs } = prepared;
    const rewritten = SubscriptionGatewayValues.rewrite(source, context);
    if (signal.aborted) return SubscriptionGatewayValues.rejected("denied");
    if (source.kind === "subscribe")
      return this.#subscribe(rewritten, context, reader, expiresAtMs, signal);
    const id = source.subscription.id?.value;
    if (id === undefined || id.length === 0) return SubscriptionGatewayValues.rejected("denied");
    if (source.kind === "cancel") {
      const result = await this.#cancel(id, context, nowMs, reader);
      // Binding cleanup can finish after this invocation is invalidated.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      return signal.aborted ? SubscriptionGatewayValues.rejected("denied") : result;
    }
    return this.#activate(
      id,
      context,
      reader,
      nowMs,
      expiresAtMs,
      updates ?? SubscriptionGatewayValues.discardUpdate,
      signal,
    );
  }

  /**
   * Verifies membership and activates a retained subscription.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param nowMs The current time in milliseconds.
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @param updates The admitted subscription update sink.
   * @param signal The cancellation signal for this operation.
   * @returns The update stream after admission.
   */ async #activate(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
    expiresAtMs: number | undefined,
    updates: SubscriptionUpdateSink,
    signal: AbortSignal | undefined,
  ): Promise<SubscriptionGatewayResult> {
    if (signal?.aborted) return SubscriptionGatewayValues.rejected("denied");
    if (this.#options.publicAccess === true) this.#clearPublicPending(id);
    let activationFailure: Error | undefined;
    let outcome: SubscriptionGatewayResult = SubscriptionGatewayValues.rejected("denied");
    try {
      outcome = await this.#activationEffect(
        id,
        context,
        reader,
        nowMs,
        expiresAtMs,
        updates,
        signal,
      );
    } catch (error) {
      activationFailure = this.#activationError(error);
    }
    if (this.#options.publicAccess === true)
      await this.#publicActivationCleanup(id, context, reader, nowMs, activationFailure);
    if (activationFailure !== undefined) throw activationFailure;
    return outcome;
  }

  /**
   * Preserves a non-Error activation failure as a throwable cause.
   *
   * @param error The failure being classified or propagated.
   * @returns The structured activation error.
   */
  #activationError(error: unknown): Error {
    return error instanceof Error
      ? error
      : new Error("Public subscription activation failed with a non-Error value.", {
          cause: error,
        });
  }

  /**
   * Releases a public definition while retaining both activation and cleanup failures.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param nowMs The current time in milliseconds.
   * @param activationFailure Failure raised while activating the subscription.
   * @returns Completion after the operation settles.
   */
  async #publicActivationCleanup(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
    activationFailure: Error | undefined,
  ): Promise<void> {
    try {
      await this.#cancel(id, context, this.#nowMs() ?? nowMs, reader);
    } catch (error) {
      const cleanupFailure =
        error instanceof Error
          ? error
          : new Error("Public subscription cleanup failed with a non-Error value.", {
              cause: error,
            });
      if (activationFailure !== undefined)
        throw new AggregateError(
          [activationFailure, cleanupFailure],
          "public subscription cleanup failed",
        );
      throw cleanupFailure;
    }
  }

  /**
   * Runs one reader-bound binding activation under cancellation and session expiry.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param nowMs The current time in milliseconds.
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @param updates The admitted subscription update sink.
   * @param signal The cancellation signal for this operation.
   * @returns The tracked activation effect.
   */
  async #activationEffect(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
    expiresAtMs: number | undefined,
    updates: SubscriptionUpdateSink,
    signal: AbortSignal | undefined,
  ): Promise<SubscriptionGatewayResult> {
    const activeController = new AbortController();
    const active = activeController.signal;

    /**
     * Cancels this activation when the caller aborts.
     */
    const abort = () => {
      activeController.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const expiry = this.#activationExpiry(expiresAtMs, activeController);
    try {
      const result = await this.#activateBinding(id, context, reader, nowMs, active, updates);
      return result.kind === "activated"
        ? { kind: "activated" }
        : SubscriptionGatewayValues.rejected("denied");
    } catch (error) {
      if (error instanceof Error && error.message === "binding-busy")
        return SubscriptionGatewayValues.rejected("binding-busy");
      throw error;
    } finally {
      expiry?.();
      signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * Cancels activation when the admitted reader session reaches its expiry.
   *
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @param controller Abort controller for the active operation.
   * @returns Cancels the pending activation expiry.
   */
  #activationExpiry(
    expiresAtMs: number | undefined,
    controller: AbortController,
  ): (() => void) | undefined {
    if (expiresAtMs === undefined) return undefined;
    const abort = () => {
      controller.abort();
    };
    return this.#scheduleDeadline(expiresAtMs, abort, abort);
  }

  /**
   * Sends one reader-bound activation to the durable binding port.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param nowMs The current time in milliseconds.
   * @param signal The cancellation signal for this operation.
   * @param updates The admitted subscription update sink.
   * @returns The activated reader-bound definition.
   */
  #activateBinding(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
    signal: AbortSignal,
    updates: SubscriptionUpdateSink,
  ) {
    return this.#options.bindings.activate({
      id,
      context,
      reader: ReaderIdentities.from(reader),
      nowMs,
      signal,
      onDefinition: (definition, effectSignal) =>
        this.#forwardActivate({ ...definition, reader }, updates, effectSignal),
    });
  }

  /**
   * Verifies reader membership and removes a retained subscription.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param nowMs The current time in milliseconds.
   * @param reader The verified reader facts for this operation.
   * @returns The cancellation acknowledgment.
   */ #cancel(
    id: string,
    context: ActorContext,
    nowMs: number,
    reader: TrustedReaderContext = {},
  ): Promise<SubscriptionGatewayResult> {
    const identity = ReaderIdentities.from(reader);
    const active = this.#cancellations.get(id) ?? [];
    const matching = active.find(
      (entry) =>
        SubscriptionGatewayValues.contextsEqual(entry.context, context) &&
        ReaderIdentities.matches(entry.reader, identity),
    );
    if (matching !== undefined) return matching.promise;
    const promise = this.#cancelOnce(id, context, nowMs, reader);
    const entry = { context: clone(ActorContextSchema, context), reader: identity, promise };
    active.push(entry);
    this.#cancellations.set(id, active);
    // spine-log-boundary: auth.subscription_cancel_finally_observer
    void promise
      .finally(() => {
        const current = this.#cancellations.get(id);
        if (current === undefined) return;
        const remaining = current.filter((candidate) => candidate !== entry);
        if (remaining.length === 0) this.#cancellations.delete(id);
        else this.#cancellations.set(id, remaining);
      })
      .catch(() => undefined);
    return promise;
  }

  /**
   * Serializes one cancellation against concurrent work for its ID.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param nowMs The current time in milliseconds.
   * @param reader The verified reader facts for this operation.
   * @returns The cancellation outcome.
   */ async #cancelOnce(
    id: string,
    context: ActorContext,
    nowMs: number,
    reader: TrustedReaderContext,
  ): Promise<SubscriptionGatewayResult> {
    try {
      const result = await this.#options.bindings.cancel({
        id,
        context,
        reader: ReaderIdentities.from(reader),
        nowMs,
        onDefinition: (definition, effectSignal) =>
          this.#forwardCancel({ ...definition, reader }, effectSignal),
      });
      if (result.kind === "denied") return SubscriptionGatewayValues.rejected("denied");
      this.#clearPublicPending(id);
      return { kind: "cancelled" };
    } catch (error) {
      if (error instanceof Error && error.message === "binding-busy")
        return SubscriptionGatewayValues.rejected("binding-busy");
      throw error;
    }
  }

  /**
   * Validates and retains a reader-bound subscription definition.
   *
   * @param bytes The serialized message bytes.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @param signal The admitted operation lifetime.
   * @returns The new subscription definition.
   */ async #subscribe(
    bytes: Uint8Array,
    context: ActorContext,
    reader: TrustedReaderContext,
    expiresAtMs: number | undefined,
    signal: AbortSignal,
  ): Promise<SubscriptionGatewayResult> {
    const wire = await this.#options.bindings.create({
      topic: { kind: "subscription-topic", bytes: bytes.slice() },
      reader: ReaderIdentities.from(reader),
      ...(expiresAtMs === undefined ? {} : { whenExpires: expiresAtMs }),
    });
    const admittedWire = { ...wire, reader };
    const id = fromBinary(SubscriptionSchema, wire.bytes).id?.value;
    if (id === undefined || id.length === 0) throw new Error("retained subscription has no ID");
    const controller = new AbortController();
    if (signal.aborted) {
      await this.#discardBinding(id, context, reader, this.#nowMs() ?? 0);
      return SubscriptionGatewayValues.rejected("denied");
    }
    return this.#deliverCreated(id, context, reader, expiresAtMs, admittedWire, controller, signal);
  }

  /**
   * Completes backend Subscribe and checks the same operation after each await.
   *
   * @param id Stable created definition ID.
   * @param context Trusted actor context.
   * @param reader Verified reader facts.
   * @param expiresAtMs Session expiry, when present.
   * @param wire Created definition bytes.
   * @param controller Backend operation controller.
   * @param signal Admitted operation lifetime.
   * @returns Definition only while its reader remains admitted.
   */
  async #deliverCreated(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    expiresAtMs: number | undefined,
    wire: PublicSubscriptionWire,
    controller: AbortController,
    signal: AbortSignal,
  ): Promise<SubscriptionGatewayResult> {
    try {
      await this.#receiveBackend(wire, controller);
    } catch (error) {
      await this.#discardFailed(id, context, reader, expiresAtMs, wire, controller);
      throw error;
    }
    if (signal.aborted) return this.#rejectCreated(id, context, reader, wire, controller);
    const result = await this.#confirmCreated(id, context, reader, expiresAtMs, wire, controller);
    // Confirmation can suspend in expiry cleanup while admission ends.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!signal.aborted || result.kind !== "subscribed") return result;
    return this.#rejectCreated(id, context, reader, wire, controller);
  }

  /**
   * Clears a created definition after admission ends without returning a credential.
   *
   * @param id Created definition ID.
   * @param context Trusted actor context.
   * @param reader Verified reader facts.
   * @param wire Created definition bytes.
   * @param controller Backend operation controller.
   * @returns Rejection after required cleanup completes.
   */
  async #rejectCreated(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<SubscriptionGatewayResult> {
    await this.#discardCreated(id, context, reader, this.#nowMs() ?? 0, wire, controller);
    return SubscriptionGatewayValues.rejected("denied");
  }

  /**
   * Retains the original backend failure while attempting conditional cleanup.
   *
   * @param id Created definition ID.
   * @param context Trusted actor context.
   * @param reader Verified reader facts.
   * @param expiresAtMs Session expiry, when present.
   * @param wire Created definition bytes.
   * @param controller Backend operation controller.
   * @returns Completion after cleanup is attempted.
   */
  async #discardFailed(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    expiresAtMs: number | undefined,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    try {
      await this.#discardCreated(
        id,
        context,
        reader,
        this.#nowMs() ?? expiresAtMs ?? 0,
        wire,
        controller,
      );
      // spine-log-boundary: auth.subscription_recovered_cleanup
    } catch {
      // Retain the row: a later request can retry backend cleanup.
    }
  }

  /**
   * Returns an admitted public definition only while its reader session remains valid.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param expiresAtMs The session expiry in milliseconds, when present.
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns The confirmed retained definition.
   */
  async #confirmCreated(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    expiresAtMs: number | undefined,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<SubscriptionGatewayResult> {
    const nowMs = this.#nowMs();
    if (nowMs === undefined || (expiresAtMs !== undefined && expiresAtMs <= nowMs)) {
      await this.#discardCreated(id, context, reader, nowMs ?? expiresAtMs ?? 0, wire, controller);
      return SubscriptionGatewayValues.rejected("denied");
    }
    return {
      kind: "subscribed",
      wire: { kind: "public-subscription", bytes: wire.bytes.slice() },
    };
  }

  /**
   * Compensates a created definition before it can escape admission.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   * @param reader The verified reader facts for this operation.
   * @param nowMs The current time in milliseconds.
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns Completion after the operation settles.
   */
  async #discardCreated(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    await this.#compensateDefinition(wire, controller);
    await this.#discardBinding(id, context, reader, nowMs);
  }

  /**
   * Clears a created local binding without assuming backend Subscribe began.
   *
   * @param id Created definition ID.
   * @param context Trusted actor context.
   * @param reader Verified reader facts.
   * @param nowMs Trusted cleanup time.
   * @returns Completion after local removal.
   */
  async #discardBinding(
    id: string,
    context: ActorContext,
    reader: TrustedReaderContext,
    nowMs: number,
  ): Promise<void> {
    await this.#options.bindings.cancel({
      id,
      context,
      reader: ReaderIdentities.from(reader),
      nowMs,
      onDefinition: () => Promise.resolve(),
    });
  }

  /**
   * Schedules activation retry for a public subscription.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   */ #schedulePublicPending(id: string, context: ActorContext): void {
    this.#clearPublicPending(id);
    const timer = setTimeout(() => {
      if (this.#publicPendingTimers.get(id) !== timer) return;
      this.#publicPendingTimers.delete(id);
      // spine-log-boundary: auth.public_pending_subscription_cleanup
      void this.#cancel(id, context, this.#nowMs() ?? 0).then(
        (result) => {
          if (result.kind === "rejected") this.#retryPublicPending(id, context);
        },
        () => {
          this.#retryPublicPending(id, context);
        },
      );
    }, SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS);
    this.#publicPendingTimers.set(id, timer);
  }

  /**
   * Retries pending public activation after backend availability changes.
   *
   * @param id The stable identifier for this record.
   * @param context The trusted context for this operation.
   */ #retryPublicPending(id: string, context: ActorContext): void {
    if (!this.#closed && !this.#publicPendingTimers.has(id))
      this.#schedulePublicPending(id, context);
  }

  /**
   * Clears the pending public activation timer for an ID.
   *
   * @param id The stable identifier for this record.
   */ #clearPublicPending(id: string): void {
    const timer = this.#publicPendingTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.#publicPendingTimers.delete(id);
  }

  /**
   * Attaches the native backend subscription after admission.
   *
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns Completion after the operation settles.
   */ async #receiveBackend(
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    return SubscriptionGatewayValues.withTimeout(
      this.#options.creator.subscribe(
        SubscriptionGatewayValues.copyPublic(wire),
        controller.signal,
        this.#limits.maxBackendEnvelopeBytes,
      ),
      this.#limits.operationTimeoutMs,
      controller,
    );
  }

  /**
   * Removes a definition after a failed backend subscription step.
   *
   * @param wire Canonical serialized subscription bytes.
   * @param controller Abort controller for the active operation.
   * @returns Completion after the operation settles.
   */ async #compensateDefinition(
    wire: PublicSubscriptionWire,
    controller: AbortController,
  ): Promise<void> {
    const signal = controller.signal.aborted ? new AbortController().signal : controller.signal;
    await this.#options.creator.cancel(
      { wire: SubscriptionGatewayValues.copyPublic(wire) },
      signal,
    );
  }

  /**
   * Forwards activation with the verified reader assertion.
   *
   * @param definition The serialized subscription definition.
   * @param updates The admitted subscription update sink.
   * @param signal The cancellation signal for this operation.
   * @returns Completion after the operation settles.
   */ async #forwardActivate(
    definition: PublicSubscriptionWire,
    updates: SubscriptionUpdateSink,
    signal: SubscriptionAbortSignal,
  ): Promise<void> {
    const privateWire = SubscriptionGatewayValues.copyPublic(definition);
    try {
      const publicSubscription = fromBinary(SubscriptionSchema, definition.bytes);
      await this.#options.creator.activate(
        {
          wire: privateWire,
          updates: async (update) => {
            try {
              if (signal.aborted) return;
              const decoded = fromBinary(SubscriptionUpdateSchema, update.bytes);
              decoded.subscription = clone(SubscriptionSchema, publicSubscription);
              await updates({
                kind: "subscription-update",
                bytes: toBinary(SubscriptionUpdateSchema, decoded),
              });
            } finally {
              update.bytes.fill(0);
            }
          },
        },
        signal,
      );
    } finally {
      privateWire.bytes.fill(0);
    }
  }

  /**
   * Forwards cancellation with the verified reader assertion.
   *
   * @param definition The serialized subscription definition.
   * @param signal The cancellation signal for this operation.
   * @returns Completion after the operation settles.
   */ async #forwardCancel(
    definition: PublicSubscriptionWire,
    signal: SubscriptionAbortSignal,
  ): Promise<void> {
    const privateWire = SubscriptionGatewayValues.copyPublic(definition);
    try {
      await this.#options.creator.cancel({ wire: privateWire }, signal);
    } finally {
      privateWire.bytes.fill(0);
    }
  }
}

/**
 * Builds validated subscription gateway inputs and isolated wire values.
 */
const SubscriptionGatewayValues = Object.freeze({
  publicPrincipal: Object.freeze({ id: "spine-gateway-public" }),

  /**
   * Stops delivery of an update from a closed or rejected stream.
   *
   * @param update The update being delivered.
   * @returns Completion after discarding the update.
   */
  discardUpdate(update: SubscriptionUpdateWire): Promise<void> {
    update.bytes.fill(0);
    return Promise.resolve();
  },

  /**
   * Copies the public subscription wire bytes.
   *
   * @param wire Serialized public subscription bytes.
   * @returns Copied public subscription bytes.
   */
  copyPublic(wire: PublicSubscriptionWire): PublicSubscriptionWire {
    return {
      kind: wire.kind,
      bytes: wire.bytes.slice(),
      ...(wire.reader === undefined ? {} : { reader: snapshotTrustedReader(wire.reader) }),
    };
  },

  /**
   * Builds a successful subscription response.
   *
   * @param id The logical subscription identifier.
   * @param topicBytes Serialized subscription Topic.
   * @returns A successful subscription response.
   */
  subscribed(id: string, topicBytes: Uint8Array): SubscriptionGatewayResult {
    return {
      kind: "subscribed",
      wire: {
        kind: "public-subscription",
        bytes: toBinary(
          SubscriptionSchema,

          create(SubscriptionSchema, {
            id: { value: id },
            topic: fromBinary(TopicSchema, topicBytes),
          }),
        ),
      },
    };
  },

  /**
   * Decodes and validates a typed incoming request.
   *
   * @param kind Expected request kind.
   * @param bytes Serialized subscription request bytes.
   * @param transport Safe request transport metadata.
   * @param decoder Decodes a policy view or the original envelope for forwarding.
   * @returns The decoded request when its kind matches.
   */

  decode(
    kind: "subscribe" | "activate" | "cancel",
    bytes: Uint8Array,
    transport: TransportRequestContext,
    decoder = IncomingRequests,
  ): Extract<IncomingRequest, { readonly kind: typeof kind }> | undefined {
    const result = decoder.decode({ kind, value: bytes.slice(), transport });
    return result?.kind === kind ? result : undefined;
  },

  /**
   * Builds actor context from resolved credentials.
   *
   * @param context The authenticated or RPC context.
   * @returns The trusted actor context.
   */
  trustedContext(context: Awaited<ReturnType<ContextResolver["resolve"]>>): ActorContext {
    return create(ActorContextSchema, {
      actor: context.actor,
      timestamp: context.timestamp,
      ...(context.tenant === undefined ? {} : { tenantId: context.tenant }),
      ...(context.zoneId === undefined ? {} : { zoneId: context.zoneId }),
      ...(context.language === undefined ? {} : { language: context.language }),
    });
  },

  /**
   * Checks whether requested context matches trusted context.
   *
   * @param requested Context supplied by the caller.
   * @param trusted Context resolved by authentication.
   * @returns Whether requested context matches authentication.
   */
  matches(requested: ActorContext, trusted: ActorContext): boolean {
    return SubscriptionGatewayValues.contextsEqual(requested, trusted);
  },

  /**
   * Compares authenticated actor and tenant identities.
   *
   * @param left First context to compare.
   * @param right Second context to compare.
   * @returns Whether the actor and tenant identities match.
   */
  contextsEqual(left: ActorContext, right: ActorContext): boolean {
    if (left.actor?.value !== right.actor?.value) return false;

    if (left.tenantId === undefined || right.tenantId === undefined)
      return left.tenantId === right.tenantId;
    const first = toBinary(TenantIdSchema, left.tenantId);
    const second = toBinary(TenantIdSchema, right.tenantId);
    return (
      first.byteLength === second.byteLength && first.every((byte, index) => byte === second[index])
    );
  },

  /**
   * Transforms subscription context with authenticated values.
   *
   * @param incoming Decoded subscription request.
   * @param context The authenticated or RPC context.
   * @returns Serialized subscription with trusted context.
   */
  rewrite(
    incoming: Extract<IncomingRequest, { readonly kind: "subscribe" | "activate" | "cancel" }>,
    context: ActorContext,
  ): Uint8Array {
    if (incoming.kind === "subscribe") {
      const topic = clone(TopicSchema, incoming.topic);
      topic.context = clone(ActorContextSchema, context);
      return toBinary(TopicSchema, topic);
    }
    const subscription = clone(SubscriptionSchema, incoming.subscription);

    const topic =
      subscription.topic === undefined
        ? create(TopicSchema)
        : clone(TopicSchema, subscription.topic);
    topic.context = clone(ActorContextSchema, context);
    subscription.topic = topic;
    return toBinary(SubscriptionSchema, subscription);
  },

  /**
   * Determines the subscription operation for a request.
   *
   * @param request The admitted or incoming request.
   * @returns The recognized subscription operation, if any.
   */
  operationFor(
    request: SubscriptionGatewayRequest,
  ): "subscribe" | "activate" | "cancel" | undefined {
    if (request.service !== "spine.client.SubscriptionService") return undefined;
    if (request.method === "Subscribe" && request.wire.kind === "subscription-topic")
      return "subscribe";
    if (request.method === "Activate" && request.wire.kind === "public-subscription")
      return "activate";
    if (request.method === "Cancel" && request.wire.kind === "public-subscription") return "cancel";
    return undefined;
  },

  /**
   * Copies safe transport metadata from the request.
   *
   * @param request The admitted or incoming request.
   * @returns Copied safe transport context.
   */
  snapshotTransport(request: SubscriptionGatewayRequest): TransportRequestContext {
    return Object.freeze({
      service: request.service,
      method: request.method,
      ...(request.transport.origin === undefined ? {} : { origin: request.transport.origin }),
      ...(request.transport.requestId === undefined
        ? {}
        : { requestId: request.transport.requestId }),
      ...(request.transport.correlationId === undefined
        ? {}
        : { correlationId: request.transport.correlationId }),

      ...(request.transport.peerAddress === undefined
        ? {}
        : { peerAddress: request.transport.peerAddress }),
      ...(request.transport.userAgent === undefined
        ? {}
        : { userAgent: request.transport.userAgent }),
    });
  },

  /**
   * Builds a rejected gateway result.
   *
   * @param reason The original failure reason.
   * @returns The rejected gateway result.
   */
  rejected(
    reason: Extract<SubscriptionGatewayResult, { readonly kind: "rejected" }>["reason"],
  ): SubscriptionGatewayResult {
    return { kind: "rejected", reason };
  },

  /**
   * Converts a Protobuf timestamp to safe milliseconds.
   *
   * @param seconds Whole timestamp seconds.
   * @param nanos Timestamp nanoseconds.
   * @returns Safe milliseconds, or undefined for invalid input.
   */
  timestampMs(seconds: bigint, nanos: number): number | undefined {
    const value = Number(seconds);
    if (
      !Number.isSafeInteger(value) ||
      !Number.isInteger(nanos) ||
      nanos < 0 ||
      nanos >= 1_000_000_000
    )
      return undefined;
    const result = value * 1_000 + Math.floor(nanos / 1_000_000);
    return Number.isSafeInteger(result) ? result : undefined;
  },

  /**
   * Validates supplied gateway subscription limits.
   *
   * @param input Caller-supplied limits.
   * @returns Validated gateway limits.
   */
  limits(input: SubscriptionGatewayLimits | undefined): SubscriptionGatewayLimits {
    const value = { ...input };
    for (const limit of Object.values(value))
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new Error("subscription limits must be positive safe integers");
    return value;
  },

  /**
   * Copies a gateway request for admission.
   *
   * @param request The admitted or incoming request.
   * @param limit Configured admission bounds.
   * @returns The copied request, or undefined when too large.
   */
  admit(
    request: SubscriptionGatewayRequest,
    limit: SubscriptionGatewayLimits,
  ): SubscriptionGatewayRequest | undefined {
    if (
      limit.maxRequestBytes !== undefined &&
      request.wire.bytes.byteLength > limit.maxRequestBytes
    )
      return undefined;
    return {
      service: request.service,
      method: request.method,
      wire: { kind: request.wire.kind, bytes: request.wire.bytes.slice() },

      ...(request.credential === undefined
        ? {}
        : { credential: { kind: request.credential.kind, value: request.credential.value } }),
      transport: SubscriptionGatewayValues.snapshotTransport(request),
      ...(request.updates === undefined ? {} : { updates: request.updates }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
  },

  /**
   * Waits for one subscription operation, applying an optional timeout.
   *
   * @typeParam T The operation result.
   * @param effect The in-flight operation.
   * @param milliseconds Maximum duration in milliseconds.
   * @param controller Controller used to cancel the operation.
   * @returns The operation result before timeout.
   */
  async withTimeout<T>(
    effect: Promise<T>,
    milliseconds: number | undefined,
    controller: AbortController,
  ): Promise<T> {
    if (controller.signal.aborted) throw new Error("subscription operation aborted");
    let handle: unknown;
    const expiry =
      milliseconds === undefined
        ? undefined
        : new Promise<never>((_, reject) => {
            handle = setTimeout(() => {
              controller.abort();
              reject(new Error("subscription operation timed out"));
            }, milliseconds);
          });
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          reject(new Error("subscription operation aborted"));
        },
        { once: true },
      );
    });
    try {
      return await Promise.race(
        expiry === undefined ? [effect, aborted] : [effect, expiry, aborted],
      );
    } finally {
      clearTimeout(handle);
    }
  },
});
