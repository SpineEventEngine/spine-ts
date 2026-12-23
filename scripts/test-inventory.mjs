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
 * Application builds compete with each other for memory. Running them alongside
 * compiler, live Git worker startup, and large RPC suites can exhaust those
 * tests' deadlines. Vitest runs these files in sequence in the same coverage run.
 */
export const sequentialTestFiles = Object.freeze([
  "packages/proto-tools/test/external-consumer.test.ts",
  "packages/proto-tools/test/proto-tools.test.ts",
  "packages/proto-tools/test/application-vite.test.ts",
  "packages/proto-tools/test/standalone-model-freshness.test.ts",
  "scripts/snapshot-artifacts.test.mjs",
  "packages/server/test/handler/handler-decorators.test.ts",
  "packages/server/test/services/spine-services.test.ts",
  "packages/delivery-client/test/e2e/multi-machine-delivery.test.ts",
  "examples/release-notes/test/studio-service.test.ts",
  "examples/orders/test/load-runner.test.ts",
]);

/**
 * Tests that need a separately provisioned external service or provider account.
 *
 * Ordinary CI always excludes these paths. Their package commands select them
 * through `vitest.infrastructure.config.ts` after checking their own setup.
 */
export const infrastructureTestFiles = Object.freeze([
  "examples/fieldnotes/server/test/firebase-emulator.test.ts",
  "examples/fieldnotes/server/test/postgres-live.test.ts",
  "examples/orders/test/postgres-live.test.ts",
  "examples/orders/test/datastore-live.test.ts",
  "packages/auth/test/sessions/persistent-opaque-providers.test.ts",
  "packages/auth/test/sessions/persistent-opaque-preparation.test.ts",
  "packages/storage-datastore/test/datastore-cloud.test.ts",
  "packages/storage-datastore/test/datastore-emulator.test.ts",
  "packages/storage-datastore/test/datastore-agent-history.test.ts",
  "packages/storage-datastore/test/datastore-agent-live-commit.test.ts",
  "packages/storage-postgres/test/postgresql-integration.test.ts",
  "packages/storage-postgres/test/postgres-agent-history.test.ts",
  "packages/storage-mysql/test/mysql-integration.test.ts",
  "packages/storage-mysql/test/mysql-agent-history.test.ts",
  "packages/server/test/delivery/inbox-provider-cleanup.test.ts",
  "packages/server/test/delivery/inbox-provider-faults.integration.test.ts",
  "packages/server/test/delivery/sql-recovery-clock.integration.test.ts",
  "packages/server-blackbox-tests/test/project-process-matrix.integration.test.ts",
  "packages/server-blackbox-tests/test/project-process-faults.integration.test.ts",
  "packages/server-blackbox-tests/test/project-shared-takeover.integration.test.ts",
  "packages/server-blackbox-tests/test/project-subscription-transports.integration.test.ts",
  "packages/server-blackbox-tests/test/native-public-preparation.integration.test.ts",
  "packages/server-blackbox-tests/test/agent-recovery/response-saved.test.ts",
]);
