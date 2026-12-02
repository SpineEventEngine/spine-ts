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

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { ApplicationCatalog } from "../src/generation/application-catalog.js";
import { InstalledPackages } from "../src/generation/installed-packages.js";

it("includes installed optional and peer models while allowing absent optional packages", () => {
  const app = mkdtempSync(join(tmpdir(), "spine-optional-model-"));
  try {
    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({
        name: "ledger",
        dependencies: { middle: "1", overwritten: "1" },
        optionalDependencies: { overwritten: "2" },
      }),
    );
    const middle = join(app, "node_modules/middle");
    mkdirSync(middle, { recursive: true });
    writeFileSync(
      join(middle, "package.json"),
      JSON.stringify({
        name: "middle",
        optionalDependencies: { invoice: "1", absent: "1" },
        peerDependencies: { receipt: "1", optionalPeer: "1" },
        peerDependenciesMeta: { optionalPeer: { optional: true } },
      }),
    );
    for (const [name, message] of [
      ["invoice", "Invoice"],
      ["receipt", "Receipt"],
    ] as const) {
      const root = join(app, "node_modules", name);
      mkdirSync(join(root, "proto"), { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
      writeFileSync(
        join(root, "proto", name + ".proto"),
        `syntax = "proto3"; package ledger; message ${message} {}`,
      );
    }
    ApplicationCatalog.generate(app);
    const catalog = readFileSync(join(app, "generated/application-proto.ts"), "utf8");
    expect(catalog).toContain("invoice_pb.js");
    expect(catalog).toContain("receipt_pb.js");
    rmSync(join(app, "node_modules/receipt"), { recursive: true });
    expect(() => InstalledPackages.roots(app)).toThrow("cannot resolve dependency receipt");
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});
