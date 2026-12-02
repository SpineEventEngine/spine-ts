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

import { create, type Message } from "@bufbuild/protobuf";
import {
  DoubleValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import type { Transport } from "@connectrpc/connect";
import { AnyPacker } from "@spine-event-engine/core";
import { ResponseSchema, StatusSchema } from "@spine-event-engine/proto";
import {
  SubscriptionIdSchema,
  SubscriptionSchema,
  SubscriptionUpdateSchema,
  type Subscription,
  type Target,
  type Topic,
} from "@spine-event-engine/proto/client";
import { expect, it } from "vitest";

import { Client, eq, state } from "../src/index.js";
import {
  ProjectOverviewStateSchema,
  ProjectOverviewWithMetricsStateSchema,
  ProjectStatus,
} from "../../core/test-fixtures/generated/project_states_pb.js";

function capturingTransport(topics: Topic[]): Transport {
  return {
    unary(method, _signal, _timeout, _headers, input) {
      const topic = input as Topic;
      if (method.name === "Subscribe") topics.push(topic);
      const message =
        method.name === "Subscribe"
          ? create(SubscriptionSchema, {
              id: create(SubscriptionIdSchema, { value: "selected" }),
              topic,
            })
          : create(ResponseSchema);
      return Promise.resolve({
        stream: false,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never);
    },
    async stream(method, _signal, _timeout, _headers, input) {
      const first = await (input as AsyncIterable<Message>)[Symbol.asyncIterator]().next();
      const subscription = first.value as Subscription;
      let delivered = false;
      const message: AsyncIterable<Message> = {
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              delivered
                ? new Promise<IteratorResult<Message>>(() => undefined)
                : Promise.resolve({
                    done: false as const,
                    value: create(SubscriptionUpdateSchema, {
                      subscription,
                      response: create(ResponseSchema, {
                        status: create(StatusSchema, { status: { case: "ok", value: {} } }),
                      }),
                    }),
                  }).then((result) => {
                    delivered = true;
                    return result;
                  }),
            return: () => Promise.resolve({ done: true as const, value: undefined }),
          };
        },
      };
      return {
        stream: true,
        method,
        header: new Headers(),
        trailer: new Headers(),
        service: method.parent,
        message,
      } as never;
    },
  };
}

function selectedValue(target: Target, index = 0): Any {
  if (target.criterion.case !== "filters") throw new Error("Expected selected filters.");
  const value = target.criterion.value.filter[index]?.filter[0]?.value;
  if (value === undefined) throw new Error("Expected a packed filter value.");
  return value;
}

it("packs enum and scalar selections using the generated field types", async () => {
  const topics: Topic[] = [];
  const client = Client.usingTransport({ transport: capturingTransport(topics) });
  const handle = await client.asGuest().createSubscription([
    state(ProjectOverviewStateSchema)
      .where(eq(ProjectOverviewStateSchema.field.status, ProjectStatus.CLOSED))
      .observe(() => undefined),
    state(ProjectOverviewWithMetricsStateSchema)
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.doubleValue, 1.25))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.floatValue, 2.5))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.uint64Value, 9n))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.fixed64Value, 10n))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.uint32Value, 11))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.fixed32Value, 12))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.sfixed64Value, -13n))
      .where(eq(ProjectOverviewWithMetricsStateSchema.field.sint64Value, -14n))
      .observe(() => undefined),
  ]);
  await handle.activate();
  const [enumTarget, metricsTarget] = topics[0]?.target ?? [];
  if (enumTarget === undefined || metricsTarget === undefined) throw new Error("Missing targets.");
  expect(AnyPacker.unpack(selectedValue(enumTarget), Int32ValueSchema).value).toBe(2);
  const values = [
    [DoubleValueSchema, 1.25],
    [FloatValueSchema, 2.5],
    [UInt64ValueSchema, 9n],
    [UInt64ValueSchema, 10n],
    [UInt32ValueSchema, 11],
    [UInt32ValueSchema, 12],
    [Int64ValueSchema, -13n],
    [Int64ValueSchema, -14n],
  ] as const;
  for (const [index, [schema, expected]] of values.entries())
    expect(AnyPacker.unpack(selectedValue(metricsTarget, index), schema).value).toBe(expected);
  await handle.cancel();
  await client.close();
});

it("rejects incorrectly typed enum and scalar selections before Subscribe", async () => {
  const topics: Topic[] = [];
  const client = Client.usingTransport({ transport: capturingTransport(topics) });
  for (const [field, value] of [
    [ProjectOverviewStateSchema.field.status, "CLOSED"],
    [ProjectOverviewStateSchema.field.status, 1.5],
    [ProjectOverviewWithMetricsStateSchema.field.doubleValue, "1.25"],
    [ProjectOverviewWithMetricsStateSchema.field.uint64Value, 9],
    [ProjectOverviewWithMetricsStateSchema.field.uint32Value, 9.5],
  ] as const) {
    await expect(
      client.asGuest().createSubscription([
        state(
          field === ProjectOverviewStateSchema.field.status
            ? ProjectOverviewStateSchema
            : ProjectOverviewWithMetricsStateSchema,
        )
          .where(eq(field, value))
          .observe(() => undefined),
      ]),
    ).rejects.toThrow(TypeError);
  }
  expect(topics).toEqual([]);
  await client.close();
});
