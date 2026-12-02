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

import { describe, expect, it } from "vitest";

import { ProtoImports } from "../src/generation/proto-imports.js";

describe("Proto import parsing", () => {
  it("reads ordinary, public, and weak imports without matching comments or quoted values", () => {
    const source = [
      'syntax = "proto3";',
      '// import "ignored-line.proto";',
      '/* import "ignored-block.proto"; */',
      'option (example.text) = "import \\"ignored-string.proto\\";";',
      "option (example.note) = 'import \"ignored-single.proto\";';",
      'option import = "ignored-field.proto";',
      'import "ordinary.proto";',
      "import public 'public.proto';",
      'import weak "weak.proto";',
      'message Unrelated { option (example.text) = "import \\"ignored-inner.proto\\";"; }',
      "",
    ].join("\n");
    expect(ProtoImports.paths(source)).toEqual(["ordinary.proto", "public.proto", "weak.proto"]);
  });
});
