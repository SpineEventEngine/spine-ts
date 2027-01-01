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

import {
  fromBinary,
  fromJsonString,
  ScalarType,
  toBinary,
  toJsonString,
  type DescField,
  type DescMessage,
  type Message,
  type MessageShape,
  type Registry,
} from "@bufbuild/protobuf";
import { base64Decode, base64Encode } from "@bufbuild/protobuf/wire";
import { AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "../any/any-packer.js";
import { KnownTypes } from "../type/type-registry.js";
import type { MessageSchema } from "../type/message-interface.js";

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
    const schema = registry?.getMessage(AnyPacker.typeName(message));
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
        if (typeof value !== "number" || !Number.isInteger(value))
          throw new TypeError("Enum field value must be an integer number.");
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
        if (representation === "number") return Number(restored);
        return representation === "bigint" ? restored : restored.toString();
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
