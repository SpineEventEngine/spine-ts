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

import { create, setExtension } from "@bufbuild/protobuf";
import { MessageOptionsSchema } from "@bufbuild/protobuf/wkt";
import { EntityOptionSchema, EntityOption_Kind, entity } from "@spine-event-engine/proto";
import type { Schema } from "@bufbuild/protoplugin";
import { describe, expect, it } from "vitest";
// prettier-ignore
import {
  file_entity_metadata_project_states,
} from "../../server/test-fixtures/generated/entity-metadata/project_states_pb.js";
// prettier-ignore
import {
  file_entity_metadata_invalid_column_states,
} from "../../server/test-fixtures/generated/entity-metadata/invalid_column_states_pb.js";
import { file_invalid_column_states } from "../../core/test-fixtures/generated/invalid_column_states_pb.js";
import { file_project_states } from "../../core/test-fixtures/generated/project_states_pb.js";
import { EntityQueryGenerator } from "../src/generation/entity-query-generator.js";

describe("EntityQueryGenerator", () => {
  it("generates an Agent query from the Entity kind option", () => {
    const state = file_entity_metadata_project_states.messages.find(
      (message) => message.name === "Project",
    );
    if (state === undefined) throw new Error("Project fixture missing");
    const options = create(MessageOptionsSchema);
    setExtension(options, entity, create(EntityOptionSchema, { kind: EntityOption_Kind.AGENT }));
    const agent = { ...state, proto: { ...state.proto, options } };
    const generated: string[] = [];
    const schema = {
      files: [{ ...file_entity_metadata_project_states, messages: [agent] }],
      allFiles: [file_entity_metadata_project_states],
      generateFile: (name: string) => {
        generated.push(name);
        return {
          import: (symbol: string) => symbol,
          importSchema: (message: { readonly name: string }) => `${message.name}Schema`,
          preamble: () => undefined,
          export: (kind: string, symbol: string) => `export ${kind} ${symbol}`,
          print: () => undefined,
        };
      },
    } as unknown as Schema;

    EntityQueryGenerator.generate(schema);

    expect(generated).toEqual(["entity-metadata/project_states_query.ts"]);
  });

  it("emits a ready-to-import query for each eligible Entity kind", () => {
    const generated: string[] = [];
    const printed: string[] = [];
    const schema = {
      files: [file_entity_metadata_project_states],
      allFiles: [file_entity_metadata_project_states],
      typesInFile: () => [],
      generateFile: (name: string) => {
        generated.push(name);
        return {
          import: (name_: string) => name_,
          importSchema: (message: { readonly name: string }) => `${message.name}Schema`,
          preamble: () => undefined,
          export: (kind: string, name_: string) => `export ${kind} ${name_}`,
          print: (...parts: readonly string[]) => printed.push(parts.join("")),
        };
      },
    } as unknown as Schema;

    EntityQueryGenerator.generate(schema);

    expect(generated).toEqual(["entity-metadata/project_states_query.ts"]);
    const source = printed.join("\n");
    expect(source).toContain("export const ProjectOverviewQuery:");
    expect(source).toContain("export const ProjectOverviewQueryColumns:");
    expect(source).toContain("export const ProjectQuery");
    expect(source).toContain("export const ProjectWorkflowQuery");
    expect(source).toContain("GeneratedEntityColumns.define");
    expect(source).toContain("EntityColumn.register");
    expect(source).toContain(
      '"priority": { field: ProjectOverviewSchema.field["priority"], comparison: "ordering" }',
    );
    expect(source).toContain('idField: "id"');
  });

  it("rejects invalid marked columns in a normal application model", () => {
    const schema = {
      files: [file_entity_metadata_invalid_column_states],
      allFiles: [file_entity_metadata_invalid_column_states],
      generateFile: () => {
        throw new Error("invalid model must not emit a query");
      },
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(schema);
    }).toThrow(/column "tags" must be singular/u);
  });

  it.each([
    ["ProjectOverviewWithTags", /column "tags" must be singular/u],
    ["ProjectOverviewWithLabelCatalog", /column "labels" must be singular/u],
    ["ProjectOverviewWithDisplayLabel", /column "label" must be singular/u],
  ])("rejects the %s fixture column even with a legacy allowance", (name, error) => {
    const message = file_invalid_column_states.messages.find(
      (candidate) => candidate.name === name,
    );
    if (message === undefined) throw new Error(`Missing fixture state ${name}`);
    const schema = {
      files: [{ ...file_invalid_column_states, messages: [message] }],
      allFiles: [file_invalid_column_states],
      options: { fixtureInvalidColumns: true },
      generateFile: () => {
        throw new Error("Invalid query must not be emitted");
      },
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(schema);
    }).toThrow(error);
  });

  it("rejects a reserved system column despite a legacy allowance", () => {
    const state = file_entity_metadata_project_states.messages.find(
      (candidate) => candidate.name === "ProjectOverview",
    );
    if (state === undefined) throw new Error("Missing overview state fixture");
    const name = state.fields.find((field) => field.localName === "name");
    if (name === undefined) throw new Error("Missing name column fixture");
    const schema = {
      files: [
        {
          ...file_entity_metadata_project_states,
          messages: [{ ...state, fields: [{ ...name, localName: "archived" }] }],
        },
      ],
      allFiles: [file_entity_metadata_project_states],
      options: { fixtureInvalidColumns: true },
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(schema);
    }).toThrow(/reserved system column "archived"/u);
  });

  it("emits the comparison families of a valid state without hiding other invalid fixtures", () => {
    const overview = file_project_states.messages.find(
      (candidate) => candidate.name === "ProjectOverview",
    );
    if (overview === undefined) throw new Error("Missing overview fixture");
    const printed: string[] = [];
    const schema = {
      files: [{ ...file_project_states, messages: [overview] }],
      allFiles: [file_project_states],
      generateFile: () => ({
        import: (name: string) => name,
        importSchema: () => "ProjectOverviewSchema",
        preamble: () => undefined,
        export: (kind: string, name: string) => `export ${kind} ${name}`,
        print: (...parts: readonly string[]) => printed.push(parts.join("")),
      }),
    } as unknown as Schema;
    EntityQueryGenerator.generate(schema);
    const source = printed.join("\n");
    expect(source).toContain(
      '"status": { field: ProjectOverviewSchema.field["status"], comparison: "equality" }',
    );
    expect(source).toContain(
      '"fingerprint": { field: ProjectOverviewSchema.field["fingerprint"], comparison: "ordering" }',
    );
    expect(source).toContain(
      '"active": { field: ProjectOverviewSchema.field["active"], comparison: "equality" }',
    );
    expect(source).toContain(
      '"whenDue": { field: ProjectOverviewSchema.field["whenDue"], comparison: "ordering" }',
    );
    expect(source).toContain(
      '"owner": { field: ProjectOverviewSchema.field["owner"], comparison: "equality" }',
    );
  });

  it("does not emit a query for files without an eligible Entity state", () => {
    const noEntities = {
      files: [{ ...file_project_states, messages: [] }],
      allFiles: [file_project_states],
      generateFile: () => {
        throw new Error("No query companion is expected");
      },
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(noEntities);
    }).not.toThrow();
    const noSpineOptions = {
      files: [{ ...file_project_states, proto: { ...file_project_states.proto, dependency: [] } }],
      allFiles: [],
      generateFile: () => {
        throw new Error("No query companion is expected");
      },
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(noSpineOptions);
    }).not.toThrow();
  });

  it("rejects an Entity state with no canonical ID field", () => {
    const overview = file_project_states.messages.find(
      (candidate) => candidate.name === "ProjectOverview",
    );
    if (overview === undefined) throw new Error("Missing overview fixture");
    const schema = {
      files: [{ ...file_project_states, messages: [{ ...overview, fields: [] }] }],
      allFiles: [file_project_states],
      generateFile: () => ({
        import: () => "Unused",
        preamble: () => undefined,
      }),
    } as unknown as Schema;
    expect(() => {
      EntityQueryGenerator.generate(schema);
    }).toThrow(/has no ID field/u);
  });
});
