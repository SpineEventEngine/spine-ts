/*
 * Copyright 2027, CodeMatters. All rights reserved.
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

import { create, type Message } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { TenantIdSchema } from "@spine-event-engine/proto";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, onTestFinished } from "vitest";
import { serverTestFixturesProtoModule } from "../../test-fixtures/generated/proto-module.js";
import {
  ProjectOverviewSchema,
  type ProjectOverview,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import { ReadSideFilter, type ReadSideContext } from "../../src/stand/read-side-filter.js";
import { standAccess, type StandReadOptions } from "../../src/stand/stand.js";
import { Application, BoundedContext, Projection, Repository } from "../../src/index.js";
import { ServerEnvironment } from "../../src/server/server-environment.js";
import { EnvironmentType } from "../../src/server/environment.js";
import { TestTenantIndex } from "../tenant-index-fixture.js";
import { seedRepositoryCurrent } from "../../test-fixtures/seed-repository-current.js";
import { repositoryAccess } from "../../src/repository/repository.js";
import { EntityRecords } from "../../src/entity/entity-storage-descriptor.js";

void serverTestFixturesProtoModule;

class Overview extends Projection<string, typeof ProjectOverviewSchema> {}

async function fixture(multitenant = false) {
  const storage = new InMemoryStorageFactory();
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use({ storageFactory: storage });
    })
    .build();
  const index = new TestTenantIndex();
  const builder = multitenant
    ? BoundedContext.multiTenant("TenantProjects")
    : BoundedContext.singleTenant("Projects");
  const repository = new Repository({ entityType: Overview, schema: ProjectOverviewSchema });
  const application = await Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(index)
    .add(builder.add(repository))
    .build();
  onTestFinished(() => application.close());
  const context = application.contexts()[0];
  if (context === undefined) throw new Error("Expected Projects Bounded Context.");
  return {
    stand: context.stand(),
    index,
    stored: async (id: string) => {
      const rows = await repositoryAccess.findRecords(repository, {
        predicate: { kind: "ids", ids: [id] },
      });
      return rows[0] === undefined
        ? undefined
        : (EntityRecords.unpack(ProjectOverviewSchema, rows[0].record).state as ProjectOverview);
    },
    seed: (
      state: Message,
      options: { readonly tenantId?: import("@spine-event-engine/proto").TenantId } = {},
    ) =>
      seedRepositoryCurrent(storage, ProjectOverviewSchema, context.name.value, state, 1n, options),
  };
}

describe("Stand read-side boundary", () => {
  it("keeps an async policy inside the read lifetime and propagates cancellation", async () => {
    let entered!: () => void;
    let release!: () => void;
    const policyEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    class Wait extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      async filter(state: ProjectOverview): Promise<ProjectOverview> {
        entered();
        await gate;
        return state;
      }
    }
    const { stand, seed } = await fixture();
    standAccess.installReadFilters(stand, [new Wait()]);
    await seed(
      create(ProjectOverviewSchema, {
        id: "project-1",
        name: "Private",
        priority: 1,
      }),
    );
    const abort = new AbortController();
    const reading = stand
      .queryVersioned(
        ProjectOverviewSchema,
        { ids: ["project-1"] },
        {
          signal: abort.signal,
        },
      )
      .then((rows) => rows[0]?.state);
    await policyEntered;
    let closed = false;
    const closing = stand.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    abort.abort();
    release();
    await expect(reading).rejects.toMatchObject({ code: Code.Canceled });
    await closing;
    expect(closed).toBe(true);
  });

  it("filters outward direct reads without changing retained or stored state", async () => {
    const calls: ReadSideContext[] = [];
    class Redact extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, context: ReadSideContext): ProjectOverview {
        calls.push(context);
        state.name = "Visible";
        return state;
      }
    }
    const { stand, seed, stored } = await fixture();
    standAccess.installReadFilters(stand, [new Redact()]);
    const original = create(ProjectOverviewSchema, {
      id: "project-1",
      name: "Private",
      priority: 1,
    });
    await seed(original);

    const result = await stand
      .queryVersioned(ProjectOverviewSchema, { ids: ["project-1"] })
      .then((rows) => rows[0]?.state);
    expect(result?.name).toBe("Visible");
    expect(original.name).toBe("Private");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.operation).toEqual({
      kind: "direct",
      query: { ids: ["project-1"] },
    });
    expect((await stored("project-1"))?.name).toBe("Private");
    await stand.close();
  });

  it("removes direct roots without replenishing query rows or deleting stored state", async () => {
    class RemovePrivate extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview): ProjectOverview | null {
        return state.name === "Private" ? null : state;
      }
    }
    const { stand, seed, stored } = await fixture();
    standAccess.installReadFilters(stand, [new RemovePrivate()]);
    for (const [id, name] of [
      ["project-1", "Private"],
      ["project-2", "Public"],
    ] as const) {
      await seed(create(ProjectOverviewSchema, { id, name, priority: 1 }));
    }
    expect(
      await stand
        .queryVersioned(ProjectOverviewSchema, { ids: ["project-1"] })
        .then((rows) => rows[0]?.state),
    ).toBeUndefined();
    expect(
      (await stand.queryVersioned(ProjectOverviewSchema, {})).map((row) => row.state.id),
    ).toEqual(["project-2"]);
    expect((await stored("project-1"))?.name).toBe("Private");
    await stand.close();
  });

  it("keeps one trusted context snapshot across asynchronously filtered query rows", async () => {
    let entered!: () => void;
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed: ReadSideContext[] = [];
    class Inspect extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      async filter(state: ProjectOverview, context: ReadSideContext): Promise<ProjectOverview> {
        observed.push(context);
        if (observed.length === 1) {
          entered();
          await gate;
        }
        return state;
      }
    }
    const { stand, seed } = await fixture();
    standAccess.installReadFilters(stand, [new Inspect()]);
    await seed(
      create(ProjectOverviewSchema, {
        id: "project-1",
        name: "Private one",
        priority: 1,
      }),
    );
    await seed(
      create(ProjectOverviewSchema, {
        id: "project-2",
        name: "Private two",
        priority: 1,
      }),
    );
    const request = {};
    const facts = { principal: { id: "reader-1" }, authorityFacts: { roles: ["reader"] } };
    const reading = stand.queryVersioned(ProjectOverviewSchema, request, {
      reader: facts,
    });
    await first;
    facts.principal.id = "reader-2";
    facts.authorityFacts.roles.push("admin");
    release();
    expect(await reading).toHaveLength(2);
    expect(observed.map((context) => context.principal?.id)).toEqual(["reader-1", "reader-1"]);
    expect(observed.map((context) => context.authorityFacts?.roles)).toEqual([
      ["reader"],
      ["reader"],
    ]);
    await stand.close();
  });

  it("uses the admitted tenant snapshot rather than a mutable caller claim", async () => {
    const observed: ReadSideContext[] = [];
    class Inspect extends ReadSideFilter<typeof ProjectOverviewSchema> {
      constructor() {
        super(ProjectOverviewSchema);
      }
      filter(state: ProjectOverview, context: ReadSideContext): ProjectOverview {
        observed.push(context);
        return state;
      }
    }
    const { stand, seed, index } = await fixture(true);
    standAccess.installReadFilters(stand, [new Inspect()]);
    const tenant = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    await index.keep(tenant);
    await seed(
      create(ProjectOverviewSchema, {
        id: "project-1",
        name: "Private",
        priority: 1,
      }),
      { tenantId: tenant },
    );
    let entered!: () => void;
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    standAccess.setAdmission(stand, async () => {
      entered();
      await gate;
    });
    const input = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    const claimed = create(TenantIdSchema, { kind: { case: "value", value: "tenant-b" } });
    const reading = stand
      .queryVersioned(ProjectOverviewSchema, { ids: ["project-1"] }, {
        tenantId: input,
        readSide: {
          operation: { kind: "query", query: { $typeName: "forged" } },
          effectiveTenant: claimed,
        },
      } as unknown as StandReadOptions)
      .then((rows) => rows[0]?.state);
    await admitted;
    input.kind = { case: "value", value: "tenant-b" };
    release();
    expect((await reading)?.name).toBe("Private");
    expect(observed[0]?.effectiveTenant).toEqual(tenant);
    expect(observed[0]?.operation).toEqual({
      kind: "direct",
      query: { ids: ["project-1"] },
    });
    await stand.close();
  });
});
