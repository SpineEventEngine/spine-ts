# Protobuf validation

`@spine-event-engine/validation` checks Protobuf messages against Spine field
options. It works in browsers and Node.js. See the [coding agent reference](REFERENCE.md)
for the available rules and error types.

## Install

This package is an experimental snapshot. Use the same snapshot for all Spine packages in an application.

```sh
pnpm add @spine-event-engine/validation@snapshot @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

## Checking a model name

In a Node.js ESM application or a browser bundle, import a generated schema and
pass the message to `validate`:

```ts
import { create } from "@bufbuild/protobuf";
import { validate } from "@spine-event-engine/validation";
import { ModelNameSchema } from "@spine-event-engine/proto/agent";

const name = create(ModelNameSchema, { value: "studio-plan" });
const violations = validate(ModelNameSchema, name);
```

An empty array means the message passed its declared checks. Each violation
contains the root Protobuf type, a field path, a message template, and sometimes
the offending value. Direct validation of a generated schema does not require
an application type catalog or a server runtime. Import `@spine-event-engine/core` when commands
or Entity states also need the framework's implicit first-field ID rule.

Core recognizes Commands by the file name `commands.proto` or
`*_commands.proto` and Entity states by `(entity)`. For these messages the
first declared field is implicitly required if its type supports that rule.
An empty string ID fails. An integer ID can be `0`, including an integer
wrapper such as `Int32Value` with value `0`. An explicit `(required) = true`
on that wrapper rejects `0` as its default value. An explicit
`(required) = false` disables the implicit rule for that field.

Use `Validate.message(schema, message)` when the result may leave a trusted
boundary. Its violations omit field values and replace every template
substitution with `[redacted]`. `Validate.check(schema, message)` throws
`ValidationException` for invalid input and otherwise returns the same message.

## Additional rules for one message type

`ModelName.value` declares `(required) = true`. The string `" studio-plan "`
passes that check. The following validator also rejects surrounding spaces.
Every subsequent validation of this type runs both checks.

```ts
import { create } from "@bufbuild/protobuf";
import { FieldPathSchema, TemplateStringSchema } from "@spine-event-engine/proto";
import { ModelNameSchema } from "@spine-event-engine/proto/agent";
import { FieldViolation, ValidatorRegistry, validate } from "@spine-event-engine/validation";

const spaced = create(ModelNameSchema, { value: " studio-plan " });
const before = validate(ModelNameSchema, spaced); // []

ValidatorRegistry.add(ModelNameSchema, {
  /**
   * Checks the spacing of one model name.
   */
  validate(name) {
    if (name.value.trim() === name.value) return [];
    return [
      new FieldViolation(
        create(TemplateStringSchema, { withPlaceholders: "Remove surrounding spaces." }),
        create(FieldPathSchema, { fieldName: ["value"] }),
      ),
    ];
  },
});

const after = validate(ModelNameSchema, spaced);
const path = after[0]?.fieldPath?.fieldName; // ["value"]
```

## Registration and failures

Rules accumulate. A validator returns zero or more `FieldViolation` or
`MessageViolation` instances. The package checks nested messages selected by
`(validate)` and runs rules registered for their schemas. An ordinary singular
child with all fields at their defaults is skipped. An explicit list or map
entry is checked even when it contains an empty message. A validator failure
is logged and contributes no violations. The other checks continue.
In `Validator 2 for X failed with TypeError.`, `2` is the registration number
for type `X`, counting from one. The number includes every call to
`ValidatorRegistry.add()` for `X`, including calls from the framework.
Built-in option checks such as `(required)` do not take a number. The log
omits the exception message because it can contain field values.
