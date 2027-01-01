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
import {
  DoubleValueSchema,
  EnumValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import type { Transport } from "@connectrpc/connect";
import { AnyPacker } from "@spine-event-engine/base";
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
  ProjectOverviewSchema,
  ProjectOverviewWithMetricsSchema,
  ProjectStatus,
} from "../../core/test-fixtures/generated/project_states_pb.js";
import {
  DecimalProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
  UInt32WrappedProjectSchema,
  UInt64WrappedProjectSchema,
} from "../../core/test-fixtures/generated/identity_states_pb.js";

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

it("packs generated wrapper, decimal, and enum IDs in Subscribe targets", async () => {
  const topics: Topic[] = [];
  const client = Client.usingTransport({ transport: capturingTransport(topics) });
  const handle = await client.asGuest().createSubscription([
    state(UInt32WrappedProjectSchema)
      .byId(0xffff_ffff)
      .observe(() => undefined),
    state(UInt64WrappedProjectSchema)
      .byId((1n << 64n) - 1n)
      .observe(() => undefined),
    state(DecimalProjectSchema)
      .byId("18446744073709551615")
      .observe(() => undefined),
    state(PhaseProjectSchema)
      .byId(ProjectPhase.REVIEWING)
      .observe(() => undefined),
  ]);
  await handle.activate();
  const targets = topics[0]?.target;
  if (targets === undefined) throw new Error("Missing subscription targets.");
  const ids = targets.map((target) => {
    if (target.criterion.case !== "filters") throw new Error("Missing ID filter.");
    const id = target.criterion.value.idFilter?.id[0];
    if (id === undefined) throw new Error("Missing packed ID.");
    return id;
  });
  const first = ids[0];
  const second = ids[1];
  const third = ids[2];
  const fourth = ids[3];
  if (first === undefined || second === undefined || third === undefined || fourth === undefined)
    throw new Error("Missing packed ID.");
  expect(AnyPacker.unpack(first, UInt32ValueSchema).value).toBe(0xffff_ffff);
  expect(AnyPacker.unpack(second, UInt64ValueSchema).value).toBe((1n << 64n) - 1n);
  expect(AnyPacker.unpack(third, UInt64ValueSchema).value).toBe((1n << 64n) - 1n);
  expect(AnyPacker.unpack(fourth, EnumValueSchema)).toMatchObject({
    name: "REVIEWING",
    number: 2,
  });
  await handle.cancel();
  await client.close();
});

it("packs enum and scalar selections using the generated field types", async () => {
  const topics: Topic[] = [];
  const client = Client.usingTransport({ transport: capturingTransport(topics) });
  const handle = await client.asGuest().createSubscription([
    state(ProjectOverviewSchema)
      .where(eq(ProjectOverviewSchema.field.status, ProjectStatus.CLOSED))
      .observe(() => undefined),
    state(ProjectOverviewWithMetricsSchema)
      .where(eq(ProjectOverviewWithMetricsSchema.field.doubleValue, 1.25))
      .where(eq(ProjectOverviewWithMetricsSchema.field.floatValue, 2.5))
      .where(eq(ProjectOverviewWithMetricsSchema.field.uint64Value, 9n))
      .where(eq(ProjectOverviewWithMetricsSchema.field.fixed64Value, 10n))
      .where(eq(ProjectOverviewWithMetricsSchema.field.uint32Value, 11))
      .where(eq(ProjectOverviewWithMetricsSchema.field.fixed32Value, 12))
      .where(eq(ProjectOverviewWithMetricsSchema.field.sfixed64Value, -13n))
      .where(eq(ProjectOverviewWithMetricsSchema.field.sint64Value, -14n))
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
    [ProjectOverviewSchema.field.status, "CLOSED"],
    [ProjectOverviewSchema.field.status, 1.5],
    [ProjectOverviewWithMetricsSchema.field.doubleValue, "1.25"],
    [ProjectOverviewWithMetricsSchema.field.uint64Value, 9],
    [ProjectOverviewWithMetricsSchema.field.uint32Value, 9.5],
  ] as const) {
    await expect(
      client.asGuest().createSubscription([
        state(
          field === ProjectOverviewSchema.field.status
            ? ProjectOverviewSchema
            : ProjectOverviewWithMetricsSchema,
        )
          .where(eq(field, value))
          .observe(() => undefined),
      ]),
    ).rejects.toThrow(TypeError);
  }
  expect(topics).toEqual([]);
  await client.close();
});
