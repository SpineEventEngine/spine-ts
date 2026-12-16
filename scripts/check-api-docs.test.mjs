/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const repoRoot = new URL("..", import.meta.url).pathname;
const checkerPath = new URL("./check-api-docs.mjs", import.meta.url).pathname;

const expectedStorageProviderExports = [
  "AgentCommitInput",
  "AgentCurrentData",
  "AgentHistoryCapacity",
  "AgentHistoryConformance",
  "AgentHistoryConformanceAdapter",
  "AgentHistoryKeys",
  "AgentHistoryOrderKey",
  "AgentHistoryPage",
  "AgentHistoryPages",
  "AgentHistoryRead",
  "AgentHistoryRecords",
  "AgentHistorySql",
  "AgentHistoryStorage",
  "AgentHistoryStorageFactories",
  "AgentHistoryStorageFactory",
  "AgentHistoryStorageInput",
  "AgentHistoryView",
  "AgentAttributes",
  "EntityCommitInput",
  "EntityCommitSnapshots",
  "EntityCommitStorage",
  "EntityCommitStorageFactories",
  "EntityCommitStorageFactory",
  "EntityEventHistoryPort",
  "EntityHistoryConformance",
  "EntityHistoryConformanceAdapter",
  "EntityIdCodec",
  "EntityRecord",
  "EntityRecordStorage",
  "EntityStateHistoryPort",
  "EntityStorageConformance",
  "EntityStorageInput",
  "EntityStoragePreparationInput",
  "ActiveAgentRecord",
  "RecordPredicateTraversal",
  "ResolvedRecordFilter",
  "ResolvedRecordPredicate",
  "ResolvedRecordOrder",
  "ResolvedRecordQuery",
  "StoragePreparation",
  "StoragePreparationMode",
  "StoragePreparations",
  "TenantBoundary",
  "TenantCatalog",
  "TenantCatalogCursor",
  "TenantCatalogPage",
  "TenantCatalogProvider",
  "TenantCatalogRead",
  "TenantCatalogReads",
  "TenantCatalogSignal",
  "disabledEventHistoryPort",
  "disabledStateHistoryPort",
  "eventHistorySpec",
  "eventStoreAccess",
  "EventStoreGroups",
  "eventStoreRecordSpec",
  "stateHistorySpec",
];

function moduleExports(path) {
  const program = ts.createProgram([path], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
  });
  const source = program.getSourceFile(path);
  const symbol =
    source === undefined ? undefined : program.getTypeChecker().getSymbolAtLocation(source);
  return symbol === undefined
    ? []
    : program
        .getTypeChecker()
        .getExportsOfModule(symbol)
        .map((value) => value.getName())
        .sort((left, right) => left.localeCompare(right));
}

describe("storage API documentation inventory", () => {
  it("documents the provider entry point separately from the storage root", () => {
    const typedoc = JSON.parse(readFileSync(resolve(repoRoot, "typedoc.json"), "utf8"));

    expect(typedoc.entryPoints).toContain("packages/storage/src/provider.ts");
  });

  it("isolates the checker TypeDoc output from docs/api/reference", () => {
    const checker = readFileSync(checkerPath, "utf8");

    expect(checker).toContain('const referencePath = join(outputDir, "reference");');
    expect(checker).toContain("await application.generateDocs(project, referencePath)");
  });

  it("generates TypeDoc in the checker process", () => {
    const checker = readFileSync(checkerPath, "utf8");

    expect(checker).toContain("Application.bootstrapWithPlugins");
    expect(checker).toContain("await application.convert()");
    expect(checker).not.toContain("runBoundedCommand(");
  });

  it("includes every published SPI subpath in TypeDoc", () => {
    const typedoc = JSON.parse(readFileSync(resolve(repoRoot, "typedoc.json"), "utf8"));

    expect(typedoc.entryPoints).toEqual(
      expect.arrayContaining([
        "packages/ai/src/spi/adapter.ts",
        "packages/ai/src/spi/runtime.ts",
        "packages/core/src/spi/subscription-lifecycle.ts",
        "packages/deployment/src/spi/backend-membership.ts",
        "packages/server/src/spi/handler-registry.ts",
        "packages/server/src/spi/delivery.ts",
      ]),
    );
  });

  it("keeps tenant and resolved query contracts in the provider module only", () => {
    const rootExports = moduleExports(resolve(repoRoot, "packages/storage/src/index.ts"));
    const providerExports = moduleExports(resolve(repoRoot, "packages/storage/src/provider.ts"));

    for (const name of [
      "RecordPredicateTraversal",
      "ResolvedRecordFilter",
      "ResolvedRecordPredicate",
      "ResolvedRecordOrder",
      "ResolvedRecordQuery",
      "TenantBoundary",
      "TenantCatalog",
      "TenantCatalogCursor",
      "TenantCatalogPage",
      "TenantCatalogProvider",
      "TenantCatalogRead",
      "TenantCatalogReads",
      "TenantCatalogSignal",
    ]) {
      expect(rootExports).not.toContain(name);
    }
    expect(providerExports).toEqual(
      [...expectedStorageProviderExports].sort((left, right) => left.localeCompare(right)),
    );
  });
});
