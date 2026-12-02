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
 * Builds the descriptor catalog for a repository test program.
 *
 * @param coreFixtures Whether the program uses Core's test schemas.
 * @returns Path to the generated catalog.
 */
export function testApplicationProto(coreFixtures?: boolean): string;

/**
 * Returns the environment passed to native test subprocesses.
 *
 * @param coreFixtures Whether the process uses Core's test schemas.
 * @returns Environment additions for Node's module resolver.
 */
export function testNodeEnvironment(coreFixtures?: boolean): Record<string, string>;
