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

import { createRegistry, equals, getOption, hasOption } from "@bufbuild/protobuf";
import type { DescField, DescFile, DescMessage, Registry } from "@bufbuild/protobuf";
import type { GenExtension, GenFile } from "@bufbuild/protobuf/codegenv2";
import {
  AnySchema,
  FieldMaskSchema,
  FileDescriptorProtoSchema,
  Int32ValueSchema,
  OptionSchema,
  StructSchema,
  TimestampSchema,
  type FileOptions,
} from "@bufbuild/protobuf/wkt";
import type { ProtoModule } from "@spine-event-engine/proto";
import type { MessageSchema } from "./message-interface.js";
import { files as applicationProtoFiles } from "#spine-application-proto";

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
 * Registry for Protobuf schemas and descriptor metadata.
 */
export class TypeRegistry {
  readonly #byFullName = new Map<string, TypeMetadata>();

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
   * Registers one schema and returns its immutable metadata.
   * @typeParam Schema Generated schema to register.
   * @param schema The generated message schema.
   * @returns The registered schema metadata.
   */
  register<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema> {
    const fullTypeName = schema.typeName;
    this.#checkNames(fullTypeName);
    const schemaIdentityConflict = this.#bySchemaDescriptor.get(schema.proto);
    if (schemaIdentityConflict !== undefined) {
      throw new Error(
        `Schema identity conflict for "${schemaIdentityConflict.fullTypeName}": ` +
          `the same descriptor identity was registered as "${fullTypeName}".`,
      );
    }

    const metadata = RegistryLookups.metadata(schema);

    this.#byFullName.set(metadata.fullTypeName, metadata);
    this.#bySchema.set(schema, metadata);
    this.#bySchemaDescriptor.set(schema.proto, metadata);

    return metadata;
  }

  /**
   * Rejects another schema with the same full Protobuf name.
   * @param fullTypeName Qualified Protobuf message name.
   */
  #checkNames(fullTypeName: string): void {
    if (this.#byFullName.has(fullTypeName)) {
      throw new Error(`Duplicate Protobuf type name "${fullTypeName}" already registered.`);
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
 * Resolves application message schemas by their full Protobuf names.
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

      if (frame === undefined) continue;
      const { module } = frame;
      if (frame.appendSchemas) {
        visiting.delete(module.name);
        verified.add(module);
        if (definitions.get(module.name) === module) {
          schemas.push(...module.schemas);
        }
        continue;
      }

      if (!RegistryLookups.startModule(module, definitions, visiting, verified)) continue;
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
   * Checks module identity and reports whether its dependencies still need visiting.
   *
   * @param module Module whose dependencies are next.
   * @param definitions Modules already discovered by name.
   * @param visiting Current dependency path.
   * @param verified Modules whose dependencies have been checked.
   * @returns Whether to visit this module's dependencies.
   */
  startModule(
    module: ProtoModule,
    definitions: Map<string, ProtoModule>,
    visiting: Set<string>,
    verified: WeakSet<ProtoModule>,
  ): boolean {
    if (visiting.has(module.name)) {
      throw new Error(`Proto module dependency cycle at "${module.name}".`);
    }

    const existing = definitions.get(module.name);
    if (existing !== undefined && !RegistryLookups.sameModule(existing, module)) {
      throw new Error(`Proto module conflict for "${module.name}".`);
    }

    if (existing !== undefined && verified.has(module)) {
      return false;
    }

    if (existing === undefined) {
      definitions.set(module.name, module);
    }

    return true;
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
   * @returns Frozen descriptor-backed metadata.
   */
  metadata<Schema extends MessageSchema>(schema: Schema): TypeMetadata<Schema> {
    const firstField = schema.fields[0];
    return Object.freeze({
      fullTypeName: schema.typeName,
      schema,
      descriptor: schema,
      fileDescriptor: schema.file,
      fileName: `${schema.file.name}.proto`,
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
