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
import { StringValueSchema, type Any } from "@bufbuild/protobuf/wkt";
import { Client, eq, state } from "@spine-event-engine/client-node";
import { AnyPacker } from "@spine-event-engine/core";
import { EventContextSchema, EventIdSchema, EventSchema } from "@spine-event-engine/proto";
import {
  Application,
  BoundedContext,
  EntityHandlers,
  Projection,
  Repository,
  Server,
  ServerEnvironment,
} from "@spine-event-engine/server";
import {
  NativeNumberedProjectViewSchema,
  ProjectEnvelopeStateSchema,
} from "@spine-event-engine/server-test-fixtures/entity/project_states_pb.js";
import {
  NumberedProjectCreatedSchema,
  PolymorphicProjectChangedSchema,
  type NumberedProjectCreated,
  type PolymorphicProjectChanged,
} from "@spine-event-engine/server-test-fixtures/generated/repository-routing/project_events_pb.js";
import * as ids from "@spine-event-engine/server-test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import { expect, it, vi } from "vitest";

class NumberedProjectView extends Projection<number, typeof NativeNumberedProjectViewSchema> {
  project(event: NumberedProjectCreated): void {
    this.update((draft) => {
      draft.id = event.id;
      draft.name = event.name;
    });
  }
}

class EnvelopeProjectView extends Projection<Any, typeof ProjectEnvelopeStateSchema> {
  project(event: PolymorphicProjectChanged): void {
    this.update((draft) => {
      draft.id = event.id;
      draft.name = event.name;
    });
  }
}

it("decodes scalar and Any removals through the public Node client after Stand commits", async () => {
  const numberedHandlers = EntityHandlers.define(
    NumberedProjectView,
    NativeNumberedProjectViewSchema,
    (builder) => [builder.subscribe(NumberedProjectCreatedSchema, "project")],
  );
  const envelopeHandlers = EntityHandlers.define(
    EnvelopeProjectView,
    ProjectEnvelopeStateSchema,
    (builder) => [builder.subscribe(PolymorphicProjectChangedSchema, "project")],
  );
  const context = BoundedContext.singleTenant("TypedNativeRemoval")
    .add(
      new Repository({
        entityType: NumberedProjectView,
        schema: NativeNumberedProjectViewSchema,
        handlers: numberedHandlers,
      }),
    )
    .add(
      new Repository({
        entityType: EnvelopeProjectView,
        schema: ProjectEnvelopeStateSchema,
        handlers: envelopeHandlers,
      }),
    );
  const environment = ServerEnvironment.newBuilder().build();
  const application = await Application.newBuilder()
    .setServerEnvironment(environment)
    .add(context)
    .build();
  const boundedContext = application.contexts()[0];
  if (boundedContext === undefined) throw new Error("Expected a Bounded Context.");
  const endpoint = await Server.atPort(0).setApplication(application).start();
  const client = Client.connectTo(endpoint.baseUrl);
  const numberedStates: number[] = [];
  const numberedRemovals: number[] = [];
  const envelopeStates: Any[] = [];
  const envelopeRemovals: Any[] = [];
  try {
    const subscription = await client.asGuest().createSubscription([
      state(NativeNumberedProjectViewSchema)
        .where(eq(NativeNumberedProjectViewSchema.field.name, "Matched"))
        .observe((view) => {
          numberedStates.push(view.id);
        })
        .whenNoLongerMatching((id) => {
          numberedRemovals.push(id);
        }),
      state(ProjectEnvelopeStateSchema)
        .where(eq(ProjectEnvelopeStateSchema.field.name, "Matched"))
        .observe((view) => {
          envelopeStates.push(requireValue(view.id));
        })
        .whenNoLongerMatching((id) => {
          envelopeRemovals.push(id);
        }),
    ]);
    try {
      await subscription.activate();
      const projectId = create(ids.ProjectIdSchema, { value: "typed-any" });
      for (const [sequence, name] of ["Matched", "Other", "Matched"].entries()) {
        await boundedContext.eventBus().post(
          create(EventSchema, {
            id: create(EventIdSchema, { value: `numbered-${String(sequence)}` }),
            context: eventContext("7"),
            message: AnyPacker.pack(
              NumberedProjectCreatedSchema,
              create(NumberedProjectCreatedSchema, { id: 7, name }),
            ),
          }),
        );
        await boundedContext.eventBus().post(
          create(EventSchema, {
            id: create(EventIdSchema, { value: `envelope-${String(sequence)}` }),
            context: eventContext("typed-any"),
            message: AnyPacker.pack(
              PolymorphicProjectChangedSchema,
              create(PolymorphicProjectChangedSchema, {
                id: AnyPacker.pack(ids.ProjectIdSchema, projectId),
                name,
              }),
            ),
          }),
        );
        await vi.waitFor(() => {
          expect(numberedStates).toHaveLength(sequence === 2 ? 2 : 1);
          expect(envelopeStates).toHaveLength(sequence === 2 ? 2 : 1);
          expect(numberedRemovals).toHaveLength(sequence === 0 ? 0 : 1);
          expect(envelopeRemovals).toHaveLength(sequence === 0 ? 0 : 1);
        });
      }
      expect(numberedStates).toEqual([7, 7]);
      expect(numberedRemovals).toEqual([7]);
      expect(envelopeStates.map((id) => AnyPacker.unpack(id, ids.ProjectIdSchema).value)).toEqual([
        "typed-any",
        "typed-any",
      ]);
      expect(AnyPacker.unpack(requireValue(envelopeRemovals[0]), ids.ProjectIdSchema).value).toBe(
        "typed-any",
      );
    } finally {
      await subscription.cancel();
    }
  } finally {
    await client.close();
    await endpoint.close();
    await application.close();
  }
});

function eventContext(producerId: string) {
  return create(EventContextSchema, {
    producerId: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: producerId })),
  });
}

function requireValue<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("Expected a test value.");
  return value;
}
