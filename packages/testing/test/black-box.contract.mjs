/* global AbortController, clearTimeout, setTimeout */

import { eq, event, state as observeState } from "@spine-event-engine/client-node";
import { Time } from "@spine-event-engine/core/time";
import { BoundedContext } from "@spine-event-engine/server";
import { create } from "@bufbuild/protobuf";
import { StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { TypeUrls, AnyPacker } from "@spine-event-engine/core";
import { TenantIdSchema, ZoneIdSchema } from "@spine-event-engine/proto";
import {
  QueryIdSchema,
  QuerySchema,
  TargetFiltersSchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import {
  Aggregate,
  EntityHandlers,
  HandlerRegistryIngestor,
  Projection,
  Repository,
} from "@spine-event-engine/server";
import { CreateProjectSchema } from "../test-fixtures/generated/project_commands_pb.ts";
import {
  ProjectCreatedSchema,
  ProjectObservedSchema,
} from "../test-fixtures/generated/project_events_pb.ts";
import {
  ProjectSchema,
  ProjectOverviewSchema,
} from "../test-fixtures/generated/project_states_pb.ts";

class ProjectAggregate extends Aggregate {
  registerProject(command) {
    this.update((draft) =>
      Object.assign(draft, create(ProjectSchema, { id: command.id, name: command.name })),
    );
    return create(ProjectCreatedSchema, {
      id: command.id,
      name: command.name,
      priority: 1,
    });
  }
}
class ProjectOverview extends Projection {
  projectCreated(event) {
    this.update((draft) =>
      Object.assign(draft, state(event.id, `${event.name} (projected)`, event.priority + 1)),
    );
  }
}

/**
 * Register the runner-neutral BlackBox contract with any `(name, body)` test API.
 */
export function registerBlackBoxContract(test, testing) {
  const { BlackBox, BlackBoxClosedError, BlackBoxTimeoutError } = testing;
  test("posts a command then eventually sends a query and decodes its projection", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const scope = blackBox.asGuest();
      const posted = await scope.post(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-1", name: "First" }),
      );
      if (posted.kind !== "ok") throw new Error("command was not accepted");
      if (blackBox.assertCommands().length !== 0)
        throw new Error("BlackBox captured its input command as produced output");
      const produced = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (events) => events.length === 1,
      );
      const event = produced[0];
      if (AnyPacker.tryUnpack(event?.message, ProjectCreatedSchema)?.name !== "First")
        throw new Error("BlackBox did not capture the committed produced event");
      event.context = undefined;
      if (blackBox.assertEvents()[0]?.context === undefined)
        throw new Error("BlackBox returned a mutable produced-event snapshot");
      const result = await blackBox.eventually(
        () => scope.send(query("project-1")),
        (candidate) => candidate.message.length === 1,
      );
      const first = AnyPacker.tryUnpack(result.message[0]?.state, ProjectOverviewSchema);
      if (first?.name !== "First (projected)") throw new Error("projection was not immutable");
    } finally {
      await blackBox.close();
    }
  });

  test("observes ProjectCreated and its projected state through one tracked handle", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const observed = [];
      const result = await blackBox
        .asGuest()
        .postAndSubscribe(
          CreateProjectSchema,
          create(CreateProjectSchema, { id: "shared-project", name: "One" }),
          [
            event(ProjectCreatedSchema).observe((project) => {
              observed.push(project.name);
            }),
            observeState(ProjectOverviewSchema)
              .byId("shared-project")
              .observe((project) => {
                observed.push(project.name);
              }),
          ],
        );
      if (result.kind !== "accepted") throw new Error("Expected CreateProject to be accepted");
      if ("updates" in result.subscription) throw new Error("Callback handle exposed a raw stream");
      await blackBox.eventually(
        () => observed,
        (rows) => rows.includes("One") && rows.includes("One (projected)"),
      );
      await result.subscription.cancel();
    } finally {
      await blackBox.close();
    }
  });

  test("uses the same callback handle for the first update notice and accepted result", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    const notice = Promise.withResolvers();
    try {
      const result = await blackBox.asGuest().postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "quiet-project", name: "One" }),
        [
          event(ProjectCreatedSchema)
            .where(eq(ProjectCreatedSchema.field.name, "Two"))
            .observe(() => {
              throw new Error("Unmatched ProjectCreated reached the callback.");
            }),
        ],
        { firstUpdateTimeoutMs: 1, onFirstUpdateTimeout: notice.resolve },
      );
      if (result.kind !== "accepted") throw new Error("Expected CreateProject to be accepted.");
      if ((await notice.promise) !== result.subscription)
        throw new Error("Expected the accepted handle.");
      await result.subscription.cancel();
    } finally {
      await blackBox.close();
    }
  });

  test("keeps a callback subscription active after its first update notice", async () => {
    const blackBox = await BlackBox.from(await projectEventContext());
    try {
      const scope = blackBox.asGuest();
      const notice = Promise.withResolvers();
      const observed = Promise.withResolvers();
      const handle = await scope.createSubscription(
        [event(ProjectObservedSchema).observe(observed.resolve)],
        { firstUpdateTimeoutMs: 1, onFirstUpdateTimeout: notice.resolve },
      );
      await handle.activate();
      if ((await notice.promise) !== handle) throw new Error("Expected the activated handle.");
      await scope.postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "late" }));
      if ((await observed.promise).id !== "late")
        throw new Error("Expected the late ProjectObserved.");
      await handle.cancel();
    } finally {
      await blackBox.close();
    }
  });

  test("delivers a Project to both matching views and a second Project to only one", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const scope = blackBox.asGuest();
      const detail = [];
      const list = [];
      const handle = await scope.createSubscription([
        observeState(ProjectOverviewSchema)
          .byId("first")
          .observe((view) => {
            detail.push(view.id);
          }),
        observeState(ProjectOverviewSchema)
          .where(eq(ProjectOverviewSchema.field.name, "Shared (projected)"))
          .observe((view) => {
            list.push(view.id);
          }),
      ]);
      await handle.activate();
      for (const id of ["first", "second"]) {
        await scope.post(CreateProjectSchema, create(CreateProjectSchema, { id, name: "Shared" }));
        await blackBox.eventually(
          () => list,
          (rows) => rows.includes(id),
        );
      }
      if (detail.join(",") !== "first" || list.join(",") !== "first,second") {
        throw new Error("The ID and name views received incorrect Project states.");
      }
      await handle.cancel();
    } finally {
      await blackBox.close();
    }
  });

  test("stamps a normal command's event and repository version with provider precision", async () => {
    const instant = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_789 });
    const previous = Time.setProvider({ currentTime: () => instant });
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const posted = await blackBox
        .asGuest()
        .post(
          CreateProjectSchema,
          create(CreateProjectSchema, { id: "precise-project", name: "Precise" }),
        );
      if (posted.kind !== "ok") throw new Error("command was not accepted");
      const events = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (value) => value.length === 1,
      );
      if (events[0]?.context?.timestamp?.nanos !== instant.nanos)
        throw new Error("event lost provider nanoseconds");
      const next = await blackBox
        .asGuest()
        .post(
          CreateProjectSchema,
          create(CreateProjectSchema, { id: "precise-project", name: "Updated" }),
        );
      if (next.kind !== "ok") throw new Error("second command was not accepted");
      const updated = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (value) => value.length === 2,
      );
      if (updated[1]?.context?.version?.timestamp?.nanos !== instant.nanos)
        throw new Error("repository version lost provider nanoseconds");
    } finally {
      await blackBox.close();
      Time.setProvider(previous);
    }
  });

  test("activates a raw projection topic and decodes its update with the schema", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const scope = blackBox.asGuest();
      const subscription = await scope.createSubscription(
        topic(ProjectOverviewSchema),
        entityOptions(),
      );
      const lifecycle = subscription.lifecycle[Symbol.asyncIterator]();
      await subscription.activate();
      const connecting = await lifecycle.next();
      const connected = await lifecycle.next();
      if (
        connecting.done ||
        connecting.value.state !== "connecting" ||
        connected.done ||
        connected.value.state !== "connected"
      ) {
        throw new Error("state subscription did not expose its lifecycle transitions");
      }
      const next = subscription.updates[Symbol.asyncIterator]().next();
      const posted = await scope.post(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-state", name: "State" }),
      );
      if (posted.kind !== "ok") throw new Error("command was not accepted");
      const update = await next;
      if (
        update.done ||
        update.value.kind !== "update" ||
        update.value.update.update.case !== "entityUpdates" ||
        AnyPacker.tryUnpack(
          update.value.update.update.value.update[0]?.kind.value,
          ProjectOverviewSchema,
        )?.name !== "State (projected)"
      ) {
        throw new Error("state subscription did not decode the projection update");
      }
      await subscription.cancel();
      const closed = await lifecycle.next();
      if (closed.done || closed.value.state !== "closed")
        throw new Error("canceled lifecycle stream did not emit its closed terminal notice");
      const done = await lifecycle.next();
      if (!done.done) throw new Error("canceled lifecycle stream did not finish iteration");
    } finally {
      await blackBox.close();
    }
  });

  test("releases explicitly canceled and returned raw subscriptions before BlackBox close", async () => {
    const blackBox = await BlackBox.from(await projectContext());
    try {
      const scope = blackBox.asGuest();
      const canceled = await scope.createSubscription(
        topic(ProjectOverviewSchema),
        entityOptions(),
      );
      await canceled.activate();
      const originalCancel = canceled.cancel.bind(canceled);
      let cancellations = 0;
      canceled.cancel = async () => {
        cancellations += 1;
        await originalCancel();
      };
      const canceledIterator = canceled.updates[Symbol.asyncIterator]();
      await canceled.cancel();
      const exhausted = await canceledIterator.next();
      if (!exhausted.done) throw new Error("canceled state stream did not finish iteration");
      if (cancellations !== 1)
        throw new Error("explicit cancellation was not observed exactly once");
      const returned = await scope.createSubscription(
        topic(ProjectOverviewSchema),
        entityOptions(),
      );
      await returned.activate();
      const returnedCancel = returned.cancel.bind(returned);
      let returnedCancellations = 0;
      returned.cancel = async () => {
        returnedCancellations += 1;
        await returnedCancel();
      };
      await returned.updates[Symbol.asyncIterator]().return();
      await blackBox.close();
      if (cancellations !== 1)
        throw new Error("BlackBox close canceled an explicitly canceled subscription again");
      if (returnedCancellations !== 1)
        throw new Error("BlackBox close canceled a returned subscription again");
    } finally {
      await blackBox.close();
    }
  });

  test("activates a raw event topic and decodes its update with the schema", async () => {
    const blackBox = await BlackBox.from(await projectEventContext());
    try {
      const scope = blackBox.asGuest();
      const events = await scope.createSubscription(topic(ProjectObservedSchema), {
        kind: "event",
      });
      await events.activate();
      const iterator = events.updates[Symbol.asyncIterator]();
      const pending = iterator.next();
      const update = await emitUntil(pending, () =>
        scope.postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "event-1" })),
      );
      if (
        update.done ||
        update.value.kind !== "update" ||
        update.value.update.update.case !== "eventUpdates" ||
        AnyPacker.tryUnpack(
          update.value.update.update.value.event[0]?.message,
          ProjectObservedSchema,
        )?.id !== "event-1" ||
        update.value.update.update.value.event[0]?.context === undefined
      ) {
        throw new Error("event subscription did not decode an immutable event context");
      }
      const originalCancel = events.cancel.bind(events);
      let cancellations = 0;
      events.cancel = async () => {
        cancellations += 1;
        await originalCancel();
      };
      await assertRejects(iterator.throw(new Error("stop events")), /stop events/);
      await blackBox.close();
      if (cancellations !== 1) throw new Error("thrown event stream was canceled more than once");
    } finally {
      await blackBox.close();
    }
  });

  test("returns refused Command admission without a tracked observation stream", async () => {
    const blackBox = await BlackBox.from(await projectEventContext());
    try {
      const scope = blackBox.asGuest();
      const result = await scope.postAndSubscribe(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "unhandled-project", name: "Unhandled" }),
        { events: [ProjectObservedSchema] },
      );
      if (result.kind !== "refused" || result.acknowledgement.kind !== "error")
        throw new Error("unhandled valid Command did not return refused admission");
      if ("subscription" in result)
        throw new Error("refused Command exposed an observation stream");
      await scope.postEvent(
        ProjectObservedSchema,
        create(ProjectObservedSchema, { id: "still-open" }),
      );
    } finally {
      await blackBox.close();
    }
  });

  test("returns the tracked accepted stream after its late-update callback cancels", async () => {
    const dispatchEntered = Promise.withResolvers();
    const releaseDispatch = Promise.withResolvers();
    const context = await BoundedContext.singleTenant("DeferredProjectAdmission")
      .addCommandDispatcher({
        messageSchemas: () => [CreateProjectSchema],
        dispatch: async () => {
          dispatchEntered.resolve();
          await releaseDispatch.promise;
        },
      })
      .addEventDispatcher({
        messageSchemas: () => [ProjectObservedSchema],
        dispatch: () => Promise.resolve(),
      });
    const blackBox = await BlackBox.from(context);
    try {
      const canceled = Promise.withResolvers();
      let callbackCancellations = 0;
      const posting = blackBox
        .asGuest()
        .postAndSubscribe(
          CreateProjectSchema,
          create(CreateProjectSchema, { id: "accepted-without-observed-event", name: "Accepted" }),
          {
            events: [ProjectObservedSchema],
            firstUpdateTimeoutMs: 10,
            onFirstUpdateTimeout: async (subscription) => {
              callbackCancellations += 1;
              await subscription.cancel();
              canceled.resolve(subscription);
            },
          },
        );
      let postSettled = false;
      void posting.then(
        () => {
          postSettled = true;
        },
        () => {
          postSettled = true;
        },
      );
      await dispatchEntered.promise;
      const deadline = setTimeout(
        () => canceled.reject(new Error("accepted stream did not report its first-update delay")),
        1_000,
      );
      let notified;
      try {
        notified = await canceled.promise;
      } finally {
        clearTimeout(deadline);
      }
      if (postSettled) throw new Error("Post settled before the first-update callback canceled");
      releaseDispatch.resolve();
      const result = await posting;
      if (result.kind !== "accepted") throw new Error("valid Project Command was not accepted");
      if (notified !== result.subscription)
        throw new Error("accepted result and timeout callback returned different handles");
      const cancel = result.subscription.cancel.bind(result.subscription);
      let closeCancellations = 0;
      result.subscription.cancel = async () => {
        closeCancellations += 1;
        await cancel();
      };
      await blackBox.close();
      if (callbackCancellations !== 1 || closeCancellations !== 0)
        throw new Error("BlackBox repeated an accepted stream's callback cancellation");
    } finally {
      releaseDispatch.resolve();
      await blackBox.close();
    }
  });

  for (const outcome of ["refused", "aborted"])
    test(`releases a timeout-notified stream once when gated Command admission is ${outcome}`, async () => {
      const dispatchEntered = Promise.withResolvers();
      const releaseDispatch = Promise.withResolvers();
      const context = await BoundedContext.singleTenant(`DeferredProject-${outcome}`)
        .addCommandDispatcher({
          messageSchemas: () => [CreateProjectSchema],
          dispatch: async () => {
            dispatchEntered.resolve();
            await releaseDispatch.promise;
          },
        })
        .addEventDispatcher({
          messageSchemas: () => [ProjectObservedSchema],
          dispatch: () => Promise.resolve(),
        });
      const blackBox = await BlackBox.from(context);
      try {
        const abort = new AbortController();
        const notified = Promise.withResolvers();
        let cancellations = 0;
        const posting = blackBox
          .asGuest()
          .postAndSubscribe(
            CreateProjectSchema,
            create(CreateProjectSchema, { id: `project-${outcome}`, name: "Valid" }),
            {
              events: [ProjectObservedSchema],
              firstUpdateTimeoutMs: 10,
              abortOn: abort.signal,
              onFirstUpdateTimeout: (subscription) => {
                const cancel = subscription.cancel.bind(subscription);
                subscription.cancel = async () => {
                  cancellations += 1;
                  await cancel();
                };
                notified.resolve(subscription);
              },
            },
          );
        let postSettled = false;
        void posting.then(
          () => {
            postSettled = true;
          },
          () => {
            postSettled = true;
          },
        );
        await dispatchEntered.promise;
        const deadline = setTimeout(
          () => notified.reject(new Error("gated stream did not report its first-update delay")),
          1_000,
        );
        try {
          await notified.promise;
        } finally {
          clearTimeout(deadline);
        }
        if (postSettled) throw new Error("Command Post settled before timeout notification");
        if (outcome === "refused") {
          releaseDispatch.reject(new Error("private dispatcher refusal"));
          const result = await posting;
          if (result.kind !== "refused" || result.acknowledgement.kind !== "error")
            throw new Error("dispatcher refusal lost the Command error acknowledgement");
          if (
            result.acknowledgement.error.type !== "COMMAND_POST_ERROR" ||
            result.acknowledgement.error.message !== "Command post failed."
          ) {
            throw new Error("dispatcher refusal did not retain its sanitized public error");
          }
          if ("subscription" in result) throw new Error("refusal returned a canceled stream");
        } else {
          const reason = new Error("caller stopped Command posting");
          abort.abort(reason);
          releaseDispatch.resolve();
          try {
            await posting;
            throw new Error("caller abort did not reject Command posting");
          } catch (error) {
            if (
              error.name !== "ConnectError" ||
              error.message !== "[canceled] caller stopped Command posting" ||
              error.cause !== reason
            ) {
              throw error;
            }
          }
        }
        if (cancellations !== 1) throw new Error("gated stream was not canceled once");
        await blackBox.close();
        if (cancellations !== 1) throw new Error("BlackBox repeated gated stream cleanup");
      } finally {
        releaseDispatch.resolve();
        await blackBox.close();
      }
    });

  test("keeps a schema-list Event group active across types and cancels it on BlackBox close", async () => {
    const blackBox = await BlackBox.from(await projectEventContext());
    try {
      const scope = blackBox.asGuest();
      const firstDelay = Promise.withResolvers();
      let notices = 0;
      const group = await scope.createSubscription([ProjectObservedSchema, ProjectCreatedSchema], {
        kind: "event",
        firstUpdateTimeoutMs: 10,
        onFirstUpdateTimeout: (subscription) => {
          notices += 1;
          firstDelay.resolve(subscription);
        },
      });
      await group.activate();
      const deadline = setTimeout(
        () => firstDelay.reject(new Error("group did not report its first-update delay")),
        1_000,
      );
      try {
        if ((await firstDelay.promise) !== group)
          throw new Error("first-update delay did not notify the public group");
      } finally {
        clearTimeout(deadline);
      }
      const iterator = group.updates[Symbol.asyncIterator]();
      const firstPending = iterator.next();
      await scope.postEvent(
        ProjectObservedSchema,
        create(ProjectObservedSchema, { id: "observed" }),
      );
      const first = await firstPending;
      if (
        first.done ||
        first.value.kind !== "update" ||
        first.value.update.update.case !== "eventUpdates" ||
        AnyPacker.tryUnpack(
          first.value.update.update.value.event[0]?.message,
          ProjectObservedSchema,
        )?.id !== "observed"
      ) {
        throw new Error("schema-list group missed its first Event type");
      }
      const secondPending = iterator.next();
      await scope.postEvent(
        ProjectCreatedSchema,
        create(ProjectCreatedSchema, { id: "created", name: "Second", priority: 1 }),
      );
      const second = await secondPending;
      if (
        second.done ||
        second.value.kind !== "update" ||
        second.value.update.update.case !== "eventUpdates" ||
        AnyPacker.tryUnpack(
          second.value.update.update.value.event[0]?.message,
          ProjectCreatedSchema,
        )?.id !== "created"
      ) {
        throw new Error("schema-list group did not continue for its second Event type");
      }
      if (notices !== 1) throw new Error("late Event deliveries repeated the first-update notice");
      const cancel = group.cancel.bind(group);
      let cancellations = 0;
      group.cancel = async () => {
        cancellations += 1;
        await cancel();
      };
      await blackBox.close();
      if (cancellations !== 1) throw new Error("BlackBox did not cancel the active Event group");
      if (!(await iterator.next()).done) throw new Error("closed Event group did not end updates");
    } finally {
      await blackBox.close();
    }
  });

  test("cancels a late Event group through the timeout callback without repeat cleanup", async () => {
    const blackBox = await BlackBox.from(await projectEventContext());
    try {
      const canceled = Promise.withResolvers();
      const group = await blackBox.asGuest().createSubscription([ProjectObservedSchema], {
        kind: "event",
        firstUpdateTimeoutMs: 10,
        onFirstUpdateTimeout: async (subscription) => {
          await subscription.cancel();
          canceled.resolve(subscription);
        },
      });
      const cancel = group.cancel.bind(group);
      let cancellations = 0;
      group.cancel = async () => {
        cancellations += 1;
        await cancel();
      };
      await group.activate();
      const deadline = setTimeout(
        () => canceled.reject(new Error("timeout callback did not cancel the Event group")),
        1_000,
      );
      try {
        if ((await canceled.promise) !== group)
          throw new Error("timeout callback canceled a different subscription handle");
      } finally {
        clearTimeout(deadline);
      }
      await blackBox.close();
      if (cancellations !== 1) throw new Error("BlackBox repeated callback cancellation");
    } finally {
      await blackBox.close();
    }
  });

  test("imports a multitenant direct event with the selected actor tenant and zone", async () => {
    const contexts = [];
    const tenant = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    const zone = create(ZoneIdSchema, { value: "Europe/Lisbon" });
    const blackBox = await BlackBox.from(await capturingContext("Imported", contexts, true), {
      tenant,
      zoneId: zone,
    });
    tenant.kind = { case: "value", value: "mutated" };
    zone.value = "mutated";
    try {
      await blackBox
        .onBehalfOf("alice")
        .postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "imported" }));
      const context = await blackBox.eventually(
        () => contexts[0],
        (value) => value !== undefined,
      );
      const imported = context.origin.value;
      if (
        context.origin.case !== "importContext" ||
        imported.actor?.value !== "alice" ||
        imported.tenantId?.kind.value !== "tenant-a" ||
        imported.zoneId?.value !== "Europe/Lisbon" ||
        imported.timestamp?.seconds === 0n
      ) {
        throw new Error("import context did not retain the selected actor tenant and zone");
      }
    } finally {
      await blackBox.close();
    }
  });

  test("preserves the external Event context and excludes the input from captured output", async () => {
    const contexts = [];
    const blackBox = await BlackBox.from(await externalCapturingContext("External", contexts), {
      tenant: "tenant-a",
      zoneId: "Europe/Lisbon",
    });
    try {
      await blackBox
        .onBehalfOf("external-system")
        .postExternalEvent(
          ProjectObservedSchema,
          create(ProjectObservedSchema, { id: "external" }),
        );
      const context = await blackBox.eventually(
        () => contexts[0],
        (value) => value !== undefined,
      );
      if (
        context.external !== true ||
        context.origin.value.actor?.value !== "external-system" ||
        context.origin.value.tenantId?.kind.value !== "tenant-a" ||
        context.origin.value.zoneId?.value !== "Europe/Lisbon" ||
        blackBox.assertEvents().length !== 0
      ) {
        throw new Error("external event did not retain external intake semantics");
      }
    } finally {
      await blackBox.close();
    }
  });

  test("keeps concurrent guest and actor direct-event contexts isolated with one fixed tenant and zone", async () => {
    const contexts = [];
    const blackBox = await BlackBox.from(await capturingContext("Concurrent", contexts, true), {
      tenant: "tenant-a",
      zoneId: "Europe/Lisbon",
    });
    try {
      await Promise.all([
        blackBox
          .asGuest()
          .postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "guest" })),
        blackBox
          .onBehalfOf("bob")
          .postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "actor" })),
      ]);
      const captured = await blackBox.eventually(
        () => contexts,
        (value) => value.length === 2,
      );
      const actors = captured.map((context) => context.origin.value.actor?.value).sort();
      if (
        actors.join(",") !== "bob,guest" ||
        captured.some(
          (context) =>
            context.origin.value.tenantId?.kind.value !== "tenant-a" ||
            context.origin.value.zoneId?.value !== "Europe/Lisbon",
        )
      ) {
        throw new Error("concurrent actor scopes leaked their fixed tenant or zone");
      }
    } finally {
      await blackBox.close();
    }
  });

  test("cancels an active eventual wait with the stable close error", async () => {
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("WaitClose"));
    let reads = 0;
    const waiting = blackBox.eventually(
      () => {
        reads += 1;
        return false;
      },
      (value) => value,
      { timeoutMs: 1_000, intervalMs: 100 },
    );
    const rejected = assertFailure(() => waiting, BlackBoxClosedError);
    await Promise.resolve();
    await blackBox.close();
    await rejected;
    const afterClose = reads;
    await Promise.resolve();
    if (reads !== afterClose) throw new Error("eventual read ran after close");
  });

  test("lets close win over an eventual read that resolves after close starts", async () => {
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("ReadClose"));
    let resolveRead;
    const reading = blackBox.eventually(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
      () => true,
    );
    await Promise.resolve();
    const closing = blackBox.close();
    resolveRead("resolved after close");
    await assertRejects(reading, BlackBoxClosedError);
    await closing;
  });

  test("rejects every captured scope operation after close before work begins", async () => {
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("ScopeClose"));
    const scope = blackBox.asGuest();
    await blackBox.close();
    await assertFailure(
      () => scope.post(CreateProjectSchema, create(CreateProjectSchema)),
      BlackBoxClosedError,
    );
    await assertFailure(() => scope.send(query("missing")), BlackBoxClosedError);
    await assertFailure(
      () => scope.createSubscription(topic(ProjectOverviewSchema), entityOptions()),
      BlackBoxClosedError,
    );
    await assertFailure(
      () => scope.postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "closed" })),
      BlackBoxClosedError,
    );
    await assertFailure(
      () =>
        scope.postExternalEvent(
          ProjectObservedSchema,
          create(ProjectObservedSchema, { id: "closed" }),
        ),
      BlackBoxClosedError,
    );
  });

  test("owns one ephemeral public client/server session and closes idempotently", async () => {
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("Testing"));
    if (blackBox.asGuest() === undefined) throw new Error("guest scope was not created");
    await Promise.all([blackBox.close(), blackBox.close()]);
    assertThrows(() => blackBox.asGuest(), "BlackBox is closed.");
  });

  test("rejects eventual waits with the stable timeout error", async () => {
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("Timeout"));
    try {
      await assertRejects(
        blackBox.eventually(
          () => 1,
          () => false,
          { timeoutMs: 1, intervalMs: 1 },
        ),
        BlackBoxTimeoutError,
      );
    } finally {
      await blackBox.close();
    }
  });

  test("times out eventual waits while occurrence time is fixed", async () => {
    const previous = Time.setProvider({ currentTime: () => create(TimestampSchema) });
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("FrozenClock"));
    try {
      await assertRejects(
        Promise.race([
          blackBox.eventually(
            () => 1,
            () => false,
            { timeoutMs: 5, intervalMs: 1 },
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("wall-clock wait stalled")), 100),
          ),
        ]),
        BlackBoxTimeoutError,
      );
    } finally {
      await blackBox.close();
      Time.setProvider(previous);
    }
  });

  test("requires positive integer eventual timing values", async () => {
    const invalid = [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const value of invalid) {
      await assertRejects(
        BlackBox.from(BoundedContext.singleTenant(`Invalid-${String(value)}`), {
          timeoutMs: value,
        }),
        /timeoutMs must be a positive integer/,
      );
      await assertRejects(
        BlackBox.from(BoundedContext.singleTenant(`Interval-${String(value)}`), {
          intervalMs: value,
        }),
        /intervalMs must be a positive integer/,
      );
    }
    const blackBox = await BlackBox.from(BoundedContext.singleTenant("ValidTiming"));
    try {
      await assertRejects(
        blackBox.eventually(
          () => false,
          (value) => value,
          { timeoutMs: 0.5 },
        ),
        /timeoutMs must be a positive integer/,
      );
      await assertRejects(
        blackBox.eventually(
          () => false,
          (value) => value,
          { intervalMs: 0.5 },
        ),
        /intervalMs must be a positive integer/,
      );
    } finally {
      await blackBox.close();
    }
  });

  test("validates tenant mode before opening a listener", async () => {
    await assertRejects(
      BlackBox.from(BoundedContext.singleTenant("Single"), { tenant: "tenant" }),
      /single-tenant context rejects a tenant/,
    );
    await assertRejects(
      BlackBox.from(BoundedContext.multiTenant("Multi")),
      /multitenant context requires a tenant/,
    );
    await assertRejects(
      BlackBox.from(BoundedContext.multiTenant("EmptyStringTenant"), { tenant: "" }),
      /tenant must not be empty/,
    );
    await assertRejects(
      BlackBox.from(BoundedContext.multiTenant("EmptyMessageTenant"), {
        tenant: create(TenantIdSchema),
      }),
      /tenant must not be empty/,
    );
    await assertRejects(
      BlackBox.from(BoundedContext.singleTenant("EmptyStringZone"), { zoneId: "" }),
      /zoneId must not be empty/,
    );
    await assertRejects(
      BlackBox.from(BoundedContext.singleTenant("EmptyMessageZone"), {
        zoneId: create(ZoneIdSchema),
      }),
      /zoneId must not be empty/,
    );
  });

  test("snapshots mutable options before a deferred context build", async () => {
    const contexts = [];
    const builder = capturingContext("Deferred", contexts, true);
    const tenant = create(TenantIdSchema, { kind: { case: "value", value: "before" } });
    const zone = create(ZoneIdSchema, { value: "Europe/Lisbon" });
    const options = { tenant, zoneId: zone, timeoutMs: 25, intervalMs: 1 };
    const opening = BlackBox.from(builder, options);
    tenant.kind = { case: "value", value: "after" };
    zone.value = "after";
    options.timeoutMs = 0;
    options.intervalMs = 0;
    const blackBox = await opening;
    try {
      await blackBox
        .asGuest()
        .postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "deferred" }));
      const context = await blackBox.eventually(
        () => contexts[0],
        (value) => value !== undefined,
      );
      if (
        context.origin.value.tenantId?.kind.value !== "before" ||
        context.origin.value.zoneId?.value !== "Europe/Lisbon"
      ) {
        throw new Error("deferred build observed mutable options");
      }
    } finally {
      await blackBox.close();
    }
  });

  test("resolves one default zone for the BlackBox client and direct-event context", async () => {
    let resolutions = 0;
    const original = Intl.DateTimeFormat;
    Object.defineProperty(Intl, "DateTimeFormat", {
      configurable: true,
      value: () => ({
        resolvedOptions: () => ({
          timeZone: resolutions++ === 0 ? "Europe/Lisbon" : "America/New_York",
        }),
      }),
    });
    const contexts = [];
    try {
      const blackBox = await BlackBox.from(await capturingContext("DefaultZone", contexts, false));
      try {
        await blackBox
          .asGuest()
          .postEvent(ProjectObservedSchema, create(ProjectObservedSchema, { id: "zone" }));
        const context = await blackBox.eventually(
          () => contexts[0],
          (value) => value !== undefined,
        );
        if (context.origin.value.zoneId?.value !== "Europe/Lisbon")
          throw new Error("direct event did not retain the first default zone");
        if (resolutions !== 1) throw new Error("BlackBox and its client resolved different zones");
      } finally {
        await blackBox.close();
      }
    } finally {
      Object.defineProperty(Intl, "DateTimeFormat", { configurable: true, value: original });
    }
  });
}

function projectContext() {
  return BoundedContext.singleTenant("Projects")
    .add(
      new Repository({
        entityType: ProjectAggregate,
        schema: ProjectSchema,
        handlers: projectAggregateHandlers(),
      }),
    )
    .add(
      new Repository({
        entityType: ProjectOverview,
        schema: ProjectOverviewSchema,
        handlers: EntityHandlers.define(ProjectOverview, ProjectOverviewSchema, (builder) => [
          builder.subscribe(ProjectCreatedSchema, "projectCreated"),
        ]),
      }),
    );
}

/**
 * Materializes the declared Command result while retaining a separate Event application.
 *
 * @returns Handler metadata for the Project Aggregate assignment.
 */
function projectAggregateHandlers() {
  return new HandlerRegistryIngestor().ingest({
    receivers: [
      {
        receiverKind: "entity",
        receiverType: ProjectAggregate,
        stateSchema: ProjectSchema,
        handlers: [
          {
            kind: "command-assignment",
            methodName: "registerProject",
            input: { schema: CreateProjectSchema, origin: "domestic" },
            outcomes: { returned: [ProjectCreatedSchema], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ],
  })[0];
}

function projectEventContext() {
  return BoundedContext.singleTenant("Events").addEventDispatcher({
    messageSchemas: () => [ProjectObservedSchema, ProjectCreatedSchema],
    dispatch: () => Promise.resolve(),
  });
}
function capturingContext(name, contexts, multitenant) {
  const builder = multitenant
    ? BoundedContext.multiTenant(name)
    : BoundedContext.singleTenant(name);
  return builder.addEventDispatcher({
    messageSchemas: () => [ProjectObservedSchema],
    dispatch: (event) => {
      contexts.push(event.context);
      return Promise.resolve();
    },
  });
}
function externalCapturingContext(name, contexts) {
  return BoundedContext.multiTenant(name).addEventDispatcher({
    messageSchemas: () => [ProjectObservedSchema],
    externalEventSchemas: () => [ProjectObservedSchema],
    dispatch: (event) => {
      contexts.push(event.context);
      return Promise.resolve();
    },
  });
}
function query(id) {
  return create(QuerySchema, {
    id: create(QueryIdSchema, { value: `q-${id}` }),
    target: create(TargetSchema, {
      type: TypeUrls.derive(ProjectOverviewSchema),
      criterion:
        id === undefined
          ? { case: "includeAll", value: true }
          : {
              case: "filters",
              value: create(TargetFiltersSchema, {
                idFilter: {
                  id: [AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: id }))],
                },
              }),
            },
    }),
  });
}
function entityOptions() {
  return { kind: "entity", queryOnReconnect: () => query() };
}
function topic(schema) {
  return create(TopicSchema, {
    id: create(TopicIdSchema, { value: `topic-${schema.typeName}` }),
    target: [
      create(TargetSchema, {
        type: TypeUrls.derive(schema),
        criterion: { case: "includeAll", value: true },
      }),
    ],
  });
}
function state(id, name, priority = 1) {
  return create(ProjectOverviewSchema, { id, name, priority });
}
async function emitUntil(pending, emit) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    await emit();
    const attempted = await Promise.race([
      pending.then((value) => ({ value })),
      new Promise((resolve) => setTimeout(resolve, 5)),
    ]);
    if (attempted !== undefined) return attempted.value;
  }
  throw new Error("Timed out waiting for event subscription update.");
}

function assertThrows(operation, message) {
  try {
    operation();
  } catch (error) {
    if (error instanceof Error && error.message === message) return;
    throw error;
  }
  throw new Error(`Expected throw: ${message}`);
}
async function assertRejects(promise, expected) {
  try {
    await promise;
  } catch (error) {
    if (typeof expected === "function" ? error instanceof expected : expected.test(String(error)))
      return;
    throw error;
  }
  throw new Error("Expected rejection.");
}
async function assertFailure(operation, expected) {
  try {
    await operation();
  } catch (error) {
    if (typeof expected === "function" ? error instanceof expected : expected.test(String(error)))
      return;
    throw error;
  }
  throw new Error("Expected failure.");
}
