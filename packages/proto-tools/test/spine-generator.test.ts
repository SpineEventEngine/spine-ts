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
import { clone, create, createFileRegistry, ScalarType } from "@bufbuild/protobuf";
import { pathInFileDesc } from "@bufbuild/protobuf/codegenv2";
import type { DescField, DescFile, DescMessage } from "@bufbuild/protobuf";
import {
  CodeGeneratorResponseSchema,
  OneofDescriptorProtoSchema,
  FileDescriptorProtoSchema,
  FieldDescriptorProto_Type,
} from "@bufbuild/protobuf/wkt";
import type { Schema } from "@bufbuild/protoplugin";
import { describe, expect, it } from "vitest";
import ts from "typescript";

// prettier-ignore
import {
  file_entity_metadata_project_states,
} from "../../server/test-fixtures/generated/entity-metadata/project_states_pb.js";
// prettier-ignore
import {
  file_entity_metadata_project_commands,
} from "../../server/test-fixtures/generated/entity-metadata/project_commands_pb.js";
// prettier-ignore
import {
  file_entity_metadata_support_agent_states,
} from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
// prettier-ignore
import {
  file_entity_metadata_invalid_entity_states,
} from "../../server/test-fixtures/generated/entity-metadata/invalid_entity_states_pb.js";
// prettier-ignore
import {
  file_entity_metadata_project_events,
} from "../../server/test-fixtures/generated/entity-metadata/project_events_pb.js";
import { typedEntitySchemas } from "../src/generation/spine-generator.js";

describe("one-plugin Entity schema typing", () => {
  const state = (name: string): DescMessage => {
    const message = file_entity_metadata_project_states.messages.find((item) => item.name === name);
    if (message === undefined) throw new Error(`Missing ${name} state fixture`);
    return message;
  };

  const descriptorFor = (
    name: string,
    edit: (message: (typeof file_entity_metadata_project_states.proto.messageType)[number]) => void,
    fixture: DescFile = file_entity_metadata_project_states,
    fileName: string = fixture.proto.name,
  ): DescMessage => {
    const source = clone(FileDescriptorProtoSchema, fixture.proto);
    source.name = fileName;
    const message = source.messageType.find((item) => item.name === name);
    if (message === undefined) throw new Error(`Missing ${name} state fixture`);
    edit(message);
    const dependencies = fixture.dependencies;
    const file = createFileRegistry(source, (path) =>
      dependencies.find((dependency) => dependency.proto.name === path),
    ).getFile(source.name);
    const descriptor = file?.messages.find((item) => item.name === name);
    if (descriptor === undefined) throw new Error(`Missing ${name} descriptor`);
    return descriptor;
  };

  const schemaFor = (message: DescMessage) => {
    const file = {
      ...message.file,
      messages: [message],
    } as DescFile;
    return { files: [file], allFiles: [file] } as unknown as Schema;
  };

  const responseFor = (message: DescMessage, content?: string) => {
    const path = pathInFileDesc(message).join(", ");
    return create(CodeGeneratorResponseSchema, {
      file: [
        {
          name: `${message.file.name}_pb.ts`,
          content:
            content ??
            `export const ${message.name}Schema: GenMessage<${message.name}> = messageDesc(file, ${path});`,
        },
      ],
    });
  };

  it.each([
    ["Project", file_entity_metadata_project_states, "AggregateState"],
    ["ProjectOverview", file_entity_metadata_project_states, "ProjectionState"],
    ["ProjectWorkflow", file_entity_metadata_project_states, "ProcessManagerState"],
    ["SupportReplyDraft", file_entity_metadata_support_agent_states, "AgentState"],
  ])("types the %s state from its Entity option", (name, file, marker) => {
    const message = file.messages.find((item) => item.name === name);
    if (message === undefined) throw new Error(`Missing ${name} state fixture`);
    const response = responseFor(message);

    typedEntitySchemas(schemaFor(message), response);

    expect(response.file[0]?.content).toContain(`${marker}<NonNullable<${name}["id"]>>`);
    expect(response.file[0]?.content).toContain(`as ${name}Schema;`);
  });

  it.each([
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
  ])("accepts first-field ID scalar %s", (scalar) => {
    const message = descriptorFor("Project", (project) => {
      const first = project.field[0];
      if (first === undefined) throw new Error("Project ID fixture missing");
      first.type = scalar as unknown as FieldDescriptorProto_Type;
    });
    const response = responseFor(message);

    typedEntitySchemas(schemaFor(message), response);

    expect(response.file[0]?.content).toContain('AggregateState<NonNullable<Project["id"]>>');
  });

  it("keeps an Entity state with a message ID eligible", () => {
    const message = state("ProjectPortfolio");
    const response = responseFor(message);

    typedEntitySchemas(schemaFor(message), response);

    expect(response.file[0]?.content).toContain(
      'ProjectionState<NonNullable<ProjectPortfolio["id"]>>',
    );
  });

  it("checks a proto3 optional ID outside an explicit oneof", () => {
    const message = descriptorFor("Project", (project) => {
      const first = project.field[0];
      if (first === undefined) throw new Error("Project ID fixture missing");
      project.oneofDecl.push(create(OneofDescriptorProtoSchema, { name: "_id" }));
      first.oneofIndex = 0;
      first.proto3Optional = true;
    });
    const response = responseFor(message);

    typedEntitySchemas(schemaFor(message), response);

    expect(response.file[0]?.content).toContain('AggregateState<NonNullable<Project["id"]>>');
  });

  it("leaves a valid Command without an Entity state contract", () => {
    const command = file_entity_metadata_project_commands.messages.find(
      (item) => item.name === "CreateProject",
    );
    if (command === undefined) throw new Error("CreateProject Command fixture missing");
    const response = responseFor(command);

    typedEntitySchemas(schemaFor(command), response);

    expect(response.file[0]?.content).not.toContain("EntityState");
    expect(response.file[0]?.content).not.toContain("export type CreateProjectSchema");
  });

  it("leaves a generic Entity state schema without a typed kind", () => {
    const message = file_entity_metadata_invalid_entity_states.messages.find(
      (item) => item.name === "ProjectSearch",
    );
    if (message === undefined) throw new Error("ProjectSearch state fixture missing");
    const response = responseFor(message);

    typedEntitySchemas(schemaFor(message), response);

    expect(response.file[0]?.content).not.toContain("export type ProjectSearchSchema");
  });

  it("rejects a missing Protobuf-ES output path", () => {
    const message = state("Project");
    const response = create(CodeGeneratorResponseSchema);

    expect(() => {
      typedEntitySchemas(schemaFor(message), response);
    }).toThrow("missing generated schema file entity-metadata/project_states_pb.ts");
  });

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

  it("rejects missing and collection first fields for Entity states", () => {
    const state = file_entity_metadata_project_states.messages.find(
      (message) => message.name === "Project",
    );
    if (state === undefined) throw new Error("Project fixture missing");
    const first = state.fields[0];
    if (first === undefined) throw new Error("Project ID fixture missing");
    const response = () =>
      create(CodeGeneratorResponseSchema, {
        file: [{ name: "entity-metadata/project_states_pb.ts", content: "export {};" }],
      });
    const generate = (fields: readonly DescField[]) => {
      const message = { ...state, fields } as DescMessage;
      const file = { ...file_entity_metadata_project_states, messages: [message] } as DescFile;
      return () => {
        typedEntitySchemas({ files: [file], allFiles: [file] } as unknown as Schema, response());
      };
    };

    expect(generate([])).toThrow("entity_metadata.Project: missing first ID field");
    for (const fieldKind of ["list", "map"] as const) {
      expect(generate([{ ...first, fieldKind } as DescField])).toThrow(
        "entity_metadata.Project.id: invalid ID type",
      );
    }
    for (const typeName of [
      "google.protobuf.BoolValue",
      "google.protobuf.BytesValue",
      "google.protobuf.FloatValue",
      "google.protobuf.DoubleValue",
      "google.protobuf.Struct",
    ]) {
      expect(
        generate([
          {
            ...first,
            fieldKind: "message",
            message: { ...state, typeName },
          } as DescField,
        ]),
      ).toThrow("entity_metadata.Project.id: invalid ID type");
    }
  });

  it.each(["jobs/commands.proto", "jobs/project_commands.proto"])(
    "checks the ID of a top-level Command in %s",
    (name) => {
      const command = descriptorFor(
        "CreateProject",
        (message) => {
          const first = message.field[0];
          if (first === undefined) throw new Error("Missing CreateProject target");
          first.type = FieldDescriptorProto_Type.BOOL;
        },
        file_entity_metadata_project_commands,
        name,
      );
      expect(() => {
        typedEntitySchemas(schemaFor(command), responseFor(command));
      }).toThrow("entity_metadata.CreateProject.id: invalid ID type");
    },
  );

  it("allows an Event to start with a boolean field", () => {
    const event = descriptorFor(
      "ProjectCreated",
      (message) => {
        const first = message.field[0];
        if (first === undefined) throw new Error("Missing ProjectCreated field");
        first.name = "is_public";
        first.type = FieldDescriptorProto_Type.BOOL;
      },
      file_entity_metadata_project_events,
    );
    expect(() => {
      typedEntitySchemas(schemaFor(event), responseFor(event));
    }).not.toThrow();
  });

  it("checks the first field of a nested Command in a real file descriptor", () => {
    const name = "jobs/project_commands.proto";
    const source = create(FileDescriptorProtoSchema, {
      name,
      package: "jobs",
      syntax: "proto3",
      messageType: [
        {
          name: "ScheduleProject",
          field: [{ name: "id", number: 1, type: FieldDescriptorProto_Type.STRING }],
          nestedType: [
            {
              name: "StartProject",
              field: [{ name: "id", number: 1, type: FieldDescriptorProto_Type.BOOL }],
            },
          ],
        },
      ],
    });
    const file = createFileRegistry(source, () => undefined).getFile(name);
    if (!file) throw new Error("Missing Command file");
    const response = create(CodeGeneratorResponseSchema, {
      file: [{ name: `${file.name}_pb.ts`, content: "export {};" }],
    });
    expect(() => {
      typedEntitySchemas({ files: [file], allFiles: [file] } as unknown as Schema, response);
    }).toThrow("jobs.ScheduleProject.StartProject.id: invalid ID type");
  });
});
