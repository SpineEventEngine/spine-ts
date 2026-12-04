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
import { AgentAiOperationStartedSchema } from "@spine-event-engine/proto/agent";
import { AnyPacker, TypeUrls } from "@spine-event-engine/core";
import { EventSchema, MessageIdSchema } from "@spine-event-engine/proto";
import {
  CommandDispatchedToHandlerSchema,
  EntityStateChangedSchema,
  EventDispatchedToReactorSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { describe, expect, it } from "vitest";

import {
  InternalProjectQueueSchema,
  PublicQueueStatsSchema,
  QueueMonitorSchema,
} from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { ReviewTaskAssignedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";
import { InternalEntityEvents } from "../../src/integration/internal-entity-events.js";

const internalUrl = TypeUrls.derive(InternalProjectQueueSchema);
const publicUrl = TypeUrls.derive(PublicQueueStatsSchema);
const registered = (url: string) =>
  url === internalUrl
    ? InternalProjectQueueSchema
    : url === publicUrl
      ? PublicQueueStatsSchema
      : undefined;

function stateChange(typeUrl: string) {
  const stateSchema = typeUrl === internalUrl ? InternalProjectQueueSchema : PublicQueueStatsSchema;
  const state =
    typeUrl === internalUrl
      ? create(InternalProjectQueueSchema, { id: "queue-1", queue: "ready" })
      : create(PublicQueueStatsSchema, { id: "queue-1" });
  return create(EventSchema, {
    message: AnyPacker.pack(
      EntityStateChangedSchema,
      create(EntityStateChangedSchema, {
        entity: create(MessageIdSchema, { typeUrl }),
        newState: AnyPacker.pack(stateSchema, state),
      }),
    ),
  });
}

describe("internal Entity System Events", () => {
  it("recognizes an internal Agent identified by its operation reference", () => {
    const started = create(AgentAiOperationStartedSchema, {
      operation: {
        agent: {
          typeUrl: TypeUrls.derive(QueueMonitorSchema),
          id: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "inbound" })),
        },
      },
    });
    const envelope = create(EventSchema, {
      message: AnyPacker.pack(AgentAiOperationStartedSchema, started),
    });
    expect(InternalEntityEvents.contains(envelope)).toBe(true);
  });

  it("identifies internal Entity state in a direct update and allows public state", () => {
    expect(InternalEntityEvents.contains(stateChange(internalUrl), registered)).toBe(true);
    expect(InternalEntityEvents.contains(stateChange(publicUrl), registered)).toBe(false);
  });

  it("identifies an internal dispatch receiver even when the payload is a public domain Event", () => {
    const domain = create(EventSchema, {
      message: AnyPacker.pack(
        ReviewTaskAssignedSchema,
        create(ReviewTaskAssignedSchema, { id: "queue-1", name: "review" }),
      ),
    });
    const report = create(EventSchema, {
      message: AnyPacker.pack(
        EventDispatchedToReactorSchema,
        create(EventDispatchedToReactorSchema, {
          receiver: create(MessageIdSchema, { typeUrl: internalUrl }),
          payload: domain,
        }),
      ),
    });
    expect(InternalEntityEvents.contains(report, registered)).toBe(true);
    expect(InternalEntityEvents.contains(domain, registered)).toBe(false);
    const publicReport = create(EventSchema, {
      message: AnyPacker.pack(
        EventDispatchedToReactorSchema,
        create(EventDispatchedToReactorSchema, {
          receiver: create(MessageIdSchema, { typeUrl: publicUrl }),
          payload: domain,
        }),
      ),
    });
    expect(InternalEntityEvents.contains(publicReport, registered)).toBe(false);
  });

  it("follows a System Event enclosed by a dispatch report", () => {
    const nested = stateChange(internalUrl);
    const report = create(EventSchema, {
      message: AnyPacker.pack(
        EventDispatchedToReactorSchema,
        create(EventDispatchedToReactorSchema, {
          receiver: create(MessageIdSchema, { typeUrl: publicUrl }),
          payload: nested,
        }),
      ),
    });
    expect(InternalEntityEvents.contains(report, registered)).toBe(true);
  });

  it("checks a Command dispatch receiver without treating its Command payload as Entity state", () => {
    const report = create(EventSchema, {
      message: AnyPacker.pack(
        CommandDispatchedToHandlerSchema,
        create(CommandDispatchedToHandlerSchema, {
          receiver: create(MessageIdSchema, { typeUrl: internalUrl }),
        }),
      ),
    });
    expect(InternalEntityEvents.contains(report, registered)).toBe(true);
  });
});
