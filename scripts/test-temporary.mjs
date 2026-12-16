/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND,
 * either express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Creates an isolated directory for temporary test fixtures.
 *
 * @returns The canonical directory path and a function that removes only that directory.
 */
export function createTestTemporarySpace() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "spine-test-"));
  return {
    directory,

    /**
     * Removes the fixtures even if a test already removed part of the tree.
     */
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
