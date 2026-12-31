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
import { EventContextSchema, EventIdSchema, VersionSchema } from "@spine-event-engine/proto";
import { AnyPacker } from "@spine-event-engine/base";
import { Identifiers } from "@spine-event-engine/core";
import { describe, expect, it } from "vitest";

import { Application, BoundedContext, ServerEnvironment } from "@spine-event-engine/server";
import { expectWave13ContractToCompile } from "../integration/wave13-compile-contract.js";
import {
  createWave13OriginRegistry,
  wave13OriginRouting,
  Wave13OriginProjection,
} from "../integration/wave13-origin-repository.js";
import { ReviewTaskAssignedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";

describe("receptors from every Bounded Context", () => {
  it("delivers an imported Event to an ordinary generated receptor", async () => {
    const registry = createWave13OriginRegistry();
    Wave13OriginProjection.reset();
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("Red03MixedOrigin").add(Wave13OriginProjection, {
          eventRouting: wave13OriginRouting,
        }),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected the origin Bounded Context.");
    try {
      await context.eventBus().post(event(true));
    } finally {
      await application.close();
      registry.clear();
    }
    expect(Wave13OriginProjection.domesticContexts).toHaveLength(1);
    expect(Wave13OriginProjection.externalContexts).toEqual([]);
  });
  it("delivers a local Event to the same generated receptor", async () => {
    const registry = createWave13OriginRegistry();
    Wave13OriginProjection.reset();
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("Red04MixedOrigin").add(Wave13OriginProjection, {
          eventRouting: wave13OriginRouting,
        }),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected the origin Bounded Context.");
    try {
      await context.eventBus().post(event(false));
    } finally {
      await application.close();
      registry.clear();
    }
    expect(Wave13OriginProjection.domesticContexts).toHaveLength(1);
    expect(Wave13OriginProjection.externalContexts).toEqual([]);
  });
  it("exposes the dispatcher contract without an External type export", () => {
    expectWave13ContractToCompile(publicOriginContract);
  });
});

function event(externalOrigin: boolean) {
  const value = `origin-${String(externalOrigin)}`;
  return {
    $typeName: "spine.core.Event",
    id: create(EventIdSchema, { value }),
    context: create(EventContextSchema, {
      external: externalOrigin,
      producerId: Identifiers.pack("string", value),
      version: create(VersionSchema, { number: 1 }),
    }),
    message: AnyPacker.pack(
      ReviewTaskAssignedSchema,
      create(ReviewTaskAssignedSchema, { id: value, name: value }),
    ),
  } as never;
}

const publicOriginContract = `
  import type { MessageSchema } from "@spine-event-engine/base";
  import type { Event } from "@spine-event-engine/proto";
  import type { BaseHandlerMetadata, EventDispatcher } from "@spine-event-engine/server";
  import type {
    GeneratedHandlerRecordInput,
    GeneratedHandlerRegistry,
  } from "@spine-event-engine/server/spi/handler-registry";

  type Equal<Left, Right> =
    (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
  type Assert<Value extends true> = Value;
  type IsRequired<Value, Key extends keyof Value> =
    {} extends Pick<Value, Key> ? false : true;
  type RegistryReceiversAreRequired = Assert<
    Equal<IsRequired<GeneratedHandlerRegistry, "receivers">, true>
  >;
  type GeneratedOriginIsExact = Assert<
    Equal<GeneratedHandlerRecordInput["input"]["origin"], "domestic" | "external" | undefined>
  >;
  type CanonicalOriginIsExact = Assert<
    Equal<BaseHandlerMetadata["origin"], "domestic" | "external">
  >;
  type GeneratedOriginIsOptional = Assert<
    Equal<IsRequired<GeneratedHandlerRecordInput["input"], "origin">, false>
  >;
  type CanonicalOriginIsRequired = Assert<
    Equal<IsRequired<BaseHandlerMetadata, "origin">, true>
  >;
  // @ts-expect-error The server has no External type export.
  type RemovedMarker = import("@spine-event-engine/server").External<unknown>;
  void (undefined as unknown as RemovedMarker);
  const dispatcher: EventDispatcher = {
    messageSchemas: (): readonly MessageSchema[] => [],
    externalEventSchemas: (): readonly MessageSchema[] => [],
    dispatch: async (_event: Event): Promise<void> => undefined,
  };
  const generatedOrigin: GeneratedHandlerRecordInput["input"]["origin"] = undefined;
  const canonicalOrigin: BaseHandlerMetadata["origin"] = "domestic";
  void dispatcher.externalEventSchemas?.();
  void generatedOrigin;
  void canonicalOrigin;
  void (undefined as unknown as RegistryReceiversAreRequired);
  void (undefined as unknown as GeneratedOriginIsExact);
  void (undefined as unknown as CanonicalOriginIsExact);
  void (undefined as unknown as GeneratedOriginIsOptional);
  void (undefined as unknown as CanonicalOriginIsRequired);
`;
