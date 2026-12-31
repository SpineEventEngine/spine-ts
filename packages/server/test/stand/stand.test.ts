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
import { EventSchema, TenantIdSchema } from "@spine-event-engine/proto";
import { SubscriptionSchema } from "@spine-event-engine/proto/client";
import { EventStore, InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, onTestFinished, vi } from "vitest";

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
import { Stand, standAccess } from "../../src/stand/stand.js";
import { EventBus } from "../../src/bus/event-bus.js";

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

  it("reads each registered Projection from its repository storage", async () => {
    const { stand, storage } = await fixture();
    await seedRepositoryCurrent(
      storage,
      ProjectOverviewSchema,
      "Projects",
      create(ProjectOverviewSchema, { id: "shared-id", name: "Overview" }),
    );
    await seedRepositoryCurrent(
      storage,
      ProjectProfileViewSchema,
      "Projects",
      create(ProjectProfileViewSchema, { id: "shared-id" }),
    );

    const overview = await stand.queryVersioned(ProjectOverviewSchema, { ids: ["shared-id"] });
    const profile = await stand.queryVersioned(ProjectProfileViewSchema, { ids: ["shared-id"] });
    expect(overview).toHaveLength(1);
    expect(overview[0]?.state.name).toBe("Overview");
    expect(profile).toHaveLength(1);
    expect(profile[0]?.state.$typeName).toBe(ProjectProfileViewSchema.typeName);
  });

  it("omits version metadata when the stored state has no committed version", async () => {
    const { stand, storage } = await fixture();
    await seedRepositoryCurrent(
      storage,
      ProjectOverviewSchema,
      "Projects",
      create(ProjectOverviewSchema, { id: "unversioned", name: "Draft" }),
      0n,
    );

    const rows = await stand.queryVersioned(ProjectOverviewSchema, { ids: ["unversioned"] });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.version).toBeUndefined();
  });

  it("returns an empty result for a known type and rejects an unknown type", async () => {
    const { stand } = await fixture();
    await expect(stand.queryVersioned(ProjectOverviewSchema, {})).resolves.toEqual([]);
    const unregistered = { ...ProjectOverviewSchema, typeName: "unknown.State" };
    await expect(stand.queryVersioned(unregistered, {})).rejects.toBeInstanceOf(
      StandStateTypeError,
    );
  });

  it("returns no records for an explicitly empty ID selection", async () => {
    const { stand, storage } = await fixture();
    await seedRepositoryCurrent(
      storage,
      ProjectOverviewSchema,
      "Projects",
      create(ProjectOverviewSchema, { id: "project-1", name: "Ready" }),
    );

    await expect(stand.queryVersioned(ProjectOverviewSchema, { ids: [] })).resolves.toEqual([]);
    expect(await stand.readAllVersioned(ProjectOverviewSchema)).toHaveLength(1);
  });

  it("rejects tenant selection on a single-tenant Stand", async () => {
    const { stand } = await fixture();
    const tenantId = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });

    await expect(stand.readAllVersioned(ProjectOverviewSchema, { tenantId })).rejects.toThrow(
      /does not accept tenantId/,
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
    expect(
      (await stand.queryVersioned(ProjectOverviewSchema, { ids: ["archived"] })).map(
        (row) => row.state.id,
      ),
    ).toEqual(["archived"]);
  });

  it("rejects new reads after closing while retaining registered observer metadata", async () => {
    const { stand } = await fixture();
    const observed = stand.observedState(ProjectOverviewSchema.typeName);
    expect(observed?.schema).toBe(ProjectOverviewSchema);
    expect(stand.observedState("unknown.State")).toBeUndefined();
    const closed = stand.close();
    expect(stand.close()).toBe(closed);
    await closed;
    await expect(stand.queryVersioned(ProjectOverviewSchema)).rejects.toThrow("Stand is closed.");
    expect(() => stand.stateTypes()).toThrow("Stand is closed.");
  });

  it("runs direct read admission before a repository query", async () => {
    const { stand } = await fixture();
    const admission = vi.fn(() => {
      throw new Error("Reads are paused.");
    });
    standAccess.setPublicAdmission(stand, admission);
    await expect(stand.readAllVersioned(ProjectOverviewSchema)).rejects.toThrow(
      "Reads are paused.",
    );
    expect(admission).toHaveBeenCalledOnce();
    expect(() => {
      standAccess.setPublicAdmission({} as Stand, admission);
    }).toThrow("Stand admission requires a Stand instance.");
    expect(() => {
      standAccess.setAdmission({} as Stand, () => Promise.resolve());
    }).toThrow("Stand admission requires a Stand instance.");
  });

  it("requires a tenant for multitenant reads", async () => {
    const stand = new Stand({ context: { name: "TenantReads", multitenant: true } });
    const repository = { stateSchema: ProjectOverviewSchema } as never;
    stand.registerTypeSupplier(repository);
    stand.registerTypeSupplier(repository);
    try {
      expect(stand.stateTypes()).toEqual([ProjectOverviewSchema.typeName]);
      await expect(stand.readAllVersioned(ProjectOverviewSchema)).rejects.toThrow(
        /requires tenantId/,
      );
    } finally {
      await stand.close();
    }
  });

  it("skips subscription targets without a registered source", async () => {
    const { stand } = await fixture();
    const bus = new EventBus(
      new EventStore(
        { name: "UnregisteredTargets", multitenant: false },
        new InMemoryStorageFactory(),
      ),
    );
    standAccess.connect(stand, bus);
    const unknownEvent = create(SubscriptionSchema, {
      topic: {
        target: [{ type: "unknown.Event", criterion: { case: "includeAll", value: true } }],
      },
    });
    const knownState = create(SubscriptionSchema, {
      topic: {
        target: [
          {
            type: ProjectOverviewSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    expect(standAccess.observe(stand, unknownEvent, 0, vi.fn())).toBeUndefined();
    expect(standAccess.observe(stand, knownState, 0, vi.fn())).toBeUndefined();
    await bus.close();
  });

  it("requires one read policy installation and a retained Event payload", async () => {
    const stand = new Stand({ context: { name: "FilteredEvents", multitenant: false } });
    try {
      expect(() => {
        standAccess.installReadFilters({} as Stand, []);
      }).toThrow("Read filters require a Stand instance.");
      standAccess.installReadFilters(stand, []);
      expect(() => {
        standAccess.installReadFilters(stand, []);
      }).toThrow("Stand read filters are already installed.");
      await expect(
        standAccess.filterEvent(stand, create(EventSchema), {
          operation: {
            kind: "history",
            history: { source: "entity-events", entityId: "project-1", depth: 1 },
          },
        }),
      ).rejects.toThrow("Retained Event payload is missing.");
    } finally {
      await stand.close();
    }
  });
});
