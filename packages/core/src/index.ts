/*
 * Copyright 2027, CodeMatters. All rights reserved.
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

import "./validation/implicit-required-id.js";

import { clone, create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { Message, MessageShape } from "@bufbuild/protobuf";
import {
  AnySchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import {
  AnyPacker,
  TypeRegistry,
  type TypeRegistryLookup,
  type MessageSchema,
} from "@spine-event-engine/base";
import { Validate } from "@spine-event-engine/validation";
import {
  ActorContextSchema,
  type Command,
  type CommandContext,
  CommandIdSchema,
  CommandSchema,
  EventContextSchema,
  type Event,
  type Origin,
  type EventContext,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  OriginSchema,
  FieldPathSchema,
  TemplateStringSchema,
  Command_SystemPropertiesSchema,
  CommandContextSchema,
  CommandContext_ScheduleSchema,
  EnrichmentSchema,
  Enrichment_ContainerSchema,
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
} from "@spine-event-engine/proto";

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

/**
 * Secure random APIs used when creating framework signal identifiers.
 */
interface SecureRandomCrypto {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (bytes: Uint8Array) => Uint8Array;
}

const REJECTION_CONSTRUCTOR = Symbol("RejectionThrowable");
const REJECTION_THROWABLES = new WeakSet<object>();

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
 * Primitive identifier kinds supported by Spine JVM storage.
 */
export type PrimitiveIdentifierType = "string" | "int32" | "uint32" | "int64" | "uint64";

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
  pack(type: "int32" | "uint32", value: number): Any;

  /**
   * Packs an `int64` identifier.
   *
   * @param type The `int64` identifier kind.
   * @param value The identifier value.
   * @returns The packed identifier.
   */
  pack(type: "int64" | "uint64", value: bigint): Any;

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
  unpack(type: "int32" | "uint32", value: Any): number | undefined;

  /**
   * Unpacks an `int64` identifier.
   *
   * @param type The `int64` identifier kind.
   * @param value The packed identifier.
   * @returns The decoded identifier, or `undefined` for another type.
   */
  unpack(type: "int64" | "uint64", value: Any): bigint | undefined;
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
   * Validates an unsigned 32-bit identifier.
   *
   * @param value Candidate numeric identifier.
   * @returns Integer within the unsigned 32-bit range.
   */
  uint32(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 2 ** 32)
      throw new RangeError("Identifier is outside the uint32 range.");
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

  /**
   * Validates an unsigned 64-bit identifier.
   *
   * @param value Candidate bigint identifier.
   * @returns Bigint within the unsigned 64-bit range.
   */
  uint64(value: unknown): bigint {
    if (typeof value !== "bigint" || value < 0n || value >= 1n << 64n)
      throw new RangeError("Identifier is outside the uint64 range.");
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
function packIdentifier(type: "int32" | "uint32", value: number): Any;

/**
 * Packs a validated 64-bit integer identifier into its typed envelope.
 */
function packIdentifier(type: "int64" | "uint64", value: bigint): Any;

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
    case "uint32":
      return AnyPacker.pack(
        UInt32ValueSchema,
        create(UInt32ValueSchema, { value: IdentifierValues.uint32(value) }),
      );
    case "uint64":
      return AnyPacker.pack(
        UInt64ValueSchema,
        create(UInt64ValueSchema, { value: IdentifierValues.uint64(value) }),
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
function unpackIdentifier(type: "int32" | "uint32", value: Any): number | undefined;

/**
 * Reads a 64-bit integer identifier when the packed kind matches.
 */
function unpackIdentifier(type: "int64" | "uint64", value: Any): bigint | undefined;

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
    case "uint32":
      return AnyPacker.tryUnpack(value, UInt32ValueSchema)?.value;
    case "uint64":
      return AnyPacker.tryUnpack(value, UInt64ValueSchema)?.value;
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
        typeName: AnyPacker.typeName(command.message),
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
 * Holds the curated framework message schemas behind a read-only lookup.
 */
const curatedTypes = new TypeRegistry([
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

/**
 * Read-only lookup over the curated framework message schemas.
 */
export const spineCoreRegistry: TypeRegistryLookup = Object.freeze({
  /**
   * Finds a curated schema by its full Protobuf name.
   */
  findByFullName: (name: string) => curatedTypes.findByFullName(name),

  /**
   * Finds a curated schema by generated descriptor identity.
   *
   * @typeParam Schema Generated message schema to find.
   */
  findBySchema<Schema extends MessageSchema>(schema: Schema) {
    return curatedTypes.findBySchema(schema);
  },

  /**
   * Requires a curated schema by its full Protobuf name.
   */
  getByFullName: (name: string) => curatedTypes.getByFullName(name),

  /**
   * Requires a curated schema by generated descriptor identity.
   *
   * @typeParam Schema Generated message schema to require.
   */
  getBySchema<Schema extends MessageSchema>(schema: Schema) {
    return curatedTypes.getBySchema(schema);
  },

  /**
   * Returns curated schemas in registration order.
   */
  list: () => curatedTypes.list(),
});
