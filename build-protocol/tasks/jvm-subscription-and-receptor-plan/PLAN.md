# Integrating the three Spine JVM changes into Spine TS

## 1. Give one Topic an ordered list of targets · PR 1740

### 1.1 What a caller needs

In the To-Do example, creating a task with an assignee produces two facts. `TaskCreated` says the task exists. `TaskAssigned` says who will handle it. A screen can also watch `TaskList`, the Projection that shows tasks together. These are three different messages. The screen should be able to start listening once and stop listening once. Its subscription request is called a **Topic**. Each **target** selects one message type and the conditions it must satisfy. [To-Do example](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/todo/USER_GUIDE.md)

### 1.2 Before and after on the wire

TS currently encodes one target. The variable names below stand for generated `Target` messages. The first selects assignment Events, the second selects list L by its `TaskListId`, and the third selects lists with one open task.

```ts
// Current TS. A Topic carries one selection.
const before = create(TopicSchema, { id, context, target: assignments });

// Proposed TS after refreshing the generated Protobuf contract.
const after = create(TopicSchema, {
  id,
  context,
  target: [assignments, listL, listsWithOneOpenTask],
});
```

The positions start at zero. If list L has one open task, its new state matches positions 1 and 2. One change produces two updates. When its open count goes from one to two, position 1 still receives L. Position 2 receives L's ID with `noLongerMatching`, so the screen can remove L from that list alone. An archive should likewise remove the Entity from each selection it leaves. The stream gives no ordering guarantee between targets. [JVM protocol and examples](https://github.com/SpineEventEngine/core-jvm/blob/0cc6d12830c3108f8b8acbc6b0978b2ec4e790bb/docs/migration/multiple-targets-per-topic.md)

### 1.3 What to implement and prove

Import the upstream subscription definitions from the pinned JVM revision. Update the copied-source checksums, descriptor baseline, generated TS and wire fixtures together. The field stays named `target`, at tag 2, and becomes repeated. `SubscriptionUpdate.target_index` takes tag 3 and appears as `targetIndex` in TS. Zero is the Protobuf default and is a valid first position. The upstream Topic field mask is deprecated and ignored. Existing read authorization must still apply to delivered content. Queries keep their single target. [JVM schema](https://github.com/SpineEventEngine/core-jvm/blob/6d349cb867865e2a84ecae82412402da8c26ded0/client/src/main/proto/spine/client/subscription.proto) · [TS source manifest](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/proto/proto/spine-sources.json)

Test old single-target binary bytes against the new reader and round-trip repeated same-type targets through both runtimes. Update all servers and gateways that decode Topics before sending multi-target requests. An old binary reader can merge the repeated embedded messages into a single target. ProtoJSON changes from an object to an array even for one target. Include this order in the deployment instructions.

### 1.4 Keep the error that lets a disconnected TS client recover

The pinned JVM file also omits two enums still used in TS. Today an activation can fail with a structured error of type `spine.client.SubscriptionValidationError`, code `UNKNOWN_SUBSCRIPTION = 3`. The TS client recognizes that precise reason and can register again. A plain `NotFound` has different meaning.

Take the upstream subscription file byte-for-byte. Retain the current `TopicValidationError` and `SubscriptionValidationError` definitions in a separate TS-maintained Proto source in the same package, with the same names and all numeric values. Export the generated definitions through the public client barrel. Preserve the published generated-module entry point for these exports through package export mapping if required, and compile a consumer of both import forms. This preserves an active TS RPC contract while allowing the copied JVM source to stay frozen. Verify the missing-ID recovery with a real server response and prove an unrelated `NotFound` stays terminal. [TS server error](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/services/read-request-status.ts) · [TS client classifier](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/client-web/src/client/client.ts#L1922)

## 2. Make one server subscription work across Bounded Contexts · PR 1740

### 2.1 What happens at registration

A Bounded Context is the part of an application responsible for a particular domain model. In Message Board, a posting component can emit a `MessagePosted` Event and a view component can maintain an announcement Projection. Today TS chooses one route for the Topic, stores its definition in that Bounded Context’s registry, and attaches one kind of observer. A second target cannot be represented. The service also keeps only the first registered Event route for a type. [TS service](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/services/spine-services.ts)

Build a map from each serving Bounded Context to its original target positions. For example, the posting Bounded Context can serve index 0 and the view Bounded Context index 1. Validate the complete request before writing. Refuse an empty Topic, an internal or unknown type, an unserved Entity, a denied target, or a tenant that cannot use every participant. JVM has a specific fallback for a _recognized, subscribable Event_ with no serving Bounded Context. It tries that target in each application Bounded Context. TS must identify the Event from schema metadata and check exposure and admission there. An arbitrary type URL must never enter that path. [JVM routing implementation](https://github.com/SpineEventEngine/core-jvm/blob/6d349cb867865e2a84ecae82412402da8c26ded0/server/src/main/java/io/spine/server/SubscriptionService.java)

For a known Event type, preserve TS's first serving route and the JVM's single-route semantics. If A is selected for `MessagePosted`, B also posts it, and C only imports it, only A holds that client target. The browser sees A’s local post. B's local post and C's imported copy do not arrive on it. Test that exact three-Bounded-Context case. The broader server-receptor rule in #1754 does not expand what this client selected.

### 2.2 What a single ID means

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Subscription service
    participant P as Posting registry
    participant V as View registry
    C->>S: Subscribe to Event and state
    S->>P: Register ID S for index 0
    S->>V: Register ID S for index 1
    S-->>C: Return S
    C->>S: Activate S
    S->>P: Attach Event observer
    S->>V: Attach state observer
    S-->>C: Ready
    P-->>S: Event at index 0
    S-->>C: Event at index 0
    V-->>S: State at index 1
    S-->>C: State at index 1
    C->>S: Cancel S
    S->>P: Release S
    S->>V: Release S
```

Two registry entries can represent one subscription. They share the ID, original Topic and verified reader. Keep each participant’s index subset with its existing durable entry if the deployed Bounded Context cannot reconstruct it unambiguously. The browser opens one response. Internally, carry the producing Bounded Context with each update so that its read filters run before the server-wide filters.

If the second registration fails, remove the first. If a required participant has lost its entry, refuse activation. If attaching one observer fails partway, release the others and cancel the participating registrations. On cancellation, attempt every holder even if one fails. Preserve TS cleanup on disconnect, pending expiry, and reader-bound activation. Verify these paths with the real registry provider, including activation through a different process. [TS registry](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/stand/subscription-registry.ts) · [JVM lifecycle](https://github.com/SpineEventEngine/core-jvm/pull/1740)

### 2.3 An allowed first target cannot authorize a second

Fieldnotes permits a signed-in reader to subscribe to a particular author-filtered `PlaceView` selection. Suppose a request combines a permitted outcome Event with a view selection for somebody else. Current TS subscription policy receives a singular `request.target`. The proposed policy gets all targets and applies the existing rule to each. This sketch uses `canReadTarget` for the application’s existing decision logic.

```ts
// Proposed decision for Subscribe. Empty Topics fail request validation.
for (const target of request.targets) {
  if (!(await canReadTarget(principal, target))) return false;
}
return true;
```

The expected outcome is one refusal and zero retained registrations. Carry the canonical Topic and reader binding through browser gateway, native service, managed child delivery, activation and cancellation. Verify this exact mixed request and verify a permitted request on both transports. [Fieldnotes policy](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/fieldnotes/server/src/fieldnotes-access.ts) · [TS request decoding](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/auth/src/request/index.ts)

## 3. Let a TS client watch Events and Entity states together · PR 1741

### 3.1 Before and after for a live To-Do screen

The TS client already accepts an array of Event schemas. Internally it creates a Topic and an activation stream for each distinct schema. A state subscription is a separate call with a query the client can run after reconnecting. JVM added a builder that appends Event and state targets in call order. For TS, extend the existing `createSubscription` operation. Browser and Node callers already share its implementation. [TS client](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/client-web/src/client/client.ts) · [JVM client](https://github.com/SpineEventEngine/core-jvm/pull/1741)

```ts
// Existing generated API. The two build calls produce the query wrapper, then its wire message.
const listId = create(TaskListIdSchema, { value: "L" });
const listQuery = TaskListQuery.create().byId(listId).build().build();
const listTarget = listQuery.target;
if (!listTarget) throw new Error("Expected a TaskList target.");

// Today. taskListTopic is a Topic containing listTarget.
const events = await request.createSubscription([TaskAssignedSchema], { kind: "event" });
const lists = await request.createSubscription(taskListTopic, {
  kind: "entity",
  authoritativeQuery: () => listQuery,
});
await Promise.all([events.activate(), lists.activate()]);

// Proposed callback form. The screen supplies the display and removal functions.
const live = await request.createSubscription([
  { kind: "event", schema: TaskAssignedSchema, observe: [showAssignment] },
  {
    kind: "entity",
    schema: TaskListSchema,
    target: listTarget,
    authoritativeQuery: () => listQuery,
    observe: [showList],
    whenNoLongerMatching: [(id: TaskListId) => hideList(id)],
    onResynchronization: replaceListSelection,
  },
]);
await live.activate();
// When the screen closes:
await live.cancel();
```

This syntax is a design proposal. The explicit target provides the selection at setup. The factory runs only if recovery needs a fresh query.

### 3.2 How to deliver the right update

Route data by the supplied index, validate its range and its Event/state kind, then decode with that target's schema. Multiple handlers attached to one target should each receive the match. Two explicitly requested targets of the same type keep their different filters and handlers. A response-only readiness acknowledgement has no business payload to route.

For example, an assignment Event can be filtered by the assignee in its message, while a state target can select a list by its Entity ID. JVM exposes field and composite filters and ID selectors on its target builders. TS currently accepts only whole immediate Command-origin equality inside Event field filters and rejects Event ID filters. Implement and test the corresponding typed Event payload/context filters and ID selections before exposing them. Keep state ID and field selection schema-aware. An Event ID selector compares the envelope’s EventId. A task ID inside the Event payload is a different field. [TS Event filter](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/stand/event-origin-filter.ts) · [JVM Event target](https://github.com/SpineEventEngine/core-jvm/blob/0cc6d12830c3108f8b8acbc6b0978b2ec4e790bb/client/src/main/kotlin/io/spine/client/EventTarget.kt)

Use the indexed router for simple and mixed subscriptions. Use one reader per subscription. In the existing iterator form the caller reads `updates`. In the proposed callback overload, every target declares a consumer and the adapter reads that same bounded stream on activation. Its handle exposes lifecycle and cancellation without offering a competing updates iterator. A state callback gets the recovered snapshot for its indexed selection, so it can replace displayed rows. Verify a prompt callback consumes more messages than the configured queue capacity and that an unread iterator still signals overflow. Offer typed per-target observers for JVM-style delivery, including Event plus Event context, state, and the typed ID on leaving a state selection. Several removal callbacks accumulate. Report a throwing callback and continue with the others, including on removal. Distinguish a consumer error from a stream failure, which is reported once through the subscription lifecycle. A configured request error handler should take priority over a client default where callback handling is offered. Test repeated targets, multiple consumers, invalid index, wrong payload kind, and refusal of unpublished types. An iterator is a valid consumer in TS. [JVM routing observer](https://github.com/SpineEventEngine/core-jvm/blob/0cc6d12830c3108f8b8acbc6b0978b2ec4e790bb/client/src/main/kotlin/io/spine/client/RoutingObserver.kt)

### 3.3 What reconnect means for a mixed screen

Suppose the connection drops while an assignment arrives and two lists change. Today an Event subscription can announce a gap, and a state subscription can query its current selection. Preserve both facts in a mixed subscription. For each state selection, verify its authoritative query targets the same data, label the recovered response with that target’s index, and deliver it before releasing the held live updates for that selection. Report the possible Event gap. No read of current lists can recover a missed assignment Event. Test two selections of the same state type to catch a reply delivered to the wrong list. [Existing TS recovery contract](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/docs/BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md)

## 4. Observe one Command attempt with one subscription · PR 1741

### 4.1 Before and after for a note edit

Fieldnotes sends an `EditPlaceNote` Command with the place ID, expected revision and new Markdown. It listens for `PlaceNoteEdited`, `PlaceRevisionConflict`, or `PlaceUnavailable`. An admission acknowledgement tells the screen the server accepted the Command for processing. A later Event tells the screen what happened to the note. Today the following call opens three activation streams. With the proposed server and client, the exact same call opens one. [Fieldnotes caller](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/fieldnotes/USER_GUIDE.md)

```ts
const edit = create(EditPlaceNoteSchema, {
  id: current.id,
  expectedRevision: current.revision,
  markdown: draft,
});
const result = await request.postAndSubscribe(EditPlaceNoteSchema, edit, {
  events: [PlaceNoteEditedSchema],
  rejections: [PlaceRevisionConflictSchema, PlaceUnavailableSchema],
});
```

Construct the Command envelope once. Put its full immediate Origin into each selected Event or rejection target. Observers of the same outcome type share one target. Register the Topic, activate it, wait for the whole subscription’s readiness acknowledgement, then post the Command once. An immediate handler can now finish before the POST returns and still reach the listener. Keep the accepted/refused TS result and its acknowledgement. Refused setup prevents posting. A Command refusal, send failure or malformed acknowledgement releases the subscription. Keep a domain rejection on the outcome stream. Let the application choose when to cancel. [TS posting path](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/client-web/src/client/client.ts) · [JVM Command request](https://github.com/SpineEventEngine/core-jvm/blob/0cc6d12830c3108f8b8acbc6b0978b2ec4e790bb/client/src/main/kotlin/io/spine/client/CommandRequest.kt)

### 4.2 Adding a state target to the same request

Consider a To-Do screen that creates a task in list L. In addition to the two outcome Events it wants to refresh the displayed list. Proposed syntax uses a state selection for a query filtered by L's `TaskListId`. Here `newTask` is a generated `CreateTask` message with an assignee.

```ts
const result = await request.postAndSubscribe(CreateTaskSchema, newTask, {
  events: [TaskCreatedSchema, TaskAssignedSchema],
  states: [{ schema: TaskListSchema, target: listTarget, authoritativeQuery: () => listQuery }],
});
if (result.kind === "accepted") {
  try {
    // Application function reads the indexed updates until this task is visible.
    await showCreatedTask(result.subscription.updates, newTask.id);
  } finally {
    await result.subscription.cancel();
  }
}
```

The target for `TaskAssigned` selects Events caused directly by this Command. The state target selects changes to list L, including changes caused by somebody else. A state update alone cannot confirm that this task was created. Likewise, an Event caused by a later Process Manager Command has a different immediate Origin. Preserve that distinction and never resend the Command on reconnect. Test an unrelated Command of the same type, a fast handler, a projection update in either order, and cleanup on refusal. Count actual Subscribe, Activate and Cancel RPCs on a healthy connection. Increasing the outcome selection from one to ten must leave each count at one. [To-Do smoke example](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/todo/scripts/smoke.mjs)

### 4.3 State-only selection and the first-update timer

Accept a state-only selection and use one activation followed by one POST. Reject a request with no Event, rejection or state selections. Keep ordinary `post` for sending without observation. For Command options with separate arrays, give indexes to distinct Event types in first-seen order, then additional rejection types, then each state entry in order. For example, one success Event, one rejection and two selections of the same state get positions 0, 1, 2 and 3.

Keep `firstUpdateTimeoutMs` about the first actual selected live update. Arm it immediately before sending if no update has arrived. A matching change to list L can therefore satisfy the timer even when another Command caused it. The readiness acknowledgement and a reconnect snapshot do not satisfy it. The caller should use a correlated Event to confirm its edit. Test the state-only and mixed timelines.

## 5. Let a server Event handler receive its type from every Bounded Context · PR 1754

### 5.1 What changes for a real handler

The Message Board's announcement Projection counts posts on the announcements board. Its `@Where` filter selects the board. Its `External<MessagePosted>` parameter currently selects only imported Events. The build-time analyzer records that choice in generated metadata. Without the marker, the same method currently sees only Events posted in its local Bounded Context. [Message Board handler](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/message-board/view-handlers/src/index.ts) · [TS origin tests](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/test/handler/external-origin.test.ts)

```ts
// Current handler signature, with its existing field filter.
@Where({ eventField: "board", equals: '{"value":"announcements"}' })
@Subscribe
onAnnouncement(event: External<MessagePosted>, context: EventContext): void { /* update count */ }

// Proposed signature. The board filter still applies to every delivered Event.
@Where({ eventField: "board", equals: '{"value":"announcements"}' })
@Subscribe
onAnnouncement(event: MessagePosted, context: EventContext): void { /* update count */ }
```

Suppose two Bounded Contexts both post announcements. With the proposed rule, a Projection in either one can count both posts. Each matching post reaches it once in ordinary fan-out. A post to another board leaves the count alone. Apply this rule to Event subscribers, Event reactors and handlers that create Commands in response to Events, including rejection Events. Command handling and Event-sourced state application are different operations. The change does not route incoming Commands across Bounded Contexts. [JVM proposal at the inspected revision](https://github.com/SpineEventEngine/core-jvm/blob/ad557f48b470819fe05f70d541d4468a4847021b/docs/migration/receptors-take-events-from-every-context.md)

There is a small source-level consequence for Commands. TS currently diagnoses `External<Command>` as `EXTERNAL_COMMAND_RECEIVER`. JVM removes its corresponding marker-only error. To follow that change, unwrap the obsolete marker during analysis, classify the input as an ordinary Command and emit ordinary Command metadata. Verify the handler still runs only through Command admission. The broker continues to carry Events. [TS analyzer](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/proto-tools/src/generation/build-time-handler-analyzer.ts#L1715)

### 5.2 How the second Event reaches the handler

Change both ends. The receiving Bounded Context advertises the Event types its domain receptors accept. The Event bus and generated handler adapters select those receptors for local and imported envelopes. Updating only the decorator would leave the broker unaware of the interest. Updating only the broker would bring the Event to a bus that still skips the handler. Regenerate metadata and exercise live and stored dispatch paths. Where a third-party producer's ID identifies a sending system, route by the business ID in the Event when the Entity needs that ID. [TS analyzer](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/proto-tools/src/generation/build-time-handler-analyzer.ts) · [TS dispatch registry](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/bus/event-dispatcher-registry.ts)

The JVM broker used to skip a type that a producer also consumed. TS already tracks requested types and publishers separately. Keep that mechanism. Keep imported envelopes marked external and keep the broker publisher local-only. In this example, when B receives A’s Event it can run its handler, but publishing A’s envelope again would send it back around the same route. A new Event produced by B's reaction is a separate fact and may be published normally.

```mermaid
sequenceDiagram
    participant A as Bounded Context A
    participant B as Bounded Context B
    participant C as Bounded Context C
    A->>A: Handle local post A1
    A->>B: Deliver A1
    A->>C: Deliver A1
    B->>B: Handle local post B1
    B->>A: Deliver B1
    B->>C: Deliver B1
```

Prove this with two producers and a third listener. Also remove one of two registered dispatchers of the same class and check the other still gets its Event. Separately withdraw one broker request while another Bounded Context still requests the same type. Verify the last withdrawal releases the publisher. TS already unregisters individual dispatcher instances and counts interest across requesters, so these are distinct regression checks. [TS broker](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/integration/integration-broker.ts) · [JVM behavior tests](https://github.com/SpineEventEngine/core-jvm/blob/ad557f48b470819fe05f70d541d4468a4847021b/server/src/test/kotlin/io/spine/server/EventsOfEveryContextSpec.kt)

### 5.3 A custom dispatcher can keep a diagnostic local

A custom `EventDispatcher` declares handled types through `messageSchemas()`. Today omitting `externalEventSchemas()` means local only. Listing a type there normally moves it from the local set to the imported set. Under the proposed default, all declared types are received locally. Omitting the method also accepts them all from other Bounded Contexts. Returning a subset accepts imports only for that subset. Returning an empty list keeps the dispatcher local. Use that same selection for broker interest.

```ts
// Proposed explicit local diagnostic. logPost accepts the framework Event envelope.
const diagnostic: EventDispatcher = {
  messageSchemas: () => [MessagePostedSchema],
  externalEventSchemas: () => [],
  dispatch: logPost,
};
```

Apply the explicit local-only choice to the broker's domestic publisher too. Verify omitted, empty and partial lists with both local and imported posts. This preserves an opt-out using the public method TS already exposes. [TS dispatcher interface](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/bus/event-dispatcher.ts)

### 5.4 Three boundaries that need explicit tests

| Listener                                     | Required behavior                                                                                                                                                                                                                                               | Example to verify                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server handler subscribed to an Entity state | Derive its source from the Bounded Context that serves that Entity. The JVM uses model annotations. TS currently carries origin in handler metadata, so resolve the Entity-to-Bounded-Context registration during assembly or identify the missing declaration. | A handler watching one Entity state must not start receiving every `EntityStateChanged` across the application.                                                                                                                                                          |
| Framework System Context                     | Its internal maintenance handlers process their paired domain's work. A System Context requests no foreign Events.                                                                                                                                              | A failure in A cannot update B’s internal maintenance state. An application dispatcher intentionally listening to a shared System Event has a different scope, so audit its intended sources.                                                                            |
| Client Event subscription                    | A serving Bounded Context reports locally posted Events to clients. The same imported copy can still invoke its server receptors.                                                                                                                               | When A posts and B imports, B’s local client observer must skip the copy. TS currently notifies raw EventBus listeners after dispatch and its subscription observer checks tenant and filters without a local-origin guard. Add a regression through the client service. |

The JVM proposal also lets an application diagnostic that deliberately listens to a shared System Event see foreign occurrences. TS separates its System and domain buses and its domain bus rejects System schemas. Treat cross-Bounded-Context application diagnostics as a parity gap requiring a supported source route. Widening every framework System handler would violate the isolation case above.

Keep `External<T>` accepted but ineffective for Event receptors if the public deprecation is approved, as on JVM. Update the maintained handlers to use plain Event parameters. Keep the local-only dispatcher choice explicit for framework publishers and diagnostics. For server state subscriptions, settle how TS identifies the serving Bounded Context before retiring their source marker. [TS subscription observer](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/stand/subscription-observer.ts) · [JVM proposal](https://github.com/SpineEventEngine/core-jvm/pull/1754)

## 6. Deliver the changes in independently verifiable steps

### 6.1 Sequence and acceptance

| Step                | Work                                                                                                                                                                                                                                               | Evidence required before moving on                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Wire and server  | Bring in #1740, then update gateway decoding, authorization, routing, durable entries and per-target update rendering together.                                                                                                                    | A single-target binary request still works. Two Bounded Contexts deliver on one ID. Two targets for one Entity receive independent state and removal updates. Inject partial failures and prove cleanup. |
| 2. General client   | Put the existing single-type, schema-array and proposed mixed forms through one indexed delivery path. Add typed filters, removal observers and target-specific recovery.                                                                          | Browser and native Node clients each use one activation. A failed consumer leaves other consumers active. Two recovery queries return to their respective targets.                                       |
| 3. Command outcomes | Replace `GroupSubscription` fan-out in `postAndSubscribe`, then add state selection. Update Fieldnotes and To-Do explanations, client guides, and React examples that consume changed deliveries.                                                  | In a real two-tab browser test, count the network requests. Four selected outcome types produce one activation response and one Command POST. Also test refusal and reconnect without reposting.         |
| 4. Server receptors | In a separate runtime slice, recheck open #1754, then update generated metadata, dispatch and broker interests together. Update the Message Board handler and composed-app README, server reference, API guide, architecture guide and user guide. | Two producers and a third listener pass the trace in section 5. State sources, System isolation, local client delivery and removal of one listener each pass separately.                                 |

### 6.2 Build protocol for the future runtime work

Treat a wire, client or receptor change as high-risk when it reaches implementation. Freeze the approved contract, use domain-correct Protobuf fixtures, run focused behavior tests and the cheap preflight, collect relevant reviews, then run the release verification profile after convergence. Today’s artifact is the plan. The before examples describe the TS baseline and the after examples describe proposed behavior. JVM #1740 and #1741 are merged. #1754 was open at `ad557f48` when inspected on November 30, 2026. [JVM #1740](https://github.com/SpineEventEngine/core-jvm/pull/1740) · [JVM #1741](https://github.com/SpineEventEngine/core-jvm/pull/1741) · [JVM #1754](https://github.com/SpineEventEngine/core-jvm/pull/1754)

## 7. Questions

### 7.1 One live subscription for assignments and list state

**Today.** Consider a screen built with the To-Do model. It displays an activity feed of task assignments and the current contents of list L. An assignment Event describes one action. The list state is the latest snapshot of many tasks. Today the screen starts and eventually cancels two subscriptions. Here `listTopic` selects list L, and `listQuery` reads that same list after a disconnect.

```ts
const feed = await request.createSubscription([TaskAssignedSchema], { kind: "event" });
const list = await request.createSubscription(listTopic, {
  kind: "entity",
  authoritativeQuery: () => listQuery,
});
await Promise.all([feed.activate(), list.activate()]);
```

**Proposed.** Give `createSubscription` an ordered list of targets, as JVM #1741 does for its subscription builder. Below, `showAssignment` appends to the feed, `showList` renders a live state, and `replaceListSelection` applies the result of reading the list again after reconnecting.

```ts
const id = create(TaskListIdSchema, { value: "L" });
const listQuery = TaskListQuery.create().byId(id).build().build();
const target = listQuery.target;
if (!target) throw new Error("Expected a TaskList target.");

const live = await request.createSubscription([
  { kind: "event", schema: TaskAssignedSchema, observe: [showAssignment] },
  {
    kind: "entity",
    schema: TaskListSchema,
    target,
    authoritativeQuery: () => listQuery,
    observe: [showList],
    onResynchronization: replaceListSelection,
  },
]);
await live.activate();
// When the screen closes:
await live.cancel();
```

With the iterator alternative, the screen supplies the same two ordered targets without callbacks. Application code reads the deliveries. In this example the display functions unpack the corresponding wire payloads:

```ts
const live = await request.createSubscription([
  { kind: "event", schema: TaskAssignedSchema },
  { kind: "entity", schema: TaskListSchema, target, authoritativeQuery: () => listQuery },
]);
await live.activate();
try {
  for await (const delivery of live.updates) {
    if (delivery.kind === "resynchronization") replaceListSelection(delivery.response);
    else if (delivery.update.targetIndex === 0) displayAssignmentUpdate(delivery.update);
    else if (delivery.update.targetIndex === 1) displayListUpdate(delivery.update);
  }
} finally {
  await live.cancel();
}
```

**Decision.** Should TS offer both a single `updates` iterator for mixed targets and the per-target callback form shown here? **I recommend both, with one reader per subscription.** In callback mode the framework reads the stream and dispatches to the screen functions. In iterator mode the application reads it. An iterator-only API would also deliver one network stream, but each screen would have to route assignments and states itself. [Current TS client](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/client-web/src/client/client.ts) · [JVM #1741](https://github.com/SpineEventEngine/core-jvm/pull/1741)

### 7.2 List state in the outcome subscription for one Command

**Today.** The To-Do smoke client posts a `CreateTask` Command with an assignee. It subscribes to `TaskCreated` and `TaskAssigned` before posting so it can see a fast handler's response. The returned acknowledgement tells it whether the server admitted the Command. The smoke client waits for both Events, exercises more assignment Commands, and polls until the list shows two tasks with their expected assignees. The acknowledgement, a matching Event, and a visible change to the list tell the caller three different things. [To-Do smoke client](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/todo/scripts/smoke.mjs)

```ts
// Current TS. newTask is a generated CreateTask message for list L.
const result = await request.postAndSubscribe(CreateTaskSchema, newTask, {
  events: [TaskCreatedSchema, TaskAssignedSchema],
});
```

**Proposed.** Add the displayed list as a state target on the same operation. `listQuery` is the generated query for L and `listTarget` is its checked Protobuf target. The helper would activate all three selections, wait for readiness, and post the Command once.

```ts
const result = await request.postAndSubscribe(CreateTaskSchema, newTask, {
  events: [TaskCreatedSchema, TaskAssignedSchema],
  states: [{ schema: TaskListSchema, target: listTarget, authoritativeQuery: () => listQuery }],
});
if (result.kind === "accepted") {
  try {
    // Application code reads the indexed updates until the requested task appears.
    await showCreatedTask(result.subscription.updates, newTask.id);
  } finally {
    await result.subscription.cancel();
  }
}
```

**Decision.** Should `postAndSubscribe` accept state selections, including a state by itself, and keep its current accepted/refused result and acknowledgement? **I recommend yes.** With a state-only selection the screen still receives the admission acknowledgement and can refresh list L. A matching `TaskCreated` Event identifies the outcome of this particular Command. A change to L can refresh the screen even when someone else changed the list. If the screen needs proof of creation, it must still check the correlated Event. Keeping states in a separate live subscription is a reasonable choice for a screen that already watches L for its entire lifetime. [JVM Command request](https://github.com/SpineEventEngine/core-jvm/blob/0cc6d12830c3108f8b8acbc6b0978b2ec4e790bb/client/src/main/kotlin/io/spine/client/CommandRequest.kt)

### 7.3 The error that lets a TS client recover a lost subscription

**Today.** A browser was watching a list. Its connection drops. During recovery the server reports that it no longer recognizes the subscription ID. TS sends a gRPC `NotFound` status with this structured detail. The client checks the type **and** the code when deciding whether it can try subscribing again.

```ts
// Values carried by the existing server error.
const detail = {
  type: "spine.client.SubscriptionValidationError",
  code: 3, // UNKNOWN_SUBSCRIPTION
};
```

A `NotFound` without that detail can have another cause. Retrying those failures indiscriminately would change current behavior. The second enum, `TopicValidationError`, distinguishes an invalid Topic from an unsupported target during request validation. [Server error construction](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/services/read-request-status.ts) · [Client retry decision](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/client-web/src/client/client.ts#L1922)

**Proposed.** JVM #1740 supplies the new multi-target Topic definition. That revision of the file omits both enums that TS currently imports from it. Put the two existing enum definitions in a separate TS-maintained Proto file under the same `spine.client` package. Preserve their values and published imports. For example, the same caller expression would still evaluate to `3` after regeneration:

```ts
import { SubscriptionValidationError } from "@spine-event-engine/proto/client";

const lostId = SubscriptionValidationError.UNKNOWN_SUBSCRIPTION;
```

**Decision.** Should TS retain these two error definitions alongside the exact upstream schema? **I recommend yes.** It preserves the distinction between a recoverable lost ID and another missing resource. Dropping the definitions would require choosing a replacement server error and changing the client’s retry rule as a separate public contract. [Current TS schema](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/proto/proto/spine/client/subscription.proto) · [Pinned JVM schema](https://github.com/SpineEventEngine/core-jvm/blob/6d349cb867865e2a84ecae82412402da8c26ded0/client/src/main/proto/spine/client/subscription.proto)

### 7.4 Which posts reach the announcement Projection

**Today.** Message Board counts posts on the announcements board. Its handler uses two independent filters. `@Where` selects the board. The `External<MessagePosted>` parameter selects posts imported from another Bounded Context. The current and proposed signatures below are excerpts from the same handler. Its counting logic stays the same.

```ts
// Current TS
@Where({ eventField: "board", equals: '{"value":"announcements"}' })
@Subscribe
onAnnouncement(event: External<MessagePosted>, context: EventContext): void { /* count post */ }

// Proposed TS
@Where({ eventField: "board", equals: '{"value":"announcements"}' })
@Subscribe
onAnnouncement(event: MessagePosted, context: EventContext): void { /* count post */ }
```

**What changes.** Suppose the Projection’s Bounded Context posts one announcement and another Bounded Context posts another. Today the marked parameter counts the imported announcement only. Removing the marker under today’s rules counts the local one only. Under JVM #1754’s proposed rule, the plain parameter counts **both**. An unrelated board still contributes zero. A handler that retains the deprecated marker would receive the same two matching Events.

**Decision.** Should TS adopt that default for server Event handlers and deprecate `External<T>` on Event inputs? **I recommend yes**, with a final comparison against #1754 before implementation because the PR is open. Keeping today’s rule preserves a source distinction but requires two handlers when the domain cares about every announcement. This decision governs server handlers. A browser subscription has its separate serving-Bounded-Context rule. [Message Board handler](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/examples/message-board/view-handlers/src/index.ts#L109) · [JVM receptor proposal](https://github.com/SpineEventEngine/core-jvm/pull/1754)

### 7.5 Which posts reach a custom dispatcher

**Today.** An application can implement `EventDispatcher` directly, without a decorated method. Imagine a diagnostic that logs every `MessagePosted` accepted from its local Bounded Context. Today this declaration receives local posts because it omits `externalEventSchemas()`. Here `logPost` writes the received Event envelope to the diagnostic.

```ts
const localLog: EventDispatcher = {
  messageSchemas: () => [MessagePostedSchema],
  dispatch: logPost,
};
```

**Proposed.** Under the JVM-style default, that exact code would also log imported posts. Make a local diagnostic’s choice explicit:

```ts
const localLog: EventDispatcher = {
  messageSchemas: () => [MessagePostedSchema],
  externalEventSchemas: () => [],
  dispatch: logPost,
};
```

| Custom dispatcher declaration | Current TS                                     | Proposed TS                                                                      |
| ----------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| Omits the method              | Local posts only                               | Local and imported posts of every declared type                                  |
| Returns an empty list         | Local posts only                               | Local posts only                                                                 |
| Lists `MessagePostedSchema`   | Ordinarily receives imports only for that type | Receives local and imported posts of that type. Other declared types stay local. |

**Decision.** Should custom dispatchers follow the broader default too, with an empty list as the local-only choice? **I recommend yes.** Use that same declaration when requesting Events from the broker. The publisher that forwards local posts to other Bounded Contexts should explicitly return an empty list so that receiving an imported copy cannot send it back around the route. Retaining the old default is possible, but a plain decorated handler and an equivalent custom dispatcher would then listen to different sources. [TS dispatcher interface](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/bus/event-dispatcher.ts) · [Current registry rule](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/bus/event-dispatcher-registry.ts#L142)

### 7.6 Which Bounded Context supplies an Entity state to a server handler

**Today.** A server handler can subscribe to the latest state of an Entity. A TS test registers a handler for `ProjectState`. The generated metadata records both its input schema and an origin flag. These are the relevant fields from the test fixture.

```ts
const handler = {
  kind: "state-subscription",
  methodName: "subscribe",
  input: { schema: ProjectStateSchema, origin: "domestic" },
};
```

The standalone dispatcher opens the `EntityStateChanged` System Event and checks whether its new state can be decoded as `ProjectState`. Its dispatch method matches the schema without consulting the handler’s origin flag. The repository-backed path also compares the handler’s origin with the Event’s local/imported flag. An `"external"` flag alone neither identifies a particular remote Bounded Context nor brings its state changes across the network. [TS state subscriber test](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/test/runtime/standalone-handler-runtime.test.ts#L1026) · [Standalone dispatch](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/runtime/standalone-handler-runtime.ts#L171) · [Repository dispatch](https://github.com/SpineEventEngine/spine-ts/blob/5567cf64e827b7b41bb2ad7106f1c658caedce1d/packages/server/src/repository/repository.ts#L13638)

**Proposed.** JVM #1754 keeps state subscriptions tied to the Bounded Context serving the Entity. In TS, if application registration says the Projects Bounded Context serves `ProjectState`, use that registration to determine the source. A project rename there should reach the handler. Renaming a second project there also qualifies because the handler selected a state type. A change to a different Entity type does not qualify. If Projects runs in a separate deployment and its registration is unavailable, the framework cannot infer the source from the message type alone. [Pinned JVM state-source rule](https://github.com/SpineEventEngine/core-jvm/blob/ad557f48b470819fe05f70d541d4468a4847021b/docs/migration/receptors-take-events-from-every-context.md)

**Decision.** When the application registers exactly one Bounded Context serving `ProjectState`, should both server subscriber paths use that registration, or should the developer also have to name Projects on each handler? **I recommend using the registration.** When a separate deployment supplies no such registration, defer its remote source declaration and delivery mechanism. Keep the existing origin information in the meantime. This gives a clear rule for the known case without promising remote delivery or broadcasting every state change.
