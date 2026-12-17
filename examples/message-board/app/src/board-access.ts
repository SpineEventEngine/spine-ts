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

import { create, equals } from "@bufbuild/protobuf";
import type {
  AuthenticatedPrincipal,
  AuthorizationPolicy,
  AuthorizedRequestContext,
  Clock,
  ContextResolver,
  IncomingRequest,
} from "@spine-event-engine/auth";
import {
  CommandIdSchema,
  OriginSchema,
  TenantIdSchema,
  UserIdSchema,
  type ActorContext,
} from "@spine-event-engine/proto";
import {
  BoardMessageViewSchema,
  BoardIdSchema,
  BoardStatisticsViewSchema,
  AnnouncementBoardViewSchema,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
import { AnyPacker } from "@spine-event-engine/core";
import type { CompositeFilter, Filter, Target } from "@spine-event-engine/proto/client";
import {
  CompositeFilter_CompositeOperator,
  Filter_Operator,
} from "@spine-event-engine/proto/client";
import {
  PostMessageSchema,
  type PostMessage,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/commands_pb.js";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { MessageAlreadyPostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/rejections_pb.js";
import { ReadBoardStats } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/board_queries_app_query.js";

/**
 * Authorizes public-demo requests against their declared board and actor facts.
 */
export class BoardAccessPolicy implements AuthorizationPolicy {
  // prettier-ignore

  /**
   * Checks whether a public-demo request keeps its message author and board consistent.
   *
   * @param principal Supplies the Gateway-owned admission principal.
   * @param request Describes the command, query, subscription, or lifecycle call to authorize.
   * @returns A promise that resolves to `true` when allowed and `false` otherwise.
   */
  authorize(principal: AuthenticatedPrincipal, request: IncomingRequest): Promise<boolean> {
    if (principal.id === "spine-gateway-public" && !this.hasPublicActor(request))
      return Promise.resolve(false);
    if (request.kind === "activate" || request.kind === "cancel") return Promise.resolve(true);
    try {
      const boards = this.boardNames(principal);
      if (request.kind === "command" && request.message?.$typeName === PostMessageSchema.typeName) {
        const message = request.message as PostMessage;
        return Promise.resolve(
          message.author?.value === this.actorFor(principal, request) &&
          message.board !== undefined &&
          boards.includes(message.board.value),
        );
      }
      if (request.kind === "app-query") {
        const message = request.query.message;
        return Promise.resolve(
          message !== undefined &&
          AnyPacker.tryUnpack(message, ReadBoardStats.querySchema) !== undefined,
        );
      }
      if (request.kind !== "query" && request.kind !== "subscribe") return Promise.resolve(false);
      const targets = request.kind === "query" ? [request.target] : request.targets;
      return Promise.resolve(targets.length > 0 && targets.every(target =>
        this.permitsTarget(target, request, principal, boards)));
    } catch {
      return Promise.resolve(false);
    }
  }

  /**
   * Checks the board or the Command Origin in one target.
   *
   * @param target The target under consideration.
   * @param request The operation and its actor context.
   * @param principal The authenticated reader.
   * @param boards Names of boards available to the reader.
   * @returns Whether this target is visible.
   */
  private permitsTarget(
    target: Target,
    request: Extract<IncomingRequest, { kind: "subscribe" | "query" }>,
    principal: AuthenticatedPrincipal,
    boards: readonly string[],
  ): boolean {
    if (
      request.kind === "subscribe" &&
      this.authorizesPostOutcome(
        target,
        request.requestedContext,
        this.actorFor(principal, request),
      )
    )
      return true;
    if (AnyPacker.typeNameFrom(target.type) === MessagePostedSchema.typeName)
      return request.kind === "subscribe" && target.criterion.case === "includeAll";
    if (
      AnyPacker.typeNameFrom(target.type) === AnnouncementBoardViewSchema.typeName ||
      AnyPacker.typeNameFrom(target.type) === BoardStatisticsViewSchema.typeName
    )
      return true;
    return this.authorizesBoard(target, boards);
  }

  /**
   * Returns the actor allowed for this request.
   * @param principal The admitted principal.
   * @param request The decoded request.
   * @returns The authenticated or public-demo actor.
   */
  private actorFor(
    principal: AuthenticatedPrincipal,
    request: IncomingRequest,
  ): string | undefined {
    return principal.id === "spine-gateway-public"
      ? request.requestedContext.actor?.value
      : principal.id;
  }

  /**
   * Checks that a public request declares an actor.
   * @param request The decoded request.
   * @returns Whether a nonempty actor was declared.
   */
  private hasPublicActor(request: IncomingRequest): boolean {
    const actor = request.requestedContext.actor?.value;
    return actor !== undefined && actor.trim().length > 0;
  }

  /**
   * Returns the boards available to the admitted principal.
   * @param principal The admitted principal.
   * @returns Authorized board names.
   */
  private boardNames(principal: AuthenticatedPrincipal): readonly string[] {
    return principal.id === "spine-gateway-public"
      ? ["general", "announcements"]
      : (principal.attributes?.boards?.split(",").filter(Boolean) ?? []);
  }

  /**
   * Checks a self-origin PostMessage outcome topic without broad Event visibility.
   * @param target The selected Event or rejection target.
   * @param context The subscription request context.
   * @param actor The authenticated or public-demo actor.
   * @returns Whether the topic is constrained to that actor's exact Command origin.
   */
  private authorizesPostOutcome(
    target: Target,
    context: ActorContext,
    actor: string | undefined,
  ): boolean {
    if (
      AnyPacker.typeNameFrom(target.type) !== MessagePostedSchema.typeName &&
      AnyPacker.typeNameFrom(target.type) !== MessageAlreadyPostedSchema.typeName
    )
      return false;
    if (actor === undefined || target.criterion.case !== "filters") return false;
    const filters = target.criterion.value;
    if (filters.idFilter !== undefined || filters.filter.length !== 1) return false;
    const composite = filters.filter[0];
    if (
      composite?.operator !== CompositeFilter_CompositeOperator.ALL ||
      composite.filter.length !== 1 ||
      composite.compositeFilter.length !== 0
    )
      return false;
    const filter = composite.filter[0];
    if (
      filter?.fieldPath?.fieldName.join(".") !== "context.past_message" ||
      filter.operator !== Filter_Operator.EQUAL
    )
      return false;
    return this.matchesPostOrigin(filter, context, actor);
  }

  /**
   * Checks the packed Command identity and actor for one allowed Event filter.
   * @param filter The exact Origin equality criterion.
   * @param context The subscription request context.
   * @param actor The admitted actor.
   * @returns Whether this is a self-origin PostMessage outcome.
   */
  private matchesPostOrigin(filter: Filter, context: ActorContext, actor: string): boolean {
    const origin =
      filter.value === undefined ? undefined : AnyPacker.tryUnpack(filter.value, OriginSchema);
    const id =
      origin?.message?.id === undefined
        ? undefined
        : AnyPacker.tryUnpack(origin.message.id, CommandIdSchema);
    return (
      id !== undefined &&
      id.uuid.trim().length > 0 &&
      AnyPacker.typeNameFrom(origin?.message?.typeName) === PostMessageSchema.typeName &&
      origin?.actorContext?.actor?.value === actor &&
      context.actor?.value === actor &&
      ((origin.actorContext.tenantId === undefined && context.tenantId === undefined) ||
        (origin.actorContext.tenantId !== undefined &&
          context.tenantId !== undefined &&
          equals(TenantIdSchema, origin.actorContext.tenantId, context.tenantId)))
    );
  }

  /**
   * Checks that a target remains within an allowed board.
   * @param target The query or subscription target.
   * @param boards The allowed board names.
   * @returns Whether every visible result is confined to an allowed board.
   */
  private authorizesBoard(target: Target, boards: readonly string[]): boolean {
    if (AnyPacker.typeNameFrom(target.type) !== BoardMessageViewSchema.typeName) return false;
    if (target.criterion.case !== "filters") return false;
    let authorized = false;
    for (const filter of target.criterion.value.filter)
      authorized = this.guaranteesAuthorizedBoard(filter, boards) || authorized;
    return authorized;
  }

  /**
   * Checks whether a composite filter guarantees an authorized board.
   * @param composite The filter subtree.
   * @param boards The allowed board names.
   * @returns Whether the subtree confines results to an allowed board.
   */
  private guaranteesAuthorizedBoard(
    composite: CompositeFilter,
    boards: readonly string[],
  ): boolean {
    const results = new WeakMap<object, boolean>();
    const active = new WeakSet<object>();
    const pending: ({ node: CompositeFilter } | { leave: CompositeFilter })[] = [
      { node: composite },
    ];
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      if ("leave" in frame) {
        const node = frame.leave;
        results.set(node, this.authorizedGroup(node, boards, results));
        active.delete(node);
      } else {
        const node = frame.node;
        if (active.has(node)) throw new TypeError("Board filter must not contain cycles.");
        active.add(node);
        pending.push({ leave: node });
        for (const child of node.compositeFilter.slice().reverse()) pending.push({ node: child });
      }
    }
    return results.get(composite) ?? false;
  }

  /**
   * Returns the authorization result of one group.
   *
   * @param node Composite filter.
   * @param boards Allowed board names.
   * @param results Authorization results for child groups.
   * @returns Whether this group confines results to an allowed board.
   */
  private authorizedGroup(
    node: CompositeFilter,
    boards: readonly string[],
    results: WeakMap<object, boolean>,
  ): boolean {
    const guaranteed = node.filter.map((filter) => this.matchesAuthorizedBoard(filter, boards));
    for (const child of node.compositeFilter) guaranteed.push(results.get(child) ?? false);
    return (
      guaranteed.length > 0 &&
      (node.operator === CompositeFilter_CompositeOperator.ALL
        ? guaranteed.some(Boolean)
        : node.operator === CompositeFilter_CompositeOperator.EITHER && guaranteed.every(Boolean))
    );
  }

  /**
   * Checks whether a simple filter selects one allowed board.
   * @param filter The simple filter.
   * @param boards The allowed board names.
   * @returns Whether the filter limits results to an allowed board.
   */
  private matchesAuthorizedBoard(
    filter: CompositeFilter["filter"][number],
    boards: readonly string[],
  ): boolean {
    if (
      filter.fieldPath?.fieldName.join(".") !== "board" ||
      filter.operator !== Filter_Operator.EQUAL
    ) {
      return false;
    }
    const board =
      filter.value === undefined ? undefined : AnyPacker.tryUnpack(filter.value, BoardIdSchema);
    return board !== undefined && boards.includes(board.value);
  }
}

/**
 * Rebuilds trusted public-demo actor context from a decoded request.
 */
export class BoardContextResolver implements ContextResolver {
  // prettier-ignore

  /**
   * Resolves trusted context for a gateway request.
   *
   * @param _principal Supplies the Gateway-owned admission principal.
   * @param request Supplies the decoded gateway request containing the chosen actor.
   * @param clock Supplies the gateway-owned timestamp.
   * @returns A promise that resolves to trusted actor, tenant, and timestamp context.
   */
  async resolve(
    _principal: AuthenticatedPrincipal,
    request: IncomingRequest,
    clock: Clock,
  ): Promise<AuthorizedRequestContext> {
    if (_principal.id !== "spine-gateway-public") return this.resolveContext(_principal, clock);
    const actor = request.requestedContext.actor?.value;
    if (actor === undefined || actor.length === 0) throw new Error("Public demo actor is required.");
    return Promise.resolve({ actor: create(UserIdSchema, { value: actor }), timestamp: clock.now() });
  }

  /**
   * Resolves the display-only public-demo context when no request is present.
   *
   * @param principal Identifies the authenticated MessageBoard actor.
   * @param clock Supplies the gateway-owned timestamp.
   * @returns A promise that resolves to trusted actor, tenant, and timestamp context.
   */
  resolveContext(
    principal: AuthenticatedPrincipal,
    clock: Clock,
  ): Promise<AuthorizedRequestContext> {
    const tenant = principal.attributes?.tenant;
    return Promise.resolve({
      actor: create(UserIdSchema, { value: principal.id }),
      ...(tenant === undefined
        ? {}
        : { tenant: create(TenantIdSchema, { kind: { case: "value", value: tenant } }) }),
      timestamp: clock.now(),
      authorityFacts: {
        canReadRestricted: principal.attributes?.canReadRestricted === "true",
      },
    });
  }
}
