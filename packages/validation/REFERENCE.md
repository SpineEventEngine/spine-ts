# Validation package reference

This reference records the runtime contract for `@spine-event-engine/validation`.
The [README](README.md) starts with the smallest application example.

## Entrypoints

- `validate(schema, message)` returns `ConstraintViolation[]` with internal
  diagnostic values. A direct call needs the generated root schema, not a
  linked application catalog. The same import works in Node.js ESM and browser
  bundles.
- `Validate.message(schema, message)` returns `MessageValidationResult` with
  `valid`, `violations`, and `error`. Invalid results include a `ValidationError`.
  The facade strips `fieldValue` and redacts all template placeholder values.
- `Validate.check(schema, message)` returns the same message when valid and
  throws `ValidationException` with `violations` and `asMessage()` when invalid.
- `Validate.createError(violations)` creates a `ValidationError` from supplied
  violations.
- `Violations.formatAll`, `formatMessage`, and `failurePath` render diagnostics.
- A direct `validate()` call raises `ValidationConfigurationError` for invalid
  option declarations. `Validate.message()` catches that error and throws
  `Error("Validation runtime failed.")`; `Validate.check()` uses the same facade.

## Set-once option

The `(set_once)` option remains in the Protobuf schema but has no runtime
enforcement. Validation does not reject a later change to a field marked
`(set_once)`.

## Additional rules

`ValidatorRegistry.add(schema, validator)` registers an object for the schema’s
fully qualified Protobuf type name. Equivalent descriptors use the same rules.
Registrations accumulate and apply to every validation of that schema. The
object's `validate(message, context)` returns an array of `DetectedViolation`
instances. `FieldViolation` takes a `TemplateString`, a relative `FieldPath`,
and an optional value. For a list or map, pass a single offending member.
Omit the value for a rule about the whole collection, such as its size.
`MessageViolation` takes a `TemplateString`. The
registry attaches the parent path and root type during conversion to
`ConstraintViolation`.

`ValidationContext.unresolvedTypeName(field)` returns the full type name for
an unresolved singular `Any` field, or `undefined`. It reads the lookup result
from the current traversal, including when a rule uses an equivalent field
descriptor. A failed validator is logged and contributes an
empty array. Other validators and built-in checks continue.
In `Validator 2 for X failed with TypeError.`, `2` is the registration number
for type `X`, counting from one. The number includes every call to
`ValidatorRegistry.add()` for `X`, including calls from the framework.
Built-in option checks such as `(required)` do not take a number. The log
omits the exception message because it can contain field values.

The internal `./spi/schema-rules` entrypoint exports `SchemaRules`. Core calls
`SchemaRules.register(onSchema)` once to install its convention callback. The
callback runs once per fully qualified type name, before validators for a root or recursively
checked nested message. `SchemaRules.supportsRequired(field)` and
`SchemaRules.checkRequiredValue(message, field)` implement the explicit
`(required)` rule. Core uses this rule for implicit IDs except for a present
integer wrapper holding zero.

Core recognizes Commands by the file name `commands.proto` or
`*_commands.proto` and Entity states by `(entity)`. For these messages the
first declared field is implicitly required if its type supports that rule.
An empty string ID fails. An integer ID can be `0`, including an integer
wrapper such as `Int32Value` with value `0`. An explicit `(required) = true`
on that wrapper rejects `0` as its default value. An explicit
`(required) = false` disables the implicit rule for that field.

The value check supports messages, enums, strings, bytes, lists and maps.
Generation separately restricts which types can serve as IDs. For example,
a list can be required but cannot serve as a Command target.

## Traversal and error paths

The package evaluates `(required)`, `(pattern)`, `(require)`, `(min)`, `(max)`,
`(range)`, `(when)`, `(distinct)`, `(validate)`, `(goes)`, and `(choice)`.
Nested validation follows `(validate)` on message, list, map, and known `Any`
values. An absent or default singular child is skipped. Present wrappers and
individual list and map entries are checked even at their default value.
Unknown `Any` types are allowed by the general rule. Field paths use
Proto names and omit list indexes and map keys. A required list or map with
one or more invalid members yields one violation at the collection field.

For a singular string, `(pattern)` skips the empty value. Use `(required)`
to reject it. For a list of strings, the pattern also applies to empty elements.
By default, the pattern matches the entire string. For example, `[0-9]{5}`
accepts `12345` and rejects `abc12345xyz`. Set `modifier.partial_match` to
allow a match within a longer string. A malformed expression is a configuration
error.

`(when)` uses the shared `@spine-event-engine/time` provider and compares
timestamps with nanosecond precision. Invalid input such as month 13 produces
a violation at the affected field. A broken clock or an invalid option
declaration is a runtime or configuration error.
