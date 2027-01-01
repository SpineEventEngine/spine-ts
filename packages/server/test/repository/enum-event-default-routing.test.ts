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

import { create } from "@bufbuild/protobuf";
import { EnumValueSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { EventContextSchema, EventIdSchema, EventSchema } from "@spine-event-engine/proto";
import { describe, expect, it } from "vitest";
import { ProjectPhase as ProducerProjectPhase } from "../../../core/test-fixtures/generated/identity_states_pb.js";

import {
  ProjectPhaseSelectedSchema,
  type ProjectPhaseSelected,
} from "../../test-fixtures/generated/repository-routing/project_phase_events_pb.js";
import {
  ProjectPhase,
  ProjectPhaseViewSchema,
} from "../../test-fixtures/generated/repository-routing/project_phase_states_pb.js";
import { EntityHandlers, Projection, Repository } from "../../src/index.js";

class PhaseProjection extends Projection<ProjectPhase, typeof ProjectPhaseViewSchema> {
  subscribe(event: ProjectPhaseSelected): void {
    void event;
  }
}

describe("default Event routing to an enum ID", () => {
  it("uses the Event's compatible first field when the packed producer omits its enum declaration", async () => {
    const handlers = EntityHandlers.define(PhaseProjection, ProjectPhaseViewSchema, (builder) => [
      builder.subscribe(ProjectPhaseSelectedSchema, "subscribe"),
    ]);
    const repository = new Repository({
      entityType: PhaseProjection,
      schema: ProjectPhaseViewSchema,
      handlers,
    });
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "phase-selected" }),
      context: create(EventContextSchema, {
        producerId: AnyPacker.pack(
          EnumValueSchema,
          create(EnumValueSchema, { name: "REVIEWING", number: ProducerProjectPhase.REVIEWING }),
        ),
      }),
      message: AnyPacker.pack(
        ProjectPhaseSelectedSchema,
        create(ProjectPhaseSelectedSchema, { id: ProjectPhase.PREPARING }),
      ),
    });

    expect(ProducerProjectPhase.REVIEWING).toBe(ProjectPhase.REVIEWING);
    expect((await repository.routeEvent(event)).entityIds).toEqual([ProjectPhase.PREPARING]);
  });
});
