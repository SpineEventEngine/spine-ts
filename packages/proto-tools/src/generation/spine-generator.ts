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

import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getOption,
  hasOption,
  ScalarType,
  type DescExtension,
  type DescField,
  type DescFile,
  type DescMessage,
} from "@bufbuild/protobuf";
import { pathInFileDesc } from "@bufbuild/protobuf/codegenv2";
import type { CodeGeneratorResponse } from "@bufbuild/protobuf/wkt";
import { createEcmaScriptPlugin, runNodeJs, type Plugin, type Schema } from "@bufbuild/protoplugin";

const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
const { EntityQueryGenerator } = (await import(
  `./entity-query-generator.${extension}`
)) as typeof import("./entity-query-generator.js");
const { AppQueryGenerator } = (await import(
  `./app-query-generator.${extension}`
)) as typeof import("./app-query-generator.js");
const { RejectionGenerator } = (await import(
  `./rejection-generator.${extension}`
)) as typeof import("./rejection-generator.js");
const { InterfaceGenerator, stagedSourceView } = (await import(
  `./interface-generator.${extension}`
)) as typeof import("./interface-generator.js");
const { AuthoredInterfaceProvider } = (await import(
  `./authored-interface-provider.${extension}`
)) as typeof import("./authored-interface-provider.js");

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve("@bufbuild/protoc-gen-es/package.json"));
const protobufEs = require(join(packageRoot, "dist/cjs/src/protoc-gen-es-plugin.js")) as {
  readonly protocGenEs: Plugin;
};

const idScalars = new Set([
  ScalarType.STRING,
  ScalarType.INT32,
  ScalarType.UINT32,
  ScalarType.INT64,
  ScalarType.UINT64,
  ScalarType.SINT32,
  ScalarType.SINT64,
  ScalarType.FIXED32,
  ScalarType.FIXED64,
  ScalarType.SFIXED32,
  ScalarType.SFIXED64,
]);
const prohibitedIdMessages = new Set([
  "google.protobuf.BoolValue",
  "google.protobuf.BytesValue",
  "google.protobuf.FloatValue",
  "google.protobuf.DoubleValue",
  "google.protobuf.Struct",
]);
const stateMarkers = new Map<number, string>([
  [1, "AggregateState"],
  [2, "ProjectionState"],
  [3, "ProcessManagerState"],
  [5, "AgentState"],
]);

/**
 * Adds typed Entity schemas and checks first-field ID eligibility.
 */
const EntitySchemaTyping = Object.freeze({
  /**
   * Finds the Entity option in the request and its dependencies.
   *
   * @param files The request descriptor files.
   * @returns The Entity option descriptor, when available.
   */
  entityOption(files: readonly DescFile[]): DescExtension | undefined {
    const pending = [...files];
    const seen = new Set<DescFile>();
    while (pending.length > 0) {
      const file = pending.pop();
      if (file === undefined || seen.has(file)) continue;
      seen.add(file);
      const extension = file.extensions.find(
        (item) => item.name === "entity" && item.file.proto.name === "spine/options.proto",
      );
      if (extension !== undefined) return extension;
      pending.push(...file.dependencies);
    }
    return undefined;
  },

  /**
   * Checks the first declared identifier field.
   *
   * @param message The Command or Entity state descriptor.
   * @returns The eligible first field.
   */
  eligibleId(message: DescMessage): DescField {
    const field = message.fields[0];
    if (field === undefined)
      throw new Error(`spine-proto: ${message.typeName}: missing first ID field`);
    if (field.oneof !== undefined && !field.proto.proto3Optional)
      throw new Error(`spine-proto: ${message.typeName}.${field.name}: ID cannot be in a oneof`);
    if (field.fieldKind === "list" || field.fieldKind === "map")
      throw new Error(`spine-proto: ${message.typeName}.${field.name}: invalid ID type`);
    if (field.fieldKind === "scalar" && !idScalars.has(field.scalar))
      throw new Error(`spine-proto: ${message.typeName}.${field.name}: invalid ID type`);
    if (field.fieldKind === "message" && prohibitedIdMessages.has(field.message.typeName))
      throw new Error(`spine-proto: ${message.typeName}.${field.name}: invalid ID type`);
    return field;
  },

  /**
   * Lists all declared messages, including nested messages.
   *
   * @param file The containing Proto file.
   * @returns The messages in declaration order.
   */
  messages(file: DescFile): readonly DescMessage[] {
    const collect = (items: readonly DescMessage[]): DescMessage[] =>
      items.flatMap((item) => [item, ...collect(item.nestedMessages)]);
    return collect(file.messages);
  },

  /**
   * Finds the actual Protobuf-ES names for a message by descriptor path.
   *
   * @param file The containing Proto file.
   * @param message The message descriptor.
   * @param generatedNames Message and schema exports indexed by descriptor path.
   * @returns The generated message and schema names.
   */
  generatedName(
    file: DescFile,
    message: DescMessage,
    generatedNames: ReadonlyMap<string, { readonly name: string; readonly schemaName: string }>,
  ): {
    readonly name: string;
    readonly schemaName: string;
  } {
    const path = `, ${pathInFileDesc(message).join(", ")});`;
    const expected = message.typeName.slice(file.proto.package.length + 1).replaceAll(".", "_");
    const generated = generatedNames.get(path);
    if (generated === undefined)
      throw new Error(`spine-proto: ${file.proto.name}: missing generated ${expected}Schema`);
    return generated;
  },

  /**
   * Builds a lookup of Protobuf-ES message exports by descriptor path.
   *
   * @param content The Protobuf-ES output.
   * @returns Generated names keyed by descriptor path.
   */
  generatedNames(
    content: string,
  ): ReadonlyMap<string, { readonly name: string; readonly schemaName: string }> {
    const names = new Map<string, { readonly name: string; readonly schemaName: string }>();
    const declarations = content.matchAll(
      /export const ([A-Za-z_$][\w$]*): GenMessage<([A-Za-z_$][\w$]*)> = [^;]*?messageDesc\([^;]*?\);/gu,
    );
    for (const declaration of declarations) {
      const path = /(?:, \d+)+\);$/u.exec(declaration[0])?.[0];
      const schemaName = declaration[1];
      const name = declaration[2];
      if (path !== undefined && schemaName !== undefined && name !== undefined)
        names.set(path, { name, schemaName });
    }
    return names;
  },

  /**
   * Adds the type alias and typed constant for one Entity state.
   *
   * @param file The containing Proto file.
   * @param message The Entity state descriptor.
   * @param id The first declared ID field.
   * @param kind The Entity kind from its option.
   * @param content The Protobuf-ES output.
   * @param generatedNames The original Protobuf-ES message exports.
   * @returns The updated source with a type-only reference to the Entity kind.
   */
  typedSchema(
    file: DescFile,
    message: DescMessage,
    id: DescField,
    kind: number,
    content: string,
    generatedNames: ReadonlyMap<string, { readonly name: string; readonly schemaName: string }>,
  ): string {
    const marker = stateMarkers.get(kind);
    if (marker === undefined)
      throw new Error(`spine-proto: ${message.typeName}: unsupported Entity kind ${String(kind)}`);
    const { name, schemaName } = EntitySchemaTyping.generatedName(file, message, generatedNames);
    const escapedSchemaName = schemaName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const declaration = new RegExp(
      `(export const ${escapedSchemaName}: )GenMessage<${escapedName}>( = )`,
      "u",
    );
    if (!declaration.test(content))
      throw new Error(`spine-proto: ${file.proto.name}: missing generated ${schemaName}`);
    const type =
      `GenMessage<${name}> & ` +
      `import("@spine-event-engine/core/codegen/entity-state.js").${marker}<` +
      `NonNullable<${name}[${JSON.stringify(id.localName)}]>>`;
    const withAlias = content.replace(
      declaration,
      (_matched, prefix: string, suffix: string) =>
        `export type ${schemaName} = ${type};\n\n` +
        `/**\n * Describes the Protobuf fields of ${name}.\n */\n` +
        `${prefix}${schemaName}${suffix}`,
    );
    return EntitySchemaTyping.typedSchemaValue(file, schemaName, withAlias);
  },

  /**
   * Applies the same Entity type to the generated schema value.
   *
   * @param file The containing Proto file.
   * @param schemaName The generated schema export name.
   * @param content The source with the schema type alias.
   * @returns The source with the typed schema value.
   */
  typedSchemaValue(file: DescFile, schemaName: string, content: string): string {
    const escapedSchemaName = schemaName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const value = new RegExp(
      `(export const ${escapedSchemaName}: ${escapedSchemaName} = [^;]+)(;)`,
      "u",
    );
    if (!value.test(content))
      throw new Error(`spine-proto: ${file.proto.name}: missing generated ${schemaName} value`);
    return content.replace(
      value,
      (_matched, declaration: string, semicolon: string) =>
        `${declaration} as ${schemaName}${semicolon}`,
    );
  },

  /**
   * Checks interface declarations against the generated sources before publication.
   *
   * @param schema The Buf descriptor view.
   * @param protobuf The Protobuf-ES output with typed Entity schemas.
   */
  generateInterfaces(schema: Schema, protobuf: CodeGeneratorResponse): void {
    const view = stagedSourceView();
    const generatedFiles = new Map(
      protobuf.file
        .filter((file) => file.name.endsWith(".ts"))
        .map((file) => [
          resolve(view?.stagedGeneratedRoot ?? process.cwd(), file.name),
          file.content,
        ]),
    );
    InterfaceGenerator.generateWithProvider(
      schema,
      new AuthoredInterfaceProvider(),
      view === undefined ? undefined : { ...view, generatedFiles },
    );
  },

  /**
   * Adds invariant ID and Entity-kind types to original schema exports.
   *
   * @param schema The Buf descriptor view.
   * @param response The Protobuf-ES response.
   */
  generate(schema: Schema, response: CodeGeneratorResponse): void {
    const extension = EntitySchemaTyping.entityOption(schema.allFiles);
    for (const file of schema.files) {
      const fileName = `${file.name}_pb.ts`;
      const output = response.file.find((candidate) => candidate.name === fileName);
      if (output?.content === undefined)
        throw new Error(`spine-proto: missing generated schema file ${fileName}`);
      let content = output.content;
      const generatedNames = EntitySchemaTyping.generatedNames(content);
      const commandFile = /(?:^|\/)(?:commands|[^/]+_commands)\.proto$/u.test(file.proto.name);
      for (const message of EntitySchemaTyping.messages(file)) {
        const kind =
          extension?.kind === "extension" && hasOption(message, extension)
            ? (getOption(message, extension) as { readonly kind?: number }).kind
            : undefined;
        if (kind === undefined && !commandFile) continue;
        const id = EntitySchemaTyping.eligibleId(message);
        if (kind === undefined || kind === 4) continue;
        content = EntitySchemaTyping.typedSchema(file, message, id, kind, content, generatedNames);
      }
      output.content = content;
    }
  },
});

/**
 * Adds ID types to the original Protobuf-ES schema exports.
 *
 * @param schema The Buf descriptor view.
 * @param response The Protobuf-ES output to augment.
 */
export const typedEntitySchemas = (schema: Schema, response: CodeGeneratorResponse): void => {
  EntitySchemaTyping.generate(schema, response);
};

/**
 * Generates all model outputs from one Buf request.
 */
export const spinePlugin: Plugin = {
  /**
   * Name reported by the single Buf plugin.
   */
  name: "protoc-gen-spine",

  /**
   * Version reported by the single Buf plugin.
   */
  version: "1.0.0",

  /**
   * Builds all model outputs from one Buf request.
   *
   * @param request The compiler request containing every selected file.
   * @returns One response with unique output paths.
   */
  run(request) {
    const protobuf = protobufEs.protocGenEs.run(request);
    // Third-party Proto files do not follow the application's Command naming convention.
    if (process.env.SPINE_PROTO_SCHEMA_SOURCE === "dependency") return protobuf;
    const secondary = createEcmaScriptPlugin({
      name: "protoc-gen-spine",
      version: "1.0.0",
      generateTs(schema) {
        typedEntitySchemas(schema, protobuf);
        if (process.env.SPINE_PROTO_SCHEMA_SOURCE === "application") return;
        RejectionGenerator.generateCompanions(schema);
        EntityQueryGenerator.generate(schema);
        AppQueryGenerator.generate(schema);
        EntitySchemaTyping.generateInterfaces(schema, protobuf);
      },
    }).run(request);
    const names = new Set<string>();
    for (const file of [...protobuf.file, ...secondary.file]) {
      if (names.has(file.name)) throw new Error(`spine-proto: duplicate output path ${file.name}`);
      names.add(file.name);
    }
    protobuf.file.push(...secondary.file);
    return protobuf;
  },
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runNodeJs(spinePlugin);
