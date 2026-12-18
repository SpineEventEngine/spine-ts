# Vercel deployment analysis

Status: independently reviewed planning proposal; product choices remain open.
No deployment or runtime change is authorized by this document.
Date: 2026-12-18. Repository baseline: official `origin/master`, `ce4057db0`.

## Task and constraints

Prepare an accessible, detailed deployment and scaling analysis for a Spine TS
application. The concrete application, traffic, budget, and cloud restrictions
are not yet specified. Use a generic application and identify Fieldnotes-specific
constraints separately. Do not silently treat an example as production-ready.

This is high-risk architecture planning, not implementation. Acceptance requires:
current platform evidence; current repository contracts; alternative topologies;
explicit persistence and notification guarantees; capacity and failure tests;
deployment stages; and informed product questions.

Human requirements: explain in Russian in chat; repository text stays English;
use diagrams and concrete examples; use no-memory Astra 6.3 high critics where
needed; ask questions only in the final reply's Questions section, never popups.
Preserve complete application replicas and existing framework public contracts.

## Provisional recommendation

Prefer Vercel for the web frontend and optional bounded backend-for-frontend
requests. Put one active authenticated BrowserServer Gateway and complete
application replicas in an addressable container environment. Start with one
long-lived host for the proof, then use static node addresses or supported GCE
discovery. GKE is a growth option because this repository supplies GKE discovery
and deployment examples; it is not required for the initial proof.
Use shared durable storage for application data AND Delivery Inbox/session data.
This is conditional on the user allowing another backend platform.

Start in one backend region near the database. CDN presence is not a reason to
run mutable business state active-active across regions. Keep native listeners
private. Browser transport remains gRPC-Web or binary Connect; WebSocket support
does not convert the existing Spine client into a WebSocket client.

The smallest proof can have one long-lived combined host. An application scaling
proof should have at least two complete application replicas behind one active
Gateway. The supplied durable browser binding store supports one Gateway process
per namespace, not active-active operation. Multiple application replicas alone
do not prove whole-application HA. Horizontal authenticated realtime scaling is
a separate architecture prerequisite, not a deployment switch.

```mermaid
flowchart TB
  B[Browser] -->|UI assets and optional SSR| V[Vercel]
  B -->|gRPC-Web or binary Connect| E[Public TLS ingress]
  E --> G[One active authenticated Gateway]
  G -->|node discovery and unary routing| C1[Coordinator A]
  G -->|node discovery and unary routing| C2[Coordinator B]
  C1 --> A1[Complete application process]
  C2 --> A2[Complete application process]
  A1 <--> D[(Shared PostgreSQL: business data and Inbox)]
  A2 <--> D
  G --> S[(Durable sessions and subscription definitions)]
```

Each node may have more than one complete process. Subscription definitions and
streams fan out through both node and process levels; a unary request selects
one process. The diagram represents separate browser API access for a generic
application. Fieldnotes instead needs the same-origin adaptation below.

## Platform evidence and fit

Official sources checked on the analysis date:

- https://vercel.com/changelog/websocket-support-is-now-generally-available
  WebSockets are GA as of October 20, 2026 and follow Function limits.
- https://vercel.com/docs/functions/configuring-functions/duration
  Fluid duration is bounded; normal maxima are 300 seconds Hobby and 800 seconds
  Pro/Enterprise, with eligible per-function 1,800-second beta. Streaming and
  waitUntil/after do not escape the lifecycle bound.
- https://vercel.com/docs/functions/runtimes/container
  Container Functions are beta, HTTP-facing, and retain Function limitations.
  Documented idle scale-in is five minutes production, thirty seconds preview;
  SIGTERM grace is thirty seconds. Packaging a process in Docker does not make
  it an always-on addressable application node.
- https://vercel.com/docs/daemons and https://vercel.com/docs/daemons/limits
  Daemons run continuous pull workers but accept no inbound HTTP/TCP, cannot be
  binding/rewrite targets, and have no built-in autoscaling. Preview daemons do
  not run. The overview now mentions custom environments on Pro/Enterprise;
  the limits table still says production-only, so confirm account capabilities.
- https://vercel.com/docs/queues and https://vercel.com/docs/queues/concepts
  Queues provide durable at-least-once messaging, not the Spine Delivery RPC
  contract, Entity state storage, or a replacement for Process Manager semantics.
- https://vercel.com/docs/functions/runtimes/node-js/node-js-versions
  Verify the repository's exact Node requirement against the deployed runtime;
  selecting major 24 alone does not establish a required minor version.
- https://vercel.com/docs/routing/rewrites
  External rewrite streaming must be proven on the actual deployment path.
- https://vercel.com/docs/limits
  External rewrites have a documented 120-second proxy timeout. Do not equate
  this with a proven absolute stream lifetime after response bytes start.
- https://vercel.com/i/grpc-vs-rest
  Native gRPC ingress is not a documented Vercel inbound protocol. Loopback
  gRPC inside one container is a different case and can avoid that public hop.
- https://docs.cloud.google.com/kubernetes-engine/docs/concepts/horizontalpodautoscaler
  GKE supports resource, custom, and external scaling metrics. Metrics adapters
  and instrumentation are application deployment work, not supplied magically.

Do not assert that Vercel has no WebSockets or no continuous workers. Do not
assert native gRPC ingress compatibility from browser-edge HTTP/2 support.
Exact transport support, streaming, cancellation, and limits need live proof.

## Alternatives

1. Vercel frontend plus external complete Spine runtime: preferred fit with
   current framework. Infrastructure cost includes backend, database and egress.
2. Vercel frontend plus Gateway Functions, external application replicas:
   possible adaptation, but lifecycle, streams, discovery and single-process
   bindings need a new coordination solution; not the first production baseline.
   Bounded HTTP forwarding to the external Gateway is already option 1.
3. Vercel Container Functions for the complete runtime: experiment, not an
   established deployment. Continuous Delivery progress after idle scale-in,
   native networking and per-replica subscription fan-out remain unresolved.
   A public HTTP relay and private loopback native listener can coexist in one
   image. For a polling-based product, scheduled or queued bounded invocations
   of a complete application deserve a feasibility test. They do not establish
   the current authenticated Gateway's safe multi-instance behavior.
4. Vercel Functions plus Daemons plus shared storage: potentially feasible only
   with substantial host/transport adaptation. Daemons cannot receive Gateway
   RPCs. Splitting read/write/Delivery roles would contradict accepted complete
   replica architecture unless separately approved. Outbound relay tunnels are
   not a supported shortcut in this plan.

Both independent reviewers ranked these options 1, 2, 3, 4 for the current
authenticated live-subscription contracts. This recommendation does not rule
out future all-Vercel integration; it states what is supported now and which
constraints would need to change.

## Repository evidence and correctness boundaries

- `packages/server/REFERENCE.md`: managed children are complete replicas;
  explicit process count is independent of shard count. Unary forwarding selects
  one READY child without retry. Subscription definitions fan out to ready
  children. Managed children require in-memory Stand registries; durable logical
  bindings remain at the Gateway. Configure bounded subscriber queues explicitly.
  The supplied durable Gateway bindings serialize operations only inside one
  process and explicitly do not coordinate concurrent Gateway instances.
- `packages/delivery-server/README.md`: supplied remote server is in-memory.
  Pending accepted Commands, sessions and completion facts vanish on restart.
  A durable business database does not make this remote server durable.
- `packages/delivery-client/README.md`: local Delivery can use shared storage
  and an application-supplied shard observer. The name local does not imply
  in-memory. This is the preferred durable design candidate to validate.
- `packages/server/REFERENCE.md`, Delivery section: Entity persistence,
  recipient Inbox acceptance and source acknowledgement are separate operations.
  Failed outgoing publication is reported without replaying a successful source
  Command. No atomic outbox or exactly-once claim is justified by shared storage.
- `packages/client-web/README.md`: commands are not retried. Subscriptions are
  live notifications without replay. Entity reconnect can re-query current state;
  an Event subscription can have gaps. Timeout is not proof of command failure.
- `packages/storage-postgres/README.md`: PostgreSQL 16+; pool configuration,
  durable records and CAS; multitenant placement uses distinct databases, not
  merely separate schemas. Bound total pools across replicas and tenants.
- `examples/fieldnotes/README.md`: actual Next.js frontend is separate from one
  long-lived host; shared durable auth exists, but example deployment is one host.
- `examples/fieldnotes/web/src/private-relay.ts`: current proxy deliberately
  accepts only loopback HTTP upstream. Setting a remote URL is not sufficient;
  a remote deployment requires a reviewed host/relay configuration change.

## Browser routing and Fieldnotes

For a new generic application, direct browser access from `app.example.com`
on Vercel to the authenticated Gateway at `api.example.com` avoids a Function
relay on long-lived subscriptions. Configure exact origins, credentialed CORS
where applicable, cookie/CSRF or bearer policy, verified reader forwarding and
native admission. These are application auth choices, not automatic defaults.
Never expose the native backend as an alternative public route.

Fieldnotes uses same-origin Connect, host cookies, a readable host CSRF cookie,
and loopback-only browser/native listeners. A separate API domain needs changes
to that flow. A minimally invasive alternative is one public TLS router: route
UI and `/auth/complete` to Vercel and only exact API/auth operations to the
existing relay colocated with the Node host. This requires packaging/routing
work. Another option adapts the Next relay for a fixed restricted HTTPS upstream
and supplies ingress beside the host. Both must preserve prefix stripping,
headers, distinct Set-Cookie fields, callback checks, cancellation and no-store.
A blanket `/auth/*` proxy would incorrectly capture the completion page.

Putting all streams through Vercel rewrites or Functions is an alternative to
test, not a free same-origin abstraction: measure idle and busy streams beyond
configured limits, disconnect cleanup, deployment replacement and reconnects.
Avoid caching personalized auth/query/stream responses at every proxy layer.

## Durable Delivery candidate

Use the existing storage-backed Delivery assembly with PostgreSQL. The minimum
design can avoid an additional queue. In each complete process, an application
host scheduler coalesces observer notices by shard and executes bounded, fair
attempts through `environment.delivery.deliverMessagesFrom(...)`. Notifications
are wakeup hints, not authoritative work items. Add explicit startup and periodic
staggered all-shard sweeps: the environment suppresses its built-in wake in custom
observer mode, so startup enumeration alone does not execute this work.

Start the scheduler after managed activation, not during the earlier synchronize
phase. Reserve scan capacity under hot-shard traffic, avoid overlapping timer
rounds, back off on busy/stopped/errors, stop scheduling before drain and await
active runs. Local mode rejects `maxConcurrentDeliveries`; the host must bound
its concurrency. Cancellation does not preempt arbitrary handler effects.

Idle scan cost is approximately `N * S / T` pending probes per second for N
complete processes, S shards and T seconds between sweeps. Four processes,
64 shards and 10 seconds imply 25.6 probes/s, before load-dependent reads, CAS,
cleanup and contention. Empty attempts skip lease writes. The local lease
defaults to 30 seconds and uses process time. Recovery must include the remaining
lease, actual revisit delay, contention and processing; it is not a promised SLA.
Test publish failure after Inbox persistence, worker loss, lease expiration,
renewal failure, repeated notices, and completion after lease loss.
Also test cold restart and notification loss without any subsequent writes,
clock skew, paused workers, and fairness when hot shards never become idle.

The persistence guarantee is bounded: pending inputs survive process restart
when storage does. It does not imply crash-atomic propagation of every produced
Event. The Entity-save/outgoing-Inbox window requires an explicit product
decision and focused failure proof before claiming strong business reliability.
Do not introduce a new outbox, broker contract, or public API through a plan
snippet without a separately approved framework change.

Default failed-handler handling marks the input delivered, so Delivery status is
not business success. A recipient batch can retain earlier writes if a later
write fails. Deduplication evidence is finite, and the optional Aggregate guard
does not provide universal exactly-once execution. Use stable domain operation
identifiers, idempotent external effects and explicit reconciliation of unknown
outcomes. Test after retention expiry and across partial fan-out. Treat missing
required business recovery as a release blocker, not as a hosting limitation.

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as Gateway
  participant A as Complete application
  participant D as Durable Inbox
  participant W as Any complete application process
  B->>G: Post domain Command
  G->>A: Admit and route once
  A->>D: Persist recipient input
  A-->>G: Accepted
  G-->>B: Acceptance acknowledgement
  W->>D: Notice or periodic sweep, then claim shard
  W->>W: Execute handler and save Entity
  W->>D: Attempt outgoing recipient writes
  W->>D: Acknowledge input separately
  Note over W,D: These operations are not one atomic transaction
  B->>G: Query current state or observe outcome
```

The diagram shows logical stages; execution can finish before the browser
receives the acknowledgement. It does not impose a total order on notifications.

## Scaling and resource budgets

Scale four limits separately: frontend request concurrency; Gateway streams
and fan-out; application useful work; database I/O and connections. Delivery
coordination is a fifth dependency in a remote-server design.

Choose process count explicitly, initially one complete application process per
small container for clarity, then benchmark alternatives. All replicas must use
the same shard strategy. Default shard count is one. Example initial benchmark
values of 32 or 64 shards are hypotheses, not recommendations supported by data.
Do not change shard count live as if it were an HPA setting.

Scale application replicas using pending-work age and queue depth together with
CPU, latency and database saturation. Measure the single Gateway's active streams,
memory, outbound fan-out, and reconnect rate. Scale it vertically within measured
limits; do not enable Gateway HPA under the current binding contract. Hold a
nonzero backend minimum. Gateway horizontal scaling requires an independently
approved coordination or partitioning design with all subscription operations
consistently routed. Affinity alone is not proof of safe shared bindings.
Bound concurrency, subscriber queues, request sizes and database pools; use
backoff/jitter and admission limits under overload.

Capacity planning formulas (illustrative, not measured):

`replicas >= ceil(peak_work_rate / (measured_per_replica_rate * target_utilization))`

Use recipient work rate including Projection/Process Manager fan-out, not only
HTTP Command rate. Hot Entities and hot shards limit useful parallelism.

`connections <= sum(processes * per_process_pools * pool_limit) + reserve`

Include Gateway/auth pools, tenant databases, rollout overlap, tooling, and
failure recovery. For realtime, estimate underlying subscription attachments
from active logical definitions times application replicas and measure actual
framework pooling; do not assume one browser equals one backend connection.

For example, 300 recipient work items/s with a measured 100 items/s per replica
and 60% target utilization implies five replicas before hot-shard and database
limits. This is arithmetic, not a Spine benchmark. Another example is 5,000
logical live definitions over eight one-process nodes: plan for the possibility
of 40,000 downstream attachments, not 40,000 TCP sockets. Measure actual pooling.

Track command acceptance latency, acceptance-to-business-result latency,
projection lag, oldest pending age, failed/unknown outcomes, subscriber queue
overflow, reconnect/re-query load, event-loop lag and database wait time.
CPU-only autoscaling misses I/O waits and may add database pressure.

Cost is Vercel frontend/SSR plus backend baseline and peak capacity, managed
database/I/O/backups, network egress, optional queue, and observability. Same-path
relay adds another metered hop. Do not price only web requests or assume idle
streams have no memory charge. Choose monetary budgets only after load and
provider region are specified. A small host is an experiment option; GKE brings
operational complexity that must be justified by the required scale.

## Deployment and validation sequence

1. Resolve application scope, Vercel-only requirement, load/SLO, region and budget.
2. Pin one coherent snapshot version and Node/pnpm toolchain; generate Protobuf
   and framework metadata before Next compilation. Reuse verified build output.
3. Provision isolated test storage, secrets, TLS and authenticated browser ingress.
4. Prove Vercel frontend plus one backend: login/callback, command acceptance,
   business result, query, stream, cancellation, logout and no personalized cache.
5. Prove shared durable Delivery and classify post-commit publication failures.
6. Prove two complete replicas, discovery and cross-replica subscription updates;
   kill the receiving replica after acceptance and kill the processing replica.
7. Prove non-overlapping Gateway replacement: externally ensure the prior
   process cannot continue, then recover durable definitions, reconnect and
   re-query. Measure downtime and recovery at peak binding volume. Do not treat
   replica count one as proof against overlap during deployment or a partition.
   Test expiry/cancellation races and deliberate Event-gap reporting.
8. Load test the actual fan-out distribution, slow clients and database budget;
   tune scale-out/scale-in, readiness, drain grace, and maximum replica count.
9. Exercise rollout, backend/database recovery and restore from backup. Record
   RPO/RTO and measured p95/p99, rather than inheriting a platform SLA as an app SLA.
10. Isolate preview deployments from production backend, data and auth callbacks.

The GKE Terraform example installs one volatile remote Delivery server and
TCP-only readiness. Adapt those dependencies and add meaningful readiness for
the selected storage-backed design; copying the example unchanged is insufficient.
Application nodes must remain individually discoverable to the Gateway; one
opaque load-balanced URL cannot represent all subscription fan-out recipients.
Exercise both Coordinator and child membership changes. Rollout overlap is
permitted only after confirming application versions and pending messages remain
compatible. Do not promise zero-downtime replacement of the current Gateway.

Suggested failure acceptance matrix:

| Fault | Required observation |
| --- | --- |
| Observer loses its only wakeup | Sweep finds pending row without new traffic |
| Worker dies or pauses after claim | Lease recovery progresses; stale work cannot finalize incorrectly |
| Crash after Entity save | Duplicate/effect policy and ambiguous result are demonstrated |
| Failure during outgoing recipient writes | Partial fan-out is detected and product recovery is explicit |
| Handler fails | Delivered status is not reported as business success |
| Gateway replacement | No overlapping active process in the namespace; recovery time measured |
| Slow browser or reconnect storm | Bounded memory and fair backend resource use |
| Lost, stale or empty discovery | Admission and subscription behavior are explicit and recoverable |
| Equal Inbox timestamps across pages | Pending work progresses; ordering claims remain justified |
| Database recovery or backup restore | Data-loss window and service-restoration time are measured |

## Illustrative configuration excerpts

These excerpts show existing API shapes. They are not a complete deployed or
typechecked application. Numeric values are load-test inputs.

```ts
import { PostgresStorageFactory } from "@spine-event-engine/storage-postgres";

declare const databaseUrl: string;
declare const databaseCa: string;

const storage = await PostgresStorageFactory.newBuilder()
  .setOptions({
    url: databaseUrl,
    connectionLimit: 8,
    connectTimeoutMs: 5_000,
    tls: { ca: databaseCa, rejectUnauthorized: true },
  })
  .build();
// The host supplies storage to the environment and awaits storage.close() at shutdown.
```

```ts
import { DeliveryBuilder } from "@spine-event-engine/delivery-client";
import type { StorageFactory } from "@spine-event-engine/storage";

declare const storageFactory: StorageFactory;
declare const scheduleShard: (index: number, ofTotal: number) => void;

const delivery = DeliveryBuilder.local({
  storageFactory,
  shardObserver: {
    onMessage(message) {
      scheduleShard(message.shard.index, message.shard.ofTotal);
    },
  },
});
```

`scheduleShard` is application integration to implement: a bounded scheduler
with the recovery sweeps described above, not a supplied queue package or public
Spine API. Configure one identical DeliveryStrategy on every replica. Pass the
factory and delivery facility to the Application's ServerEnvironment. The host
must also assemble domain contexts, generated metadata, listeners and lifecycle.

No live deployment or capacity benchmark has been performed. Existing examples
and documentation are evidence of APIs, not evidence that this topology has
passed a Vercel production test.

## Review dispatch record

The Desktop surface lists `gpt-6.3-astra` with `high` and supports explicit model
and reasoning dispatch. User-requested Astra 6.3 overrides the normal review
allocation for this planning analysis. Each review starts with `fork_turns=none`,
receives only a bounded brief and this artifact, and cannot edit or spawn agents.

- Architecture/API feasibility: existing architecture planning and API contract
  concerns, orchestrator-dispatched read-only function; expected model
  `gpt-6.3-astra`, reasoning `high`.
- Performance/reliability: existing review concern, orchestrator-dispatched
  read-only function; expected model `gpt-6.3-astra`, reasoning `high`.

Production code style is N/A: no implementation changes. Documentation and
API-claim accuracy are covered by the first review; failure, persistence and
scaling claims by the second. This is not a release-readiness security review.

## Review results and verification record

Both reviews completed with a revise-before-acceptance disposition. The complete
wave was collected before this correction batch. Accepted findings:

1. Single-process durable Gateway bindings: remove the two-Gateway baseline and
   Gateway HPA; specify non-overlapping replacement and future coordination work.
2. Custom observer startup suppression: require explicit startup and recurring
   sweeps, bounded host scheduling, fairness, lease and notification-loss tests.
3. Distinct acceptance, delivery and business outcomes: document finite duplicate
   evidence, failed handlers, partial fan-out and separate transaction windows.
4. Browser/private transport separation and Fieldnotes same-origin constraints:
   add concrete routing alternatives and the `/auth/complete` exception.
5. GKE example limits: identify volatile Delivery, incomplete readiness and both
   fan-out levels; keep a smaller long-lived-host proof as the first step.
6. Preserve an all-Vercel experiment with internal loopback gRPC while clearly
   marking unresolved Gateway, background progress and membership requirements.

Dispatch acceptance: both calls explicitly specified `model: gpt-6.3-astra`,
`reasoning_effort: high`, and `fork_turns: none`. The surface accepted those
dispatches. Separate actual runtime telemetry was not exposed; both reviewers
reported that limitation. No inherited profile or visible fallback was reported.
No subagents edited files or spawned further agents.

The architecture critic covered documentation/API feasibility; the reliability
critic covered persistence, lifecycle and resource budgets. Their independent
rankings agreed on the hybrid topology. User product choices remain unresolved,
so this is an accepted analysis proposal, not an accepted implementation plan.

Mechanical verification covers Markdown structure, repository-language policy,
local source references and diff whitespace. Runtime tests and release checks
are N/A for this research-only artifact; no production code was changed. No live
deployment, fault injection, capacity benchmark or pricing quote was performed.
The next milestone is a concrete deployment proof after the user selects the
application, platform boundary, reliability needs and workload envelope.

Recorded mechanical result: the focused Python check passed English prose,
restricted wording, paired code fences, trailing whitespace, and seven exact
backtick-delimited source-file references. The no-index Git whitespace check
printed no findings (its difference exit status was expected for a new file).
The planning branch is a research record, not a feature submitted for release;
no package versions, production code, pull request or deployment were changed.
