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

/**
 * Reads import declarations without treating comments or quoted option values as declarations.
 */
export const ProtoImports: Readonly<{
  paths(source: string): readonly string[];
}> = Object.freeze({
  /**
   * Lists paths from ordinary, public, and weak Proto import declarations.
   *
   * @param source Authored Proto source text.
   * @returns Imported paths in source order.
   */
  paths(source: string): readonly string[] {
    const tokens = [
      ...source.matchAll(
        /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_][A-Za-z_0-9]*|[^\s]/gu,
      ),
    ]
      .map((match) => match[0])
      .filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
    const imports: string[] = [];
    let depth = 0;
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index] === "{") depth += 1;
      if (tokens[index] === "}") depth -= 1;
      if (depth !== 0 || tokens[index] !== "import" || (index > 0 && tokens[index - 1] !== ";"))
        continue;
      const modifier = tokens[index + 1];
      const pathIndex = modifier === "public" || modifier === "weak" ? index + 2 : index + 1;
      const path = tokens[pathIndex];
      if (
        path === undefined ||
        !["'", '"'].includes(path[0] ?? "") ||
        tokens[pathIndex + 1] !== ";"
      )
        continue;
      imports.push(path.slice(1, -1));
      index = pathIndex + 1;
    }
    return imports;
  },
});
