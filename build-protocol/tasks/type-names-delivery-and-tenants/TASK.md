# Type names, Delivery and tenant registration

The project lead approved these four changes on 17 December 2026 on a single branch from master. This is high-risk work across serialized contracts, routing, storage, concurrency and tenant admission.

## Type identity

Use the full Protobuf name including enclosing types. Only new Any packing chooses a prefix, always `p/`. Accept arbitrary prefixes on input and preserve received Any values. Reject invalid Any type syntax and conflicting declarations. Use names across client and server APIs, metadata, generated contracts, integration, Delivery codecs, subscriptions, comparisons, storage columns and keys. Cover interoperability with [Spine JVM](https://github.com/SpineEventEngine/core-jvm/pull/1820). Shard hashes and stored keys can change. Do not mix incompatible nodes or provide migrations.

## Delivery after shard release

Check `newestPending()` after release in Delivery Server mode too. A notification can arrive before the current worker run completes. Do not buffer notifications for busy shards. Exercise both delivery modes.

## Tenant admission

Check registration once at each independent entry to a multitenant application, including incoming external Events, direct Stand work and App Queries with no underlying reads. Keep accepted signals and queries running after withdrawal. No membership cache. Preserve authorization and tenant scope.

## Tenant withdrawal

Remove by complete ID on TenantIndex. Keep registration via keep(). Support independently detachable asynchronous callbacks for actual additions and removals. Notify after successful changes, without waiting or propagating callback failures. Reuse server cancellation for pending and active subscriptions and stop direct Stand observers. Registration changes need no cross-node acknowledgements. Periodic reconciliation performs one bulk lookup of all relevant distinct IDs per nonempty pass, never per activation or update. Do not treat a failed lookup as withdrawal. Other nodes may observe withdrawal later or miss removal followed by immediate registration.

## Deferred work

Revisit the separate Protobuf optimization proposal after merge. Keep Any caching, model posting changes, repeated validation and history size optimizations outside this branch.
