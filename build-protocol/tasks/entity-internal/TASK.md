# Internal Entity state

The approved change replaces Entity visibility levels with the existing Proto options. The message's explicit `(internal_type)` setting takes precedence over the file's `(internal_all)` default. All Entity families are public by default. A build warning identifies every explicit legacy visibility setting in authored models, including `DEFAULT`, and explains the current option. Runtime ignores the legacy setting.

## Reads and updates

A handler's protected query and a typed subscriber can access an internal state in its serving Bounded Context. The public Stand, public read services, foreign handlers, and server-level App Query child reads cannot. Public Stand calls use their public entry point regardless of the caller. The protected query uses the Stand bound during handler invocation. Foreign typed state subscriptions fail at Application assembly. Public services use the existing unsupported-target statuses. Activation of a saved subscription with a newly internal target fails before acknowledgment. An authorized reader may cancel it.

Keep System Events identifying an internal Entity local, including dispatch reports and nested state updates. Outward Agent history omits such records from each returned page and preserves the storage cursor. A page may be empty and still have a continuation. Public domain Events keep their independent access rules.

## Handler declarations

A source build must reject unsupported handler decorators and signal inputs, even with cached generated metadata. Aggregates accept assignments and Event reactions. Process Managers and Agents additionally accept commanders. Projections accept subscriptions. Each standalone receiver accepts its declared role. Only subscriptions accept state arguments. Require exactly one primary decorator, diagnose unsupported declaration locations, and identify the class and method in errors.

Correct the one Orders and nine Projects Process Manager Event subscribers to reactions and verify real delivery. Mark only Orders Sku and Projects Person internal across the maintained examples. Update affected fixtures and user-facing references.

## Delivery

Implemented on `entity-internal` from official master `5fe41d61f`. Independent reviews covered handler validation, public API, documentation, and runtime behavior. The Projects delivery test posts Commands and checks the persisted state of all nine affected Process Managers. Both Node application builds and handler registry generation check imported application receivers. [Pull request and current checks](https://github.com/SpineEventEngine/spine-ts/pull/33/checks). [JVM runtime change](https://github.com/SpineEventEngine/core-jvm/pull/1769) · [JVM compiler warning](https://github.com/SpineEventEngine/core-jvm-compiler/pull/142)

## Legacy visibility build warning

Model generation reads Buf's descriptor source locations and reports each explicit `(entity).visibility` leaf in authored Proto, including `DEFAULT` and nested messages. The warning points to the exact file, line, and column and explains `(internal_type)` or `(internal_all)`. A successful standalone model cache record retains the warnings for unchanged builds. Application-local Proto generation uses the same descriptor reader for local sources. Comments and imports do not produce warnings. Focused proto-tools tests cover descriptor mapping, model generation and cache replay, and model-less application generation.

Root staged generation maps diagnostics through the live authored-source view, so warnings name the maintained Proto path instead of a temporary `.generated-*` directory. The warning states that legacy visibility is unsupported and ignored. Fixture dependency pins follow the current workspace package versions.
