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

import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const require = createRequire(import.meta.url);

const core = new URL("../packages/core/", import.meta.url).href;
let catalog;

// Native subprocess fixtures use the same test model as their parent Vitest project.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "#spine-application-proto" && context.parentURL?.startsWith(core)) {
      catalog ??= pathToFileURL(
        require("./test-application-proto.mjs").testApplicationProto(
          process.env.SPINE_CORE_FIXTURES === "1",
        ),
      ).href;
      return { shortCircuit: true, url: catalog };
    }
    return nextResolve(specifier, context);
  },
});
