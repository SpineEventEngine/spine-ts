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

import { ProtoManifest, type ProtoManifest as Manifest } from "../index.js";

type ManifestReader = (packageRoot: string, manifestPath: string) => Manifest;

/**
 * Reads an exact manifest after the package root finishes initialization.
 *
 * @param packageRoot Directory containing the model package.
 * @param manifestPath Exact manifest file path.
 * @returns Validated model manifest.
 */
export const readManifestAt: ManifestReader = (packageRoot, manifestPath) =>
  ProtoManifest.read(packageRoot, manifestPath);
