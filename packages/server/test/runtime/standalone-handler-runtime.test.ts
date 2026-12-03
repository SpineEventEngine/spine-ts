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
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { AnyPacker, RejectionThrowable, TypeUrls } from "@spine-event-engine/core";
import {
  CommandSchema,
  EventContextSchema,
  EventSchema,
  type Event,
} from "@spine-event-engine/proto";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { describe, expect, it, vi } from "vitest";

import {
  AbstractAssignee,
  AsyncCommandHandler,
  AbstractCommander,
  AbstractEventReactor,
  AbstractEventSubscriber,
  AbstractSubscriber,
} from "../../src/handler/standalone.js";
import type { GeneratedStandaloneHandlerGroup } from "../../src/handler/generated-handler-registry.js";
import { StandaloneHandlerRuntime } from "../../src/runtime/standalone-handler-runtime.js";
import { commitFenced, withDeliveryCommitFence } from "../../src/repository/commit-fence.js";
import { EventDispatcherRegistry } from "../../src/bus/event-dispatcher-registry.js";
import {
  ProjectStateSchema,
  type ProjectState,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  AssignReviewTaskSchema,
  SubmitReviewDecisionSchema,
  type SubmitReviewDecision,
  type AssignReviewTask,
} from "../../test-fixtures/generated/handler-registry/commands_pb.js";
import {
  ReviewStartedSchema,
  ReviewTaskAssignedSchema,
  ReviewFollowUpScheduledSchema,
  type ReviewStarted,
  type ReviewTaskAssigned,
} from "../../test-fixtures/generated/handler-registry/events_pb.js";
import { ReviewRejectedSchema } from "../../test-fixtures/generated/handler-registry/rejections_pb.js";

class FilteredSubscriber extends AbstractSubscriber {
  readonly calls: string[] = [];

  selected(): void {
    this.calls.push("selected");
  }

  fallback(): void {
    this.calls.push("fallback");
  }
}

class StateSubscriber extends AbstractEventSubscriber {
  readonly states: string[] = [];

  subscribe(state: ProjectState): void {
    this.states.push(state.id);
  }
}

class UndeclaredOutputReceiver extends AbstractEventReactor {
  react(): ProjectState {
    return create(ProjectStateSchema, { id: "unexpected", name: "Unexpected" });
  }
}

class EmptyCommandReceiver extends AbstractCommander {
  substitute(): undefined {
    return undefined;
  }
}

class RejectingAssignee extends AbstractAssignee {
  assign(): ReviewTaskAssigned {
    throw RejectionThrowable.create(ReviewRejectedSchema, { id: "rejected" });
  }
}

class DeferredAssignee extends AsyncCommandHandler {
  readonly calls: string[] = [];

  readonly pending = new Map<string, (value: readonly ReviewTaskAssigned[]) => void>();

  assign(command: AssignReviewTask): Promise<readonly ReviewTaskAssigned[]> {
    this.calls.push(command.id);
    return new Promise((resolve) => this.pending.set(command.id, resolve));
  }
}

class ConfiguredAsyncAssignee extends AsyncCommandHandler {
  constructor(readonly run: (command: AssignReviewTask) => Promise<readonly ReviewTaskAssigned[]>) {
    super();
  }

  assign(command: AssignReviewTask): Promise<readonly ReviewTaskAssigned[]> {
    return this.run(command);
  }
}

class IncompleteEventSubscriber extends AbstractEventSubscriber {
  subscribe(): void {
    return undefined;
  }
}

class ContextSubscriber extends AbstractEventSubscriber {
  context: unknown;

  subscribe(_event: ReviewTaskAssigned, context: unknown): void {
    void _event;
    this.context = context;
  }
}

class EmptyReactor extends AbstractEventReactor {
  react(): undefined {
    return undefined;
  }
}

class ResultSubscriber extends AbstractEventSubscriber {
  constructor(readonly result: unknown) {
    super();
  }

  subscribe(): unknown {
    return this.result;
  }
}

class NullReactor extends AbstractEventReactor {
  react(): null {
    return null;
  }
}

class ProducingReactor extends AbstractEventReactor {
  react(): readonly ReviewTaskAssigned[] {
    return [create(ReviewTaskAssignedSchema, { id: "produced", name: "Produced" })];
  }
}

class OptionalTupleReactor extends AbstractEventReactor {
  react(
    event: ReviewTaskAssigned,
  ): readonly [ReviewTaskAssigned, (ReviewTaskAssigned | undefined)?] {
    const first = create(ReviewTaskAssignedSchema, { id: "first", name: event.name });
    return event.name === "both"
      ? [first, create(ReviewTaskAssignedSchema, { id: "second", name: event.name })]
      : [first, undefined];
  }
}

class InvalidLaterReactor extends AbstractEventReactor {
  react(): readonly [ReviewTaskAssigned, ReviewStarted] {
    return [
      create(ReviewTaskAssignedSchema, { id: "first", name: "First" }),
      create(ReviewStartedSchema, { id: "undeclared" }),
    ];
  }
}

class InvalidPackedLaterReactor extends AbstractEventReactor {
  react(): readonly unknown[] {
    return [
      create(ReviewTaskAssignedSchema, { id: "first", name: "First" }),
      {
        $typeName: ReviewTaskAssignedSchema.typeName,
        get id() {
          throw new Error("invalid declared payload");
        },
        name: "Invalid payload",
      },
    ];
  }
}

class InvalidRequiredLaterReactor extends AbstractEventReactor {
  react(): readonly Message[] {
    return [
      create(ReviewTaskAssignedSchema, { id: "first", name: "First" }),
      create(ReviewFollowUpScheduledSchema, { id: "second" }),
    ];
  }
}

class InvalidRequiredCommander extends AbstractCommander {
  substitute(): SubmitReviewDecision {
    return create(SubmitReviewDecisionSchema, { id: "decision" });
  }
}

class RejectionCommander extends AbstractCommander {
  calls = 0;
  react(): AssignReviewTask {
    this.calls += 1;
    return create(AssignReviewTaskSchema, { id: "commander", name: "commander" });
  }
}

class RejectionReactor extends AbstractEventReactor {
  calls = 0;
  react(): ReviewTaskAssigned {
    this.calls += 1;
    return create(ReviewTaskAssignedSchema, { id: "reactor", name: "reactor" });
  }
}

class RejectionSubscriber extends AbstractEventSubscriber {
  calls = 0;
  react(): void {
    this.calls += 1;
  }
}

class ContextCommander extends AbstractCommander {
  context: unknown;

  substitute(_command: AssignReviewTask, context: unknown): AssignReviewTask {
    this.context = context;
    return create(AssignReviewTaskSchema, { id: "context-command", name: "context-command" });
  }
}

describe("StandaloneHandlerRuntime", () => {
  it("publishes a declared async rejection with its original rejected Command", async () => {
    const rejected: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ConfiguredAsyncAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [ReviewRejectedSchema] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      {
        group,
        instance: new ConfiguredAsyncAssignee(() =>
          Promise.reject(RejectionThrowable.create(ReviewRejectedSchema, { id: "rejected" })),
        ),
        publisher: {
          publishRejectionEvent: (event: Event) => {
            rejected.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]);
    const dispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    await dispatcher.dispatch(
      create(CommandSchema, {
        id: { uuid: "original" },
        message: AnyPacker.pack(
          AssignReviewTaskSchema,
          create(AssignReviewTaskSchema, { id: "task" }),
        ),
      }),
    );
    await runtime.drain();
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.context?.rejection?.command?.id?.uuid).toBe("original");
    const message = rejected[0]?.message;
    if (message === undefined) throw new Error("Expected rejection payload.");
    expect(AnyPacker.tryUnpack(message, ReviewRejectedSchema)?.id).toBe("rejected");
  });

  it("observes every async publication attempt and its failure before drain settles", async () => {
    const second = Promise.withResolvers<undefined>();
    const attempts: string[] = [];
    const failures: string[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ConfiguredAsyncAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      {
        group,
        instance: new ConfiguredAsyncAssignee(() =>
          Promise.resolve([
            create(ReviewTaskAssignedSchema, { id: "one", name: "One" }),
            create(ReviewTaskAssignedSchema, { id: "two", name: "Two" }),
          ]),
        ),
        publisher: {
          publishEvent: (event: Event) => {
            const id =
              event.message === undefined
                ? undefined
                : AnyPacker.tryUnpack(event.message, ReviewTaskAssignedSchema)?.id;
            if (id === undefined) throw new Error("Expected assigned Event.");
            attempts.push(id);
            return id === "one"
              ? Promise.reject(new Error("first publication failed"))
              : second.promise;
          },
          reportFailure: (_kind: string, _event: Event, error: Error) => {
            failures.push(error.message);
          },
        } as never,
      },
    ]);
    const dispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    await dispatcher.dispatch(
      create(CommandSchema, {
        id: { uuid: "source" },
        message: AnyPacker.pack(
          AssignReviewTaskSchema,
          create(AssignReviewTaskSchema, { id: "task" }),
        ),
      }),
    );
    let drained = false;
    const drain = runtime.drain().then(() => {
      drained = true;
    });
    await vi.waitFor(() => {
      expect(attempts).toEqual(["one", "two"]);
    });
    expect(drained).toBe(false);
    second.resolve(undefined);
    await drain;
    expect(failures).toEqual(["first publication failed"]);
  });

  it("observes an unexpected async invocation failure with the original Command identity", async () => {
    const failures: { readonly id: string; readonly typeUrl: string; readonly reason: unknown }[] =
      [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ConfiguredAsyncAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      {
        group,
        instance: new ConfiguredAsyncAssignee(() =>
          Promise.reject(new Error("provider unavailable")),
        ),
        publisher: {
          reportFailure: (
            _kind: string,
            command: ReturnType<typeof create<typeof CommandSchema>>,
            reason: unknown,
          ) => {
            failures.push({
              id: command.id?.uuid ?? "",
              typeUrl: command.message?.typeUrl ?? "",
              reason,
            });
          },
        } as never,
      },
    ]);
    const dispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    await dispatcher.dispatch(
      create(CommandSchema, {
        id: { uuid: "failed-invocation" },
        message: AnyPacker.pack(
          AssignReviewTaskSchema,
          create(AssignReviewTaskSchema, { id: "task" }),
        ),
      }),
    );
    await runtime.drain();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      id: "failed-invocation",
      typeUrl: TypeUrls.derive(AssignReviewTaskSchema),
    });
    expect(failures[0]?.reason).toBeInstanceOf(Error);
    expect((failures[0]?.reason as Error).message).toBe("provider unavailable");
  });

  it("runs admitted async work outside the earlier Delivery commit fence", async () => {
    let checked = 0;
    let published = 0;
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ConfiguredAsyncAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      {
        group,
        instance: new ConfiguredAsyncAssignee(async () => {
          await commitFenced({}, () => ({ status: "COMMITTED" }));
          return [create(ReviewTaskAssignedSchema, { id: "detached", name: "Detached" })];
        }),
        publisher: {
          publishEvent: () => {
            published += 1;
            return Promise.resolve();
          },
        } as never,
      },
    ]);
    const dispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    await withDeliveryCommitFence(
      () => {
        checked += 1;
        return Promise.reject(new Error("stale shard"));
      },
      () =>
        dispatcher.dispatch(
          create(CommandSchema, {
            id: { uuid: "original" },
            message: AnyPacker.pack(
              AssignReviewTaskSchema,
              create(AssignReviewTaskSchema, { id: "task" }),
            ),
          }),
        ),
    );
    await runtime.drain();
    expect(checked).toBe(0);
    expect(published).toBe(1);
  });

  it("dispatches another Command while an async assignee is waiting, then drains all outputs", async () => {
    const assignee = new DeferredAssignee();
    const published: string[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: DeferredAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      {
        group,
        instance: assignee,
        publisher: {
          publishEvent: (event: Event) => {
            const id =
              event.message === undefined
                ? undefined
                : AnyPacker.tryUnpack(event.message, ReviewTaskAssignedSchema)?.id;
            if (id === undefined) throw new Error("Expected assigned Event.");
            published.push(id);
            return Promise.resolve();
          },
        } as never,
      },
    ]);
    const dispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    for (const id of ["first", "second"]) {
      await dispatcher.dispatch(
        create(CommandSchema, {
          id: { uuid: id },
          message: AnyPacker.pack(
            AssignReviewTaskSchema,
            create(AssignReviewTaskSchema, { id, name: id }),
          ),
        }),
      );
    }
    expect(assignee.calls).toEqual(["first", "second"]);
    let drained = false;
    const drain = runtime.drain().then(() => {
      drained = true;
    });
    assignee.pending.get("second")?.([
      create(ReviewTaskAssignedSchema, { id: "second", name: "second" }),
    ]);
    await Promise.resolve();
    expect(drained).toBe(false);
    assignee.pending.get("first")?.([
      create(ReviewTaskAssignedSchema, { id: "first", name: "first" }),
    ]);
    await drain;
    expect(published).toEqual(["second", "first"]);
  });

  it("omits absent optional tuple Events and keeps present results in order", async () => {
    const published: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: OptionalTupleReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new OptionalTupleReactor(),
        publisher: {
          publishEvent: (event: Event) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    for (const name of ["one", "both"]) {
      await dispatcher.dispatch(
        create(EventSchema, {
          id: { value: name },
          message: AnyPacker.pack(
            ReviewTaskAssignedSchema,
            create(ReviewTaskAssignedSchema, { id: name, name }),
          ),
        }),
      );
    }
    expect(
      published.map((event) => {
        if (event.message === undefined) throw new Error("Expected Event message.");
        return AnyPacker.tryUnpack(event.message, ReviewTaskAssignedSchema)?.id;
      }),
    ).toEqual(["first", "first", "second"]);
  });

  it("rejects an invalid later result before publishing any standalone output", async () => {
    const published: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: InvalidLaterReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new InvalidLaterReactor(),
        publisher: {
          publishEvent: (event: Event) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "invalid-later" },
          message: AnyPacker.pack(
            ReviewTaskAssignedSchema,
            create(ReviewTaskAssignedSchema, { id: "source" }),
          ),
        }),
      ),
    ).rejects.toThrow(/undeclared signal/);
    expect(published).toEqual([]);
  });

  it("packs all declared outputs before publishing any standalone result", async () => {
    const published: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: InvalidPackedLaterReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new InvalidPackedLaterReactor(),
        publisher: {
          publishEvent: (event: Event) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "invalid-payload" },
          message: AnyPacker.pack(
            ReviewTaskAssignedSchema,
            create(ReviewTaskAssignedSchema, { id: "source" }),
          ),
        }),
      ),
    ).rejects.toThrow("Validation runtime failed.");
    expect(published).toEqual([]);
  });

  it("rejects a later constrained Event before publishing the first result", async () => {
    const published: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: InvalidRequiredLaterReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: {
            returned: [ReviewTaskAssignedSchema, ReviewFollowUpScheduledSchema],
            thrown: [],
          },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new InvalidRequiredLaterReactor(),
        publisher: {
          publishEvent: (event: Event) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "source" },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      ),
    ).rejects.toThrow();
    expect(published).toEqual([]);
  });

  it("rejects a constrained Command result before publication", async () => {
    const published: unknown[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: InvalidRequiredCommander,
      handlers: [
        {
          kind: "command-substitution",
          methodName: "substitute",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [SubmitReviewDecisionSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new InvalidRequiredCommander(),
        publisher: {
          publishCommand: (command: unknown) => {
            published.push(command);
            return Promise.resolve();
          },
        } as never,
      },
    ]).commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");
    await expect(dispatcher.dispatch(reviewAssignmentCommand("source"))).rejects.toThrow();
    expect(published).toEqual([]);
  });
  it("keeps a local-only subscriber out of imported delivery beside another receiver", async () => {
    class LocalSubscriber extends FilteredSubscriber {
      override takesEventsOfOtherContexts(): boolean {
        return false;
      }
    }
    class RemoteSubscriber extends FilteredSubscriber {}
    const domestic = new LocalSubscriber();
    const external = new RemoteSubscriber();
    const group = (receiverType: typeof FilteredSubscriber) => ({
      receiverKind: "standalone" as const,
      receiverType,
      handlers: [
        {
          kind: "event-subscription" as const,
          methodName: "selected",
          input: { schema: ReviewTaskAssignedSchema },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1 as const,
        },
      ],
    });
    const dispatcher = new StandaloneHandlerRuntime([
      { group: group(LocalSubscriber), instance: domestic, publisher: {} as never },
      { group: group(RemoteSubscriber), instance: external, publisher: {} as never },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");
    const registry = new EventDispatcherRegistry();
    registry.register(dispatcher);

    for (const handler of registry.find(TypeUrls.derive(ReviewTaskAssignedSchema), false)) {
      await handler.dispatch(
        create(EventSchema, {
          id: { value: "domestic" },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      );
    }
    for (const handler of registry.find(TypeUrls.derive(ReviewTaskAssignedSchema), true)) {
      await handler.dispatch(
        create(EventSchema, {
          id: { value: "external" },
          context: { external: true },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      );
    }

    expect(domestic.calls).toEqual(["selected"]);
    expect(external.calls).toEqual(["selected", "selected"]);
  });
  it("routes rejection envelopes to commander, reactor, and subscriber handlers", async () => {
    const commander = new RejectionCommander();
    const reactor = new RejectionReactor();
    const subscriber = new RejectionSubscriber();
    const published: unknown[] = [];
    const publisher = {
      publishCommand: (signal: unknown) => {
        published.push(signal);
        return Promise.resolve();
      },
      publishEvent: (signal: unknown) => {
        published.push(signal);
        return Promise.resolve();
      },
    } as never;
    const reaction = (
      receiverType: GeneratedStandaloneHandlerGroup["receiverType"],
      methodName: string,
      returnedSchemas: readonly GenMessage<Message>[],
    ) => ({
      receiverKind: "standalone" as const,
      receiverType,
      handlers: [
        {
          kind:
            methodName === "react" && receiverType === RejectionSubscriber
              ? ("event-subscription" as const)
              : methodName === "react" && receiverType === RejectionReactor
                ? ("event-reaction" as const)
                : ("command-reaction" as const),
          methodName,
          input: { schema: ReviewRejectedSchema, origin: "domestic" as const },
          outcomes: { returned: returnedSchemas, thrown: [] },
          parameterCount: 1 as const,
        },
      ],
    });
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group: reaction(RejectionCommander, "react", [AssignReviewTaskSchema]),
        instance: commander,
        publisher,
      },
      {
        group: reaction(RejectionReactor, "react", [ReviewTaskAssignedSchema]),
        instance: reactor,
        publisher,
      },
      { group: reaction(RejectionSubscriber, "react", []), instance: subscriber, publisher },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");

    await dispatcher.dispatch(
      create(EventSchema, {
        id: { value: "rejection" },
        message: AnyPacker.pack(
          ReviewRejectedSchema,
          create(ReviewRejectedSchema, { id: "rejected" }),
        ),
      }),
    );

    expect(commander.calls).toBe(1);
    expect(reactor.calls).toBe(1);
    expect(subscriber.calls).toBe(1);
    expect(published).toHaveLength(2);
  });
  it("selects the matching @Where standalone event subscriber instead of its fallback", async () => {
    const receiver = new FilteredSubscriber();
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: FilteredSubscriber,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "selected",
          input: {
            schema: ReviewTaskAssignedSchema,
            origin: "domestic",
            where: { eventField: "name", equals: "selected" },
          },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
        {
          kind: "event-subscription",
          methodName: "fallback",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      { group, instance: receiver, publisher: {} as never },
    ]);
    const dispatcher = runtime.eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");

    await dispatcher.dispatch(
      create(EventSchema, {
        id: { value: "event-1" },
        message: AnyPacker.pack(
          ReviewTaskAssignedSchema,
          create(ReviewTaskAssignedSchema, { name: "selected" }),
        ),
      }),
    );

    expect(receiver.calls).toEqual(["selected"]);
  });

  it("routes standalone Events through the current filter selection", async () => {
    const receiver = new FilteredSubscriber();
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: FilteredSubscriber,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "selected",
          input: {
            schema: ReviewTaskAssignedSchema,
            origin: "domestic",
            where: { eventField: "name", equals: "selected" },
          },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
        {
          kind: "event-subscription",
          methodName: "fallback",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      { group, instance: receiver, publisher: {} as never },
    ]);
    const dispatcher = runtime.eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");
    const event = create(EventSchema, {
      id: { value: "live-event" },
      message: AnyPacker.pack(
        ReviewTaskAssignedSchema,
        create(ReviewTaskAssignedSchema, { name: "selected" }),
      ),
    });
    await dispatcher.dispatch(event);
    expect(receiver.calls).toEqual(["selected"]);

    const changed = new StandaloneHandlerRuntime([
      {
        group: {
          ...group,
          handlers: group.handlers.map((handler) =>
            handler.methodName === "selected"
              ? {
                  ...handler,
                  input: { ...handler.input, where: { eventField: "name", equals: "other" } },
                }
              : handler,
          ),
        },
        instance: receiver,
        publisher: {} as never,
      },
    ]).eventDispatcher();
    if (changed === undefined) throw new Error("Expected changed Event dispatcher.");
    await changed.dispatch(event);
    expect(receiver.calls).toEqual(["selected", "fallback"]);
  });

  it("dispatches a standalone Command rejection through its generated assignee", async () => {
    const receiver = new RejectingAssignee();
    const published: Event[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: RejectingAssignee,
      handlers: [
        {
          kind: "command-assignment",
          methodName: "assign",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [ReviewRejectedSchema] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: receiver,
        publisher: {
          publishRejectionEvent: (event: Event) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Command dispatcher.");
    const command = reviewAssignmentCommand("saved-command");
    await dispatcher.dispatch(command);
    expect(published).toHaveLength(1);
    expect(published[0]?.context?.rejection?.command?.id?.uuid).toBe("saved-command");
  });

  it("advertises external standalone subscribers and preserves their @Where selection", async () => {
    const receiver = new FilteredSubscriber();
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: FilteredSubscriber,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "selected",
          input: {
            schema: ReviewTaskAssignedSchema,
            origin: "external",
            where: { eventField: "name", equals: "external" },
          },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: receiver, publisher: {} as never },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");

    expect(dispatcher.externalEventSchemas?.()).toEqual([ReviewTaskAssignedSchema]);
    await dispatcher.dispatch(
      create(EventSchema, {
        id: { value: "external-event" },
        context: { external: true },
        message: AnyPacker.pack(
          ReviewTaskAssignedSchema,
          create(ReviewTaskAssignedSchema, { name: "external" }),
        ),
      }),
    );
    expect(receiver.calls).toEqual(["selected"]);
  });

  it("invokes a state subscriber only for its exact new-state schema", async () => {
    const receiver = new StateSubscriber();
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: StateSubscriber,
      handlers: [
        {
          kind: "state-subscription",
          methodName: "subscribe",
          input: { schema: ProjectStateSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: receiver, publisher: {} as never },
    ]).stateDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone state dispatcher.");

    await dispatcher.dispatch(
      stateChanged(ProjectStateSchema, create(ProjectStateSchema, { id: "matching", name: "A" })),
    );
    await dispatcher.dispatch(
      stateChanged(
        ReviewTaskAssignedSchema,
        create(ReviewTaskAssignedSchema, { id: "mismatch", name: "B" }),
      ),
    );

    expect(receiver.states).toEqual(["matching"]);
    expect(dispatcher.messageSchemas()).toEqual([EntityLog.EntityStateChangedSchema]);
  });

  it("keeps a local-only state subscriber out of imported updates beside another subscriber", async () => {
    class LocalStateSubscriber extends StateSubscriber {
      override takesEventsOfOtherContexts(): boolean {
        return false;
      }
    }
    class RemoteStateSubscriber extends StateSubscriber {}
    const local = new LocalStateSubscriber();
    const remote = new RemoteStateSubscriber();
    const group = (receiverType: typeof StateSubscriber): GeneratedStandaloneHandlerGroup => ({
      receiverKind: "standalone",
      receiverType,
      handlers: [
        {
          kind: "state-subscription",
          methodName: "subscribe",
          input: { schema: ProjectStateSchema },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    });
    const dispatcher = new StandaloneHandlerRuntime([
      { group: group(LocalStateSubscriber), instance: local, publisher: {} as never },
      { group: group(RemoteStateSubscriber), instance: remote, publisher: {} as never },
    ]).stateDispatcher();
    if (dispatcher === undefined) throw new Error("Expected state dispatcher.");
    const imported = stateChanged(ProjectStateSchema, create(ProjectStateSchema, { id: "remote" }));
    imported.context = create(EventContextSchema, { external: true });
    await dispatcher.dispatch(imported);
    await dispatcher.dispatch(
      stateChanged(ProjectStateSchema, create(ProjectStateSchema, { id: "local" })),
    );
    expect(dispatcher.stateSchemas?.()).toEqual([ProjectStateSchema]);
    expect(local.states).toEqual(["local"]);
    expect(remote.states).toEqual(["remote", "local"]);
  });

  it("rejects an undeclared produced signal before it reaches the publisher", async () => {
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: UndeclaredOutputReceiver,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: new UndeclaredOutputReceiver(), publisher: {} as never },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected standalone Event dispatcher.");

    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "undeclared-output" },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      ),
    ).rejects.toThrow('Standalone handler "react" returned an undeclared signal.');
  });

  it("publishes a declared rejection thrown by a standalone command assignee", async () => {
    const published: Event[] = [];
    const dispatcher = rejectingAssigneeDispatcher([ReviewRejectedSchema], (event) => {
      published.push(event);
      return Promise.resolve();
    });

    await dispatcher.dispatch(reviewAssignmentCommand("declared-rejection"));

    expect(published).toHaveLength(1);
    const [event] = published;
    if (event?.message === undefined) throw new Error("Expected a published rejection Event.");
    expect(AnyPacker.tryUnpack(event.message, ReviewRejectedSchema)).toEqual(
      create(ReviewRejectedSchema, { id: "rejected" }),
    );
    expect(event.context?.rejection?.command?.id?.uuid).toBe("declared-rejection");
  });

  it("validates a declared rejection once before publishing it", async () => {
    const published: Event[] = [];
    const messageThrown = vi
      .spyOn(RejectionThrowable.prototype, "messageThrown")
      .mockReturnValue(create(ReviewRejectedSchema));
    try {
      const dispatcher = rejectingAssigneeDispatcher([ReviewRejectedSchema], (event) => {
        published.push(event);
        return Promise.resolve();
      });
      await expect(
        dispatcher.dispatch(reviewAssignmentCommand("invalid-rejection")),
      ).rejects.toThrow();
      expect(messageThrown).toHaveBeenCalledTimes(1);
      expect(published).toEqual([]);
    } finally {
      messageThrown.mockRestore();
    }
  });

  it("rejects an undeclared rejection thrown by a standalone command assignee", async () => {
    const dispatcher = rejectingAssigneeDispatcher([], () => Promise.resolve());

    await expect(
      dispatcher.dispatch(reviewAssignmentCommand("undeclared-rejection")),
    ).rejects.toThrow(
      `Handler "assign" threw undeclared rejection "${ReviewRejectedSchema.typeName}".`,
    );
  });

  it("rejects missing standalone methods and an empty runtime binding list", () => {
    expect(() => new StandaloneHandlerRuntime([])).toThrow(
      "Standalone handler runtime requires a SignalPublisher.",
    );
    expect(
      () =>
        new StandaloneHandlerRuntime([
          {
            group: {
              receiverKind: "standalone",
              receiverType: StateSubscriber,
              handlers: [
                {
                  kind: "event-subscription",
                  methodName: "missing",
                  input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
                  outcomes: { returned: [], thrown: [] },
                  parameterCount: 1,
                },
              ],
            },
            instance: new StateSubscriber(),
            publisher: {} as never,
          },
        ]),
    ).toThrow('Standalone receiver is missing method "missing".');
  });

  it("rejects incomplete Command and Event envelopes before handler invocation", async () => {
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: EmptyCommandReceiver,
      handlers: [
        {
          kind: "command-substitution",
          methodName: "substitute",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [AssignReviewTaskSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const eventGroup: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: IncompleteEventSubscriber,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "subscribe",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const runtime = new StandaloneHandlerRuntime([
      { group, instance: new EmptyCommandReceiver(), publisher: {} as never },
      { group: eventGroup, instance: new IncompleteEventSubscriber(), publisher: {} as never },
    ]);
    const command = runtime.commandDispatcher();
    const event = runtime.eventDispatcher();
    if (command === undefined || event === undefined) throw new Error("Expected both dispatchers.");

    await expect(
      command.dispatch(create(CommandSchema, { id: { uuid: "missing-command" } })),
    ).rejects.toThrow("Standalone command handler requires a message.");
    await expect(
      event.dispatch(create(EventSchema, { id: { value: "missing-event" } })),
    ).rejects.toThrow("Standalone event handler requires a message.");
    expect(runtime.stateDispatcher()).toBeUndefined();
  });

  it("rejects empty Command output from a standalone commander", async () => {
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: EmptyCommandReceiver,
      handlers: [
        {
          kind: "command-substitution",
          methodName: "substitute",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [AssignReviewTaskSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: new EmptyCommandReceiver(), publisher: {} as never },
    ]).commandDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Command dispatcher.");

    await expect(
      dispatcher.dispatch(
        create(CommandSchema, {
          id: { uuid: "empty-output" },
          message: AnyPacker.pack(AssignReviewTaskSchema, create(AssignReviewTaskSchema)),
        }),
      ),
    ).rejects.toThrow('Standalone command-substitution "substitute" must return a signal.');
  });

  it("creates isolated default contexts for two-parameter Command and Event handlers", async () => {
    const receiver = new ContextSubscriber();
    const commander = new ContextCommander();
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ContextSubscriber,
      handlers: [
        {
          kind: "event-subscription",
          methodName: "subscribe",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [], thrown: [] },
          parameterCount: 2,
        },
      ],
    };
    const commandGroup: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ContextCommander,
      handlers: [
        {
          kind: "command-substitution",
          methodName: "substitute",
          input: { schema: AssignReviewTaskSchema, origin: "domestic" },
          outcomes: { returned: [AssignReviewTaskSchema], thrown: [] },
          parameterCount: 2,
        },
      ],
    };
    const publisher = { publishCommand: () => Promise.resolve() } as never;
    const runtime = new StandaloneHandlerRuntime([
      { group, instance: receiver, publisher },
      { group: commandGroup, instance: commander, publisher },
    ]);
    const dispatcher = runtime.eventDispatcher();
    const commandDispatcher = runtime.commandDispatcher();
    if (dispatcher === undefined || commandDispatcher === undefined)
      throw new Error("Expected standalone dispatchers.");
    const event = create(EventSchema, {
      id: { value: "context" },
      message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
    });

    await dispatcher.dispatch(event);
    await commandDispatcher.dispatch(
      create(CommandSchema, {
        id: { uuid: "context-command" },
        message: AnyPacker.pack(AssignReviewTaskSchema, create(AssignReviewTaskSchema)),
      }),
    );

    expect(receiver.context).toMatchObject({
      $typeName: "spine.core.EventContext",
      external: false,
    });
    expect(commander.context).toMatchObject({ $typeName: "spine.core.CommandContext" });
    expect(event.context).toBeUndefined();

    const contextualEvent = create(EventSchema, {
      id: { value: "contextual-event" },
      context: { external: false },
      message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
    });
    const contextualCommand = create(CommandSchema, {
      id: { uuid: "contextual-command" },
      context: {},
      message: AnyPacker.pack(AssignReviewTaskSchema, create(AssignReviewTaskSchema)),
    });
    await dispatcher.dispatch(contextualEvent);
    await commandDispatcher.dispatch(contextualCommand);
    (receiver.context as { external?: boolean }).external = true;
    (commander.context as { actorContext?: object }).actorContext = {};
    expect(receiver.context).not.toBe(contextualEvent.context);
    expect(commander.context).not.toBe(contextualCommand.context);
    expect(contextualEvent.context?.external).toBe(false);
    expect(contextualCommand.context?.actorContext).toBeUndefined();
  });

  it("allows a reactor to return no Event", async () => {
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: EmptyReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: new EmptyReactor(), publisher: {} as never },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");

    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "empty-reactor" },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects every concrete subscriber result before it can be normalized away", async () => {
    for (const result of [null, [], [undefined]]) {
      const subscriber = new ResultSubscriber(result);
      const group: GeneratedStandaloneHandlerGroup = {
        receiverKind: "standalone",
        receiverType: ResultSubscriber,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "subscribe",
            input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      };
      const dispatcher = new StandaloneHandlerRuntime([
        { group, instance: subscriber, publisher: {} as never },
      ]).eventDispatcher();
      if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
      await expect(
        dispatcher.dispatch(
          create(EventSchema, {
            id: { value: "subscriber-result" },
            message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
          }),
        ),
      ).rejects.toThrow('Standalone subscriber "subscribe" must not return signals.');
    }
  });

  it("rejects a null reactor result instead of treating it as absent", async () => {
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: NullReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      { group, instance: new NullReactor(), publisher: {} as never },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");
    await expect(
      dispatcher.dispatch(
        create(EventSchema, {
          id: { value: "null-reactor" },
          message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
        }),
      ),
    ).rejects.toThrow(/undeclared signal/);
  });

  it("publishes an array of reactor Events with Event ancestry", async () => {
    const published: unknown[] = [];
    const group: GeneratedStandaloneHandlerGroup = {
      receiverKind: "standalone",
      receiverType: ProducingReactor,
      handlers: [
        {
          kind: "event-reaction",
          methodName: "react",
          input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
          outcomes: { returned: [ReviewTaskAssignedSchema], thrown: [] },
          parameterCount: 1,
        },
      ],
    };
    const dispatcher = new StandaloneHandlerRuntime([
      {
        group,
        instance: new ProducingReactor(),
        publisher: {
          publishEvent: (event: unknown) => {
            published.push(event);
            return Promise.resolve();
          },
        } as never,
      },
    ]).eventDispatcher();
    if (dispatcher === undefined) throw new Error("Expected Event dispatcher.");

    await dispatcher.dispatch(
      create(EventSchema, {
        id: { value: "source-event" },
        message: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
      }),
    );

    expect(published).toHaveLength(1);
  });
});

function rejectingAssigneeDispatcher(
  thrown: readonly GenMessage<Message>[],
  publishRejectionEvent: (event: Event) => Promise<void>,
) {
  const group: GeneratedStandaloneHandlerGroup = {
    receiverKind: "standalone",
    receiverType: RejectingAssignee,
    handlers: [
      {
        kind: "command-assignment",
        methodName: "assign",
        input: { schema: AssignReviewTaskSchema, origin: "domestic" },
        outcomes: { returned: [ReviewTaskAssignedSchema], thrown },
        parameterCount: 1,
      },
    ],
  };
  const dispatcher = new StandaloneHandlerRuntime([
    {
      group,
      instance: new RejectingAssignee(),
      publisher: { publishRejectionEvent } as never,
    },
  ]).commandDispatcher();
  if (dispatcher === undefined) throw new Error("Expected standalone Command dispatcher.");
  return dispatcher;
}

function reviewAssignmentCommand(uuid: string) {
  return create(CommandSchema, {
    id: { uuid },
    message: AnyPacker.pack(AssignReviewTaskSchema, create(AssignReviewTaskSchema)),
  });
}

function stateChanged(schema: GenMessage<Message>, state: Message) {
  return create(EventSchema, {
    id: { value: "state-change" },
    message: AnyPacker.pack(
      EntityLog.EntityStateChangedSchema,
      create(EntityLog.EntityStateChangedSchema, {
        entity: {
          id: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
          typeUrl: schema.typeName,
        },
        newState: AnyPacker.pack(schema, state as never),
        signalId: [
          {
            id: AnyPacker.pack(ReviewTaskAssignedSchema, create(ReviewTaskAssignedSchema)),
            typeUrl: ReviewTaskAssignedSchema.typeName,
          },
        ],
      }),
    ),
  });
}
