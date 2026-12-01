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

import { type Message } from "@bufbuild/protobuf";
import { CommandSchema } from "@spine-event-engine/proto";
import { describe, expect, it } from "vitest";
// prettier-ignore
import {
  ProjectOverviewStateSchema as StateSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  ScheduleReviewSchema,
  StartReviewSchema,
} from "../../test-fixtures/generated/handler-registry/commands_pb.js";
import { ReviewStartedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";
import { ReviewRejectedSchema } from "../../test-fixtures/generated/handler-registry/rejections_pb.js";
import { ReviewStateSchema } from "../../test-fixtures/generated/handler-registry/states_pb.js";
import {
  DraftSupportReplySchema,
  ReviewSupportReplySchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  SupportReplyDraftedSchema,
  SupportTicketUpdatedSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import {
  SupportReplyAgentStateSchema,
  type SupportReplyAgentId,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  AbstractAssignee,
  AbstractCommander,
  AbstractEventReactor,
  AbstractEventSubscriber,
  Aggregate,
  Agent,
  HandlerMetadataError,
  HandlerRegistryIngestionError,
  HandlerRegistryIngestor,
  ProcessManager,
  Projection,
} from "../../src/index.js";
import type {
  GeneratedHandlerKind,
  GeneratedHandlerRecordInput,
  GeneratedStandaloneHandlerGroup,
  StandaloneReceiverConstructor,
} from "../../src/handler/generated-handler-registry.js";

class Manager extends ProcessManager<string, typeof StateSchema> {
  substitute(command: Message<"spine.server.testing.StartReview">) {
    return command;
  }
}
class SupportReplyAgent extends Agent<SupportReplyAgentId, typeof SupportReplyAgentStateSchema> {
  draft(): void {
    return;
  }

  react(): void {
    return;
  }

  command(): void {
    return;
  }

  subscribe(): void {
    return;
  }
}
class AggregateReceiver extends Aggregate<string, typeof StateSchema> {
  substitute(command: Message<"spine.server.testing.StartReview">) {
    return command;
  }
}
class ProjectionReceiver extends Projection<string, typeof StateSchema> {
  handle(command: Message<"spine.server.testing.StartReview">) {
    return command;
  }
}
class UnrelatedReceiver {
  readonly unrelated = true;
}
class DependencyCommander extends AbstractCommander {
  constructor(readonly dependency: string) {
    super();
  }

  replace(command: Message<"spine.server.testing.StartReview">) {
    return command;
  }
}
class Commander extends AbstractCommander {
  replace(command: Message<"spine.server.testing.StartReview">) {
    return command;
  }
}
class Assignee extends AbstractAssignee {}
class Reactor extends AbstractEventReactor {}
class Subscriber extends AbstractEventSubscriber {}
const substitution = (methodName = "substitute") => ({
  kind: "command-substitution" as const,
  methodName,
  input: { schema: StartReviewSchema, origin: "domestic" as const },
  outcomes: { returned: [ScheduleReviewSchema], thrown: [] },
  parameterCount: 1 as const,
});

const roleMatrix = [
  ["assignee", Assignee, ["command-assignment"]],
  ["commander", Commander, ["command-substitution", "command-reaction"]],
  ["reactor", Reactor, ["event-reaction"]],
  ["subscriber", Subscriber, ["event-subscription", "state-subscription"]],
] as const;

function domainHandler(kind: GeneratedHandlerRecordInput["kind"]): GeneratedHandlerRecordInput {
  const schema =
    kind === "command-assignment" || kind === "command-substitution"
      ? StartReviewSchema
      : kind === "state-subscription"
        ? ReviewStateSchema
        : ReviewStartedSchema;
  const returned =
    kind === "command-assignment" || kind === "event-reaction"
      ? [ReviewStartedSchema]
      : kind === "command-substitution" || kind === "command-reaction"
        ? [ScheduleReviewSchema]
        : [];
  return {
    kind,
    methodName: "handle",
    input: { schema, origin: "domestic" },
    outcomes: { returned, thrown: [] },
    parameterCount: 1,
  };
}

describe("generated handler registry ingestion", () => {
  it("names conflicting legacy origin methods while keeping ordinary groups and separate receivers", () => {
    class PairSubscriber extends AbstractEventSubscriber {
      first(): void {
        return;
      }
      second(): void {
        return;
      }
    }
    class OtherSubscriber extends AbstractEventSubscriber {
      first(): void {
        return;
      }
    }
    const handler = (methodName: string, origin?: "domestic" | "external", equals?: string) => ({
      kind: "event-subscription" as const,
      methodName,
      input: {
        schema: ReviewStartedSchema,
        ...(origin === undefined ? {} : { origin }),
        ...(equals === undefined ? {} : { where: { eventField: "id", equals } }),
      },
      outcomes: { returned: [], thrown: [] },
      parameterCount: 1 as const,
    });
    const receiver = (
      receiverType: typeof PairSubscriber | typeof OtherSubscriber,
      handlers: readonly ReturnType<typeof handler>[],
    ) => ({
      receiverKind: "standalone" as const,
      receiverType,
      handlers,
    });
    const ingestor = new HandlerRegistryIngestor();
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [handler("first", "domestic"), handler("second", "external")]),
        ],
      }),
    ).toThrow(/first.*second/u);
    expect(() =>
      ingestor.ingest({
        receivers: [receiver(PairSubscriber, [handler("first"), handler("second", "external")])],
      }),
    ).toThrow(/first.*second/u);
    expect(() =>
      ingestor.ingest({
        receivers: [receiver(PairSubscriber, [handler("first", "external"), handler("second")])],
      }),
    ).toThrow(/first.*second/u);
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [
            handler("first", "domestic", "same"),
            handler("second", "external", "same"),
          ]),
        ],
      }),
    ).toThrow(/first.*second/u);
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [
            handler("first", "domestic", "one"),
            handler("second", "external", "two"),
          ]),
        ],
      }),
    ).not.toThrow();
    expect(() =>
      ingestor.ingest({
        receivers: [receiver(PairSubscriber, [handler("first"), handler("second")])],
      }),
    ).not.toThrow();
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [handler("first", "external"), handler("second", "external")]),
        ],
      }),
    ).not.toThrow();
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [handler("first", "domestic"), handler("second", "domestic")]),
        ],
      }),
    ).not.toThrow();
    expect(() =>
      ingestor.ingest({
        receivers: [
          receiver(PairSubscriber, [handler("first", "domestic")]),
          receiver(OtherSubscriber, [handler("first", "external")]),
        ],
      }),
    ).not.toThrow();
  });
  it("keeps distinct Event receptor kinds on one Entity", () => {
    class MixedManager extends ProcessManager<string, typeof StateSchema> {
      react(): void {
        return;
      }

      subscribe(): void {
        return;
      }
    }
    const handler = (kind: "event-reaction" | "event-subscription", methodName: string) => ({
      kind,
      methodName,
      input: { schema: ReviewStartedSchema },
      outcomes: { returned: [], thrown: [] },
      parameterCount: 1 as const,
    });
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity",
            receiverType: MixedManager,
            stateSchema: StateSchema,
            handlers: [
              handler("event-reaction", "react"),
              handler("event-subscription", "subscribe"),
            ],
          },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity",
            receiverType: MixedManager,
            stateSchema: StateSchema,
            handlers: [
              handler("event-subscription", "react"),
              handler("event-subscription", "subscribe"),
            ],
          },
        ],
      }),
    ).not.toThrow();
  });
  it("keeps distinct predicates whose message field needs an application stringifier", () => {
    class CustomSubscriber extends AbstractEventSubscriber {
      first(): void {
        return;
      }

      second(): void {
        return;
      }
    }
    const handler = (methodName: string, equals: string) => ({
      kind: "event-subscription" as const,
      methodName,
      input: {
        schema: SupportTicketUpdatedSchema,
        where: { eventField: "agent", equals },
      },
      outcomes: { returned: [], thrown: [] },
      parameterCount: 1 as const,
    });
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "standalone",
            receiverType: CustomSubscriber,
            handlers: [handler("first", "agent-1"), handler("second", "agent-2")],
          },
        ],
      }),
    ).not.toThrow();
  });
  it("ingests Agent native handler roles and rejects generated subscriptions", () => {
    const handlers: GeneratedHandlerRecordInput[] = [
      {
        kind: "command-assignment",
        methodName: "draft",
        input: { schema: DraftSupportReplySchema, origin: "domestic" },
        outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
        parameterCount: 1,
      },
      {
        kind: "event-reaction",
        methodName: "react",
        input: { schema: SupportTicketUpdatedSchema, origin: "domestic" },
        outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
        parameterCount: 1,
      },
      {
        kind: "command-reaction",
        methodName: "command",
        input: { schema: SupportTicketUpdatedSchema, origin: "domestic" },
        outcomes: { returned: [ReviewSupportReplySchema], thrown: [] },
        parameterCount: 1,
      },
    ];
    const receiver = {
      receiverKind: "entity" as const,
      receiverType: SupportReplyAgent,
      stateSchema: SupportReplyAgentStateSchema,
      handlers,
    };

    expect(new HandlerRegistryIngestor().ingest({ receivers: [receiver] })).toHaveLength(1);
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            ...receiver,
            handlers: [
              {
                kind: "event-subscription",
                methodName: "subscribe",
                input: { schema: SupportTicketUpdatedSchema, origin: "domestic" },
                outcomes: { returned: [], thrown: [] },
                parameterCount: 1,
              },
            ],
          },
        ],
      }),
    ).toThrow();
  });

  it("rejects Projection command assignments from generated metadata", () => {
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity",
            receiverType: ProjectionReceiver,
            stateSchema: StateSchema,
            handlers: [domainHandler("command-assignment")],
          },
        ],
      }),
    ).toThrow(HandlerMetadataError);
  });

  it("rejects a schema without the descriptor file classifiers require", () => {
    const ingest = () =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity",
            receiverType: Manager,
            stateSchema: StateSchema,
            handlers: [
              {
                ...substitution(),
                input: { ...substitution().input, schema: { typeName: "example.Start" } },
              },
            ],
          },
        ],
      });

    expect(ingest).toThrow(HandlerRegistryIngestionError);
    expect(ingest).toThrow(/descriptor/i);
  });

  it("rejects a descriptor lookalike before command classification", () => {
    const ingest = () =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity",
            receiverType: Manager,
            stateSchema: StateSchema,
            handlers: [
              {
                ...substitution(),
                input: {
                  ...substitution().input,
                  schema: { typeName: "example.Start", file: { name: "commands" } },
                },
              },
            ],
          },
        ],
      });

    expect(ingest).toThrow(HandlerRegistryIngestionError);
    expect(ingest).toThrow(/descriptor/i);
  });

  it("accepts only nominal standalone receiver constructors in generated groups", () => {
    const acceptsStandaloneReceiver = (receiverType: StandaloneReceiverConstructor) => receiverType;

    expect(acceptsStandaloneReceiver(Assignee)).toBe(Assignee);
    expect(acceptsStandaloneReceiver(Commander)).toBe(Commander);
    expect(acceptsStandaloneReceiver(DependencyCommander)).toBe(DependencyCommander);
    expect(acceptsStandaloneReceiver(Reactor)).toBe(Reactor);
    expect(acceptsStandaloneReceiver(Subscriber)).toBe(Subscriber);
    // @ts-expect-error Entity constructors are not standalone receiver constructors.
    acceptsStandaloneReceiver(AggregateReceiver);
    // @ts-expect-error Entity constructors are not standalone receiver constructors.
    acceptsStandaloneReceiver(ProjectionReceiver);
    // @ts-expect-error Entity constructors are not standalone receiver constructors.
    acceptsStandaloneReceiver(Manager);
    // @ts-expect-error Arbitrary constructors are not standalone receiver constructors.
    acceptsStandaloneReceiver(UnrelatedReceiver);

    const group = {
      receiverKind: "standalone" as const,
      receiverType: Commander,
      handlers: [],
    } satisfies GeneratedStandaloneHandlerGroup;
    expect(group.receiverType).toBe(Commander);

    const dependencyGroup = {
      receiverKind: "standalone" as const,
      receiverType: DependencyCommander,
      handlers: [],
    } satisfies GeneratedStandaloneHandlerGroup;
    expect(dependencyGroup.receiverType).toBe(DependencyCommander);
  });

  it("rejects the framework Command envelope as a command handler payload", () => {
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity" as const,
            receiverType: Manager,
            stateSchema: StateSchema,
            handlers: [
              { ...substitution(), input: { ...substitution().input, schema: CommandSchema } },
            ],
          },
        ],
      }),
    ).toThrow("must declare a Command input schema");
  });

  it.each([
    { receivers: [null] },
    { receivers: [{ receiverKind: "standalone", receiverType: Commander, handlers: null }] },
    { receivers: [{ receiverKind: "standalone", receiverType: Commander, handlers: [null] }] },
    { receivers: [{ receiverKind: "standalone", receiverType: Commander, handlers: [{}] }] },
    {
      receivers: [
        {
          receiverKind: "standalone",
          receiverType: Commander,
          handlers: [{ ...substitution(), input: { ...substitution().input, schema: null } }],
        },
      ],
    },
  ])("rejects malformed generated registry records with an ingestion error", (registry) => {
    expect(() => new HandlerRegistryIngestor().ingest(registry)).toThrow(
      HandlerRegistryIngestionError,
    );
  });

  it.each(roleMatrix)("enforces the handler-kind matrix for %s", (_role, receiverType, allowed) => {
    for (const kind of [
      "command-assignment",
      "command-substitution",
      "command-reaction",
      "event-reaction",
      "event-subscription",
      "state-subscription",
    ] satisfies readonly GeneratedHandlerKind[]) {
      const ingest = () =>
        new HandlerRegistryIngestor().ingest({
          receivers: [
            { receiverKind: "standalone", receiverType, handlers: [domainHandler(kind)] },
          ],
        });
      if (allowed.includes(kind as never)) expect(ingest).not.toThrow();
      else expect(ingest).toThrow(HandlerRegistryIngestionError);
    }
  });
  it("enforces standalone handler input, output, and filter semantics", () => {
    const ingestor = new HandlerRegistryIngestor();
    const standalone =
      (
        receiverType: typeof Assignee | typeof Commander | typeof Reactor | typeof Subscriber,
        handler: ReturnType<typeof domainHandler>,
      ) =>
      () =>
        ingestor.ingest({
          receivers: [{ receiverKind: "standalone", receiverType, handlers: [handler] }],
        });

    const assignment = domainHandler("command-assignment");
    expect(standalone(Assignee, assignment)).not.toThrow();
    expect(
      standalone(Assignee, {
        ...assignment,
        input: { ...assignment.input, schema: ReviewStartedSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Assignee, {
        ...assignment,
        outcomes: { ...assignment.outcomes, returned: [ScheduleReviewSchema] },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Assignee, { ...assignment, outcomes: { ...assignment.outcomes, returned: [] } }),
    ).toThrow(HandlerRegistryIngestionError);

    const substitution = domainHandler("command-substitution");
    expect(standalone(Commander, substitution)).not.toThrow();
    expect(
      standalone(Commander, {
        ...substitution,
        input: { ...substitution.input, schema: ReviewStartedSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Commander, {
        ...substitution,
        outcomes: { ...substitution.outcomes, returned: [ReviewStartedSchema] },
      }),
    ).toThrow(HandlerRegistryIngestionError);

    const reaction = domainHandler("command-reaction");
    expect(standalone(Commander, reaction)).not.toThrow();
    expect(
      standalone(Commander, {
        ...reaction,
        outcomes: { ...reaction.outcomes, returned: [] },
      }),
    ).not.toThrow();
    expect(
      standalone(Commander, {
        ...reaction,
        input: { ...reaction.input, schema: StartReviewSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Commander, {
        ...reaction,
        input: { ...reaction.input, schema: ReviewRejectedSchema },
      }),
    ).not.toThrow();
    const eventReaction = domainHandler("event-reaction");
    expect(standalone(Reactor, eventReaction)).not.toThrow();
    expect(
      standalone(Reactor, {
        ...eventReaction,
        input: { ...eventReaction.input, schema: StartReviewSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Reactor, {
        ...eventReaction,
        input: { ...eventReaction.input, schema: ReviewRejectedSchema },
      }),
    ).not.toThrow();
    expect(
      standalone(Reactor, {
        ...eventReaction,
        outcomes: { ...eventReaction.outcomes, returned: [] },
      }),
    ).not.toThrow();
    expect(
      standalone(Reactor, {
        ...eventReaction,
        outcomes: { ...eventReaction.outcomes, returned: [ScheduleReviewSchema] },
      }),
    ).toThrow(HandlerRegistryIngestionError);

    const eventSubscription = domainHandler("event-subscription");
    expect(standalone(Subscriber, eventSubscription)).not.toThrow();
    expect(
      standalone(Subscriber, {
        ...eventSubscription,
        input: { ...eventSubscription.input, schema: ReviewStateSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Subscriber, {
        ...eventSubscription,
        outcomes: { ...eventSubscription.outcomes, returned: [ReviewStartedSchema] },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    const stateSubscription = domainHandler("state-subscription");
    expect(standalone(Subscriber, stateSubscription)).not.toThrow();
    expect(
      standalone(Subscriber, {
        ...stateSubscription,
        input: { ...stateSubscription.input, schema: ReviewStartedSchema },
      }),
    ).toThrow(HandlerRegistryIngestionError);
    expect(
      standalone(Subscriber, {
        ...stateSubscription,
        input: { ...stateSubscription.input, origin: "external" },
      }),
    ).not.toThrow();
    expect(
      standalone(Subscriber, {
        ...stateSubscription,
        input: {
          ...stateSubscription.input,
          where: { eventField: "id", equals: "review-1" },
        },
      }),
    ).toThrow(HandlerRegistryIngestionError);
  });
  it("rejects malformed or inapplicable generated Event predicates", () => {
    const invalidPredicates: readonly unknown[] = [
      null,
      [],
      new Date(),
      { equals: "review-1" },
      { eventField: "id" },
      { eventField: " ", equals: "review-1" },
      { eventField: "id", equals: 1 },
      { eventField: "id", equals: "review-1", other: true },
    ];
    const ingestor = new HandlerRegistryIngestor();
    const ingest = (handler: GeneratedHandlerRecordInput) =>
      ingestor.ingest({
        receivers: [{ receiverKind: "standalone", receiverType: Subscriber, handlers: [handler] }],
      });
    for (const where of invalidPredicates) {
      const handler = domainHandler("event-subscription");
      expect(() =>
        ingest({ ...handler, input: { ...handler.input, where: where as never } }),
      ).toThrow(/invalid Event field filter/u);
    }
    const handler = domainHandler("event-subscription");
    expect(() =>
      ingest({
        ...handler,
        input: {
          schema: StartReviewSchema,
          where: { eventField: "id", equals: "review-1" },
        },
      }),
    ).toThrow(HandlerRegistryIngestionError);
  });
  it("rejects a legacy versioned registry and tells applications to regenerate it", () => {
    expect(() => new HandlerRegistryIngestor().ingest({ version: 4, entities: [] })).toThrow(
      /regenerate/i,
    );
  });
  it("ingests an unversioned entity receiver", () => {
    const metadata = new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity" as const,
          receiverType: Manager,
          stateSchema: StateSchema,
          handlers: [substitution()],
        },
      ],
    });
    expect(metadata[0]?.commandSubstitutions).toHaveLength(1);
  });
  it("rejects an Aggregate command substitution", () => {
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "entity" as const,
            receiverType: AggregateReceiver,
            stateSchema: StateSchema,
            handlers: [substitution()],
          },
        ],
      }),
    ).toThrow(HandlerRegistryIngestionError);
  });
  it("rejects a standalone commander that declares Event output", () => {
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "standalone" as const,
            receiverType: Commander,
            handlers: [
              {
                ...substitution("replace"),
                outcomes: { ...substitution("replace").outcomes, returned: [StateSchema] },
              },
            ],
          },
        ],
      }),
    ).toThrow(HandlerRegistryIngestionError);
  });
  it("rejects a standalone assignee that declares Entity state output", () => {
    class Assignee extends AbstractAssignee {
      assign(command: Message<"spine.core.Command">) {
        return command;
      }
    }
    expect(() =>
      new HandlerRegistryIngestor().ingest({
        receivers: [
          {
            receiverKind: "standalone" as const,
            receiverType: Assignee,
            handlers: [
              {
                ...substitution("assign"),
                kind: "command-assignment",
                outcomes: { ...substitution().outcomes, returned: [StateSchema] },
              },
            ],
          },
        ],
      }),
    ).toThrow(HandlerRegistryIngestionError);
  });
});
