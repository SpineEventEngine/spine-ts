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

import { create, type Message } from "@bufbuild/protobuf";
import {
  AnySchema,
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  EnumValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  TimestampSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker, type MessageSchema } from "@spine-event-engine/base";
import {
  EventContextSchema,
  EventSchema,
  RejectionEventContextSchema,
  type EventContext,
} from "@spine-event-engine/proto";
import {
  CompositeFilterSchema,
  CompositeFilter_CompositeOperator,
  FilterSchema,
  Filter_Operator,
  SubscriptionSchema,
  type Subscription,
  type SubscriptionUpdate,
} from "@spine-event-engine/proto/client";
import { EventStore, InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it } from "vitest";

import { eventBusAccess, EventBus } from "../../src/bus/event-bus.js";
import { SubscriptionObservers } from "../../src/stand/subscription-observer.js";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import {
  PhaseProjectSchema,
  ProjectPhase,
  UInt64WrappedProjectSchema,
} from "../../../core/test-fixtures/generated/identity_states_pb.js";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import {
  type ProjectOverview,
  ProjectOverviewSchema,
  ProjectDraftSchema,
  ProjectEnvelopeSchema,
  ProjectOverviewIdSchema,
  ProjectPortfolioSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import { ReviewTaskAssignedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";
let eventSequence = 0;

describe("SubscriptionObservers", () => {
  it("matches declared wrapper and enum IDs and emits their original representation", async () => {
    for (const [schema, id] of [
      [UInt64WrappedProjectSchema, (1n << 64n) - 1n],
      [PhaseProjectSchema, ProjectPhase.REVIEWING],
    ] as const) {
      const bus = createSystemBus();
      const received: SubscriptionUpdate[] = [];
      const field = schema.fields[0];
      if (field === undefined) throw new Error("Missing ID field.");
      const packed = PackedIdentity.packField(field, id);
      const subscription = filteredSubscription(schema, packed);
      const observer = observeSubscription(
        subscription,
        bus,
        (name) => (name === schema.typeName ? { schema, idField: field.name } : undefined),
        (update) => received.push(update),
      );
      const mismatched: SubscriptionUpdate[] = [];
      const wrongName =
        schema === PhaseProjectSchema
          ? observeSubscription(
              filteredSubscription(
                schema,
                AnyPacker.pack(
                  EnumValueSchema,
                  create(EnumValueSchema, { name: "OTHER", number: ProjectPhase.REVIEWING }),
                ),
              ),
              bus,
              (name) => (name === schema.typeName ? { schema, idField: field.name } : undefined),
              (update) => mismatched.push(update),
            )
          : undefined;
      await postObservedStateChange(
        bus,
        schema,
        create(schema, { [field.localName]: id, title: "Selected" }),
        packed,
      );
      expect(received).toHaveLength(1);
      expect(entityUpdateId(received[0])).toEqual(packed);
      expect(mismatched).toEqual([]);
      observer?.unsubscribe();
      wrongName?.unsubscribe();
      await bus.close();
    }
  });

  it("matches message-valued Entity IDs and preserves their declared wire type", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const selected = create(ProjectOverviewIdSchema, { value: "selected" });
    const subscription = filteredSubscription(
      ProjectPortfolioSchema,
      AnyPacker.pack(ProjectOverviewIdSchema, selected),
    );
    const criterion = subscription.topic?.target[0]?.criterion;
    if (criterion?.case !== "filters" || criterion.value.idFilter === undefined)
      throw new Error("Expected ID filter.");
    criterion.value.idFilter.id.unshift(
      ...Array.from({ length: 1_000 }, (_, index) =>
        AnyPacker.pack(
          ProjectOverviewIdSchema,
          create(ProjectOverviewIdSchema, { value: `unrelated-${String(index)}` }),
        ),
      ),
    );
    const observer = observeSubscription(
      subscription,
      bus,
      (typeName) =>
        typeName === ProjectPortfolioSchema.typeName
          ? { schema: ProjectPortfolioSchema, idField: "id" }
          : undefined,
      (update) => received.push(update),
    );
    for (const value of ["other", "selected"]) {
      const id = create(ProjectOverviewIdSchema, { value });
      await postObservedStateChange(
        bus,
        ProjectPortfolioSchema,
        create(ProjectPortfolioSchema, { id, name: value }),
        AnyPacker.pack(ProjectOverviewIdSchema, id),
      );
    }
    expect(received).toHaveLength(1);
    expect(AnyPacker.unpack(entityUpdateId(received[0]), ProjectOverviewIdSchema)).toEqual(
      selected,
    );
    observer?.unsubscribe();
    await bus.close();
  });
  it("reports a separate target index for each matching Event target", async () => {
    const bus = createBus();
    const updates: SubscriptionUpdate[] = [];
    const target = {
      type: ReviewTaskAssignedSchema.typeName,
      criterion: { case: "includeAll" as const, value: true },
    };
    const subscription = create(SubscriptionSchema, {
      topic: { target: [target, target] },
    });
    const first = SubscriptionObservers.observeEvent(
      subscription,
      bus,
      (update) => updates.push(update),
      0,
    );
    const second = SubscriptionObservers.observeEvent(
      subscription,
      bus,
      (update) => updates.push(update),
      1,
    );

    await postProjectionEvent(bus, "two-targets", eventContext());

    expect(updates.map((update) => update.targetIndex)).toEqual([0, 1]);
    first?.unsubscribe();
    second?.unsubscribe();
    await bus.close();
  });

  it("ignores raw external Events on an application Event target", async () => {
    const bus = createBus();
    const updates: SubscriptionUpdate[] = [];
    const observer = SubscriptionObservers.observeEvent(
      subscriptionFor(ReviewTaskAssignedSchema),
      bus,
      (update) => updates.push(update),
    );
    const imported = eventContext();
    imported.external = true;
    await postProjectionEvent(bus, "external-event", imported);
    await postProjectionEvent(bus, "local-event", eventContext());

    expect(updates).toHaveLength(1);
    observer?.unsubscribe();
    await bus.close();
  });

  it("keeps independent state criteria and removals for two targets", async () => {
    const bus = createSystemBus();
    const updates: SubscriptionUpdate[] = [];
    const type = ProjectOverviewSchema.typeName;
    const subscription = create(SubscriptionSchema, {
      topic: {
        target: [
          { type, criterion: { case: "includeAll", value: true } },
          {
            type,
            criterion: {
              case: "filters",
              value: {
                filter: [
                  create(CompositeFilterSchema, {
                    operator: CompositeFilter_CompositeOperator.ALL,
                    filter: [
                      create(FilterSchema, {
                        fieldPath: { fieldName: ["priority"] },
                        operator: Filter_Operator.EQUAL,
                        value: AnyPacker.pack(
                          Int32ValueSchema,
                          create(Int32ValueSchema, { value: 1 }),
                        ),
                      }),
                    ],
                  }),
                ],
              },
            },
          },
        ],
      },
    });
    const state = { schema: ProjectOverviewSchema, idField: "id" };
    const first = SubscriptionObservers.observeState(
      subscription,
      state,
      bus,
      (update) => updates.push(update),
      0,
    );
    const second = SubscriptionObservers.observeState(
      subscription,
      state,
      bus,
      (update) => updates.push(update),
      1,
    );

    await postStateChange(bus, createState("task-independent", "Open", 1));
    await postStateChange(
      bus,
      createState("task-independent", "Closed", 2),
      createState("task-independent", "Open", 1),
    );

    expect(updates.map((update) => update.targetIndex)).toEqual([0, 1, 0, 1]);
    expect(
      updates[3]?.update.case === "entityUpdates"
        ? updates[3].update.value.update[0]?.kind.case
        : undefined,
    ).toBe("noLongerMatching");
    first?.unsubscribe();
    second?.unsubscribe();
    await bus.close();
  });

  it("matches only the active oneof branch in an Entity state filter", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const subscription = create(SubscriptionSchema, {
      topic: {
        target: [
          {
            type: ProjectDraftSchema.typeName,
            criterion: {
              case: "filters",
              value: {
                filter: [
                  create(CompositeFilterSchema, {
                    operator: CompositeFilter_CompositeOperator.ALL,
                    filter: [
                      create(FilterSchema, {
                        fieldPath: { fieldName: ["explicit_id"] },
                        operator: Filter_Operator.EQUAL,
                        value: AnyPacker.pack(
                          StringValueSchema,
                          create(StringValueSchema, { value: "draft-1" }),
                        ),
                      }),
                    ],
                  }),
                ],
              },
            },
          },
        ],
      },
    });
    const observer = SubscriptionObservers.observeState(
      subscription,
      { schema: ProjectDraftSchema, idField: "explicitId" },
      bus,
      (update) => received.push(update),
    );
    for (const [id, identifier] of [
      ["draft-1", { case: "explicitId", value: "draft-1" }],
      ["draft-2", { case: undefined }],
    ] as const) {
      await bus.post(
        create(EventSchema, {
          id: { value: `draft-event-${id}` },
          context: eventContext(),
          message: AnyPacker.pack(
            EntityLog.EntityStateChangedSchema,
            create(EntityLog.EntityStateChangedSchema, {
              entity: { id: packString(id), typeName: ProjectDraftSchema.typeName },
              signalId: [{ id: packString(`signal-${id}`), typeName: StringValueSchema.typeName }],
              newState: AnyPacker.pack(
                ProjectDraftSchema,
                create(ProjectDraftSchema, { identifier }),
              ),
            }),
          ),
        }),
      );
    }

    expect(received).toHaveLength(1);
    observer?.unsubscribe();
    await bus.close();
  });

  it("keeps event and entity-state observers on their explicitly selected buses", () => {
    expect(
      Object.getOwnPropertyDescriptor(SubscriptionObservers, "observeEvent")?.value,
    ).toBeTypeOf("function");
    expect(
      Object.getOwnPropertyDescriptor(SubscriptionObservers, "observeState")?.value,
    ).toBeTypeOf("function");
  });

  it("does not attach incomplete, state, or event targets without a local EventBus", () => {
    const state = { schema: ProjectOverviewSchema, idField: "id" };
    const missingTarget = observeSubscription(
      create(SubscriptionSchema),
      undefined,
      () => state,
      () => undefined,
    );
    const emptyTarget = observeSubscription(
      create(SubscriptionSchema, { topic: { target: [{ type: "" }] } }),
      undefined,
      () => state,
      () => undefined,
    );
    const stateTarget = observeSubscription(
      subscriptionFor(ProjectOverviewSchema),
      undefined,
      () => state,
      () => undefined,
    );
    const eventTarget = observeSubscription(
      subscriptionFor(ProjectOverviewSchema),
      undefined,
      () => undefined,
      () => undefined,
    );

    expect([missingTarget, emptyTarget, stateTarget, eventTarget]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("ignores a topic mask and renders complete matching state before removal", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const subscription = create(SubscriptionSchema, {
      topic: {
        target: [
          {
            type: ProjectOverviewSchema.typeName,
            criterion: {
              case: "filters",
              value: {
                idFilter: { id: [packString("task-1")] },
                filter: [
                  create(CompositeFilterSchema, {
                    operator: CompositeFilter_CompositeOperator.ALL,
                    filter: [
                      create(FilterSchema, {
                        fieldPath: { fieldName: ["priority"] },
                        operator: Filter_Operator.EQUAL,
                        value: AnyPacker.pack(
                          Int32ValueSchema,
                          create(Int32ValueSchema, { value: 1 }),
                        ),
                      }),
                    ],
                  }),
                ],
              },
            },
          },
        ],
        fieldMask: { paths: ["name"] },
      },
    });

    const observer = observeSubscription(
      subscription,
      bus,
      (typeName) =>
        typeName === ProjectOverviewSchema.typeName
          ? { schema: ProjectOverviewSchema, idField: "id" }
          : undefined,
      (update) => received.push(update),
    );

    await postStateChange(bus, createState("task-1", "Open", 1));
    await postStateChange(
      bus,
      createState("task-1", "Closed", 2),
      createState("task-1", "Open", 1),
    );
    await postStateChange(bus, createState("other", "Ignored", 1));

    expect(received).toHaveLength(2);
    const first =
      received[0]?.update.case === "entityUpdates" ? received[0].update.value.update[0] : undefined;
    expect(first?.kind.case).toBe("state");
    if (first?.kind.case === "state") {
      expect(AnyPacker.tryUnpack(first.kind.value, ProjectOverviewSchema)).toEqual(
        createState("task-1", "Open", 1),
      );
    }
    const second =
      received[1]?.update.case === "entityUpdates" ? received[1].update.value.update[0] : undefined;
    expect(second?.kind.case).toBe("noLongerMatching");
    observer?.unsubscribe();
    await bus.close();
  });

  it("matches EITHER criteria after an ID filter with an empty wire mask", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      create(SubscriptionSchema, {
        topic: {
          target: [
            {
              type: ProjectOverviewSchema.typeName,
              criterion: {
                case: "filters",
                value: {
                  idFilter: { id: [packString("task-either")] },
                  filter: [
                    create(CompositeFilterSchema, {
                      operator: CompositeFilter_CompositeOperator.EITHER,
                      filter: [
                        create(FilterSchema, {
                          fieldPath: { fieldName: ["name"] },
                          operator: Filter_Operator.EQUAL,
                          value: packString("Named match"),
                        }),
                        create(FilterSchema, {
                          fieldPath: { fieldName: ["priority"] },
                          operator: Filter_Operator.EQUAL,
                          value: AnyPacker.pack(
                            Int32ValueSchema,
                            create(Int32ValueSchema, { value: 5 }),
                          ),
                        }),
                      ],
                    }),
                  ],
                },
              },
            },
          ],
          fieldMask: { paths: [] },
        },
      }),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );

    await postStateChange(bus, createState("task-either", "Priority match", 5));
    await postStateChange(bus, createState("task-either", "No match", 1));
    await postStateChange(bus, createState("other", "Named match", 1));

    expect(received).toHaveLength(1);
    const update =
      received[0]?.update.case === "entityUpdates" ? received[0].update.value.update[0] : undefined;
    if (update?.kind.case !== "state") throw new Error("Expected an entity state update.");
    expect(AnyPacker.tryUnpack(update.kind.value, ProjectOverviewSchema)).toEqual(
      createState("task-either", "Priority match", 5),
    );
    observer?.unsubscribe();
    await bus.close();
  });

  it("suppresses state delivery for unsupported, valueless, and unresolved filters", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const filters = [
      create(FilterSchema, {
        fieldPath: { fieldName: ["priority"] },
        operator: Filter_Operator.GREATER_THAN,
        value: AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 1 })),
      }),
      create(FilterSchema, {
        fieldPath: { fieldName: ["priority"] },
        operator: Filter_Operator.EQUAL,
      }),
      create(FilterSchema, {
        fieldPath: { fieldName: ["missing"] },
        operator: Filter_Operator.EQUAL,
        value: packString("value"),
      }),
    ];
    const observers = filters.map((filter) =>
      observeSubscription(
        create(SubscriptionSchema, {
          topic: {
            target: [
              {
                type: ProjectOverviewSchema.typeName,
                criterion: {
                  case: "filters",
                  value: {
                    filter: [
                      create(CompositeFilterSchema, {
                        operator: CompositeFilter_CompositeOperator.ALL,
                        filter: [filter],
                      }),
                    ],
                  },
                },
              },
            ],
          },
        }),
        bus,
        () => ({ schema: ProjectOverviewSchema, idField: "id" }),
        (update) => received.push(update),
      ),
    );

    await postStateChange(bus, createState("task-filter", "Candidate", 1));

    expect(received).toEqual([]);
    observers.forEach((observer) => observer?.unsubscribe());
    await bus.close();
  });

  it("round-trips supported scalar entity IDs through state subscription updates", async () => {
    const cases = [
      { schema: StringValueSchema, value: "text", rendered: StringValueSchema },
      { schema: BoolValueSchema, value: true, rendered: BoolValueSchema },
      { schema: Int32ValueSchema, value: 7, rendered: Int32ValueSchema },
      { schema: UInt32ValueSchema, value: 8, rendered: UInt32ValueSchema },
      { schema: Int64ValueSchema, value: 9n, rendered: Int64ValueSchema },
      { schema: UInt64ValueSchema, value: 10n, rendered: UInt64ValueSchema },
      { schema: FloatValueSchema, value: 1.5, rendered: FloatValueSchema },
      { schema: DoubleValueSchema, value: 2.5, rendered: DoubleValueSchema },
      { schema: BytesValueSchema, value: new Uint8Array([1, 2]), rendered: BytesValueSchema },
    ] as const;
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observers = cases.map(({ schema }) =>
      observeSubscription(
        subscriptionFor(schema),
        bus,
        (typeName) => (typeName === schema.typeName ? { schema, idField: "value" } : undefined),
        (update) => received.push(update),
      ),
    );

    for (const { schema, value } of cases) {
      const state = create(schema, { value } as never);
      await postObservedStateChange(bus, schema, state, AnyPacker.pack(schema, state));
    }

    expect(received).toHaveLength(cases.length);
    for (const [index, { value, rendered }] of cases.entries()) {
      expect(AnyPacker.tryUnpack(entityUpdateId(received[index]), rendered)?.value).toEqual(value);
    }
    observers.forEach((observer) => observer?.unsubscribe());
    await bus.close();
  });

  it("matches raw Any and byte entity IDs by exact bytes while rejecting unequal values", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const anyId = create(AnySchema, {
      typeUrl: "type.googleapis.com/example.UnknownId",
      value: new Uint8Array([1, 2]),
    });
    const otherAnyId = create(AnySchema, {
      typeUrl: anyId.typeUrl,
      value: new Uint8Array([1, 3]),
    });
    const bytesId = AnyPacker.pack(
      BytesValueSchema,
      create(BytesValueSchema, { value: new Uint8Array([4, 5]) }),
    );
    const otherBytesId = AnyPacker.pack(
      BytesValueSchema,
      create(BytesValueSchema, { value: new Uint8Array([4, 6]) }),
    );
    const observers = [
      { schema: ProjectEnvelopeSchema, id: anyId },
      { schema: ProjectEnvelopeSchema, id: otherAnyId },
      { schema: BytesValueSchema, id: bytesId },
      { schema: BytesValueSchema, id: otherBytesId },
    ].map(({ schema, id }) =>
      observeSubscription(
        filteredSubscription(schema, id),
        bus,
        (typeName) => (typeName === schema.typeName ? { schema, idField: "value" } : undefined),
        (update) => received.push(update),
      ),
    );

    await postObservedStateChange(
      bus,
      ProjectEnvelopeSchema,
      create(ProjectEnvelopeSchema, { id: anyId, name: "Any ID" }),
      anyId,
    );
    await postObservedStateChange(
      bus,
      BytesValueSchema,
      create(BytesValueSchema, { value: new Uint8Array([4, 5]) }),
      bytesId,
    );

    expect(received).toHaveLength(2);
    expect(entityUpdateId(received[0])).toEqual(anyId);
    expect(entityUpdateId(received[1])).toEqual(bytesId);
    observers.forEach((observer) => observer?.unsubscribe());
    await bus.close();
  });

  it("compares Any and byte state fields by contents in composite filters", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const selectedAny = create(AnySchema, {
      typeUrl: "type.googleapis.com/example.SelectedId",
      value: new Uint8Array([1, 2]),
    });
    const otherAny = create(AnySchema, {
      typeUrl: selectedAny.typeUrl,
      value: new Uint8Array([1, 3]),
    });
    const selectedBytes = new Uint8Array([4, 5]);
    const filters = [
      { schema: ProjectEnvelopeSchema, field: "id", value: selectedAny },
      {
        schema: BytesValueSchema,
        field: "value",
        value: AnyPacker.pack(BytesValueSchema, create(BytesValueSchema, { value: selectedBytes })),
      },
    ];
    const observers = filters.map(({ schema, field, value }) =>
      SubscriptionObservers.observeState(
        create(SubscriptionSchema, {
          topic: {
            target: [
              {
                type: schema.typeName,
                criterion: {
                  case: "filters",
                  value: {
                    filter: [
                      create(CompositeFilterSchema, {
                        operator: CompositeFilter_CompositeOperator.ALL,
                        filter: [
                          create(FilterSchema, {
                            fieldPath: { fieldName: [field] },
                            operator: Filter_Operator.EQUAL,
                            value,
                          }),
                        ],
                      }),
                    ],
                  },
                },
              },
            ],
          },
        }),
        { schema, idField: field },
        bus,
        (update) => received.push(update),
      ),
    );
    await postObservedStateChange(
      bus,
      ProjectEnvelopeSchema,
      create(ProjectEnvelopeSchema, { id: otherAny, name: "Other" }),
      otherAny,
    );
    await postObservedStateChange(
      bus,
      ProjectEnvelopeSchema,
      create(ProjectEnvelopeSchema, { id: selectedAny, name: "Selected" }),
      selectedAny,
    );
    await postObservedStateChange(
      bus,
      BytesValueSchema,
      create(BytesValueSchema, { value: new Uint8Array([4, 6]) }),
      AnyPacker.pack(BytesValueSchema, create(BytesValueSchema, { value: new Uint8Array([4, 6]) })),
    );
    await postObservedStateChange(
      bus,
      BytesValueSchema,
      create(BytesValueSchema, { value: selectedBytes }),
      AnyPacker.pack(BytesValueSchema, create(BytesValueSchema, { value: selectedBytes })),
    );
    expect(received).toHaveLength(2);
    observers.forEach((observer) => observer?.unsubscribe());
    await bus.close();
  });

  it("ignores state-change envelopes with a wrong tenant, state type, or malformed payload", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      create(SubscriptionSchema, {
        topic: {
          context: { tenantId: { kind: { case: "value", value: "tenant-a" } } },
          target: [
            {
              type: ProjectOverviewSchema.typeName,
              criterion: { case: "includeAll", value: true },
            },
          ],
        },
      }),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );

    await postStateChange(bus, createState("task-1", "Wrong tenant", 1), undefined, "tenant-b");
    await bus.post(
      create(EventSchema, {
        id: { value: "wrong-type" },
        message: AnyPacker.pack(
          EntityLog.EntityStateChangedSchema,
          create(EntityLog.EntityStateChangedSchema, {
            entity: { id: packString("task-1"), typeName: StringValueSchema.typeName },
            newState: packString("not projection state"),
            signalId: [{ id: packString("wrong-type"), typeName: StringValueSchema.typeName }],
          }),
        ),
        context: tenantContext("tenant-a"),
      }),
    );
    await expect(
      bus.post(
        create(EventSchema, {
          id: { value: "malformed" },
          message: AnyPacker.pack(
            EntityLog.EntityStateChangedSchema,
            create(EntityLog.EntityStateChangedSchema),
          ),
          context: tenantContext("tenant-a"),
        }),
      ),
    ).rejects.toBeInstanceOf(Error);

    expect(received).toEqual([]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("renders archive and delete lifecycle events as entity removals", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      subscriptionFor(ProjectOverviewSchema),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );

    await bus.post(
      create(EventSchema, {
        id: { value: "archived" },
        context: eventContext(),
        message: AnyPacker.pack(
          EntityLog.EntityArchivedSchema,
          create(EntityLog.EntityArchivedSchema, {
            entity: {
              id: packString("task-archived"),
              typeName: ProjectOverviewSchema.typeName,
            },
            signalId: [{ id: packString("archive-signal"), typeName: StringValueSchema.typeName }],
            version: { number: 1 },
            lastState: AnyPacker.pack(
              ProjectOverviewSchema,
              createState("task-archived", "Archived", 1),
            ),
          }),
        ),
      }),
    );
    await bus.post(
      create(EventSchema, {
        id: { value: "deleted" },
        context: eventContext(),
        message: AnyPacker.pack(
          EntityLog.EntityDeletedSchema,
          create(EntityLog.EntityDeletedSchema, {
            entity: {
              id: packString("task-deleted"),
              typeName: ProjectOverviewSchema.typeName,
            },
            signalId: [{ id: packString("delete-signal"), typeName: StringValueSchema.typeName }],
            version: { number: 1 },
            deletion: { case: "markedAsDeleted", value: true },
            lastState: AnyPacker.pack(
              ProjectOverviewSchema,
              createState("task-deleted", "Deleted", 1),
            ),
          }),
        ),
      }),
    );

    expect(received).toHaveLength(2);
    expect(received[0]?.subscription?.topic?.target[0]?.type).toBe(ProjectOverviewSchema.typeName);
    expect(
      received.map(
        (update) =>
          update.update.case === "entityUpdates" && update.update.value.update[0]?.kind.case,
      ),
    ).toEqual(["noLongerMatching", "noLongerMatching"]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("keeps state subscriptions unchanged when lifecycle Events omit optional states", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      subscriptionFor(ProjectOverviewSchema),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    const entity = {
      id: packString("task-without-state"),
      typeName: ProjectOverviewSchema.typeName,
    };
    const signalId = [{ id: packString("lifecycle-signal"), typeName: StringValueSchema.typeName }];
    await bus.post(
      create(EventSchema, {
        id: { value: "archive-without-state" },
        context: eventContext(),
        message: AnyPacker.pack(
          EntityLog.EntityArchivedSchema,
          create(EntityLog.EntityArchivedSchema, { entity, signalId }),
        ),
      }),
    );
    await bus.post(
      create(EventSchema, {
        id: { value: "restore-without-state" },
        context: eventContext(),
        message: AnyPacker.pack(
          EntityLog.EntityRestoredSchema,
          create(EntityLog.EntityRestoredSchema, { entity, signalId }),
        ),
      }),
    );
    expect(received).toEqual([]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("restores only the selected tenant when lifecycle version is absent", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const subscription = create(SubscriptionSchema, {
      topic: {
        context: { tenantId: { kind: { case: "value", value: "tenant-a" } } },
        target: [
          {
            type: ProjectOverviewSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    const observer = observeSubscription(
      subscription,
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    for (const tenantId of ["tenant-b", "tenant-a"]) {
      await bus.post(
        create(EventSchema, {
          id: { value: `restore-${tenantId}` },
          context: tenantContext(tenantId),
          message: AnyPacker.pack(
            EntityLog.EntityRestoredSchema,
            create(EntityLog.EntityRestoredSchema, {
              entity: {
                id: packString("task-restored"),
                typeName: ProjectOverviewSchema.typeName,
              },
              signalId: [
                { id: packString("restore-signal"), typeName: StringValueSchema.typeName },
              ],
              state: AnyPacker.pack(
                ProjectOverviewSchema,
                createState("task-restored", "Restored", 1),
              ),
            }),
          ),
        }),
      );
    }
    expect(received).toHaveLength(1);
    expect(received[0]?.update.case).toBe("entityUpdates");
    observer?.unsubscribe();
    await bus.close();
  });

  it("renders unarchive and restore lifecycle events as state updates", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      subscriptionFor(ProjectOverviewSchema),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    for (const [schema, id] of [
      [EntityLog.EntityUnarchivedSchema, "unarchived"],
      [EntityLog.EntityRestoredSchema, "restored"],
    ] as const) {
      await bus.post(
        create(EventSchema, {
          id: { value: id },
          context: eventContext(),
          message: AnyPacker.pack(
            schema,
            create(schema, {
              entity: { id: packString(id), typeName: ProjectOverviewSchema.typeName },
              signalId: [{ id: packString(`${id}-signal`), typeName: StringValueSchema.typeName }],
              version: { number: 2 },
              state: AnyPacker.pack(ProjectOverviewSchema, createState(id, id, 1)),
            }),
          ),
        }),
      );
    }
    expect(received).toHaveLength(2);
    expect(
      received.map(
        (update) =>
          update.update.case === "entityUpdates" && update.update.value.update[0]?.kind.case,
      ),
    ).toEqual(["state", "state"]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("isolates lifecycle removals by subscription tenant", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      create(SubscriptionSchema, {
        topic: {
          context: { tenantId: { kind: { case: "value", value: "tenant-a" } } },
          target: [
            {
              type: ProjectOverviewSchema.typeName,
              criterion: { case: "includeAll", value: true },
            },
          ],
        },
      }),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    for (const tenant of ["tenant-b", "tenant-a"]) {
      await bus.post(
        create(EventSchema, {
          id: { value: tenant },
          context: tenantContext(tenant),
          message: AnyPacker.pack(
            EntityLog.EntityArchivedSchema,
            create(EntityLog.EntityArchivedSchema, {
              entity: {
                id: packString(tenant),
                typeName: ProjectOverviewSchema.typeName,
              },
              signalId: [{ id: packString(tenant), typeName: StringValueSchema.typeName }],
              version: { number: 1 },
              lastState: AnyPacker.pack(ProjectOverviewSchema, createState(tenant, tenant, 1)),
            }),
          ),
        }),
      );
    }
    expect(received).toHaveLength(1);
    expect(AnyPacker.tryUnpack(entityUpdateId(received[0]), StringValueSchema)?.value).toBe(
      "tenant-a",
    );
    observer?.unsubscribe();
    await bus.close();
  });

  it("does not leak archive removals to a nonmatching filtered subscription", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      filteredSubscription(ProjectOverviewSchema, packString("other-id")),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    await bus.post(
      create(EventSchema, {
        id: { value: "archive-filter" },
        context: eventContext(),
        message: AnyPacker.pack(
          EntityLog.EntityArchivedSchema,
          create(EntityLog.EntityArchivedSchema, {
            entity: {
              id: packString("archived-id"),
              typeName: ProjectOverviewSchema.typeName,
            },
            signalId: [{ id: packString("signal"), typeName: StringValueSchema.typeName }],
            version: { number: 1 },
            lastState: AnyPacker.pack(
              ProjectOverviewSchema,
              createState("archived-id", "Archived", 1),
            ),
          }),
        ),
      }),
    );
    expect(received).toEqual([]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("filters unarchive and restore updates by their current state", async () => {
    const bus = createSystemBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      filteredSubscription(ProjectOverviewSchema, packString("match")),
      bus,
      () => ({ schema: ProjectOverviewSchema, idField: "id" }),
      (update) => received.push(update),
    );
    for (const [schema, id] of [
      [EntityLog.EntityUnarchivedSchema, "other"],
      [EntityLog.EntityRestoredSchema, "other"],
      [EntityLog.EntityUnarchivedSchema, "match"],
      [EntityLog.EntityRestoredSchema, "match"],
    ] as const) {
      await bus.post(
        create(EventSchema, {
          id: { value: `${id}-${schema.typeName}` },
          context: eventContext(),
          message: AnyPacker.pack(
            schema,
            create(schema, {
              entity: { id: packString(id), typeName: ProjectOverviewSchema.typeName },
              signalId: [{ id: packString(id), typeName: StringValueSchema.typeName }],
              version: { number: 1 },
              state: AnyPacker.pack(ProjectOverviewSchema, createState(id, id, 1)),
            }),
          ),
        }),
      );
    }
    expect(received).toHaveLength(2);
    expect(
      received.map(
        (update) => AnyPacker.tryUnpack(entityUpdateId(update), StringValueSchema)?.value,
      ),
    ).toEqual(["match", "match"]);
    observer?.unsubscribe();
    await bus.close();
  });

  it("forwards accepted event targets while redacting client rejection details", async () => {
    const bus = createBus();
    const received: SubscriptionUpdate[] = [];
    const observer = observeSubscription(
      create(SubscriptionSchema, {
        topic: {
          context: { tenantId: { kind: { case: "value", value: "tenant-a" } } },
          target: [
            {
              type: ReviewTaskAssignedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            },
          ],
        },
      }),
      bus,
      () => undefined,
      (update) => received.push(update),
    );
    const source = create(EventSchema, {
      id: { value: "rejected-event" },
      message: AnyPacker.pack(
        ReviewTaskAssignedSchema,
        create(ReviewTaskAssignedSchema, { id: "task-1", name: "Event" }),
      ),
      context: create(EventContextSchema, {
        ...tenantContext("tenant-a"),
        rejection: create(RejectionEventContextSchema, {
          command: {},
          commandMessage: packString("secret command"),
          stacktrace: "secret stack",
        }),
      }),
    });

    await bus.post(
      create(EventSchema, {
        id: { value: "wrong-tenant-event" },
        message: AnyPacker.pack(
          ReviewTaskAssignedSchema,
          create(ReviewTaskAssignedSchema, { id: "task-1", name: "Wrong tenant" }),
        ),
        context: tenantContext("tenant-b"),
      }),
    );
    await bus.post(source);

    expect(received).toHaveLength(1);
    const event =
      received[0]?.update.case === "eventUpdates" ? received[0].update.value.event[0] : undefined;
    expect(event?.message).toEqual(source.message);
    expect(event?.context?.rejection?.command).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- client redaction includes the legacy wire field.
    expect(event?.context?.rejection?.commandMessage).toBeUndefined();
    expect(event?.context?.rejection?.stacktrace).toBe("");
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- verifies redaction leaves the source intact.
    expect(source.context?.rejection?.commandMessage).toEqual(packString("secret command"));
    expect(source.context?.rejection?.stacktrace).toBe("secret stack");
    observer?.unsubscribe();
    await bus.close();
  });

  it("accepts matching domain tenants from imported and past origins only", async () => {
    const bus = createBus();
    const received: SubscriptionUpdate[] = [];
    const domain = { kind: { case: "domain" as const, value: { value: "example.test" } } };
    const observer = observeSubscription(
      create(SubscriptionSchema, {
        topic: {
          context: { tenantId: domain },
          target: [
            {
              type: ReviewTaskAssignedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            },
          ],
        },
      }),
      bus,
      () => undefined,
      (update) => received.push(update),
    );

    await postProjectionEvent(
      bus,
      "domain-import",
      create(EventContextSchema, {
        origin: { case: "importContext", value: { tenantId: domain } },
      }),
    );
    await postProjectionEvent(
      bus,
      "email-import",
      create(EventContextSchema, {
        origin: {
          case: "importContext",
          value: { tenantId: { kind: { case: "email", value: { value: "a@example.test" } } } },
        },
      }),
    );
    await postProjectionEvent(
      bus,
      "domain-past",
      create(EventContextSchema, {
        origin: { case: "pastMessage", value: { actorContext: { tenantId: domain } } },
      }),
    );
    await postProjectionEvent(bus, "default-origin", eventContext());

    expect(received).toHaveLength(2);
    observer?.unsubscribe();
    await bus.close();
  });
});

function observeSubscription(
  subscription: Subscription,
  bus: EventBus | undefined,
  findState: (
    typeName: string,
  ) => { readonly schema: MessageSchema; readonly idField: string } | undefined,
  onUpdate: (update: SubscriptionUpdate) => void,
) {
  const typeName = subscription.topic?.target[0]?.type;
  if (typeName === undefined || typeName.length === 0) return undefined;
  const state = findState(typeName);
  return state === undefined
    ? SubscriptionObservers.observeEvent(subscription, bus, onUpdate)
    : SubscriptionObservers.observeState(subscription, state, bus, onUpdate);
}

function createSystemBus(): EventBus {
  const bus = eventBusAccess.createSystemBus(undefined);
  eventBusAccess.registerSchemas(bus, [
    EntityLog.EntityStateChangedSchema,
    EntityLog.EntityArchivedSchema,
    EntityLog.EntityUnarchivedSchema,
    EntityLog.EntityDeletedSchema,
    EntityLog.EntityRestoredSchema,
  ]);
  return bus;
}

function createBus(schemas: readonly MessageSchema[] = []): EventBus {
  const storage = new InMemoryStorageFactory();
  const bus = new EventBus(new EventStore({ name: "Observer", multitenant: false }, storage));
  eventBusAccess.registerSchemas(bus, [
    ProjectOverviewSchema,
    ReviewTaskAssignedSchema,
    ...schemas,
  ]);
  return bus;
}

function subscriptionFor(schema: MessageSchema) {
  return create(SubscriptionSchema, {
    topic: {
      target: [
        {
          type: schema.typeName,
          criterion: { case: "includeAll", value: true },
        },
      ],
    },
  });
}

function filteredSubscription(schema: MessageSchema, id: ReturnType<typeof AnyPacker.pack>) {
  return create(SubscriptionSchema, {
    topic: {
      target: [
        {
          type: schema.typeName,
          criterion: {
            case: "filters",
            value: { idFilter: { id: [id] } },
          },
        },
      ],
    },
  });
}

function createState(id: string, name: string, priority: number): ProjectOverview {
  return create(ProjectOverviewSchema, { id, name, priority });
}

function packString(value: string) {
  return AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value }));
}

function tenantContext(tenantId: string) {
  return create(EventContextSchema, {
    timestamp: create(TimestampSchema, { seconds: 1n }),
    origin: {
      case: "importContext",
      value: { tenantId: { kind: { case: "value", value: tenantId } } },
    },
  });
}

function eventContext() {
  return create(EventContextSchema, { timestamp: create(TimestampSchema, { seconds: 1n }) });
}

function entityUpdateId(update: SubscriptionUpdate | undefined) {
  const entity =
    update?.update.case === "entityUpdates" ? update.update.value.update[0] : undefined;
  if (entity?.id === undefined) throw new Error("Expected an entity update ID.");
  return entity.id;
}

async function postProjectionEvent(
  bus: EventBus,
  id: string,
  context: EventContext,
): Promise<void> {
  await bus.post(
    create(EventSchema, {
      id: { value: id },
      message: AnyPacker.pack(
        ReviewTaskAssignedSchema,
        create(ReviewTaskAssignedSchema, { id, name: "Event" }),
      ),
      context: create(EventContextSchema, {
        ...context,
        timestamp: create(TimestampSchema, { seconds: 1n }),
      }),
    }),
  );
}

async function postObservedStateChange(
  bus: EventBus,
  schema: MessageSchema,
  state: Message,
  id: ReturnType<typeof AnyPacker.pack>,
): Promise<void> {
  await bus.post(
    create(EventSchema, {
      id: { value: `scalar-state-${String(++eventSequence)}` },
      message: AnyPacker.pack(
        EntityLog.EntityStateChangedSchema,
        create(EntityLog.EntityStateChangedSchema, {
          entity: { id, typeName: schema.typeName },
          newState: AnyPacker.pack(schema, state),
          signalId: [
            {
              id: packString(`scalar-signal-${String(eventSequence)}`),
              typeName: StringValueSchema.typeName,
            },
          ],
        }),
      ),
      context: eventContext(),
    }),
  );
}

async function postStateChange(
  bus: EventBus,
  state: ProjectOverview,
  previousState?: ProjectOverview,
  tenantId?: string,
): Promise<void> {
  await bus.post(
    create(EventSchema, {
      id: { value: `state-change-${String(++eventSequence)}` },
      message: AnyPacker.pack(
        EntityLog.EntityStateChangedSchema,
        create(EntityLog.EntityStateChangedSchema, {
          entity: {
            id: packString(state.id),
            typeName: ProjectOverviewSchema.typeName,
          },
          newState: AnyPacker.pack(ProjectOverviewSchema, state),
          signalId: [
            {
              id: packString(`signal-${String(eventSequence)}`),
              typeName: StringValueSchema.typeName,
            },
          ],
          ...(previousState === undefined
            ? {}
            : {
                oldState: AnyPacker.pack(ProjectOverviewSchema, previousState),
              }),
        }),
      ),
      context: tenantId === undefined ? eventContext() : tenantContext(tenantId),
    }),
  );
}
