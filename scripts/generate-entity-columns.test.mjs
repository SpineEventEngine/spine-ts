import { describe, expect, it } from "vitest";

import { EntityColumnGenerator } from "../packages/client-node/codegen/generate-entity-columns.mjs";
import { column, entity } from "../packages/proto/src/index.ts";
import {
  ProjectSchema,
  ProjectOverviewSchema,
  projectionFieldWithRawColumnOption,
  projectionSchemaWithRawEntityOption,
  ProjectWorkflowSchema,
} from "../packages/core/test-fixtures/entity-column-fixtures.ts";

const columnOption = {
  $unknown: [{ no: column.number, wireType: 0, data: new Uint8Array([1]) }],
};
const spineOptions = EntityColumnGenerator.resolveOptions({
  allFiles: [{}],
  typesInFile: () => [entity, column],
});
const scalarBool = 8;
const scalarString = 9;

describe("Entity column companion generator", () => {
  it("selects top-level Aggregate, Projection, and Process Manager messages with annotated fields", () => {
    const nested = { ...ProjectOverviewSchema, parent: ProjectOverviewSchema };

    expect(
      EntityColumnGenerator.entities(
        {
          messages: [ProjectOverviewSchema, ProjectSchema, ProjectWorkflowSchema, nested],
        },
        spineOptions,
      ),
    ).toEqual([ProjectOverviewSchema, ProjectSchema, ProjectWorkflowSchema]);
    expect(EntityColumnGenerator.isColumn(ProjectOverviewSchema.field.title, spineOptions)).toBe(
      true,
    );
    expect(EntityColumnGenerator.isColumn(ProjectOverviewSchema.field.note, spineOptions)).toBe(
      false,
    );
  });

  it("generates column definitions for Agent states", () => {
    const agent = {
      ...projectionSchemaWithRawEntityOption(bytes(2, 8, 5)),
      name: "AgentDraft",
    };
    const output = generatedOutput();
    const generatedFiles = [];

    EntityColumnGenerator.generate({
      allFiles: [{}],
      typesInFile: () => [entity, column],
      files: [
        {
          name: "acme/agent_draft",
          proto: { name: "acme/agent_draft.proto", dependency: ["spine/options.proto"] },
          messages: [agent],
        },
      ],
      generateFile(name) {
        generatedFiles.push(name);
        return output;
      },
    });

    expect(generatedFiles).toEqual(["acme/agent_draft_columns.ts"]);
    expect(output.printed.flat().join("")).toContain("AgentDraftColumnDefinition");
  });

  it("resolves Spine option descriptors from the plugin request", () => {
    expect(
      EntityColumnGenerator.resolveOptions({
        allFiles: [{}],
        typesInFile: () => [entity, column],
      }),
    ).toEqual(spineOptions);
    expect(() =>
      EntityColumnGenerator.resolveOptions({ allFiles: [{}], typesInFile: () => [] }),
    ).toThrow(/must include spine\/options\.proto descriptors/);
  });

  it("discovers entity kinds from the entity option enum descriptor", () => {
    const remappedEntity = {
      ...entity,
      message: {
        ...entity.message,
        fields: entity.message.fields.map((field) =>
          field.name === "kind"
            ? {
                ...field,
                enum: {
                  ...field.enum,
                  values: field.enum.values.map((value) =>
                    value.name === "PROJECTION" ? { ...value, number: 77 } : value,
                  ),
                },
              }
            : field,
        ),
      },
    };

    expect(
      EntityColumnGenerator.resolveOptions({
        allFiles: [{}],
        typesInFile: () => [remappedEntity, column],
      }).entity,
    ).toBe(remappedEntity);
  });

  it("maps descriptor kinds to deterministic comparison families", () => {
    expect(EntityColumnGenerator.comparison(scalarField("title", scalarString, columnOption))).toBe(
      "ordering",
    );
    expect(EntityColumnGenerator.comparison(scalarField("active", scalarBool, columnOption))).toBe(
      "equality",
    );
    expect(
      EntityColumnGenerator.comparison({
        fieldKind: "message",
        message: { typeName: "google.protobuf.Timestamp" },
      }),
    ).toBe("ordering");
    expect(
      EntityColumnGenerator.comparison({
        fieldKind: "message",
        message: { typeName: "spine.core.Version" },
      }),
    ).toBe("ordering");
    expect(
      EntityColumnGenerator.comparison({
        fieldKind: "message",
        message: { typeName: "acme.Owner" },
      }),
    ).toBe("equality");
    expect(EntityColumnGenerator.comparison({ fieldKind: "enum" })).toBe("equality");
    expect(() =>
      EntityColumnGenerator.comparison({ fieldKind: "list", localName: "tags" }),
    ).toThrow(/must be singular/);
  });

  it("rejects truncated or trailing custom-option payloads", () => {
    const malformedEntity = projectionSchemaWithRawEntityOption(bytes(4, 8, 2));
    expect(() =>
      EntityColumnGenerator.entities({ messages: [malformedEntity] }, spineOptions),
    ).toThrow();
    const trailingEntity = projectionSchemaWithRawEntityOption(bytes(3, 8, 2, 0));
    expect(() =>
      EntityColumnGenerator.entities({ messages: [trailingEntity] }, spineOptions),
    ).toThrow();
    expect(() =>
      EntityColumnGenerator.isColumn(projectionFieldWithRawColumnOption(bytes(0x80)), spineOptions),
    ).toThrow();
  });

  it("emits a codegen-subpath companion with exact local names", () => {
    const output = generatedOutput();
    const generatedFiles = [];

    EntityColumnGenerator.generate({
      allFiles: [{}],
      typesInFile: () => [entity, column],
      files: [
        {
          name: "spine/examples/todo/task_list",
          proto: {
            name: "spine/examples/todo/task_list.proto",
            dependency: ["spine/options.proto"],
          },
          messages: [ProjectSchema, ProjectOverviewSchema, ProjectWorkflowSchema],
        },
      ],
      generateFile(name) {
        generatedFiles.push(name);
        return output;
      },
    });

    expect(generatedFiles).toEqual(["spine/examples/todo/task_list_columns.ts"]);
    expect(output.imports).toContainEqual({
      from: "@spine-event-engine/client-node/codegen",
      name: "GeneratedEntityColumns",
    });
    const source = output.printed.flat().join("");
    expect(source).toContain("ProjectOverviewColumnDefinition");
    expect(source).toContain("ProjectColumnDefinition");
    expect(source).toContain("ProjectWorkflowColumnDefinition");
    expect(source).toContain("GeneratedEntityColumns.define");
    expect(source).toContain('"title"');
    expect(source).not.toContain('"note"');
  });

  it("does not create a companion for files without queryable entities", () => {
    const generatedFiles = [];
    EntityColumnGenerator.generate({
      allFiles: [{}],
      typesInFile: () => [entity, column],
      files: [{ name: "acme/messages", proto: { name: "acme/messages.proto" }, messages: [] }],
      generateFile(name) {
        generatedFiles.push(name);
        return generatedOutput();
      },
    });
    expect(generatedFiles).toEqual([]);
  });
});

function bytes(...values) {
  return new Uint8Array(values);
}

function scalarField(localName, scalar, options) {
  return { localName, fieldKind: "scalar", scalar, proto: { options } };
}

function generatedOutput() {
  const imports = [];
  const printed = [];
  return {
    imports,
    printed,
    export(_declaration, name) {
      return `export const ${name}`;
    },
    import(name, from) {
      imports.push({ from, name });
      return name;
    },
    importSchema(message) {
      return `${message.name}Schema`;
    },
    preamble() {},
    print(...parts) {
      printed.push(parts);
    },
  };
}
