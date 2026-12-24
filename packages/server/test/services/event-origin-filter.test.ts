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
  AnySchema,
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/core";
import {
  ActorContextSchema,
  CommandIdSchema,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  FieldPathSchema,
  MessageIdSchema,
  OriginSchema,
  type Origin,
} from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  CompositeFilterSchema,
  FilterSchema,
  Filter_Operator,
  TargetFiltersSchema,
  type Filter,
} from "@spine-event-engine/proto/client";
import { describe, expect, it } from "vitest";

import { EventOriginFilters } from "../../src/stand/event-origin-filter.js";
import { CreateProjectSchema } from "../../test-fixtures/generated/repository-routing/project_commands_pb.js";
import {
  ProjectCreatedSchema,
  ProjectMilestoneAddedSchema,
  ProjectWorkflowScheduledSchema,
} from "../../test-fixtures/generated/repository-routing/project_events_pb.js";
import { ProjectMilestoneIdSchema } from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import * as routing from "../../test-fixtures/generated/repository-routing/project_routing_events_pb.js";
import { EntityDeletedSchema } from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import {
  AiOperationFinishedSchema,
  AiOperationStartedSchema,
  CallToModelProviderFinishedSchema,
} from "@spine-event-engine/proto/generated/spine/agent/interaction_events_pb.js";
import {
  AiFailureCode,
  AiModelRequestLimitSchema,
  AiOperationLimitsSchema,
  AiTokenCountSchema,
  AiUsageSchema,
} from "@spine-event-engine/proto/generated/spine/agent/model_pb.js";

describe("Event origin filters", () => {
  it("matches declared int32, int64, and double Event payload fields", () => {
    const cases = [
      {
        schema: ProjectCreatedSchema,
        field: "priority",
        packed: AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 3 })),
        payload: create(ProjectCreatedSchema, { id: "project", priority: 3 }),
      },
      {
        schema: ProjectWorkflowScheduledSchema,
        field: "id",
        packed: AnyPacker.pack(Int64ValueSchema, create(Int64ValueSchema, { value: 4n })),
        payload: create(ProjectWorkflowScheduledSchema, { id: 4n, queue: "ready" }),
      },
      {
        schema: routing.ProjectPriorityChangedSchema,
        field: "id",
        packed: AnyPacker.pack(DoubleValueSchema, create(DoubleValueSchema, { value: 5.5 })),
        payload: create(routing.ProjectPriorityChangedSchema, { id: 5.5 }),
      },
    ] as const;
    for (const { schema, field, packed, payload } of cases) {
      const matches = EventOriginFilters.compile(payloadCriterion([field], packed), schema);
      expect(matches(create(EventSchema, { message: AnyPacker.pack(schema, payload) }))).toBe(true);
      expect(matches(create(EventSchema))).toBe(false);
    }
  });

  it("rejects malformed payload paths and values before attaching an Event target", () => {
    const text = AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "First" }));
    const valid = payloadCriterion(["name"], text);
    expect(() =>
      EventOriginFilters.compile(payloadCriterion(["missing"], text), ProjectCreatedSchema),
    ).toThrow("Unknown Event payload field");
    expect(() =>
      EventOriginFilters.compile(payloadCriterion(["name", "value"], text), ProjectCreatedSchema),
    ).toThrow("crosses a non-message field");
    expect(() =>
      EventOriginFilters.compile(payloadCriterion(["name"], undefined), ProjectCreatedSchema),
    ).toThrow("value is required");
    expect(() =>
      EventOriginFilters.compile(
        payloadCriterion(
          ["name"],
          AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 1 })),
        ),
        ProjectCreatedSchema,
      ),
    ).toThrow("wrong type");
    expect(() =>
      EventOriginFilters.compile(
        payloadCriterion(
          ["name"],
          create(AnySchema, {
            typeUrl: `p/${StringValueSchema.typeName}`,
            value: Uint8Array.of(0xff),
          }),
        ),
        ProjectCreatedSchema,
      ),
    ).toThrow("malformed");
    const matches = EventOriginFilters.compile(valid, ProjectCreatedSchema);
    expect(
      matches(
        create(EventSchema, {
          message: AnyPacker.pack(
            ProjectWorkflowScheduledSchema,
            create(ProjectWorkflowScheduledSchema, { id: 1n }),
          ),
        }),
      ),
    ).toBe(false);
  });

  it("compares a message-valued Event field and rejects an absent nested field", () => {
    const id = create(ProjectMilestoneIdSchema, { number: 12 });
    const matches = EventOriginFilters.compile(
      payloadCriterion(["id"], AnyPacker.pack(ProjectMilestoneIdSchema, id)),
      ProjectMilestoneAddedSchema,
    );
    expect(
      matches(
        create(EventSchema, {
          message: AnyPacker.pack(
            ProjectMilestoneAddedSchema,
            create(ProjectMilestoneAddedSchema, { id, name: "Ready" }),
          ),
        }),
      ),
    ).toBe(true);
    expect(
      matches(
        create(EventSchema, {
          message: AnyPacker.pack(
            ProjectMilestoneAddedSchema,
            create(ProjectMilestoneAddedSchema, { name: "Missing" }),
          ),
        }),
      ),
    ).toBe(false);
    const nested = EventOriginFilters.compile(
      payloadCriterion(
        ["id", "number"],
        AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 12 })),
      ),
      ProjectMilestoneAddedSchema,
    );
    expect(
      nested(
        create(EventSchema, {
          message: AnyPacker.pack(
            ProjectMilestoneAddedSchema,
            create(ProjectMilestoneAddedSchema, { name: "Missing ID" }),
          ),
        }),
      ),
    ).toBe(false);
  });

  it("rejects an ID filter packed as a different domain identifier", () => {
    const filters = create(TargetFiltersSchema, {
      idFilter: {
        id: [
          AnyPacker.pack(ProjectMilestoneIdSchema, create(ProjectMilestoneIdSchema, { number: 7 })),
        ],
      },
    });
    expect(() => EventOriginFilters.compile(filters, ProjectCreatedSchema)).toThrow(
      "must pack spine.core.EventId",
    );
  });

  it("matches an enum field of a generated Agent failure Event", () => {
    const matches = EventOriginFilters.compile(
      payloadCriterion(
        ["failure", "code"],
        AnyPacker.pack(
          Int32ValueSchema,
          create(Int32ValueSchema, { value: AiFailureCode.INVALID_INPUT }),
        ),
      ),
      AiOperationFinishedSchema,
    );
    const event = (failure: AiFailureCode) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          AiOperationFinishedSchema,
          create(AiOperationFinishedSchema, {
            outcome: { case: "failure", value: { code: failure } },
          }),
        ),
      });
    expect(matches(event(AiFailureCode.INVALID_INPUT))).toBe(true);
    expect(matches(event(AiFailureCode.UNSUPPORTED_CAPABILITY))).toBe(false);
  });

  it("matches nested unsigned token and request counts in Agent Events", () => {
    const requestCount = EventOriginFilters.compile(
      payloadCriterion(
        ["limits", "model_requests", "value"],
        AnyPacker.pack(UInt32ValueSchema, create(UInt32ValueSchema, { value: 3 })),
      ),
      AiOperationStartedSchema,
    );
    const started = (value: number) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          AiOperationStartedSchema,
          create(AiOperationStartedSchema, {
            limits: create(AiOperationLimitsSchema, {
              modelRequests: create(AiModelRequestLimitSchema, { value }),
            }),
          }),
        ),
      });
    expect(requestCount(started(3))).toBe(true);
    expect(requestCount(started(4))).toBe(false);

    const tokenCount = EventOriginFilters.compile(
      payloadCriterion(
        ["usage", "input_tokens", "value"],
        AnyPacker.pack(UInt64ValueSchema, create(UInt64ValueSchema, { value: 8n })),
      ),
      CallToModelProviderFinishedSchema,
    );
    const finished = (value: bigint) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          CallToModelProviderFinishedSchema,
          create(CallToModelProviderFinishedSchema, {
            usage: create(AiUsageSchema, { inputTokens: create(AiTokenCountSchema, { value }) }),
          }),
        ),
      });
    expect(tokenCount(finished(8n))).toBe(true);
    expect(tokenCount(finished(9n))).toBe(false);
  });

  it("compares the packed bytes of an Entity lifecycle Event identifier", () => {
    const id = AnyPacker.pack(
      ProjectMilestoneIdSchema,
      create(ProjectMilestoneIdSchema, { number: 12 }),
    );
    const matches = EventOriginFilters.compile(
      payloadCriterion(
        ["entity", "id", "value"],
        AnyPacker.pack(BytesValueSchema, create(BytesValueSchema, { value: id.value })),
      ),
      EntityDeletedSchema,
    );
    const deleted = (value: Uint8Array) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          EntityDeletedSchema,
          create(EntityDeletedSchema, {
            entity: create(MessageIdSchema, {
              id: create(AnySchema, { typeUrl: id.typeUrl, value }),
              typeName: "type.googleapis.com/example.Project",
            }),
            deletion: { case: "markedAsDeleted", value: true },
          }),
        ),
      });
    expect(matches(deleted(id.value))).toBe(true);
    expect(matches(deleted(Uint8Array.of(...id.value, 0)))).toBe(false);
    expect(matches(deleted(id.value.map((byte, index) => (index === 0 ? byte ^ 1 : byte))))).toBe(
      false,
    );
  });
  it("matches Event IDs and payload fields together", () => {
    const filters = create(TargetFiltersSchema, {
      idFilter: {
        id: [
          ...Array.from({ length: 1_000 }, (_, index) =>
            AnyPacker.pack(
              EventIdSchema,
              create(EventIdSchema, { value: `other-${String(index)}` }),
            ),
          ),
          AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "event-1" })),
        ],
      },
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["name"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(
                StringValueSchema,
                create(StringValueSchema, { value: "First" }),
              ),
            }),
          ],
        }),
      ],
    });
    const matches = EventOriginFilters.compile(filters, ProjectCreatedSchema);
    const event = (id: string, name: string) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, {
            id: "project-1",
            name,
            priority: 1,
          }),
        ),
      });

    expect(matches(event("event-1", "First"))).toBe(true);
    expect(matches(event("event-2", "First"))).toBe(false);
    expect(matches(event("event-1", "Other"))).toBe(false);
  });

  it("treats an absent nested payload field as a nonmatch", () => {
    const filters = create(TargetFiltersSchema, {
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["id"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(
                ProjectMilestoneIdSchema,
                create(ProjectMilestoneIdSchema, { number: 1 }),
              ),
            }),
          ],
        }),
      ],
    });
    const matches = EventOriginFilters.compile(filters, ProjectMilestoneAddedSchema);
    const event = create(EventSchema, {
      message: AnyPacker.pack(ProjectMilestoneAddedSchema, create(ProjectMilestoneAddedSchema)),
    });

    expect(matches(event)).toBe(false);
  });

  it("matches only the active oneof branch in an Event payload", () => {
    const filters = create(TargetFiltersSchema, {
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["marked_as_deleted"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(BoolValueSchema, create(BoolValueSchema, { value: true })),
            }),
            create(FilterSchema, {
              fieldPath: { fieldName: ["entity", "type_name"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(
                StringValueSchema,
                create(StringValueSchema, { value: "example.State" }),
              ),
            }),
          ],
        }),
      ],
    });
    const matches = EventOriginFilters.compile(filters, EntityDeletedSchema);
    const event = (deletion: { case: "markedAsDeleted" | "removedFromStorage"; value: boolean }) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          EntityDeletedSchema,
          create(EntityDeletedSchema, {
            entity: create(MessageIdSchema, { typeName: "example.State" }),
            deletion,
          }),
        ),
      });

    expect(matches(event({ case: "markedAsDeleted", value: true }))).toBe(true);
    expect(matches(event({ case: "removedFromStorage", value: true }))).toBe(false);
    expect(matches(event({ case: "markedAsDeleted", value: false }))).toBe(false);
  });

  it("matches the complete immediately preceding Origin", () => {
    const expected = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "command-1" })),
        typeName: CreateProjectSchema.typeName,
      }),
      actorContext: create(ActorContextSchema, {
        actor: { value: "alice" },
        timestamp: { seconds: 100n },
        zoneId: { value: "Europe/Lisbon" },
      }),
    });
    const filters = create(TargetFiltersSchema, {
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: ["context", "past_message"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(OriginSchema, expected),
            }),
          ],
        }),
      ],
    });
    const matches = EventOriginFilters.compile(filters);
    const received = clone(OriginSchema, expected);
    if (!received.message?.id) throw new Error("Missing Command identity.");
    const url = `external.example/types/${CommandIdSchema.typeName}`;
    received.message.id.typeUrl = url;
    received.message.typeName = `external.example/types/${CreateProjectSchema.typeName}`;
    const event = create(EventSchema, {
      context: { origin: { case: "pastMessage", value: received } },
    });
    expect(matches(event)).toBe(true);
    expect(received.message.id.typeUrl).toBe(url);
    expect(
      matches(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-1" }),
          message: AnyPacker.pack(
            ProjectCreatedSchema,
            create(ProjectCreatedSchema, {
              id: "project-1",
              name: "First",
              priority: 1,
            }),
          ),
          context: create(EventContextSchema, { origin: { case: "pastMessage", value: expected } }),
        }),
      ),
    ).toBe(true);
    expect(
      matches(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "event-2" }),
          message: AnyPacker.pack(
            ProjectCreatedSchema,
            create(ProjectCreatedSchema, {
              id: "project-1",
              name: "First",
              priority: 1,
            }),
          ),
          context: create(EventContextSchema, {
            origin: {
              case: "pastMessage",
              value: create(OriginSchema, {
                message: expected.message,
                actorContext: create(ActorContextSchema, {
                  actor: { value: "bob" },
                  timestamp: { seconds: 100n },
                  zoneId: { value: "Europe/Lisbon" },
                }),
              }),
            },
          }),
        }),
      ),
    ).toBe(false);
  });

  it("rejects malformed and unsupported expected origins while leaving opaque Any bytes intact", () => {
    const origin = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "command-2" })),
        typeName: CreateProjectSchema.typeName,
      }),
    });
    const filterFor = (value: Uint8Array, typeUrl = `p/${OriginSchema.typeName}`) =>
      create(TargetFiltersSchema, {
        filter: [
          create(CompositeFilterSchema, {
            operator: CompositeFilter_CompositeOperator.ALL,
            filter: [
              create(FilterSchema, {
                fieldPath: { fieldName: ["context", "past_message"] },
                operator: Filter_Operator.EQUAL,
                value: create(AnySchema, { typeUrl, value }),
              }),
            ],
          }),
        ],
      });
    const bytes = toBinary(OriginSchema, origin);
    const withUnknown = Uint8Array.from([...bytes, 0xa0, 0x06, 0x01]);
    expect(() => EventOriginFilters.compile(filterFor(Uint8Array.of(0xff)))).toThrow(
      "malformed Origin bytes",
    );
    expect(() =>
      EventOriginFilters.compile(filterFor(bytes, `p/${CreateProjectSchema.typeName}`)),
    ).toThrow("must pack spine.core.Origin");
    expect(() => EventOriginFilters.compile(filterFor(withUnknown))).toThrow(
      "unsupported unknown fields",
    );
    const matches = EventOriginFilters.compile(filterFor(bytes));
    const event = (actual: typeof origin) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: "event-3" }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, {
            id: "project-2",
            name: "Second",
            priority: 1,
          }),
        ),
        context: create(EventContextSchema, { origin: { case: "pastMessage", value: actual } }),
      });
    expect(matches(event(origin))).toBe(true);
    expect(matches(event(fromBinary(OriginSchema, withUnknown)))).toBe(false);
  });

  it("matches grandOrigin through nested ALL/EITHER and rejects unsupported filter shapes", () => {
    const prior = create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "grand-command" })),
        typeName: CreateProjectSchema.typeName,
      }),
      actorContext: create(ActorContextSchema, {
        actor: { value: "alice" },
        timestamp: { seconds: 100n },
        zoneId: { value: "Europe/Lisbon" },
      }),
    });
    const expected = create(OriginSchema, {
      message: prior.message,
      actorContext: prior.actorContext,
      grandOrigin: prior,
    });
    const different = create(OriginSchema, {
      message: prior.message,
      actorContext: expected.actorContext,
      grandOrigin: create(OriginSchema, {
        message: create(MessageIdSchema, {
          id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "other-grand" })),
          typeName: CreateProjectSchema.typeName,
        }),
        actorContext: prior.actorContext,
      }),
    });
    const criterion = create(FilterSchema, {
      fieldPath: { fieldName: ["context", "past_message"] },
      operator: Filter_Operator.EQUAL,
      value: AnyPacker.pack(OriginSchema, expected),
    });
    const nested = create(TargetFiltersSchema, {
      filter: [
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          compositeFilter: [
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.EITHER,
              filter: [criterion],
            }),
          ],
        }),
      ],
    });
    const matches = EventOriginFilters.compile(nested);
    expect(matches(projectEventWithOrigin(expected))).toBe(true);
    expect(matches(projectEventWithOrigin(different))).toBe(false);
    expect(() => EventOriginFilters.compile(create(TargetFiltersSchema))).toThrow("nonempty");
    expect(() =>
      EventOriginFilters.compile(
        create(TargetFiltersSchema, {
          idFilter: { id: [] },
          filter: nested.filter,
        }),
      ),
    ).toThrow("requires at least one EventId");
    expect(() =>
      EventOriginFilters.compile(
        singleOriginCriterion(
          create(FilterSchema, {
            ...criterion,
            fieldPath: create(FieldPathSchema, { fieldName: ["message"] }),
          }),
        ),
      ),
    ).toThrow("only context.past_message EQUAL Origin");
    expect(() =>
      EventOriginFilters.compile(
        singleOriginCriterion(
          create(FilterSchema, {
            ...criterion,
            operator: Filter_Operator.GREATER_THAN,
          }),
        ),
      ),
    ).toThrow("require supported EQUAL criteria");
    expect(() =>
      EventOriginFilters.compile(
        singleOriginCriterion(create(FilterSchema, { ...criterion, fieldPath: undefined })),
      ),
    ).toThrow("only context.past_message EQUAL Origin");
    expect(() =>
      EventOriginFilters.compile(
        create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, { operator: CompositeFilter_CompositeOperator.ALL }),
          ],
        }),
      ),
    ).toThrow("Event filter tree is empty.");
    expect(() =>
      EventOriginFilters.compile(
        create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              operator: 99 as CompositeFilter_CompositeOperator,
              filter: [criterion],
            }),
          ],
        }),
      ),
    ).toThrow("composite operator is unsupported");
    let overdeep = create(CompositeFilterSchema, {
      operator: CompositeFilter_CompositeOperator.ALL,
      filter: [criterion],
    });
    for (let depth = 0; depth < 8; depth++)
      overdeep = create(CompositeFilterSchema, {
        operator: CompositeFilter_CompositeOperator.ALL,
        compositeFilter: [overdeep],
      });
    expect(() =>
      EventOriginFilters.compile(create(TargetFiltersSchema, { filter: [overdeep] })),
    ).not.toThrow();
    expect(() =>
      EventOriginFilters.compile(
        create(TargetFiltersSchema, {
          filter: [
            create(CompositeFilterSchema, {
              operator: CompositeFilter_CompositeOperator.ALL,
              filter: Array.from({ length: 17 }, () => criterion),
            }),
          ],
        }),
      ),
    ).not.toThrow();
  });

  it("evaluates a deeply nested Event payload filter without using the call stack", () => {
    const expected = AnyPacker.pack(
      StringValueSchema,
      create(StringValueSchema, { value: "Matched" }),
    );
    let nested = create(CompositeFilterSchema, {
      operator: CompositeFilter_CompositeOperator.ALL,
      filter: [
        create(FilterSchema, {
          fieldPath: { fieldName: ["name"] },
          operator: Filter_Operator.EQUAL,
          value: expected,
        }),
      ],
    });
    for (let depth = 0; depth < 12_000; depth += 1)
      nested = create(CompositeFilterSchema, {
        operator: CompositeFilter_CompositeOperator.ALL,
        compositeFilter: [nested],
      });

    const matches = EventOriginFilters.compile(
      create(TargetFiltersSchema, { filter: [nested] }),
      ProjectCreatedSchema,
    );
    const event = (name: string) =>
      create(EventSchema, {
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, {
            id: "project",
            name,
          }),
        ),
      });
    expect(matches(event("Matched"))).toBe(true);
    expect(matches(event("Other"))).toBe(false);
  });

  it("rejects a cyclic Event filter tree", () => {
    const cyclic = create(CompositeFilterSchema, {
      operator: CompositeFilter_CompositeOperator.ALL,
    });
    cyclic.compositeFilter.push(cyclic);
    expect(() =>
      EventOriginFilters.compile(create(TargetFiltersSchema, { filter: [cyclic] })),
    ).toThrow("must not contain cycles");
  });
});

function payloadCriterion(path: string[], value: ReturnType<typeof AnyPacker.pack> | undefined) {
  return create(TargetFiltersSchema, {
    filter: [
      create(CompositeFilterSchema, {
        operator: CompositeFilter_CompositeOperator.ALL,
        filter: [
          create(FilterSchema, {
            fieldPath: { fieldName: path },
            operator: Filter_Operator.EQUAL,
            value,
          }),
        ],
      }),
    ],
  });
}

function singleOriginCriterion(filter: Filter) {
  return create(TargetFiltersSchema, {
    filter: [
      create(CompositeFilterSchema, {
        operator: CompositeFilter_CompositeOperator.ALL,
        filter: [filter],
      }),
    ],
  });
}

function projectEventWithOrigin(origin: Origin) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: "grand-origin-event" }),
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, {
        id: "project-grand",
        name: "Grand",
        priority: 1,
      }),
    ),
    context: create(EventContextSchema, { origin: { case: "pastMessage", value: origin } }),
  });
}
