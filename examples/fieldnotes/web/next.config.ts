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

import type { NextConfig } from "next";
import { ApplicationCatalog } from "@spine-event-engine/proto-tools";

const root = import.meta.dirname;
ApplicationCatalog.generate(root);

/**
 * Keeps callback query credentials out of development request logs.
 */
const config: NextConfig = {
  reactStrictMode: true,
  logging: { incomingRequests: false },
  agentRules: false,

  webpack: ApplicationCatalog.webpack(root),
};

export default config;
