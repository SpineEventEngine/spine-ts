# Protobuf validation

`@spine-event-engine/validation` checks Protobuf messages against Spine field
options. It works in browsers and Node.js. This README is for application
developers; [REFERENCE.md](REFERENCE.md) records the detailed API for agents.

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

Use `Validate.message(schema, message)` when the result may leave a trusted
boundary. Its violations omit field values and replace every template
substitution with `[redacted]`. `Validate.check(schema, message)` throws
`ValidationException` for invalid input and otherwise returns the same message.

Additional schema-specific checks use `ValidatorRegistry.add(schema, validator)`:

```ts
import { create } from "@bufbuild/protobuf";
import { FieldPathSchema, TemplateStringSchema } from "@spine-event-engine/proto";
import { ModelNameSchema } from "@spine-event-engine/proto/agent";
import { FieldViolation, ValidatorRegistry } from "@spine-event-engine/validation";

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
```

Rules accumulate. A validator returns zero or more `FieldViolation` or
`MessageViolation` instances. The package checks nested messages selected by
`(validate)` and runs rules registered for their schemas. A validator failure
is logged and contributes no violations; the other checks continue.
