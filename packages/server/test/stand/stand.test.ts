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

import { create } from "@bufbuild/protobuf";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  Application,
  BoundedContext,
  ProcessManager,
  Projection,
  Repository,
  StandStateTypeError,
} from "../../src/index.js";
import { ServerEnvironment } from "../../src/server/server-environment.js";
import { EnvironmentType } from "../../src/server/environment.js";
import { seedRepositoryCurrent } from "../../test-fixtures/seed-repository-current.js";
import { serverTestFixturesProtoModule } from "../../test-fixtures/generated/proto-module.js";
import {
  ProjectOverviewSchema,
  ProjectProfileViewSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import { InternalProjectQueueSchema } from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";

void serverTestFixturesProtoModule;

class Overview extends Projection<string, typeof ProjectOverviewSchema> {}
class Profile extends Projection<string, typeof ProjectProfileViewSchema> {}
class Queue extends ProcessManager<string, typeof InternalProjectQueueSchema> {}

async function fixture() {
  const storage = new InMemoryStorageFactory();
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use({ storageFactory: storage });
    })
    .build();
  const application = await Application.newBuilder()
    .setServerEnvironment(environment)
    .add(
      BoundedContext.singleTenant("Projects")
        .add(new Repository({ entityType: Overview, schema: ProjectOverviewSchema }))
        .add(new Repository({ entityType: Profile, schema: ProjectProfileViewSchema }))
        .add(new Repository({ entityType: Queue, schema: InternalProjectQueueSchema })),
    )
    .build();
  onTestFinished(() => application.close());
  const context = application.contexts()[0];
  if (context === undefined) throw new Error("Expected Projects Bounded Context.");
  return { stand: context.stand(), storage };
}

describe("Stand repository reads", () => {
  it("registers the Entity repositories during Bounded Context assembly", async () => {
    const { stand } = await fixture();
    expect(stand.stateTypes()).toEqual([
      ProjectOverviewSchema.typeName,
      ProjectProfileViewSchema.typeName,
      InternalProjectQueueSchema.typeName,
    ]);
  });

  it("returns saved state and version from its registered repository", async () => {
    const { stand, storage } = await fixture();
    const state = create(ProjectOverviewSchema, {
      id: "project-1",
      name: "Ready",
      priority: 2,
    });
    await seedRepositoryCurrent(storage, ProjectOverviewSchema, "Projects", state, 7n);
    const rows = await stand.queryVersioned(ProjectOverviewSchema, { ids: ["project-1"] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toEqual(state);
    expect(rows[0]?.version?.number).toBe(7);
    const first = rows[0];
    if (first === undefined) throw new Error("Expected a stored project.");
    first.state.name = "Mutated reader copy";
    expect(
      (await stand.queryVersioned(ProjectOverviewSchema, { ids: ["project-1"] }))[0]?.state.name,
    ).toBe("Ready");
  });

  it("returns an empty result for a known type and rejects an unknown type", async () => {
    const { stand } = await fixture();
    await expect(stand.queryVersioned(ProjectOverviewSchema, {})).resolves.toEqual([]);
    const unregistered = { ...ProjectOverviewSchema, typeName: "unknown.State" };
    await expect(stand.queryVersioned(unregistered, {})).rejects.toBeInstanceOf(
      StandStateTypeError,
    );
  });

  it("keeps internal Entity states outside outward reads", async () => {
    const { stand, storage } = await fixture();
    await seedRepositoryCurrent(
      storage,
      InternalProjectQueueSchema,
      "Projects",
      create(InternalProjectQueueSchema, { id: "queue-1", queue: "private" }),
    );
    await expect(stand.queryVersioned(InternalProjectQueueSchema, {})).rejects.toThrow(/internal/);
  });

  it("selects archived and deleted records only when the query requests them", async () => {
    const { stand, storage } = await fixture();
    for (const [id, archived, deleted] of [
      ["live", false, false],
      ["archived", true, false],
      ["deleted", false, true],
    ] as const) {
      await seedRepositoryCurrent(
        storage,
        ProjectOverviewSchema,
        "Projects",
        create(ProjectOverviewSchema, { id, name: id, priority: 1 }),
        3n,
        { archived, deleted },
      );
    }
    expect(
      (await stand.readAllVersioned(ProjectOverviewSchema)).map((row) => row.state.id),
    ).toEqual(["live"]);
    expect(
      (await stand.queryVersioned(ProjectOverviewSchema, { ids: ["deleted"] })).map(
        (row) => row.state.id,
      ),
    ).toEqual(["deleted"]);
  });
});
