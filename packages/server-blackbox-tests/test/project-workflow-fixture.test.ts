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

import { describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Client as NodeClient } from "@spine-event-engine/client-node";
import { Application, Server, ServerEnvironment } from "@spine-event-engine/server";
import { BlackBox } from "@spine-event-engine/testing";
import { CreateProjectSchema } from "../generated/spine/server/testing/project_commands_pb.js";
import { ProjectCreatedSchema } from "../generated/spine/server/testing/project_events_pb.js";
import {
  PlanningStateSchema,
  StaffingStateSchema,
} from "../generated/spine/server/testing/project_workflow_pb.js";
import { projectWorkflow, projectWorkflowIds } from "../test-fixtures/project-workflow.js";

describe("Project process fixture", () => {
  it("routes one committed ProjectCreated to real planning, staffing and projection states", async () => {
    const entries: string[] = [];
    const ids = projectWorkflowIds("fixture-test", 1);
    const blackBox = await BlackBox.from(
      projectWorkflow("fixture-test", (entry) => {
        entries.push(entry.method);
      }),
    );
    try {
      const result = await blackBox
        .asGuest()
        .post(
          CreateProjectSchema,
          create(CreateProjectSchema, { project: ids.project, name: "roadmap" }),
        );
      expect(result.kind).toBe("ok");
      const events = await blackBox.eventually(
        () => blackBox.assertEvents(),
        (candidate) => candidate.length >= 1,
      );
      expect(events[0]?.message?.typeUrl).toContain(ProjectCreatedSchema.typeName);
      await blackBox.eventually(
        () => entries.length,
        (count) => count >= 5,
      );
      expect(entries).toEqual(
        expect.arrayContaining(["create", "planning", "staffing", "portfolio", "projection"]),
      );
    } finally {
      await blackBox.close();
    }
  });

  it("derives distinct recipient IDs for two ProjectCreated Events", async () => {
    const entries: string[] = [];
    const builder = projectWorkflow("two-projects", (entry) => {
      entries.push(entry.correlation);
    });
    const first = projectWorkflowIds("fixture-pair", 1);
    const second = projectWorkflowIds("fixture-pair", 2);
    const environment = ServerEnvironment.newBuilder().build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(builder)
      .build();
    const context = application.contexts()[0];
    if (context === undefined) throw new Error("Expected a Bounded Context in the Application.");
    const endpoint = await Server.atPort(0).setApplication(application).start();
    const client = NodeClient.connectTo(endpoint.baseUrl);
    try {
      for (const ids of [first, second]) {
        const result = await client.asGuest().post(
          CreateProjectSchema,
          create(CreateProjectSchema, {
            project: ids.project,
            name: `roadmap-${String(ids.project.number)}`,
          }),
        );
        expect(result.kind).toBe("ok");
      }
      await vi.waitFor(async () => {
        const states = await Promise.all([
          context
            .stand()
            .queryVersioned(PlanningStateSchema, { ids: [first.planning] })
            .then((rows) => rows[0]?.state),
          context
            .stand()
            .queryVersioned(PlanningStateSchema, { ids: [second.planning] })
            .then((rows) => rows[0]?.state),
          context
            .stand()
            .queryVersioned(StaffingStateSchema, { ids: [first.staffing] })
            .then((rows) => rows[0]?.state),
          context
            .stand()
            .queryVersioned(StaffingStateSchema, { ids: [second.staffing] })
            .then((rows) => rows[0]?.state),
        ]);
        expect(states.every((state) => state !== undefined)).toBe(true);
      });
      await vi.waitFor(() => {
        expect(entries).toHaveLength(10);
      });
      expect(entries.filter((value) => value === "fixture-pair:1")).toHaveLength(5);
      expect(entries.filter((value) => value === "fixture-pair:2")).toHaveLength(5);
    } finally {
      await client.close();
      await endpoint.close();
      await application.close();
    }
  });
});
