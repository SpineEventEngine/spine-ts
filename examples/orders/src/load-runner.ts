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

import { randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";
import { TypeUrls, AnyPacker } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  CommandSchema,
  UserIdSchema,
  type TenantId,
} from "@spine-event-engine/proto";
import { CommandService } from "@spine-event-engine/proto/client";
import { TargetFiltersSchema, TargetSchema } from "@spine-event-engine/proto/client";
import { QueryIdSchema, type QueryResponse, QuerySchema } from "@spine-event-engine/proto/client";
import { QueryService } from "@spine-event-engine/proto/client";
import {
  TopicIdSchema,
  TopicSchema,
  type SubscriptionUpdate,
} from "@spine-event-engine/proto/client";
import { SubscriptionService } from "@spine-event-engine/proto/client";
import { SignalMetadata } from "@spine-event-engine/server";

import { CreateOrderSchema } from "../generated/spine/examples/orders/commands_pb.js";
import { OrderSummarySchema } from "../generated/spine/examples/orders/read_models_pb.js";
import { LatencyDistribution, type LatencyPercentiles } from "./internal/latency-distribution.js";

export type { LatencyPercentiles } from "./internal/latency-distribution.js";

/**
 * Supported independent-user levels for an Orders load scenario.
 */
export const ordersLoadLevels = [10, 100, 1000] as const;

/**
 * A supported count of independent users for a load run.
 */
export type OrdersLoadLevel = (typeof ordersLoadLevels)[number];

/**
 * Configures an Orders load run.
 */
export interface OrdersLoadOptions {
  // prettier-ignore

  /**
   * Base URL of the server receiving the load.
   */
  readonly baseUrl: string;

  /**
   * Number of independent users to execute.
   */
  readonly users: OrdersLoadLevel;

  /**
   * Distributes users across these configured tenants.
   */
  readonly tenants: readonly TenantId[];

  /**
   * Maximum duration for each visibility operation, in milliseconds.
   */
  readonly visibilityTimeoutMs?: number;
}

/**
 * Summarizes a completed Orders load run.
 */
export interface OrdersLoadResult {
  // prettier-ignore

  /**
   * Number of requested independent users.
   */
  readonly users: number;

  /**
   * Groups outcomes by selected tenant value.
   */
  readonly perTenant: Readonly<Record<string, OrdersTenantLoadResult>>;

  /**
   * Number of users whose command-query-subscription flow rejected.
   */
  readonly failedUsers: number;

  /**
   * Number of users with an acknowledged command.
   */
  readonly commandAcknowledgements: number;

  /**
   * Number of users whose query observed the created order.
   */
  readonly queryVisibilities: number;

  /**
   * Number of users whose subscription delivered the created order.
   */
  readonly subscriptionDeliveries: number;

  /**
   * Percentiles for command acknowledgement latency.
   */
  readonly commandAcknowledgementLatency: LatencyPercentiles;

  /**
   * Percentiles for query visibility latency.
   */
  readonly queryVisibilityLatency: LatencyPercentiles;

  /**
   * Percentiles for subscription delivery latency.
   */
  readonly subscriptionDeliveryLatency: LatencyPercentiles;

  /**
   * Successful user flows per elapsed second.
   */
  readonly throughputPerSecond: number;

  /**
   * Bounded classification of rejected users for diagnostic load runs.
   */
  readonly failureMessages: Readonly<Record<string, number>>;
}

/**
 * Counts selected users, failed flows, and independently completed phases for one tenant.
 */
export interface OrdersTenantLoadResult {
  /**
   * Counts selected users.
   */
  readonly users: number;

  /**
   * Counts rejected user flows.
   */
  readonly failedUsers: number;

  /**
   * Counts acknowledged CreateOrder commands.
   */
  readonly commandAcknowledgements: number;

  /**
   * Counts visible OrderSummary queries.
   */
  readonly queryVisibilities: number;

  /**
   * Counts delivered OrderSummary subscription updates.
   */
  readonly subscriptionDeliveries: number;
}

const metadata = new SignalMetadata();
const maximumSharedSessions = 16;
const maximumConcurrentUsers = 10;

/**
 * Executes independent clients through the generated command, query, and subscription services.
 *
 * @param options Server and user-count settings for the run.
 * @returns Aggregate successes, failures, latency percentiles, and throughput.
 */
export async function runOrdersLoad(options: OrdersLoadOptions): Promise<OrdersLoadResult> {
  return await new OrdersLoadRun(options).execute();
}

/**
 * Latencies observed for one accepted order user flow.
 */
interface UserResult {
  readonly commandAcknowledgementMs: number;
  readonly queryVisibilityMs: number;
  readonly subscriptionDeliveryMs: number;
}

/**
 * Retains each completed user milestone even when a later phase rejects.
 */
interface UserProgress {
  readonly commandAcknowledgementMs?: number;
  readonly queryVisibilityMs?: number;
  readonly subscriptionDeliveryMs?: number;
}

/**
 * Runs Orders users in bounded waves over shared HTTP/2 sessions.
 */
class OrdersLoadRun {
  private readonly timeoutMs: number;

  private readonly sessions: Http2SessionManager[];

  private readonly progress: UserProgress[] = [];

  /**
   * Creates shared sessions and resolves the per-user visibility limit.
   *
   * @param options Server, user count, and optional visibility deadline.
   */
  constructor(private readonly options: OrdersLoadOptions) {
    this.timeoutMs = options.visibilityTimeoutMs ?? 5_000;
    this.sessions = Array.from(
      { length: Math.min(options.users, maximumSharedSessions) },
      () => new Http2SessionManager(options.baseUrl),
    );
  }

  /**
   * Executes all user waves and releases their HTTP/2 sessions.
   *
   * @returns Aggregate load results and classified failures.
   */
  async execute(): Promise<OrdersLoadResult> {
    const startedAt = performance.now();
    try {
      const settled = await this.settleUsers();
      return this.summarize(settled, performance.now() - startedAt);
    } finally {
      for (const session of this.sessions) session.abort();
    }
  }

  /**
   * Collects users in bounded waves so individual failures remain observable.
   *
   * @returns Fulfilled or rejected results in submission order.
   */
  private async settleUsers(): Promise<PromiseSettledResult<UserResult>[]> {
    const settled: PromiseSettledResult<UserResult>[] = [];
    for (let firstUser = 0; firstUser < this.options.users; firstUser += maximumConcurrentUsers) {
      const count = Math.min(maximumConcurrentUsers, this.options.users - firstUser);
      const wave = await Promise.allSettled(
        Array.from({ length: count }, (_, offset) => this.runUser(firstUser + offset)),
      );
      settled.push(...wave);
    }
    return settled;
  }

  /**
   * Gets a shared session for one independent user.
   *
   * @param index Zero-based user position in this run.
   * @returns The user flow and its measured latencies.
   */
  private runUser(index: number): Promise<UserResult> {
    const session = this.sessions[index % this.sessions.length];
    const tenantId = this.options.tenants[index % this.options.tenants.length];
    if (tenantId === undefined) throw new Error("Orders load requires a configured tenant.");
    if (session === undefined) throw new Error("Load runner did not allocate an HTTP/2 session.");
    const user = new OrdersUserRun(this.options.baseUrl, index, this.timeoutMs, session, tenantId);
    this.progress[index] = user.progress;
    return user.execute();
  }

  /**
   * Calculates throughput and latency summaries from settled users.
   *
   * @param settled User outcomes from every wave.
   * @param elapsedMs Total wall time spent running the waves.
   * @returns Counts, latency percentiles, and failure classifications.
   */
  private summarize(
    settled: readonly PromiseSettledResult<UserResult>[],
    elapsedMs: number,
  ): OrdersLoadResult {
    const results = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    return {
      users: this.options.users,
      perTenant: this.perTenant(settled),
      failedUsers: settled.length - results.length,
      commandAcknowledgements: this.phaseValues("commandAcknowledgementMs").length,
      queryVisibilities: this.phaseValues("queryVisibilityMs").length,
      subscriptionDeliveries: this.phaseValues("subscriptionDeliveryMs").length,
      commandAcknowledgementLatency: LatencyDistribution.from(
        this.phaseValues("commandAcknowledgementMs"),
      ).percentiles(),
      queryVisibilityLatency: LatencyDistribution.from(
        this.phaseValues("queryVisibilityMs"),
      ).percentiles(),
      subscriptionDeliveryLatency: LatencyDistribution.from(
        this.phaseValues("subscriptionDeliveryMs"),
      ).percentiles(),
      throughputPerSecond: elapsedMs === 0 ? 0 : (results.length * 1_000) / elapsedMs,
      failureMessages: this.classifyFailures(settled),
    };
  }

  /**
   * Reads completed latencies for one independently reported phase.
   *
   * @param phase The completed milestone to summarize.
   * @returns Latencies from users who reached that milestone.
   */
  private phaseValues(phase: keyof UserProgress): number[] {
    return this.progress.flatMap((user) => (user[phase] === undefined ? [] : [user[phase]]));
  }

  /**
   * Groups outcomes for each selected tenant.
   *
   * @param settled User outcomes in submission order.
   * @returns Counts grouped by the configured tenant values.
   */
  private perTenant(
    settled: readonly PromiseSettledResult<UserResult>[],
  ): OrdersLoadResult["perTenant"] {
    const counts: Record<string, OrdersTenantLoadResult> = {};
    for (let index = 0; index < settled.length; index += 1) {
      const tenantId = this.options.tenants[index % this.options.tenants.length];
      if (tenantId?.kind.case !== "value")
        throw new Error("Orders load requires value tenant IDs.");
      const tenant = tenantId.kind.value;
      const current = counts[tenant] ?? {
        users: 0,
        failedUsers: 0,
        commandAcknowledgements: 0,
        queryVisibilities: 0,
        subscriptionDeliveries: 0,
      };
      const success = settled[index]?.status === "fulfilled" ? 1 : 0;
      const progress = this.progress[index];
      counts[tenant] = {
        users: current.users + 1,
        failedUsers: current.failedUsers + (1 - success),
        commandAcknowledgements:
          current.commandAcknowledgements +
          (progress?.commandAcknowledgementMs === undefined ? 0 : 1),
        queryVisibilities:
          current.queryVisibilities + (progress?.queryVisibilityMs === undefined ? 0 : 1),
        subscriptionDeliveries:
          current.subscriptionDeliveries + (progress?.subscriptionDeliveryMs === undefined ? 0 : 1),
      };
    }
    return counts;
  }

  /**
   * Groups rejected user flows by their reported error message.
   *
   * @param settled User outcomes from every wave.
   * @returns Failure counts keyed by message.
   */
  private classifyFailures(
    settled: readonly PromiseSettledResult<UserResult>[],
  ): Record<string, number> {
    const messages: Record<string, number> = {};
    for (const result of settled) {
      if (result.status !== "rejected") continue;
      const message =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      messages[message] = (messages[message] ?? 0) + 1;
    }
    return messages;
  }
}

/**
 * First subscription update and iterator awaiting later order events.
 */
interface SubscriptionRead {
  readonly iterator: AsyncIterator<SubscriptionUpdate>;
  readonly firstUpdate: Promise<IteratorResult<SubscriptionUpdate>>;
}

/**
 * Executes one correlated order command, query, and subscription flow.
 */
class OrdersUserRun {
  /**
   * Records each milestone as soon as it completes.
   */
  readonly progress: {
    commandAcknowledgementMs?: number;
    queryVisibilityMs?: number;
    subscriptionDeliveryMs?: number;
  } = {};

  private readonly id: string;

  private readonly actorContext;

  private readonly commands;

  private readonly queries;

  private readonly subscriptions;

  private readonly controller = new AbortController();

  /**
   * Creates transport clients and a distinct actor and order ID.
   *
   * @param baseUrl URL of the command, query, and subscription services.
   * @param index Zero-based user position in the load run.
   * @param timeoutMs Maximum wait for each visibility operation.
   * @param session Shared HTTP/2 session used by this user.
   * @param tenantId Complete tenant identity carried by this user's signals.
   */
  constructor(
    baseUrl: string,
    private readonly index: number,
    private readonly timeoutMs: number,
    session: Http2SessionManager,
    private readonly tenantId: TenantId,
  ) {
    const transport = createGrpcTransport({ baseUrl, sessionManager: session });
    this.commands = createClient(CommandService, transport);
    this.queries = createClient(QueryService, transport);
    this.subscriptions = createClient(SubscriptionService, transport);
    this.id = `load-${String(index)}-${randomUUID()}`;
    this.actorContext = create(ActorContextSchema, {
      ...metadata.actorContext({
        actor: create(UserIdSchema, { value: `load-user-${String(index)}` }),
        tenantId,
      }),
      timestamp: metadata.timestamp(),
    });
  }

  /**
   * Records one accepted command, visible query, and correlated update.
   *
   * @returns Latencies for the three observed milestones.
   */
  async execute(): Promise<UserResult> {
    let read: SubscriptionRead | undefined;
    try {
      read = await this.startSubscription();
      const submittedAt = performance.now();
      const commandAcknowledgementMs = await this.postCommand(submittedAt);
      this.progress.commandAcknowledgementMs = commandAcknowledgementMs;
      const queryVisibilityMs = await this.waitForVisibility(submittedAt);
      this.progress.queryVisibilityMs = queryVisibilityMs;
      const subscriptionDeliveryMs = await this.readSubscription(read.firstUpdate);
      this.progress.subscriptionDeliveryMs = subscriptionDeliveryMs;
      return { commandAcknowledgementMs, queryVisibilityMs, subscriptionDeliveryMs };
    } finally {
      await this.cleanup(read?.iterator);
    }
  }

  /**
   * Validates the response-only activation ACK before reading business updates.
   *
   * @returns Live iterator and its first pending business update.
   */
  private async startSubscription(): Promise<SubscriptionRead> {
    const subscription = await this.withTimeout(
      this.subscriptions.subscribe(this.topic(), {
        signal: this.controller.signal,
      }),
      "subscription creation",
      this.timeoutMs,
      this.controller,
    );
    const iterator = this.subscriptions
      .activate(subscription, { signal: this.controller.signal })
      [Symbol.asyncIterator]();
    const acknowledgement = await this.withTimeout(
      iterator.next(),
      "subscription activation ACK",
      this.timeoutMs,
      this.controller,
    );
    if (
      acknowledgement.done ||
      acknowledgement.value.response?.status?.status.case !== "ok" ||
      acknowledgement.value.subscription?.id?.value !== subscription.id?.value ||
      acknowledgement.value.subscription?.topic?.id?.value !== subscription.topic?.id?.value ||
      acknowledgement.value.update.case !== undefined
    )
      throw new Error("Order subscription did not return a matching activation ACK.");
    const firstUpdate = iterator.next();
    void this.ignoreCancellation(firstUpdate);
    return { iterator, firstUpdate };
  }

  /**
   * Posts this user’s CreateOrder command and requires an OK acknowledgement.
   *
   * @param submittedAt Monotonic timestamp taken immediately before posting.
   * @returns Elapsed milliseconds to acknowledgement.
   */
  private async postCommand(submittedAt: number): Promise<number> {
    const acknowledgement = await this.withTimeout(
      this.commands.post(this.command(), { signal: this.controller.signal }),
      "command acknowledgement",
      this.timeoutMs,
      this.controller,
    );
    if (acknowledgement.status?.status.case !== "ok")
      throw new Error(
        `CreateOrder acknowledgement was ${acknowledgement.status?.status.case ?? "missing"}.`,
      );
    return performance.now() - submittedAt;
  }

  /**
   * Builds the generated CreateOrder envelope for this user.
   *
   * @returns A command with a distinct ID and actor context.
   */
  private command() {
    return create(CommandSchema, {
      id: metadata.commandId(),
      context: metadata.commandContext({ actorContext: this.actorContext }),
      message: AnyPacker.pack(
        CreateOrderSchema,
        create(CreateOrderSchema, { id: this.id, skuId: `sku-${String(this.index)}` }),
      ),
    });
  }

  /**
   * Waits for the exact order projection until it is visible or the deadline passes.
   *
   * @param startedAt Monotonic timestamp taken before command posting.
   * @returns Elapsed milliseconds to query visibility.
   */
  private async waitForVisibility(startedAt: number): Promise<number> {
    const deadline = performance.now() + this.timeoutMs;
    while (performance.now() < deadline) {
      const response = await this.readQuery();
      if (this.isVisible(response)) return performance.now() - startedAt;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`OrderSummary ${this.id} was not visible within ${String(this.timeoutMs)}ms.`);
  }

  /**
   * Reads the projection for this user under the visibility limit.
   *
   * @returns The query response to inspect for the order ID.
   */
  private async readQuery() {
    return await this.withTimeout(
      this.queries.read(this.query(), { signal: this.controller.signal }),
      "query visibility read",
      this.timeoutMs,
      this.controller,
    );
  }

  /**
   * Builds a fresh query for this user’s exact order target.
   *
   * @returns A generated query with a distinct query ID.
   */
  private query() {
    return create(QuerySchema, {
      id: create(QueryIdSchema, { value: `load-query-${this.id}-${randomUUID()}` }),
      target: this.target(),
      context: this.actorContext,
    });
  }

  /**
   * Checks whether a successful query contains this user’s order.
   *
   * @param response Query response to inspect.
   * @returns True only for the correlated OrderSummary.
   */
  private isVisible(response: QueryResponse): boolean {
    return (
      response.response?.status?.status.case === "ok" &&
      response.message.some(
        (row) =>
          row.state !== undefined &&
          AnyPacker.tryUnpack(row.state, OrderSummarySchema)?.id === this.id,
      )
    );
  }

  /**
   * Validates the first business update after activation and records its latency.
   *
   * @param firstUpdate Pending first update after the activation ACK.
   * @returns Elapsed milliseconds to the correlated update.
   */
  private async readSubscription(
    firstUpdate: Promise<IteratorResult<SubscriptionUpdate>>,
  ): Promise<number> {
    const startedAt = performance.now();
    const update = await this.withTimeout(
      firstUpdate,
      "order subscription update",
      this.timeoutMs,
      this.controller,
    );
    if (update.done) throw new Error("Order subscription ended before its first update.");
    if (!this.isCorrelated(update.value))
      throw new Error(`Order subscription update was not correlated to ${this.id}.`);
    return performance.now() - startedAt;
  }

  /**
   * Matches a state update to this user’s OrderSummary ID.
   *
   * @param update Subscription update to inspect.
   * @returns True when a matching state is present.
   */
  private isCorrelated(update: SubscriptionUpdate): boolean {
    return (
      update.update.case === "entityUpdates" &&
      update.update.value.update.some(
        (row) =>
          row.kind.case === "state" &&
          AnyPacker.tryUnpack(row.kind.value, OrderSummarySchema)?.id === this.id,
      )
    );
  }

  /**
   * Builds the topic for this user’s order projection.
   *
   * @returns A generated topic with the exact target and actor context.
   */
  private topic() {
    return create(TopicSchema, {
      id: create(TopicIdSchema, { value: `load-topic-${this.id}` }),
      target: [this.target()],
      context: this.actorContext,
    });
  }

  /**
   * Builds an ID-filtered OrderSummary subscription target.
   *
   * @returns A generated target limited to this user’s order.
   */
  private target() {
    return create(TargetSchema, {
      type: TypeUrls.derive(OrderSummarySchema),
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          idFilter: {
            id: [AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: this.id }))],
          },
        }),
      },
    });
  }

  /**
   * Observes the pending read when cancellation rejects it during cleanup.
   *
   * @param promise Pending subscription read to observe.
   * @returns After the read settles or its cancellation is observed.
   */
  private async ignoreCancellation(promise: Promise<unknown>): Promise<void> {
    try {
      await promise;
    } catch {
      // The pending subscription read can reject as expected during cleanup.
    }
  }

  /**
   * Wraps one operation and optionally aborts its controller on expiry.
   *
   * @typeParam T Result produced by the bounded operation.
   * @param promise Operation to await.
   * @param label Name used in a timeout error.
   * @param timeoutMs Maximum wait in milliseconds.
   * @param controller Optional controller to abort on expiry.
   * @returns The original operation result before the deadline.
   */
  private async withTimeout<T>(
    promise: Promise<T>,
    label: string,
    timeoutMs: number,
    controller?: AbortController,
  ): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            controller?.abort();
            reject(new Error(`${label} timed out after ${String(timeoutMs)}ms.`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  /**
   * Cancels the stream and bounds iterator cleanup after the user flow.
   *
   * @param iterator Active update iterator, if activation succeeded.
   * @returns After bounded cleanup has been attempted.
   */
  private async cleanup(iterator?: AsyncIterator<SubscriptionUpdate>): Promise<void> {
    this.controller.abort();
    try {
      await this.withTimeout(
        Promise.resolve(iterator?.return?.()).then(() => undefined),
        "subscription cleanup",
        500,
      );
    } catch {
      // Cancellation races are expected after the shared controller is aborted.
    }
  }
}
