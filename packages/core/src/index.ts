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

import {
  clone,
  create,
  createRegistry,
  equals,
  fromBinary,
  fromJsonString,
  getOption,
  hasOption,
  ScalarType,
  toBinary,
  toJsonString,
} from "@bufbuild/protobuf";
import type {
  DescField,
  DescFile,
  DescMessage,
  Message,
  MessageInitShape,
  MessageShape,
  Registry,
} from "@bufbuild/protobuf";
import type { GenExtension, GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { base64Decode, base64Encode } from "@bufbuild/protobuf/wire";
import {
  AnySchema,
  FileDescriptorProtoSchema,
  FieldMaskSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  OptionSchema,
  StringValueSchema,
  StructSchema,
  TimestampSchema,
  type Any,
  type FileOptions,
} from "@bufbuild/protobuf/wkt";
import { validate as validateWithSpine } from "@spine-event-engine/validation";
import { RegistryValidation } from "./validation/registry-validation.js";
import { files as applicationProtoFiles } from "#spine-application-proto";
import {
  ActorContextSchema,
  type Command,
  type CommandContext,
  CommandContextSchema,
  CommandIdSchema,
  CommandSchema,
  CommandContext_ScheduleSchema,
  Command_SystemPropertiesSchema,
  ConstraintViolationSchema,
  EmailAddressSchema,
  EnrichmentSchema,
  Enrichment_ContainerSchema,
  type Event,
  type Origin,
  type EventContext,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  FieldPathSchema,
  InternetDomainSchema,
  LocalDateSchema,
  LocalDateTimeSchema,
  LocalTimeSchema,
  MessageIdSchema,
  OriginSchema,
  RejectionEventContextSchema,
  TemplateStringSchema,
  TenantIdSchema,
  UserIdSchema,
  ValidationErrorSchema,
  VersionSchema,
  YearMonthSchema,
  ZoneIdSchema,
  ZonedDateTimeSchema,
  type_url_prefix,
  type ConstraintViolation,
  type ProtoModule,
  type ValidationError,
} from "@spine-event-engine/proto";

export { Time, type TimeProvider } from "./time/index.js";

/**
 * Generated application Query message type name to its paired Response type.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Generated companions augment this open type map.
export interface AppQueryResponses {}

/**
 * Resolves a generated application Query to its declared response message.
 *
 * @typeParam Query Generated application request message.
 */
export type AppQueryResponseFor<Query extends Message> =
  Query["$typeName"] extends keyof AppQueryResponses
    ? AppQueryResponses[Query["$typeName"]]
    : never;

export {
  EntityColumn,
  type EntityColumnDefinition,
  type EntityColumnDefinitionEntry,
  type EntityColumnOperator,
  type EntityColumnValue,
  type EntityColumnValueKind,
  type EntityColumns,
  type EntityComparison,
  type EntityEqualityOperator,
  type EntityOrderingOperator,
} from "./entity/entity-column.js";
export {
  EntityQuery,
  EntityQueryBuilder,
  Ordering,
  type EntityComparisonPredicate,
  type EntityGroup,
  type EntityQueryIdentifier,
  type EntityQueryPredicateFor,
  type EntityPredicate,
} from "./query/entity-query.js";

const EMPTY_VIOLATIONS: readonly [] = Object.freeze([]);
const REDACTED_VALIDATION_DETAIL = "[redacted]";
const VALIDATION_RUNTIME_FAILURE_MESSAGE = "Validation runtime failed.";
const TRANSITION_RULE_FAILURE_MESSAGE = "Transition validation rule failed.";
const REJECTION_CONSTRUCTOR = Symbol("RejectionThrowable");
const REJECTION_THROWABLES = new WeakSet<object>();

/**
 * Standard Protobuf `Any` prefix used when a file has no Spine type URL option.
 */
export const DEFAULT_TYPE_URL_PREFIX = "type.googleapis.com";

/**
 * Protobuf-ES schema shape accepted by the Spine TS type registry.
 */
export type MessageSchema = GenMessage<Message>;

/**
 * Nonempty tuple of schemas forming one message interface.
 */
type InterfaceSchemas = readonly [MessageSchema, ...MessageSchema[]];

/**
 * Extracts a member message shape from an interface schema tuple.
 *
 * @typeParam Schemas Nonempty tuple of member message schemas.
 */
type InterfaceMember<Schemas extends InterfaceSchemas> = MessageShape<Schemas[number]>;

/**
 * Secure random APIs used when creating framework signal identifiers.
 */
interface SecureRandomCrypto {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (bytes: Uint8Array) => Uint8Array;
}

declare const MESSAGE_INTERFACE_BRAND: unique symbol;
const MESSAGE_INTERFACE_TOKENS = new WeakSet<object>();

/**
 * Immutable nominal membership token for generated Protobuf message interfaces.
 *
 * The token preserves the concrete non-empty schema tuple used to define an
 * interface. Use {@link MessageInterfaces} to create a token with its `define`
 * factory and validate a runtime candidate with its `is` guard.
 *
 * @typeParam TInterface The object shape implemented by every member message.
 * @typeParam Schemas The concrete non-empty tuple of member schemas.
 */
export interface MessageInterface<TInterface extends object, Schemas extends InterfaceSchemas> {
  // prettier-ignore

  /**
   * Deduplicated immutable generated message schemas that belong to this interface.
   */
  readonly schemas: readonly [Schemas[number], ...Schemas[number][]];

  // prettier-ignore

  /**
   * Nominal compile-time association with the represented interface shape.
   */
  readonly [MESSAGE_INTERFACE_BRAND]: TInterface;
}

function dataProperty(value: object, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function indexedDataProperties(values: readonly unknown[]): unknown[] | undefined {
  const length = dataProperty(values, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 1_000)
    return undefined;
  const indexed: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    indexed.push(descriptor.value);
  }
  return indexed;
}

function descriptorTreeIncludes(roots: readonly unknown[], target: object): boolean {
  const initial = indexedDataProperties(roots);
  if (initial === undefined) return false;
  const pending = initial;
  const visited = new Set<object>();
  let entries = 0;
  while (pending.length > 0) {
    if (pending.length > 1_000 || entries > 10_000) return false;
    const value = pending.pop();
    entries += 1;
    if (value === target) return true;
    if (typeof value !== "object" || value === null || visited.has(value)) continue;
    visited.add(value);
    const nested = dataProperty(value, "nestedMessages");
    if (nested === undefined) continue;
    if (!Array.isArray(nested)) return false;
    const children = indexedDataProperties(nested);
    if (children === undefined || pending.length + children.length > 1_000) return false;
    pending.push(...children);
  }
  return false;
}

function isMessageSchema(value: unknown): value is MessageSchema {
  try {
    if (typeof value !== "object" || value === null) return false;
    const schema = value;
    const file = dataProperty(schema, "file");
    const proto = dataProperty(schema, "proto");
    if (
      dataProperty(schema, "kind") !== "message" ||
      typeof dataProperty(schema, "typeName") !== "string" ||
      typeof proto !== "object" ||
      proto === null ||
      dataProperty(proto, "$typeName") !== "google.protobuf.DescriptorProto" ||
      typeof file !== "object" ||
      file === null ||
      dataProperty(file, "kind") !== "file"
    )
      return false;
    const fileProto = dataProperty(file, "proto");
    const messages = dataProperty(file, "messages");
    return (
      typeof fileProto === "object" &&
      fileProto !== null &&
      dataProperty(fileProto, "$typeName") === "google.protobuf.FileDescriptorProto" &&
      Array.isArray(messages) &&
      descriptorTreeIncludes(messages, schema)
    );
  } catch {
    return false;
  }
}

/**
 * Creates and validates nominal generated message-interface tokens.
 */
export const MessageInterfaces: Readonly<{
  /**
   * Defines a nominal interface token from its member schemas.
   *
   * @typeParam TInterface Shape shared by member messages.
   * @typeParam Schemas Nonempty tuple of generated member schemas.
   * @param schemas Member schemas accepted by the interface shape.
   * @returns Immutable nominal interface token.
   */
  define<TInterface extends object, const Schemas extends InterfaceSchemas>(
    schemas: InterfaceMember<Schemas> extends TInterface ? Schemas : never,
  ): MessageInterface<TInterface, Schemas>;
  readonly is: (value: unknown) => value is MessageInterface<object, InterfaceSchemas>;
}> = Object.freeze({
  // prettier-ignore

  /**
   * Creates a nominal token from a non-empty tuple of generated message schemas.
   *
   * Every schema's message shape must implement `TInterface`. At runtime this
   * factory rejects empty and malformed membership, deduplicates it, then copies
   * and freezes the retained sequence. Factory availability is not an
   * authenticity boundary: use `is` when accepting a runtime token candidate.
   *
   * @typeParam TInterface The common object shape of all member messages.
   * @typeParam Schemas The concrete non-empty member-schema tuple.
   * @param schemas Generated message schemas belonging to the interface.
   * @returns A frozen nominal token with concrete schema membership.
   */
  define<TInterface extends object, const Schemas extends InterfaceSchemas>(
    schemas: InterfaceMember<Schemas> extends TInterface ? Schemas : never,
  ): MessageInterface<TInterface, Schemas> {
    if (schemas.length === 0) throw new Error("A message interface requires at least one schema.");
    const uniqueSchemas: MessageSchema[] = [];
    const seen = new Set<MessageSchema>();
    for (const schema of schemas as readonly unknown[]) {
      if (!isMessageSchema(schema)) {
        throw new TypeError("A message interface requires generated message schemas.");
      }
      if (!seen.has(schema)) {
        seen.add(schema);
        uniqueSchemas.push(schema);
      }
    }
    const token = Object.freeze({ schemas: Object.freeze(uniqueSchemas) });
    MESSAGE_INTERFACE_TOKENS.add(token);
    return token as unknown as MessageInterface<TInterface, Schemas>;
  },

  /**
   * Determines whether a value is the exact token instance created by this factory.
   *
   * Structural copies, prototype copies, serialized values, and hand-built
   * lookalikes are rejected even when they expose matching schema membership.
   *
   * @param value The runtime value to inspect.
   * @returns Whether `value` is a factory-created message-interface token.
   */
  is(value: unknown): value is MessageInterface<object, InterfaceSchemas> {
    return typeof value === "object" && value !== null && MESSAGE_INTERFACE_TOKENS.has(value);
  },
} as const);

/**
 * Structured result returned by {@link Validate.message}.
 */
export type MessageValidationResult =
  | {
      // prettier-ignore

      /**
       * The message satisfied all single-message validation constraints.
       */
      readonly valid: true;

      /**
       * Successful validation has no constraint violations.
       */
      readonly violations: readonly [];

      /**
       * Successful validation does not allocate a validation error message.
       */
      readonly error: undefined;
    }
  | {
      // prettier-ignore

      /**
       * The message failed a declared validation constraint.
       */
      readonly valid: false;

      /**
       * Invalid validation results always carry at least one constraint violation.
       */
      readonly violations: readonly [ConstraintViolation, ...ConstraintViolation[]];

      /**
       * Repo-local Spine validation error message for the violations.
       */
      readonly error: ValidationError;
    };

/**
 * Framework-owned state transition validation request.
 *
 * @typeParam Schema Generated schema shared by both state values.
 */
export interface TransitionValidationRequest<Schema extends MessageSchema = MessageSchema> {
  // prettier-ignore

  /**
   * Schema shared by the previous and proposed message states.
   */
  readonly schema: Schema;

  /**
   * Previous committed state, absent when creating a new state.
   */
  readonly previous: MessageShape<Schema> | undefined;

  /**
   * Proposed next state to validate before commit.
   */
  readonly next: MessageShape<Schema>;
}

/**
 * Rule adapter for stateful validation such as Spine `(set_once)`.
 *
 * @typeParam Schema Generated schema of the transition states.
 */
export interface TransitionValidationRule<Schema extends MessageSchema = MessageSchema> {
  // prettier-ignore

  /**
   * Returns transition-only constraint violations for the proposed state change.
   * @param request The previous and proposed state change.
   * @returns The constraint violations found by this rule.
   */
  validateTransition(request: TransitionValidationRequest<Schema>): readonly ConstraintViolation[];
}

/**
 * Structured result returned by {@link Validate.transition}.
 */
export type TransitionValidationResult = MessageValidationResult;

/**
 * Error thrown when a Protobuf message fails Spine single-message validation.
 */
export class ValidationException extends Error {
  // prettier-ignore

  /**
   * Constraint violations captured from the structured validation error.
   */
  readonly violations: readonly ConstraintViolation[];

  readonly #messageData: ValidationError;

  /**
   * Creates an exception from structured Spine validation error data.
   * @param messageData The validation error represented by this exception.
   */
  constructor(messageData: ValidationError) {
    super(
      `Message validation failed with ${String(messageData.constraintViolation.length)} violation(s).`,
    );
    this.name = "ValidationException";
    this.#messageData = messageData;
    this.violations = messageData.constraintViolation;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Returns the structured Spine `ValidationError` message data.
   * @returns The validation error message.
   */
  asMessage(): ValidationError {
    return this.#messageData;
  }
}

/**
 * Constructs a rejection after its generated message has been validated.
 *
 * @typeParam Schema Generated rejection message schema.
 * @param schema Schema used to snapshot the message.
 * @param messageData Validated rejection message.
 * @returns Nominal rejection throwable.
 */
let instantiateRejection: <Schema extends MessageSchema>(
  schema: Schema,
  messageData: MessageShape<Schema>,
) => RejectionThrowable<Schema>;

/**
 * A nominal domain rejection carrying its generated Protobuf message.
 *
 * @typeParam Schema Generated schema of the rejection message.
 */
export class RejectionThrowable<Schema extends MessageSchema = MessageSchema> extends Error {
  readonly #schema: Schema;

  readonly #messageData: MessageShape<Schema>;

  /**
   * Captures a validated rejection through the private factory token.
   *
   * @param schema Generated rejection message schema.
   * @param messageData Validated rejection message to snapshot.
   * @param token Token restricting construction to the factory.
   */
  private constructor(
    schema: Schema,
    messageData: MessageShape<Schema>,
    token: typeof REJECTION_CONSTRUCTOR,
  ) {
    super(`Rejected: ${schema.typeName}`);
    if (token !== REJECTION_CONSTRUCTOR) {
      throw new TypeError("RejectionThrowable must be created by its validated factory.");
    }
    this.name = "RejectionThrowable";
    this.#schema = schema;
    this.#messageData = RejectionThrowable.snapshot(schema, messageData);
    Object.setPrototypeOf(this, new.target.prototype);
    REJECTION_THROWABLES.add(this);
    Object.preventExtensions(this);
  }

  static {
    instantiateRejection = (schema, messageData) =>
      RejectionThrowable.instantiate(schema, messageData);
  }

  /**
   * Creates a typed rejection through the private constructor.
   *
   * @typeParam CreatedSchema Generated rejection message schema.
   * @param schema Schema used to snapshot the message.
   * @param messageData Validated rejection message.
   * @returns Nominal rejection throwable.
   */
  private static instantiate<CreatedSchema extends MessageSchema>(
    schema: CreatedSchema,
    messageData: MessageShape<CreatedSchema>,
  ): RejectionThrowable<CreatedSchema> {
    return new RejectionThrowable<CreatedSchema>(schema, messageData, REJECTION_CONSTRUCTOR);
  }

  /**
   * Returns the generated Protobuf-ES schema for the rejected domain signal.
   * @returns The rejection schema.
   */
  get schema(): Schema {
    return this.#schema;
  }

  /**
   * Returns a defensive clone of the snapshotted rejection message.
   * @returns The cloned rejection message.
   */
  get messageData(): MessageShape<Schema> {
    return RejectionThrowable.snapshot(this.#schema, this.#messageData);
  }

  /**
   * Returns a defensive clone matching Spine JVM's throwable contract.
   * @returns The cloned rejection message.
   */
  messageThrown(): MessageShape<Schema> {
    return RejectionThrowable.snapshot(this.#schema, this.#messageData);
  }

  /**
   * Creates a nominal throwable from a validated generated rejection message.
   * @typeParam Schema Generated rejection message schema.
   * @param schema The generated rejection schema.
   * @param input The rejection message fields.
   * @returns The validated nominal rejection throwable.
   */
  static create<Schema extends MessageSchema>(
    schema: Schema,
    input: MessageInitShape<Schema>,
  ): RejectionThrowable<Schema> {
    RejectionThrowable.assertSchema(schema);
    return instantiateRejection(schema, Validate.check(schema, create(schema, input)));
  }

  /**
   * Checks whether a value is a factory-created domain rejection throwable.
   * @param value The value to inspect.
   * @returns Whether the value is a trusted rejection throwable.
   */
  static is(value: unknown): value is RejectionThrowable {
    return typeof value === "object" && value !== null && REJECTION_THROWABLES.has(value);
  }

  /**
   * Validates that a schema is a top-level message from a rejection schema file.
   *
   * @param schema Candidate generated rejection schema.
   */
  private static assertSchema(schema: MessageSchema): void {
    const basename = schema.file.proto.name.split("/").at(-1);
    const rejectionSource =
      basename === "rejections.proto" || basename?.endsWith("_rejections.proto") === true;
    if (schema.parent !== undefined || !rejectionSource) {
      throw new TypeError(
        `Rejection schema "${schema.typeName}" must be a top-level message declared in a rejections.proto file.`,
      );
    }
  }

  /**
   * Copies a rejection message through its binary representation.
   *
   * @typeParam Schema Generated rejection message schema.
   * @param schema Schema used to encode and decode the message.
   * @param message Rejection message to copy.
   * @returns Independent message snapshot.
   */
  private static snapshot<Schema extends MessageSchema>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): MessageShape<Schema> {
    return fromBinary(schema, toBinary(schema, message));
  }
}

/**
 * Validates Spine messages and proposed state transitions.
 */
export const Validate = {
  // prettier-ignore

  /**
   * Creates a repo-local validation error from constraint violations.
   * @param violations The violations to include.
   * @returns The validation error.
   */
  createError(violations: readonly ConstraintViolation[]): ValidationError {
    return ValidationResults.error(violations);
  },

  /**
   * Validates one Protobuf message through the Spine TS validation facade.
   * @typeParam Schema Generated schema of the message being validated.
   * @param schema The message schema.
   * @param message The message to validate.
   * @returns The sanitized validation result.
   * @throws Error if the validator or its configuration fails.
   */
  message<Schema extends MessageSchema>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): MessageValidationResult {
    try {
      return ValidationResults.from(
        [
          ...validateWithSpine(
            schema,
            RegistryValidation.view(schema, message) as MessageShape<Schema>,
          ),
          ...RegistryValidation.collect(schema, message, KnownTypes.instance()),
        ].map((violation) => ValidationResults.violation(violation)),
      );
    } catch {
      throw new Error(VALIDATION_RUNTIME_FAILURE_MESSAGE);
    }
  },

  /**
   * Validates one Protobuf message and throws for constraint violations.
   * @typeParam Schema Generated schema of the message being validated.
   * @param schema The message schema.
   * @param message The message to validate.
   * @returns The validated message.
   * @throws ValidationException for field constraints, or Error for validator failures.
   */
  check<Schema extends MessageSchema>(
    schema: Schema,
    message: MessageShape<Schema>,
  ): MessageShape<Schema> {
    const result = Validate.message(schema, message);
    if (!result.valid) throw new ValidationException(result.error);
    return message;
  },

  /**
   * Validates a previous/next state pair with framework-owned transition rules.
   * @typeParam Schema Generated schema shared by both states.
   * @param request The state transition.
   * @param rules The rules to apply.
   * @returns The sanitized transition result.
   */
  transition<Schema extends MessageSchema>(
    request: TransitionValidationRequest<Schema>,
    rules: readonly TransitionValidationRule<Schema>[] = [],
  ): TransitionValidationResult {
    const violations: ConstraintViolation[] = [];
    for (const rule of rules) {
      try {
        violations.push(
          ...rule
            .validateTransition(request)
            .map((violation) => ValidationResults.violation(violation)),
        );
      } catch {
        violations.push(
          ValidationResults.failure(request.schema.typeName, TRANSITION_RULE_FAILURE_MESSAGE),
        );
      }
    }
    return ValidationResults.from(violations);
  },
} as const;
Object.freeze(Validate);

/**
 * Options for registering a schema in a {@link TypeRegistry}.
 */
export interface RegisterTypeOptions {
  // prettier-ignore

  /**
   * Explicit type URL for precomputed/generated metadata.
   *
   * Most callers should omit this and let the registry derive the URL from the
   * schema file's Spine `type_url_prefix` option.
   */
  readonly typeUrl?: string;
}

/**
 * Descriptor-backed metadata for a registered Protobuf message schema.
 *
 * @typeParam Schema Generated schema represented by this metadata.
 */
export interface TypeMetadata<Schema extends MessageSchema = MessageSchema> {
  // prettier-ignore

  /**
   * Fully qualified Protobuf message name, without a leading dot.
   */
  readonly fullTypeName: Schema["typeName"];

  /**
   * Canonical type URL used in `google.protobuf.Any` and Spine routing.
   */
  readonly typeUrl: string;

  /**
   * Generated Protobuf-ES schema for this message.
   */
  readonly schema: Schema;

  /**
   * Alias for the schema as the Protobuf-ES message descriptor.
   */
  readonly descriptor: Schema;

  /**
   * File descriptor that declared the message.
   */
  readonly fileDescriptor: GenFile;

  /**
   * Protobuf file name with the `.proto` suffix restored.
   */
  readonly fileName: string;

  /**
   * Prefix that produced {@link TypeMetadata.typeUrl}.
   */
  readonly typeUrlPrefix: string;

  /**
   * First declared field, preserving Protobuf source declaration order.
   */
  readonly firstField: DescField | undefined;

  /**
   * First declared field name, when the descriptor exposes one.
   */
  readonly firstFieldName: string | undefined;

  /**
   * Checks whether a file option is set on this schema's file descriptor.
   * @typeParam Value Value type declared by the option extension.
   * @param option The file option extension.
   * @returns Whether the option is present.
   */
  hasFileOption<Value>(option: FileOptionExtension<Value>): boolean;

  /**
   * Reads a file option from this schema's file descriptor.
   * @typeParam Value Value type declared by the option extension.
   * @param option The file option extension.
   * @returns The extension value.
   */
  getFileOption<Value>(option: FileOptionExtension<Value>): Value;
}

/**
 * Protobuf extension descriptor whose extendee is `google.protobuf.FileOptions`.
 *
 * @typeParam Value Value type stored by this file option.
 */
export type FileOptionExtension<Value = unknown> = GenExtension<FileOptions, Value>;

/**
 * Read-only lookup surface for a registry whose registrations are already fixed.
 */
export interface TypeRegistryLookup {
  // prettier-ignore

  /**
   * Finds metadata by fully qualified Protobuf type name.
   * @param fullTypeName The Protobuf type name.
   * @returns Matching metadata, if registered.
   */
  findByFullName(fullTypeName: string): TypeMetadata | undefined;

  /**
   * Finds metadata by canonical type URL.
   * @param typeUrl The canonical type URL.
   * @returns Matching metadata, if registered.
   */
  findByTypeUrl(typeUrl: string): TypeMetadata | undefined;

  /**
   * Finds metadata by generated schema identity.
   * @typeParam Schema Generated schema used as the lookup key.
   * @param schema The generated message schema.
   * @returns Matching metadata, if registered.
   */
  findBySchema<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema> | undefined;

  /**
   * Gets metadata by fully qualified Protobuf type name or throws a descriptive error.
   * @param fullTypeName The Protobuf type name.
   * @returns The registered metadata.
   */
  getByFullName(fullTypeName: string): TypeMetadata;

  /**
   * Gets metadata by canonical type URL or throws a descriptive error.
   * @param typeUrl The canonical type URL.
   * @returns The registered metadata.
   */
  getByTypeUrl(typeUrl: string): TypeMetadata;

  /**
   * Gets metadata by generated schema identity or throws a descriptive error.
   * @typeParam Schema Generated schema used as the lookup key.
   * @param schema The generated message schema.
   * @returns The registered metadata.
   */
  getBySchema<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema>;

  /**
   * Returns all registered metadata in registration order.
   * @returns The registered metadata entries.
   */
  list(): readonly TypeMetadata[];
}

/**
 * Options for deriving a schema type URL.
 */
export interface DeriveTypeUrlOptions {
  // prettier-ignore

  /**
   * Prefix used when the schema file has no Spine `type_url_prefix` option.
   * Trailing `/` separators are removed; empty or whitespace-containing values
   * are rejected with `TypeError`.
   */
  readonly fallbackPrefix?: string;
}

/**
 * Options for semantic validation at a signal-envelope boundary.
 */
export interface SignalValidationOptions {
  // prettier-ignore

  /**
   * Validate the enclosed domain signal before serialization.
   *
   * Validation is enabled by default. Set this to `false` only for messages
   * already validated by a trusted caller.
   */
  readonly validate?: boolean;
}

/**
 * Input for creating a generated Spine `Command` envelope from a domain message.
 *
 * @typeParam Schema Generated schema of the enclosed domain command.
 */
export interface PackCommandInput<
  Schema extends MessageSchema = MessageSchema,
> extends SignalValidationOptions {
  // prettier-ignore

  /**
   * Caller-supplied generated command context.
   */
  readonly context: CommandContext;

  /**
   * Schema of the enclosed domain command message.
   */
  readonly schema: Schema;

  /**
   * Already-built domain command message to validate and pack.
   */
  readonly message: MessageShape<Schema>;
}

/**
 * Input for creating a generated Spine `Event` envelope from a domain message.
 *
 * @typeParam Schema Generated schema of the enclosed domain event.
 */
export interface PackEventInput<
  Schema extends MessageSchema = MessageSchema,
> extends SignalValidationOptions {
  // prettier-ignore

  /**
   * Caller-supplied generated event context.
   */
  readonly context: EventContext;

  /**
   * Schema of the enclosed domain event message.
   */
  readonly schema: Schema;

  /**
   * Already-built domain event message to validate and pack.
   */
  readonly message: MessageShape<Schema>;
}

/**
 * Derives canonical Spine type URLs and validates explicit URLs.
 */
export const TypeUrl = {
  // prettier-ignore

  /**
   * Calculates the deterministic type URL for a Protobuf-ES message schema.
   * @param schema The message schema.
   * @param options The fallback options.
   * @returns The canonical type URL.
   */
  from(schema: MessageSchema, options: DeriveTypeUrlOptions = {}): string {
    return `${TypeUrl.prefix(schema, options.fallbackPrefix).replace(/\/+$/u, "")}/${schema.typeName}`;
  },

  /**
   * Returns the type URL prefix that applies to a schema.
   * @param schema The message schema.
   * @param fallbackPrefix The fallback prefix.
   * @returns The canonical prefix.
   */
  prefix(schema: MessageSchema, fallbackPrefix: string = DEFAULT_TYPE_URL_PREFIX): string {
    if (hasOption(schema.file, type_url_prefix)) return getOption(schema.file, type_url_prefix);
    const normalizedFallbackPrefix = fallbackPrefix.replace(/\/+$/u, "");
    if (normalizedFallbackPrefix.length === 0 || /\s/u.test(normalizedFallbackPrefix)) {
      throw new TypeError("Fallback type URL prefix must be non-empty and contain no whitespace.");
    }
    return normalizedFallbackPrefix;
  },

  /**
   * Resolves an explicit or derived type URL for a schema registration.
   * @param schema The message schema.
   * @param explicitTypeUrl The explicit type URL.
   * @returns The resolved type URL.
   */
  resolve(schema: MessageSchema, explicitTypeUrl: string | undefined): string {
    if (explicitTypeUrl === undefined) return TypeUrl.from(schema);
    TypeUrl.validate(schema, explicitTypeUrl);
    return explicitTypeUrl;
  },

  /**
   * Validates an explicit type URL for a schema registration.
   * @param schema The message schema.
   * @param typeUrl The type URL to validate.
   */
  validate(schema: MessageSchema, typeUrl: string): void {
    const expectedSuffix = `/${schema.typeName}`;
    const prefix = typeUrl.slice(0, typeUrl.length - expectedSuffix.length);
    if (!typeUrl.endsWith(expectedSuffix) || prefix.length === 0) {
      throw new Error(
        `Explicit type URL "${typeUrl}" must have the form "<prefix>/${schema.typeName}".`,
      );
    }
  },
} as const;
Object.freeze(TypeUrl);

/**
 * Packs and unpacks Protobuf messages in `google.protobuf.Any` envelopes.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Static overloads mirror the JVM utility API.
export class AnyPacker {
  /**
   * Creates no public instances of this utility class.
   */
  private constructor() {
    throw new Error("AnyPacker cannot be constructed.");
  }

  /**
   * Returns an existing `Any` unchanged.
   * @param packed Existing packed message.
   * @returns The same message instance.
   */
  static pack(packed: Any): Any;

  /**
   * Packs a message, including its unknown binary fields.
   * @typeParam Schema Generated schema of the enclosed message.
   * @param schema Generated message schema.
   * @param message Message to pack.
   * @returns Packed Any message.
   */
  static pack<Schema extends MessageSchema>(schema: Schema, message: MessageShape<Schema>): Any;

  /**
   * Packs a typed message or returns an existing Any unchanged.
   * @param schemaOrPacked Generated schema or existing Any message.
   * @param message Message to pack when a schema is supplied.
   * @returns Packed Any message.
   */
  static pack(schemaOrPacked: MessageSchema | Any, message?: Message): Any {
    if ("$typeName" in schemaOrPacked) return schemaOrPacked;
    if (message === undefined) throw new TypeError("AnyPacker.pack requires a message.");
    const schema = schemaOrPacked;
    if (schema.typeName === AnySchema.typeName && message.$typeName === AnySchema.typeName)
      return message as Any;
    return create(AnySchema, {
      typeUrl: TypeUrl.from(schema),
      value: toBinary(schema, message),
    });
  }

  /**
   * Unpacks an `Any` using the catalog entry for its exact type URL.
   * @param packed The packed message.
   * @returns The decoded message.
   */
  static unpack(packed: Any): Message;

  /**
   * Unpacks an `Any` when its type URL exactly matches the requested schema.
   * @typeParam Schema Generated schema expected in the envelope.
   * @param packed The packed message.
   * @param schema The expected schema.
   * @returns The decoded message.
   */
  static unpack<Schema extends MessageSchema>(packed: Any, schema: Schema): MessageShape<Schema>;

  /**
   * Decodes the selected catalog or caller-supplied schema.
   * @param packed The packed message.
   * @param schema The optional expected schema.
   * @returns The decoded message.
   */
  static unpack(packed: Any, schema?: MessageSchema): Message {
    if (schema === undefined) {
      const metadata = KnownTypes.instance().findByTypeUrl(packed.typeUrl);
      if (metadata === undefined)
        throw new TypeError(`Unregistered Any type URL "${packed.typeUrl}".`);
      return fromBinary(metadata.schema, packed.value);
    }
    if (packed.typeUrl !== TypeUrl.from(schema)) {
      throw new TypeError(
        `Expected Any type URL "${TypeUrl.from(schema)}", got "${packed.typeUrl}".`,
      );
    }
    return fromBinary(schema, packed.value);
  }

  /**
   * Decodes a catalog-known `Any`, returning `undefined` for unknown URLs or malformed bytes.
   * @param packed Packed message to decode, or absent message.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack(packed: Any | undefined): Message | undefined;

  /**
   * Decodes a matching `Any`, returning `undefined` for mismatch or malformed bytes.
   * @typeParam Schema Expected generated message schema.
   * @param packed Packed message to decode, or absent message.
   * @param schema Expected message schema.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack<Schema extends MessageSchema>(
    packed: Any | undefined,
    schema: Schema,
  ): MessageShape<Schema> | undefined;

  /**
   * Decodes the selected catalog or caller-supplied schema when possible.
   * @param packed Packed message to decode, or absent message.
   * @param schema Optional expected schema.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack(packed: Any | undefined, schema?: MessageSchema): Message | undefined {
    if (packed === undefined) return undefined;
    if (schema === undefined) {
      schema = KnownTypes.instance().findByTypeUrl(packed.typeUrl)?.schema;
      if (schema === undefined) return undefined;
    } else if (packed.typeUrl !== TypeUrl.from(schema)) return undefined;
    try {
      return fromBinary(schema, packed.value);
    } catch {
      return undefined;
    }
  }
}
Object.freeze(AnyPacker);

/**
 * Converts one value to and from its stable string representation.
 *
 * @typeParam T Runtime value type converted by this stringifier.
 */
export interface Stringifier<T> {
  // prettier-ignore

  /**
   * Restores a value from its string representation.
   * @param value The stored string.
   * @returns The restored value.
   */
  fromString(value: string): T;

  /**
   * Converts a value to its string representation.
   * @param value The value to convert.
   * @returns The stored string.
   */
  toString(value: T): string;
}

const RegistrySources = Object.freeze({
  /**
   * Resolves a fixed or late-bound Protobuf descriptor registry.
   *
   * @param source Registry value or provider.
   * @returns The current registry, if available.
   */
  current(source: Registry | undefined | (() => Registry | undefined)): Registry | undefined {
    return typeof source === "function" ? source() : source;
  },
});

/**
 * Creates reversible compact Proto JSON conversion for a generated message.
 *
 * @typeParam Schema Generated schema used for conversion.
 * @param schema Message schema used for Proto JSON.
 * @param registrySource Registry or late-bound registry for expanding packed Any messages.
 * @returns Schema-bound stringifier.
 */
function defaultMessageStringifier<Schema extends MessageSchema>(
  schema: Schema,
  registrySource: Registry | undefined | (() => Registry | undefined),
): Stringifier<MessageShape<Schema>> {
  return Object.freeze({
    /**
     * Parses compact Proto JSON and restores each original Any type URL.
     *
     * @param value Compact Proto JSON text.
     * @returns Parsed generated message.
     */
    fromString(value: string): MessageShape<Schema> {
      const registry = RegistrySources.current(registrySource);
      const options = registry === undefined ? undefined : { registry };
      const message = fromJsonString(schema, value, options);
      AnyJsonUrls.restore(schema, message, JSON.parse(value), registry);
      return message;
    },

    /**
     * Serializes a generated message as compact Proto JSON.
     *
     * @param value Generated message to serialize.
     * @returns Compact Proto JSON text.
     */
    toString(value: MessageShape<Schema>): string {
      const registry = RegistrySources.current(registrySource);
      return registry === undefined
        ? toJsonString(schema, value)
        : toJsonString(schema, value, { registry });
    },
  });
}

const AnyJsonUrls = Object.freeze({
  /**
   * WKT payloads represented under an Any JSON `value` key.
   */
  customJsonTypes: new Set([
    "google.protobuf.Any",
    "google.protobuf.Timestamp",
    "google.protobuf.Duration",
    "google.protobuf.FieldMask",
    "google.protobuf.Struct",
    "google.protobuf.Value",
    "google.protobuf.ListValue",
    "google.protobuf.DoubleValue",
    "google.protobuf.FloatValue",
    "google.protobuf.Int64Value",
    "google.protobuf.UInt64Value",
    "google.protobuf.Int32Value",
    "google.protobuf.UInt32Value",
    "google.protobuf.BoolValue",
    "google.protobuf.StringValue",
    "google.protobuf.BytesValue",
  ]),

  /**
   * Restores original Any URLs by following real Protobuf message fields.
   *
   * @param schema Current message descriptor.
   * @param message Decoded current message.
   * @param json Corresponding Proto JSON value.
   * @param registry Descriptor registry for packed messages.
   * @returns Whether any URL in this message changed.
   */
  restore(schema: DescMessage, message: Message, json: unknown, registry?: Registry): boolean {
    if (typeof json !== "object" || json === null || Array.isArray(json)) return false;
    const source = json as Record<string, unknown>;
    if (schema.typeName === AnySchema.typeName) return this.any(message as Any, source, registry);
    if (
      ["google.protobuf.Struct", "google.protobuf.Value", "google.protobuf.ListValue"].includes(
        schema.typeName,
      )
    )
      return false;
    let changed = false;
    for (const field of schema.fields) {
      const value = source[field.jsonName] ?? source[field.name];
      if (value === undefined) continue;
      changed = this.field(field, message, value, registry) || changed;
    }
    return changed;
  },

  /**
   * Restores one Any and descends into its parsed packed payload.
   * @param message Decoded Any message.
   * @param source Its Proto JSON value.
   * @param registry Descriptor registry for the payload.
   * @returns Whether its URL or nested payload changed.
   */
  any(message: Any, source: Record<string, unknown>, registry?: Registry): boolean {
    const typeUrl = source["@type"];
    if (typeof typeUrl !== "string") return false;
    const changedUrl = message.typeUrl !== typeUrl;
    message.typeUrl = typeUrl;
    const schema = registry?.getMessage(typeUrl.slice(typeUrl.lastIndexOf("/") + 1));
    if (schema === undefined) return changedUrl;
    const payload = fromBinary(schema, message.value);
    const json = this.customJsonTypes.has(schema.typeName) ? source.value : source;
    const changedPayload = this.restore(schema, payload, json, registry);
    if (changedPayload) message.value = toBinary(schema, payload);
    return changedUrl || changedPayload;
  },

  /**
   * Restores nested message, list, map, or selected oneof field values.
   * @param field Current message field descriptor.
   * @param parent Decoded parent message.
   * @param json Corresponding field JSON.
   * @param registry Descriptor registry for packed messages.
   * @returns Whether any nested URL changed.
   */
  field(field: DescField, parent: Message, json: unknown, registry?: Registry): boolean {
    const value = this.selected(field, parent);
    if (value === undefined) return false;
    if (field.fieldKind === "message")
      return this.restore(field.message, value as Message, json, registry);
    if (field.fieldKind === "list" && field.listKind === "message" && Array.isArray(json))
      return json
        .map((item, index) => {
          const nested = (value as Message[])[index];
          return nested === undefined ? false : this.restore(field.message, nested, item, registry);
        })
        .some(Boolean);
    if (
      field.fieldKind === "map" &&
      field.mapKind === "message" &&
      typeof json === "object" &&
      json !== null
    )
      return Object.entries(json)
        .map(([key, item]) => {
          const nested = (value as Record<string, Message>)[key];
          return nested === undefined ? false : this.restore(field.message, nested, item, registry);
        })
        .some(Boolean);
    return false;
  },

  /**
   * Returns a field's decoded value, respecting oneof cases.
   * @param field Field descriptor.
   * @param parent Decoded parent message.
   * @returns Selected value, if set.
   */
  selected(field: DescField, parent: Message): unknown {
    const source = parent as Record<string, unknown>;
    if (field.oneof === undefined) return source[field.localName];
    const oneof = source[field.oneof.localName] as { case: string; value: unknown } | undefined;
    return oneof?.case === field.localName ? oneof.value : undefined;
  },
});

const FieldStringifiers = Object.freeze({
  /**
   * Returns reversible conversion for one singular message, enum, or scalar field.
   *
   * @param field Generated descriptor of the field.
   * @param messageStringifier Resolves conversion for message-valued fields.
   * @returns Stringifier for the field's runtime value.
   */
  create(
    field: DescField,
    messageStringifier: (schema: MessageSchema) => Stringifier<unknown>,
  ): Stringifier<unknown> {
    switch (field.fieldKind) {
      case "message":
        return messageStringifier(field.message as MessageSchema);
      case "enum":
        return this.enum(field);
      case "scalar":
        return this.scalar(field);
      case "list":
      case "map":
        throw new Error("Stringifiers support only singular Protobuf fields.");
    }
  },

  /**
   * Creates enum conversion using declared names and valid numeric values.
   *
   * @param field Generated enum field descriptor.
   * @returns Reversible enum stringifier.
   */
  enum(field: Extract<DescField, { fieldKind: "enum" }>): Stringifier<unknown> {
    return Object.freeze({
      /**
       * Parses a declared enum name or valid integer text.
       *
       * @param value Enum name or canonical numeric text.
       * @returns Enum numeric value.
       */
      fromString(value: string): unknown {
        const named = field.enum.values.find((candidate) => candidate.name === value);
        return (
          named?.number ??
          Number(FieldStringifiers.integerText(value, -(2n ** 31n), 2n ** 31n - 1n))
        );
      },

      /**
       * Formats an enum number as its declared name or integer text.
       *
       * @param value Valid enum numeric value.
       * @returns Declared name when available, otherwise numeric text.
       */
      toString(value: unknown): string {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          throw new TypeError("Enum field value must be an integer number.");
        }
        const number = FieldStringifiers.integerValue(
          value,
          -(2n ** 31n),
          2n ** 31n - 1n,
          "number",
        );
        return field.enum.value[Number(number)]?.name ?? number.toString();
      },
    });
  },

  /**
   * Returns conversion and range rules for a Protobuf scalar field.
   *
   * @param field Generated scalar field descriptor.
   * @returns Reversible scalar stringifier.
   */
  scalar(field: Extract<DescField, { fieldKind: "scalar" }>): Stringifier<unknown> {
    switch (field.scalar) {
      case ScalarType.STRING:
        return this.string;
      case ScalarType.BOOL:
        return this.boolean;
      case ScalarType.BYTES:
        return this.bytes;
      case ScalarType.DOUBLE:
        return this.number;
      case ScalarType.FLOAT:
        return this.float;
      case ScalarType.INT32:
      case ScalarType.SFIXED32:
      case ScalarType.SINT32:
        return this.integer(-(2n ** 31n), 2n ** 31n - 1n, "number");
      case ScalarType.FIXED32:
      case ScalarType.UINT32:
        return this.integer(0n, 2n ** 32n - 1n, "number");
      case ScalarType.INT64:
      case ScalarType.SFIXED64:
      case ScalarType.SINT64:
        return this.integer(-(2n ** 63n), 2n ** 63n - 1n, field.longAsString ? "string" : "bigint");
      case ScalarType.FIXED64:
      case ScalarType.UINT64:
        return this.integer(0n, 2n ** 64n - 1n, field.longAsString ? "string" : "bigint");
    }
  },

  string: Object.freeze({
    /**
     * Accepts a string field without changing its text.
     *
     * @param value Stored string text.
     * @returns The same string value.
     */
    fromString(value: string): unknown {
      return value;
    },

    /**
     * Checks and returns a string field value.
     *
     * @param value Runtime string field value.
     * @returns The same string text.
     */
    toString(value: unknown): string {
      if (typeof value !== "string") throw new TypeError("Field value must be a string.");
      return value;
    },
  }),

  boolean: Object.freeze({
    /**
     * Parses canonical boolean text.
     *
     * @param value Text required to be `true` or `false`.
     * @returns Decoded boolean value.
     */
    fromString(value: string): unknown {
      if (value === "true") return true;
      if (value === "false") return false;
      throw new Error("Field value must be a canonical boolean.");
    },

    /**
     * Formats a boolean as canonical text.
     *
     * @param value Runtime boolean field value.
     * @returns `true` or `false`.
     */
    toString(value: unknown): string {
      if (typeof value !== "boolean") throw new TypeError("Field value must be a boolean.");
      return value ? "true" : "false";
    },
  }),

  bytes: Object.freeze({
    /**
     * Decodes a canonical standard-base64 byte field.
     *
     * @param value Canonical base64 text.
     * @returns Decoded bytes.
     */
    fromString(value: string): unknown {
      let decoded: Uint8Array;
      try {
        decoded = base64Decode(value);
      } catch {
        throw new Error("Field value must be canonical base64.");
      }
      if (base64Encode(decoded, "std") !== value) {
        throw new Error("Field value must be canonical base64.");
      }
      return decoded;
    },

    /**
     * Encodes a byte field as standard base64.
     *
     * @param value Runtime byte array.
     * @returns Canonical base64 text.
     */
    toString(value: unknown): string {
      if (!(value instanceof Uint8Array)) {
        throw new TypeError("Field value must be a byte array.");
      }
      return base64Encode(value, "std");
    },
  }),

  number: Object.freeze({
    /**
     * Parses canonical finite numeric text, preserving negative zero.
     *
     * @param value Canonical finite number text.
     * @returns Parsed finite number.
     */
    fromString(value: string): unknown {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error("Field value must be a finite number.");
      const canonical = Object.is(parsed, -0) ? "-0" : String(parsed);
      if (canonical !== value) throw new Error("Field value must be a canonical number.");
      return parsed;
    },

    /**
     * Formats a finite number canonically, preserving negative zero.
     *
     * @param value Runtime finite number.
     * @returns Canonical numeric text.
     */
    toString(value: unknown): string {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError("Field value must be a finite number.");
      }
      return Object.is(value, -0) ? "-0" : String(value);
    },
  }),

  float: Object.freeze({
    /**
     * Parses canonical binary32 text and rejects values outside its range.
     *
     * @param value Canonical binary32 number text.
     * @returns Rounded binary32 number.
     */
    fromString(value: string): unknown {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error("Field value must be a finite number.");
      const restored = Math.fround(parsed);
      if (!Number.isFinite(restored)) {
        throw new Error("Field value is outside the float32 range.");
      }
      if (FieldStringifiers.floatText(restored) !== value) {
        throw new Error("Field value must be a canonical float32 number.");
      }
      return restored;
    },

    /**
     * Converts a finite number to canonical binary32 text.
     *
     * @param value Runtime finite number.
     * @returns Canonical binary32 number text.
     */
    toString(value: unknown): string {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError("Field value must be a finite number.");
      }
      const normalized = Math.fround(value);
      if (!Number.isFinite(normalized)) {
        throw new Error("Field value is outside the float32 range.");
      }
      return FieldStringifiers.floatText(normalized);
    },
  }),

  /**
   * Finds the shortest decimal text that round-trips to a binary32 value.
   *
   * @param value Finite binary32 number to format.
   * @returns Canonical short decimal text.
   */
  floatText(value: number): string {
    if (Object.is(value, -0)) return "-0";
    if (value === 0) return "0";
    for (let precision = 1; precision <= 9; precision += 1) {
      const candidate = String(Number(value.toPrecision(precision)));
      if (Object.is(Math.fround(Number(candidate)), value)) return candidate;
    }
    throw new Error("Unable to format the float32 field value.");
  },

  /**
   * Creates range-checked integer conversion for a declared runtime representation.
   *
   * @param min Smallest integer accepted by the field.
   * @param max Largest integer accepted by the field.
   * @param representation Runtime number, bigint, or string representation.
   * @returns Reversible bounded integer stringifier.
   */
  integer(
    min: bigint,
    max: bigint,
    representation: "number" | "bigint" | "string",
  ): Stringifier<unknown> {
    return Object.freeze({
      /**
       * Parses bounded canonical integer text into the declared runtime form.
       *
       * @param value Canonical integer text.
       * @returns Number, bigint, or string required by the field.
       */
      fromString(value: string): unknown {
        const restored = FieldStringifiers.integerText(value, min, max);
        switch (representation) {
          case "number":
            return Number(restored);
          case "bigint":
            return restored;
          case "string":
            return restored.toString();
        }
      },

      /**
       * Checks a runtime integer and formats it as canonical decimal text.
       *
       * @param value Integer in the field's runtime representation.
       * @returns Canonical decimal text.
       */
      toString(value: unknown): string {
        const restored = FieldStringifiers.integerValue(value, min, max, representation);
        return restored.toString();
      },
    });
  },

  /**
   * Parses canonical decimal integer text within the field's bounds.
   *
   * @param value Canonical integer text.
   * @param min Smallest allowed integer.
   * @param max Largest allowed integer.
   * @returns Parsed bounded integer.
   */
  integerText(value: string, min: bigint, max: bigint): bigint {
    if (!/^(?:0|-?[1-9]\d*)$/u.test(value)) {
      throw new Error("Field value must be a canonical integer.");
    }
    const restored = BigInt(value);
    if (restored < min || restored > max) {
      const kind = min === 0n && max === 2n ** 64n - 1n ? "uint64" : "declared integer";
      throw new Error(`Field value is outside the ${kind} range.`);
    }
    return restored;
  },

  /**
   * Converts a runtime integer to bigint after representation and range checks.
   *
   * @param value Integer value to validate.
   * @param min Smallest allowed integer.
   * @param max Largest allowed integer.
   * @param representation Required runtime representation.
   * @returns Bounded bigint value.
   */
  integerValue(
    value: unknown,
    min: bigint,
    max: bigint,
    representation: "number" | "bigint" | "string",
  ): bigint {
    let converted: bigint;
    if (representation === "string") {
      if (typeof value !== "string") throw new TypeError("Field value must be an integer string.");
      converted = this.integerText(value, min, max);
    } else if (representation === "bigint" && typeof value === "bigint") {
      converted = value;
    } else if (
      representation === "number" &&
      typeof value === "number" &&
      Number.isSafeInteger(value)
    ) {
      converted = BigInt(value);
    } else {
      throw new TypeError("Field value must be an integer.");
    }
    if (converted < min || converted > max) {
      const kind = min === 0n && max === 2n ** 64n - 1n ? "uint64" : "declared integer";
      throw new Error(`Field value is outside the ${kind} range.`);
    }
    return converted;
  },
});

/**
 * Supplies reversible default stringifiers for generated Protobuf messages.
 */
export const Stringifiers = {
  // prettier-ignore

  /**
   * Creates the default compact Proto JSON stringifier for a message schema.
   * @typeParam Schema Generated schema used for Proto JSON conversion.
   * @param schema The generated message schema.
   * @returns A reversible schema-bound stringifier.
   */
  forMessage<Schema extends MessageSchema>(schema: Schema): Stringifier<MessageShape<Schema>> {
    return defaultMessageStringifier(schema, () => KnownTypes.descriptors());
  },

  /**
   * Creates a reversible stringifier for one supported singular field.
   *
   * Scalar, bytes, enum, and message fields are supported. Numeric text is
   * canonical, finite, and range-checked; `float` values are normalized to
   * binary32. Repeated and map fields are rejected.
   *
   * @param field The Protobuf field descriptor.
   * @returns A stringifier for the field's runtime value.
   */
  forField(field: DescField): Stringifier<unknown> {
    return FieldStringifiers.create(field, (schema) => this.forMessage(schema));
  },
} as const;
Object.freeze(Stringifiers);

/**
 * Holds schema-bound custom stringifiers with Proto JSON defaults.
 */
export class StringifierRegistry {
  readonly #registered = new Map<string, Stringifier<Message>>();

  readonly #selected = new Set<string>();

  /**
   * Creates an empty registry or a snapshot of another registry.
   *
   * @param source The optional registry to copy.
   */
  constructor(source?: StringifierRegistry) {
    if (source !== undefined) {
      for (const [typeName, stringifier] of source.#registered) {
        this.#registered.set(typeName, stringifier);
      }
    }
  }

  /**
   * Registers or replaces the stringifier for one generated message type.
   * @typeParam Schema Generated schema of the custom stringifier's message.
   * @param schema The generated message schema.
   * @param stringifier The reversible stringifier.
   */
  register<Schema extends MessageSchema>(
    schema: Schema,
    stringifier: Stringifier<MessageShape<Schema>>,
  ): void {
    if (
      this === defaultStringifierRegistry &&
      this.#selected.has(schema.typeName) &&
      this.#registered.get(schema.typeName) !== stringifier
    )
      throw new Error(`Stringifier choice is already in use for ${schema.typeName}.`);
    this.#registered.set(schema.typeName, stringifier);
  }

  /**
   * Returns the custom stringifier or the default compact Proto JSON mapping.
   * @typeParam Schema Generated schema of the requested stringifier.
   * @param schema The generated message schema.
   * @returns The schema-bound stringifier.
   */
  forMessage<Schema extends MessageSchema>(schema: Schema): Stringifier<MessageShape<Schema>> {
    const registered = this.#registered.get(schema.typeName);
    if (this === defaultStringifierRegistry) this.#selected.add(schema.typeName);

    return registered === undefined
      ? defaultMessageStringifier(schema, () => KnownTypes.descriptors())
      : (registered as Stringifier<MessageShape<Schema>>);
  }

  /**
   * Returns the configured reversible mapping for one supported singular field.
   *
   * Scalar, bytes, enum, and message fields are supported. Numeric text is
   * canonical, finite, and range-checked; `float` values are normalized to
   * binary32. Repeated and map fields are rejected. Registered message mappings
   * take precedence over compact Proto JSON defaults.
   *
   * @param field The Protobuf field descriptor.
   * @returns A stringifier for the field's runtime value.
   */
  forField(field: DescField): Stringifier<unknown> {
    return FieldStringifiers.create(field, (schema) => this.forMessage(schema));
  }
}

/**
 * Shared converter policy for application storage factories and mappings.
 */
export const defaultStringifierRegistry: StringifierRegistry = new StringifierRegistry();

/**
 * Primitive identifier kinds supported by Spine JVM storage.
 */
export type PrimitiveIdentifierType = "string" | "int32" | "int64";

/**
 * Packs and unpacks message or primitive Entity identifiers.
 */
interface IdentifierCodec {
  // prettier-ignore

  /**
   * Packs a message-valued identifier.
   *
   * @typeParam Schema Generated schema of the identifier message.
   * @param schema The generated identifier schema.
   * @param value The identifier value.
   * @returns The packed identifier.
   */
  pack<Schema extends MessageSchema>(schema: Schema, value: MessageShape<Schema>): Any;

  /**
   * Packs a string identifier.
   *
   * @param type The string identifier kind.
   * @param value The identifier value.
   * @returns The packed identifier.
   */
  pack(type: "string", value: string): Any;

  /**
   * Packs an `int32` identifier.
   *
   * @param type The `int32` identifier kind.
   * @param value The identifier value.
   * @returns The packed identifier.
   */
  pack(type: "int32", value: number): Any;

  /**
   * Packs an `int64` identifier.
   *
   * @param type The `int64` identifier kind.
   * @param value The identifier value.
   * @returns The packed identifier.
   */
  pack(type: "int64", value: bigint): Any;

  /**
   * Unpacks a message-valued identifier.
   *
   * @typeParam Schema Generated schema of the expected identifier message.
   * @param schema The generated identifier schema.
   * @param value The packed identifier.
   * @returns The decoded identifier, or `undefined` for another type.
   */
  unpack<Schema extends MessageSchema>(
    schema: Schema,
    value: Any,
  ): MessageShape<Schema> | undefined;

  /**
   * Unpacks a string identifier.
   *
   * @param type The string identifier kind.
   * @param value The packed identifier.
   * @returns The decoded identifier, or `undefined` for another type.
   */
  unpack(type: "string", value: Any): string | undefined;

  /**
   * Unpacks an `int32` identifier.
   *
   * @param type The `int32` identifier kind.
   * @param value The packed identifier.
   * @returns The decoded identifier, or `undefined` for another type.
   */
  unpack(type: "int32", value: Any): number | undefined;

  /**
   * Unpacks an `int64` identifier.
   *
   * @param type The `int64` identifier kind.
   * @param value The packed identifier.
   * @returns The decoded identifier, or `undefined` for another type.
   */
  unpack(type: "int64", value: Any): bigint | undefined;
}

/**
 * Packs and unpacks the identifier types supported by Spine JVM storage.
 */
export const Identifiers: IdentifierCodec = {
  // prettier-ignore

  /**
   * Packs a supported typed identifier.
   */
  pack: packIdentifier,

  /**
   * Unpacks a supported typed identifier.
   */
  unpack: unpackIdentifier,
};
Object.freeze(Identifiers);

const IdentifierValues = Object.freeze({
  /**
   * Validates a signed 32-bit numeric identifier.
   *
   * @param value Candidate numeric identifier.
   * @returns Integer within the signed 32-bit range.
   */
  int32(value: unknown): number {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < -(2 ** 31) ||
      value >= 2 ** 31
    ) {
      throw new RangeError("Identifier is outside the int32 range.");
    }
    return value;
  },

  /**
   * Validates a signed 64-bit bigint identifier.
   *
   * @param value Candidate bigint identifier.
   * @returns Bigint within the signed 64-bit range.
   */
  int64(value: unknown): bigint {
    if (typeof value !== "bigint" || value < -(1n << 63n) || value >= 1n << 63n) {
      throw new RangeError("Identifier is outside the int64 range.");
    }
    return value;
  },
});

/**
 * Packs a supported typed identifier.
 *
 * @typeParam Schema Generated schema of a message-valued identifier.
 * @param schema The generated schema or supported primitive kind.
 * @param value The identifier value.
 * @returns The packed identifier.
 */
function packIdentifier<Schema extends MessageSchema>(
  schema: Schema,
  value: MessageShape<Schema>,
): Any;

/**
 * Packs a string identifier into its typed envelope.
 */
function packIdentifier(type: "string", value: string): Any;

/**
 * Packs a validated 32-bit integer identifier into its typed envelope.
 */
function packIdentifier(type: "int32", value: number): Any;

/**
 * Packs a validated 64-bit integer identifier into its typed envelope.
 */
function packIdentifier(type: "int64", value: bigint): Any;

/**
 * Implements packing for registered message and primitive identifier kinds.
 */
function packIdentifier(
  type: MessageSchema | PrimitiveIdentifierType,
  value: Message | string | number | bigint,
): Any {
  if (typeof type !== "string") {
    return AnyPacker.pack(type, value as Message);
  }
  switch (type) {
    case "string":
      if (typeof value !== "string") throw new TypeError("Identifier must be a string.");
      return AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value }));
    case "int32":
      return AnyPacker.pack(
        Int32ValueSchema,
        create(Int32ValueSchema, { value: IdentifierValues.int32(value) }),
      );
    case "int64":
      return AnyPacker.pack(
        Int64ValueSchema,
        create(Int64ValueSchema, { value: IdentifierValues.int64(value) }),
      );
  }
}

/**
 * Unpacks a supported typed identifier.
 *
 * @typeParam Schema Generated schema of the expected message identifier.
 * @param schema The generated schema or supported primitive kind.
 * @param value The packed identifier.
 * @returns The decoded identifier, or `undefined` for another type.
 */
function unpackIdentifier<Schema extends MessageSchema>(
  schema: Schema,
  value: Any,
): MessageShape<Schema> | undefined;

/**
 * Reads a string identifier from its typed envelope when its kind matches.
 */
function unpackIdentifier(type: "string", value: Any): string | undefined;

/**
 * Reads a 32-bit integer identifier when the packed kind matches.
 */
function unpackIdentifier(type: "int32", value: Any): number | undefined;

/**
 * Reads a 64-bit integer identifier when the packed kind matches.
 */
function unpackIdentifier(type: "int64", value: Any): bigint | undefined;

/**
 * Implements decoding for registered message and primitive identifier kinds.
 */
function unpackIdentifier(
  type: MessageSchema | PrimitiveIdentifierType,
  value: Any,
): Message | string | number | bigint | undefined {
  if (typeof type !== "string")
    return type.typeName === AnySchema.typeName ? value : AnyPacker.tryUnpack(value, type);
  switch (type) {
    case "string":
      return AnyPacker.tryUnpack(value, StringValueSchema)?.value;
    case "int32":
      return AnyPacker.tryUnpack(value, Int32ValueSchema)?.value;
    case "int64":
      return AnyPacker.tryUnpack(value, Int64ValueSchema)?.value;
  }
}

function freshSignalId(): string {
  const crypto = Reflect.get(globalThis, "crypto") as SecureRandomCrypto | undefined;
  if (crypto === undefined) throw new Error("Secure random crypto is unavailable for signal IDs.");
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto.getRandomValues !== "function")
    throw new Error("Secure random crypto is unavailable for signal IDs.");
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const version = bytes.at(6);
  const variant = bytes.at(8);
  if (version === undefined || variant === undefined)
    throw new Error("Secure random crypto is unavailable for signal IDs.");
  bytes[6] = (version & 0x0f) | 0x40;
  bytes[8] = (variant & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Keeps signal validation at the semantic envelope boundary.
 */
const SignalPacking = Object.freeze({
  /**
   * Validates and packs a domain signal.
   * @typeParam Schema Generated signal schema.
   * @param input Domain message and validation setting.
   * @returns Packed signal message.
   */
  pack<Schema extends MessageSchema>(
    input: PackCommandInput<Schema> | PackEventInput<Schema>,
  ): Any {
    if (input.validate !== false) Validate.check(input.schema, input.message);
    return AnyPacker.pack(input.schema, input.message);
  },
});

/**
 * Creates generated Spine command and event envelopes.
 */
export const SignalEnvelopes = {
  // prettier-ignore

  /**
   * Packs a generated Spine command envelope with a fresh secure ID.
   * @typeParam Schema Generated schema of the domain command.
   * @param input The command envelope input.
   * @returns The packed command.
   */
  command<Schema extends MessageSchema>(input: PackCommandInput<Schema>): Command {
    return create(CommandSchema, {
      id: create(CommandIdSchema, { uuid: freshSignalId() }),
      message: SignalPacking.pack(input),
      context: clone(CommandContextSchema, input.context),
    });
  },

  /**
   * Packs a generated Spine event envelope with a fresh secure ID.
   * @typeParam Schema Generated schema of the domain event.
   * @param input The event envelope input.
   * @returns The packed event.
   */
  event<Schema extends MessageSchema>(input: PackEventInput<Schema>): Event {
    return create(EventSchema, {
      id: create(EventIdSchema, { value: freshSignalId() }),
      message: SignalPacking.pack(input),
      context: clone(EventContextSchema, input.context),
    });
  },

  /**
   * Builds the immediate origin that a Command-produced Event records.
   * @param command The exact Command envelope being posted.
   * @returns Its complete message, actor, and preceding origin.
   */
  originFromCommand(command: Command): Origin {
    if (command.id?.uuid === undefined || command.id.uuid.trim().length === 0)
      throw new TypeError("A Command origin requires a non-empty Command ID.");
    return create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, command.id),
        typeUrl: command.message?.typeUrl ?? "",
      }),
      ...(command.context?.actorContext === undefined
        ? {}
        : { actorContext: clone(ActorContextSchema, command.context.actorContext) }),
      ...(command.context?.origin === undefined
        ? {}
        : { grandOrigin: clone(OriginSchema, command.context.origin) }),
    });
  },
} as const;
Object.freeze(SignalEnvelopes);

/**
 * Registry for Protobuf schemas, Spine type URLs, and descriptor metadata.
 */
export class TypeRegistry {
  readonly #byFullName = new Map<string, TypeMetadata>();

  readonly #byTypeUrl = new Map<string, TypeMetadata>();

  readonly #bySchema = new WeakMap<object, TypeMetadata>();

  readonly #bySchemaDescriptor = new WeakMap<object, TypeMetadata>();

  /**
   * Creates a registry and optionally registers schemas immediately.
   * @param schemas The schemas to register.
   */
  constructor(schemas: Iterable<MessageSchema> = []) {
    for (const schema of schemas) {
      this.register(schema);
    }
  }

  /**
   * Creates a registry from modules in deterministic dependency-first order.
   * @param modules The modules to compose.
   * @returns The composed registry.
   */
  static from(...modules: readonly ProtoModule[]): TypeRegistry {
    const definitions = new Map<string, ProtoModule>();
    const visiting = new Set<string>();
    const verified = new WeakSet<ProtoModule>();
    const schemas: MessageSchema[] = [];

    for (const module of modules) {
      RegistryLookups.compose(module, definitions, visiting, verified, schemas);
    }

    return new TypeRegistry(schemas);
  }

  /**
   * Creates a registry containing the currently curated Spine schemas.
   * @returns The mutable curated registry.
   */
  static spineCore(): TypeRegistry {
    return new TypeRegistry([
      FieldPathSchema,
      TemplateStringSchema,
      ActorContextSchema,
      CommandIdSchema,
      CommandSchema,
      Command_SystemPropertiesSchema,
      CommandContextSchema,
      CommandContext_ScheduleSchema,
      MessageIdSchema,
      OriginSchema,
      EnrichmentSchema,
      Enrichment_ContainerSchema,
      EventIdSchema,
      EventSchema,
      EventContextSchema,
      RejectionEventContextSchema,
      TenantIdSchema,
      UserIdSchema,
      VersionSchema,
      EmailAddressSchema,
      InternetDomainSchema,
      YearMonthSchema,
      LocalDateSchema,
      LocalTimeSchema,
      LocalDateTimeSchema,
      ZoneIdSchema,
      ZonedDateTimeSchema,
      ValidationErrorSchema,
      ConstraintViolationSchema,
    ]);
  }

  /**
   * Registers one schema and returns its immutable metadata.
   * @typeParam Schema Generated schema to register.
   * @param schema The generated message schema.
   * @param options Optional explicit type URL.
   * @returns The registered schema metadata.
   */
  register<Schema extends MessageSchema>(
    schema: Schema,
    options: RegisterTypeOptions = {},
  ): TypeMetadata<Schema> {
    const fullTypeName = schema.typeName;
    const typeUrl = TypeUrl.resolve(schema, options.typeUrl);
    this.#checkNames(fullTypeName, typeUrl, options.typeUrl !== undefined);
    const schemaIdentityConflict = this.#bySchemaDescriptor.get(schema.proto);
    if (schemaIdentityConflict !== undefined) {
      throw new Error(
        `Schema identity conflict for "${schemaIdentityConflict.fullTypeName}": ` +
          `the same descriptor identity was registered as "${fullTypeName}".`,
      );
    }

    const metadata = RegistryLookups.metadata(schema, typeUrl);

    this.#byFullName.set(metadata.fullTypeName, metadata);
    this.#byTypeUrl.set(metadata.typeUrl, metadata);
    this.#bySchema.set(schema, metadata);
    this.#bySchemaDescriptor.set(schema.proto, metadata);

    return metadata;
  }

  /**
   * Checks duplicate names, reporting a requested URL conflict first.
   *
   * @param fullTypeName Qualified Protobuf message name.
   * @param typeUrl Canonical URL for the message.
   * @param explicit Whether the caller supplied the URL.
   */
  #checkNames(fullTypeName: string, typeUrl: string, explicit: boolean): void {
    const duplicateFullName = this.#byFullName.get(fullTypeName);
    const duplicateTypeUrl = this.#byTypeUrl.get(typeUrl);

    if (duplicateFullName !== undefined && !(explicit && duplicateTypeUrl !== undefined)) {
      throw new Error(
        `Duplicate Protobuf type name "${fullTypeName}" already registered with type URL ` +
          `"${duplicateFullName.typeUrl}".`,
      );
    }

    if (duplicateTypeUrl !== undefined) {
      throw new Error(
        `Duplicate type URL "${typeUrl}" already registered for Protobuf type ` +
          `"${duplicateTypeUrl.fullTypeName}".`,
      );
    }
  }

  /**
   * Finds metadata by fully qualified Protobuf type name.
   * @param fullTypeName The Protobuf type name.
   * @returns Matching metadata, if registered.
   */
  findByFullName(fullTypeName: string): TypeMetadata | undefined {
    return this.#byFullName.get(fullTypeName);
  }

  /**
   * Finds metadata by canonical type URL.
   * @param typeUrl The canonical type URL.
   * @returns Matching metadata, if registered.
   */
  findByTypeUrl(typeUrl: string): TypeMetadata | undefined {
    return this.#byTypeUrl.get(typeUrl);
  }

  /**
   * Finds metadata by generated schema identity.
   * @typeParam Schema Generated schema used as the lookup key.
   * @param schema The generated message schema.
   * @returns Matching metadata, if registered.
   */
  findBySchema<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema> | undefined {
    return this.#bySchema.get(schema) as TypeMetadata<Schema> | undefined;
  }

  /**
   * Gets metadata by fully qualified Protobuf type name or throws a descriptive error.
   * @param fullTypeName The Protobuf type name.
   * @returns The registered metadata.
   */
  getByFullName(fullTypeName: string): TypeMetadata {
    const metadata = this.findByFullName(fullTypeName);

    if (metadata === undefined) {
      throw new Error(`No schema registered for Protobuf type name "${fullTypeName}".`);
    }

    return metadata;
  }

  /**
   * Gets metadata by canonical type URL or throws a descriptive error.
   * @param typeUrl The canonical type URL.
   * @returns The registered metadata.
   */
  getByTypeUrl(typeUrl: string): TypeMetadata {
    const metadata = this.findByTypeUrl(typeUrl);

    if (metadata === undefined) {
      throw new Error(`No schema registered for type URL "${typeUrl}".`);
    }

    return metadata;
  }

  /**
   * Gets metadata by generated schema identity or throws a descriptive error.
   * @typeParam Schema Generated schema used as the lookup key.
   * @param schema The generated message schema.
   * @returns The registered metadata.
   */
  getBySchema<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema> {
    const metadata = this.findBySchema(schema);

    if (metadata === undefined) {
      throw new Error(`No metadata registered for schema "${schema.typeName}".`);
    }

    return metadata;
  }

  /**
   * Returns all registered metadata in registration order.
   * @returns The registered metadata entries.
   */
  list(): readonly TypeMetadata[] {
    return [...this.#byFullName.values()];
  }
}

let knownTypeRegistry: TypeRegistryLookup | undefined;
let knownDescriptorRegistry: Registry | undefined;
const wellKnownProtoFiles: readonly DescFile[] = Object.freeze([
  AnySchema.file,
  FieldMaskSchema.file,
  Int32ValueSchema.file,
  OptionSchema.file,
  StructSchema.file,
  TimestampSchema.file,
]);

/**
 * Resolves application message schemas and their exact Spine type URLs.
 */
export const KnownTypes: Readonly<{
  /**
   * Returns the shared read-only application type registry.
   */
  instance(): TypeRegistryLookup;

  /**
   * Returns descriptors for Proto JSON `Any` conversion.
   */
  descriptors(): Registry;

  /**
   * Returns generated application descriptor files.
   */
  files(): readonly DescFile[];
}> = Object.freeze({
  /**
   * Returns the shared read-only application type registry.
   * @returns Generated application and framework type metadata.
   */
  instance(): TypeRegistryLookup {
    if (knownTypeRegistry === undefined) {
      if (applicationProtoFiles === undefined)
        throw new Error(
          "Application Proto catalog is unavailable. Build this program with " +
            "spine-proto build or link #spine-application-proto in the bundler.",
        );
      const schemas: MessageSchema[] = [];
      const knownFiles = new Map<string, DescFile>();
      const visit = (message: DescMessage): void => {
        schemas.push(message as MessageSchema);
        for (const nested of message.nestedMessages) visit(nested);
      };
      const visitFile = (file: DescFile): void => {
        const earlier = knownFiles.get(file.name);
        if (earlier !== undefined) {
          if (!equals(FileDescriptorProtoSchema, earlier.proto, file.proto))
            throw new Error(`Conflicting Protobuf file descriptor for ${file.name}.`);
          return;
        }
        knownFiles.set(file.name, file);
        for (const dependency of file.dependencies) visitFile(dependency);
        for (const message of file.messages) visit(message);
      };
      for (const file of [...applicationProtoFiles, ...wellKnownProtoFiles]) visitFile(file);
      knownTypeRegistry = RegistryLookups.lookup(new TypeRegistry(schemas));
      knownDescriptorRegistry = createRegistry(...knownFiles.values());
    }
    return knownTypeRegistry;
  },

  /**
   * Returns the descriptor registry for Proto JSON `Any` conversion.
   * @returns Application and framework descriptors.
   */
  descriptors(): Registry {
    KnownTypes.instance();
    const descriptors = knownDescriptorRegistry;
    if (descriptors === undefined) throw new Error("Application descriptors are unavailable.");
    return descriptors;
  },

  /**
   * Returns the generated application descriptor files.
   * @returns Catalog files in dependency order.
   */
  files(): readonly DescFile[] {
    KnownTypes.instance();
    const files = applicationProtoFiles;
    if (files === undefined) throw new Error("Application Proto catalog is unavailable.");
    return files;
  },
});

const RegistryLookups = {
  // prettier-ignore

  /**
   * Composes modules in deterministic dependency-first order.
   *
   * @param root Module whose dependency graph is traversed.
   * @param definitions Seen module definitions keyed by name.
   * @param visiting Names on the current dependency path for cycle detection.
   * @param verified Module objects already checked and appended.
   * @param schemas Output list of schemas in dependency-first order.
   */
  compose(
    root: ProtoModule,
    definitions: Map<string, ProtoModule>,
    visiting: Set<string>,
    verified: WeakSet<ProtoModule>,
    schemas: MessageSchema[],
  ): void {
    const frames: ModuleFrame[] = [{ module: root, appendSchemas: false }];

    while (frames.length > 0) {
      const frame = frames.pop();

      if (frame === undefined) {
        continue;
      }

      const { module } = frame;
      if (frame.appendSchemas) {
        visiting.delete(module.name);
        verified.add(module);
        if (definitions.get(module.name) === module) {
          schemas.push(...module.schemas);
        }
        continue;
      }

      if (visiting.has(module.name)) {
        throw new Error(`Proto module dependency cycle at "${module.name}".`);
      }

      const existing = definitions.get(module.name);
      if (existing !== undefined && !RegistryLookups.sameModule(existing, module)) {
        throw new Error(`Proto module conflict for "${module.name}".`);
      }

      if (existing !== undefined && verified.has(module)) {
        continue;
      }

      if (existing === undefined) {
        definitions.set(module.name, module);
      }

      visiting.add(module.name);
      frames.push({ module, appendSchemas: true });

      for (let index = module.dependencies.length - 1; index >= 0; index -= 1) {
        const dependency = module.dependencies[index];
        if (dependency !== undefined) {
          frames.push({ module: dependency, appendSchemas: false });
        }
      }
    }
  },

  /**
   * Compares two module definitions for same-name conflicts.
   *
   * @param left Previously seen module definition.
   * @param right Candidate definition with the same name.
   * @returns True when names, schemas, and dependency names agree.
   */
  sameModule(left: ProtoModule, right: ProtoModule): boolean {
    if (left === right) {
      return true;
    }

    if (
      left.name !== right.name ||
      left.schemas.length !== right.schemas.length ||
      left.dependencies.length !== right.dependencies.length
    ) {
      return false;
    }

    return (
      left.schemas.every((schema, index) => schema === right.schemas[index]) &&
      left.dependencies.every(
        (dependency, index) => dependency.name === right.dependencies[index]?.name,
      )
    );
  },

  /**
   * Creates immutable descriptor-backed schema metadata.
   *
   * @typeParam Schema Generated schema represented by the metadata.
   * @param schema Generated message schema being registered.
   * @param typeUrl Canonical URL assigned to the schema.
   * @returns Frozen descriptor-backed metadata.
   */
  metadata<Schema extends MessageSchema>(schema: Schema, typeUrl: string): TypeMetadata<Schema> {
    const firstField = schema.fields[0];
    return Object.freeze({
      fullTypeName: schema.typeName,
      typeUrl,
      schema,
      descriptor: schema,
      fileDescriptor: schema.file,
      fileName: `${schema.file.name}.proto`,
      typeUrlPrefix: typeUrl.slice(0, typeUrl.length - schema.typeName.length - 1),
      firstField,
      firstFieldName: firstField?.name,

      /**
       * Checks whether the schema file declares a given option.
       *
       * @typeParam Value Value type declared by the extension.
       * @param option File-option extension to test.
       * @returns True when the option is present.
       */
      hasFileOption<Value>(option: FileOptionExtension<Value>): boolean {
        return hasOption(schema.file, option);
      },

      /**
       * Reads a declared option from the schema file.
       *
       * @typeParam Value Value type declared by the extension.
       * @param option File-option extension to read.
       * @returns Decoded option value.
       */
      getFileOption<Value>(option: FileOptionExtension<Value>): Value {
        return getOption(schema.file, option);
      },
    });
  },

  /**
   * Creates an immutable registry lookup view.
   *
   * @param registry Mutable registry exposed through read-only operations.
   * @returns Frozen lookup facade.
   */
  lookup(registry: TypeRegistry): TypeRegistryLookup {
    return Object.freeze({
      findByFullName: (fullTypeName: string) => registry.findByFullName(fullTypeName),
      findByTypeUrl: (typeUrl: string) => registry.findByTypeUrl(typeUrl),

      /**
       * Finds registered metadata by generated schema identity.
       *
       * @typeParam Schema Generated schema used as the lookup key.
       * @param schema Generated schema to find.
       * @returns Matching metadata, if registered.
       */
      findBySchema<Schema extends MessageSchema>(schema: Schema) {
        return registry.findBySchema(schema);
      },
      getByFullName: (fullTypeName: string) => registry.getByFullName(fullTypeName),
      getByTypeUrl: (typeUrl: string) => registry.getByTypeUrl(typeUrl),

      /**
       * Gets registered metadata by generated schema identity.
       *
       * @typeParam Schema Generated schema used as the lookup key.
       * @param schema Generated schema to require.
       * @returns Registered metadata.
       */
      getBySchema<Schema extends MessageSchema>(schema: Schema) {
        return registry.getBySchema(schema);
      },
      list: () => registry.list(),
    });
  },
};

/**
 * Proto module awaiting schema registration in the shared type registry.
 */
interface ModuleFrame {
  readonly module: ProtoModule;
  readonly appendSchemas: boolean;
}

/**
 * Shared registry for the first curated Spine schema set.
 */
export const spineCoreRegistry: TypeRegistryLookup = RegistryLookups.lookup(
  TypeRegistry.spineCore(),
);

/**
 * Validation error fields permitted in a detached public diagnostic.
 */
interface SanitizableConstraintViolation {
  readonly typeName: string;
  readonly fieldPath?:
    | {
        readonly fieldName: readonly string[];
      }
    | undefined;
  readonly message?:
    | {
        readonly withPlaceholders: string;
        readonly placeholderValue: Record<string, string> | undefined;
      }
    | undefined;
}

/**
 * Constructs and sanitizes internal message-validation results.
 */
const ValidationResults = {
  /**
   * Builds a structured validation result from sanitized violations.
   *
   * @param violations Sanitized constraint violations.
   * @returns Valid result when empty, otherwise an error with violations.
   */
  from(violations: readonly ConstraintViolation[]): MessageValidationResult {
    if (violations.length === 0)
      return { valid: true, violations: EMPTY_VIOLATIONS, error: undefined };
    const nonEmpty = violations as readonly [ConstraintViolation, ...ConstraintViolation[]];
    return { valid: false, violations: nonEmpty, error: ValidationResults.error(nonEmpty) };
  },

  /**
   * Packs constraint violations into a generated validation error.
   *
   * @param violations Violations to include in the error.
   * @returns Generated validation error message.
   */
  error(violations: readonly ConstraintViolation[]): ValidationError {
    return create(ValidationErrorSchema, { constraintViolation: [...violations] });
  },

  /**
   * Creates a runtime-failure violation without exposing the caught error.
   *
   * @param typeName Protobuf type being validated.
   * @param message Stable public failure text.
   * @returns Generated constraint violation.
   */
  failure(typeName: string, message: string): ConstraintViolation {
    return create(ConstraintViolationSchema, {
      typeName,
      message: create(TemplateStringSchema, { withPlaceholders: message }),
    });
  },

  /**
   * Copies a violation while redacting placeholder values.
   *
   * @param violation Violation supplied by a validation rule.
   * @returns Sanitized generated constraint violation.
   */
  violation(violation: SanitizableConstraintViolation): ConstraintViolation {
    return create(ConstraintViolationSchema, {
      message:
        violation.message === undefined
          ? undefined
          : create(TemplateStringSchema, {
              withPlaceholders: violation.message.withPlaceholders,
              placeholderValue: ValidationResults.redact(violation.message.placeholderValue),
            }),
      typeName: violation.typeName,
      fieldPath:
        violation.fieldPath === undefined
          ? undefined
          : create(FieldPathSchema, { fieldName: [...violation.fieldPath.fieldName] }),
    });
  },

  /**
   * Replaces every template placeholder value with stable redaction text.
   *
   * @param values Placeholder values to suppress.
   * @returns Placeholder keys mapped to redaction text.
   */
  redact(values: Record<string, string> | undefined): Record<string, string> {
    return Object.fromEntries(
      Object.keys(values ?? {}).map((key) => [key, REDACTED_VALIDATION_DETAIL]),
    );
  },
};
