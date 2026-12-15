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

import { createTestTemporarySpace } from "./test-temporary.mjs";

/**
 * Creates a directory shared by the test workers of one Vitest project.
 *
 * @param project Project that supplies the directory to its workers.
 * @returns A teardown function that removes the directory after the workers finish.
 */
export function setup(project) {
  const space = createTestTemporarySpace();
  project.provide("spineTemporaryDirectory", space.directory);
  return () => space.cleanup();
}
