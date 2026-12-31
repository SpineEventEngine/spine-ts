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

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, ScalarType } from "@bufbuild/protobuf";
import type { DescField, DescFile, DescMessage } from "@bufbuild/protobuf";
import { CodeGeneratorResponseSchema } from "@bufbuild/protobuf/wkt";
import type { Schema } from "@bufbuild/protoplugin";
import { describe, expect, it } from "vitest";
import ts from "typescript";

// prettier-ignore
import {
  file_entity_metadata_project_states,
} from "../../server/test-fixtures/generated/entity-metadata/project_states_pb.js";
import { typedEntitySchemas } from "../src/generation/spine-generator.js";

describe("one-plugin Entity schema typing", () => {
  it("rejects mismatched identifier and Entity-kind generic arguments", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-schema-id-types-"));
    const sourceFile = join(root, "schema-types.ts");
    try {
      const modules = join(root, "node_modules/@spine-event-engine");
      mkdirSync(modules, { recursive: true });
      symlinkSync(new URL("../../core", import.meta.url).pathname, join(modules, "core"));
      writeFileSync(
        sourceFile,
        [
          'import type { AggregateState, ProjectionState } from "@spine-event-engine/core/codegen/entity-state.js";',
          'type TaskId = { readonly $typeName: "example.TaskId" };',
          'type ListId = { readonly $typeName: "example.ListId" };',
          "declare const task: AggregateState<TaskId>;",
          "declare const projection: ProjectionState<TaskId>;",
          "declare function accept<Id, Schema extends AggregateState<Id>>(schema: Schema): void;",
          "accept<TaskId, typeof task>(task);",
          "// @ts-expect-error incompatible identifier",
          "accept<ListId, typeof task>(task);",
          "// @ts-expect-error incompatible Entity kind",
          "accept<TaskId, typeof projection>(projection);",
        ].join("\n"),
      );
      const program = ts.createProgram([sourceFile], {
        strict: true,
        noEmit: true,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
      });
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
      ).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("adds distinct invariant ID contracts to original schema exports", () => {
    const output = readFileSync(
      new URL(
        "../../server/test-fixtures/generated/entity-metadata/project_states_pb.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const types = 'import("@spine-event-engine/core/codegen/entity-state.js").';
    expect(output).toContain(
      "export type ProjectSchema = GenMessage<Project> & " +
        types +
        'AggregateState<NonNullable<Project["id"]>>',
    );
    expect(output).toContain(
      "export type ProjectOverviewSchema = GenMessage<ProjectOverview> & " +
        types +
        'ProjectionState<NonNullable<ProjectOverview["id"]>>',
    );
    expect(output).toContain(
      "export type ProjectWorkflowSchema = GenMessage<ProjectWorkflow> & " +
        types +
        'ProcessManagerState<NonNullable<ProjectWorkflow["id"]>>',
    );
    expect(output).toContain("export const ProjectSchema: ProjectSchema =");
    expect(output).toContain("as ProjectSchema;");
  });

  it("fails when the generated Entity export cannot be found", () => {
    const schema = {
      files: [file_entity_metadata_project_states],
      allFiles: [file_entity_metadata_project_states],
    } as unknown as Schema;
    const response = create(CodeGeneratorResponseSchema, {
      file: [
        {
          name: "entity-metadata/project_states_pb.ts",
          content: "export {};",
        },
      ],
    });
    expect(() => {
      typedEntitySchemas(schema, response);
    }).toThrow("missing generated ProjectOverviewSchema");
  });

  it("rejects prohibited IDs and direct oneof members before output", () => {
    const state = file_entity_metadata_project_states.messages.find(
      (message) => message.name === "Project",
    );
    if (state === undefined) throw new Error("Project fixture missing");
    const id = state.fields[0];
    if (id === undefined) throw new Error("Project ID fixture missing");
    const attempt = (field: Partial<DescField>) => {
      const message = { ...state, fields: [{ ...id, ...field }] } as DescMessage;
      const file = { ...file_entity_metadata_project_states, messages: [message] } as DescFile;
      const schema = { files: [file], allFiles: [file] } as unknown as Schema;
      const response = create(CodeGeneratorResponseSchema, {
        file: [
          {
            name: "entity-metadata/project_states_pb.ts",
            content: "export {};",
          },
        ],
      });
      return () => {
        typedEntitySchemas(schema, response);
      };
    };
    expect(attempt({ fieldKind: "scalar", scalar: ScalarType.BOOL })).toThrow(
      "entity_metadata.Project.id: invalid ID type",
    );
    expect(
      attempt({
        fieldKind: "scalar",
        oneof: {} as NonNullable<typeof id.oneof>,
        proto: { ...id.proto, proto3Optional: false },
      }),
    ).toThrow("entity_metadata.Project.id: ID cannot be in a oneof");
  });
});
