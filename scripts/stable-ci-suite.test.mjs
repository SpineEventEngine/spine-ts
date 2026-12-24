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

import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { infrastructureTestFiles, sequentialTestFiles } from "./test-inventory.mjs";
import infrastructureConfig from "../vitest.infrastructure.config.ts";
import ordinaryConfig from "../vitest.config.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const applicationSuite = ordinaryConfig.test.projects.find(
  (project) => project.test?.name === "application",
).test;
const expectedInfrastructureFiles = [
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
];

describe("stable CI test inventory", () => {
  it("runs packed builds and timing-sensitive tests once, apart from parallel files", () => {
    const sequential = ordinaryConfig.test.projects.find(
      (project) => project.test?.name === "sequential",
    ).test;
    expect(sequential.fileParallelism).toBe(false);
    expect(sequential.include).toEqual(sequentialTestFiles);
    expect(sequential.env).toEqual(applicationSuite.env);
    expect(applicationSuite.exclude).toEqual(expect.arrayContaining(sequentialTestFiles));
    for (const file of sequentialTestFiles) {
      expect(existsSync(join(root, file))).toBe(true);
      expect(infrastructureTestFiles).not.toContain(file);
    }
  });

  it("runs dependency compatibility in the native Node suite only", () => {
    const nativeTest = "scripts/dependency-compatibility.test.mjs";
    const rootPackage = JSON.parse(readFileSync(join(root, "package.json")));
    expect(rootPackage.scripts["test:node:generated"]).toContain(nativeTest);
    expect(applicationSuite.exclude).toContain(nativeTest);
  });

  it("keeps the exact external-provider files outside the ordinary Vitest suite", () => {
    expect(infrastructureTestFiles).toEqual(expectedInfrastructureFiles);
    expect(new Set(infrastructureTestFiles).size).toBe(infrastructureTestFiles.length);
    for (const file of infrastructureTestFiles) {
      expect(existsSync(join(root, file))).toBe(true);
    }

    expect(applicationSuite.exclude).toEqual(expect.arrayContaining(infrastructureTestFiles));
  });

  it("keeps provider tests available only through explicit infrastructure commands", () => {
    expect(infrastructureConfig.test?.include).toEqual(infrastructureTestFiles);

    const datastore = JSON.parse(
      readFileSync(join(root, "packages/storage-datastore/package.json")),
    );
    expect(datastore.scripts["test:emulator"]).toContain("vitest.infrastructure.config.ts");
    expect(datastore.scripts["test:cloud"]).toMatch(
      /^node scripts\/verify-cloud-config\.mjs && pnpm /u,
    );
    expect(datastore.scripts["test:cloud"]).toContain("vitest.infrastructure.config.ts");
    expect(datastore.scripts["test:cloud"]).toContain("datastore-cloud.test.ts");
    expect(datastore.scripts["test:cloud"]).not.toContain("inbox-provider-cleanup.test.ts");
    expect(datastore.scripts["test:emulator"]).toMatch(
      /^node scripts\/verify-emulator-config\.mjs && SPINE_TS_INBOX_PROVIDER=datastore pnpm /u,
    );
    expect(datastore.scripts["test:emulator"]).toContain("inbox-provider-cleanup.test.ts");
    expect(datastore.scripts["test:emulator"]).toContain("datastore-agent-history.test.ts");
    expect(datastore.scripts["test:emulator"]).toContain("datastore-agent-live-commit.test.ts");

    const mysql = JSON.parse(readFileSync(join(root, "packages/storage-mysql/package.json")));
    expect(mysql.scripts["test:mysql"]).toContain("vitest.infrastructure.config.ts");
    expect(mysql.scripts["test:mysql"]).toMatch(
      /^node scripts\/mysql\.mjs && SPINE_TS_INBOX_PROVIDER=mysql pnpm /u,
    );
    expect(mysql.scripts["test:mysql"]).toContain("inbox-provider-cleanup.test.ts");
    expect(mysql.scripts["test:mysql"]).toContain("inbox-provider-faults.integration.test.ts");
    expect(mysql.scripts["test:mysql"]).toContain("mysql-agent-history.test.ts");

    const postgres = JSON.parse(readFileSync(join(root, "packages/storage-postgres/package.json")));
    expect(postgres.scripts["test:postgresql"]).toMatch(
      /^node scripts\/postgresql\.mjs && SPINE_TS_INBOX_PROVIDER=postgresql pnpm /u,
    );
    expect(postgres.scripts["test:postgresql"]).toContain("vitest.infrastructure.config.ts");
    expect(postgres.scripts["test:postgresql"]).toContain("postgresql-integration.test.ts");
    expect(postgres.scripts["test:postgresql"]).toContain(
      "inbox-provider-faults.integration.test.ts",
    );
    expect(postgres.scripts["test:postgresql"]).toContain("postgres-agent-history.test.ts");
    expect(postgres.scripts["test:postgresql:16"]).toMatch(
      /^SPINE_TS_POSTGRESQL_EXPECTED_MAJOR=16 pnpm test:postgresql$/u,
    );
    expect(postgres.scripts["test:postgresql:18"]).toMatch(
      /^SPINE_TS_POSTGRESQL_EXPECTED_MAJOR=18 pnpm test:postgresql$/u,
    );
  });

  it("fails provider commands before Vitest when their required setup is absent", () => {
    const cloudVerifier = spawnSync(
      process.execPath,
      ["packages/storage-datastore/scripts/verify-cloud-config.mjs"],
      { env: withoutProviderEnvironment() },
    );
    expect(cloudVerifier.status).not.toBe(0);

    const emulatorVerifier = spawnSync(
      process.execPath,
      ["packages/storage-datastore/scripts/verify-emulator-config.mjs"],
      { env: withoutProviderEnvironment() },
    );
    expect(emulatorVerifier.status).not.toBe(0);

    const mysqlVerifier = spawnSync(
      process.execPath,
      ["packages/storage-mysql/scripts/mysql.mjs"],
      {
        env: withoutProviderEnvironment(),
      },
    );
    expect(mysqlVerifier.status).not.toBe(0);

    const postgresVerifier = spawnSync(
      process.execPath,
      ["packages/storage-postgres/scripts/postgresql.mjs"],
      { env: withoutProviderEnvironment() },
    );
    expect(postgresVerifier.status).not.toBe(0);
  });

  it("retains self-contained loopback and child-process coverage in the ordinary suite", () => {
    const managedDeliveryTest =
      "packages/delivery-client/test/managed-remote-delivery-readiness.integration.test.ts";
    expect(infrastructureTestFiles).not.toContain(managedDeliveryTest);
    expect(applicationSuite.exclude).not.toContain(managedDeliveryTest);
    const ordinaryFiles = (applicationSuite.include ?? []).flatMap((pattern) =>
      globSync(pattern, { cwd: root }),
    );
    expect(ordinaryFiles).toContain(managedDeliveryTest);
  });
});

function withoutProviderEnvironment() {
  const environment = { ...process.env };
  delete environment.DATASTORE_EMULATOR_HOST;
  delete environment.DATASTORE_PROJECT_ID;
  delete environment.SPINE_TS_MYSQL_URL;
  delete environment.SPINE_TS_MYSQL_ADMIN_URL;
  delete environment.SPINE_TS_POSTGRESQL_URL;
  delete environment.SPINE_TS_POSTGRESQL_EXPECTED_MAJOR;
  return environment;
}
