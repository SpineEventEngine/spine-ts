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

import { AsyncLocalStorage } from "node:async_hooks";
import type { TenantId } from "@spine-event-engine/proto";
import { TenantBoundary } from "@spine-event-engine/storage/provider";
import { SINGLE_TENANT, type TenantIndexSetting } from "./tenant-index.js";

/**
 * Identifies a complete tenant absent from a receiving Bounded Context's live index.
 */
export class TenantUnknownError extends Error {
  /**
   * Stable structured error type for missing live membership.
   */
  readonly type = "TENANT_UNKNOWN" as const;

  readonly #tenant: ReturnType<typeof TenantBoundary.from>;

  /**
   * Captures the rejected tenant without retaining a mutable caller message.
   *
   * @param tenantId Complete unknown tenant identity.
   * @param contextName Receiving Bounded Context name.
   */
  constructor(
    tenantId: TenantId,
    readonly contextName: string,
  ) {
    const tenant = TenantBoundary.from(tenantId);
    const kind = tenant.tenantId.kind;
    const label =
      kind.case === "value" ? kind.value : kind.case === undefined ? "" : kind.value.value;
    super(`Tenant "${label}" is not registered for ${contextName}.`);
    this.name = "TenantUnknownError";
    this.#tenant = tenant;
  }

  /**
   * Returns a detached copy of the complete rejected identity.
   *
   * @returns Complete tenant identity.
   */
  get tenantId(): TenantId {
    return this.#tenant.tenantId;
  }
}

/**
 * Admission is valid only for the duration of one accepted dispatch or query.
 * Async tasks that outlive their caller cannot reuse it for later requests.
 */
interface AcceptedInput {
  readonly index: TenantIndexSetting;
  readonly tenant: string | symbol;
  active: boolean;
}

const acceptedInput = new AsyncLocalStorage<AcceptedInput>();

/**
 * Checks a receiving context's current membership after shape validation.
 */
export const TenantAdmissions: Readonly<{
  /**
   * Runs work already accepted at the application boundary or persisted in its Inbox.
   * @typeParam T Result of the accepted operation.
   */
  withAccepted<T>(
    index: TenantIndexSetting,
    tenantId: TenantId | undefined,
    action: () => Promise<T>,
  ): Promise<T>;

  /**
   * Checks an independent read unless it continues the same accepted input.
   */
  requireRead(
    index: TenantIndexSetting,
    contextName: string,
    multitenant: boolean,
    tenantId?: TenantId,
  ): Promise<void>;

  /**
   * Checks registration at a new entry point.
   */
  require(
    index: TenantIndexSetting,
    contextName: string,
    multitenant: boolean,
    tenantId?: TenantId,
  ): Promise<void>;
}> = Object.freeze({
  /**
   * Makes admission available to child reads in the same application and tenant.
   * @typeParam T Result of the accepted operation.
   */
  async withAccepted<T>(
    index: TenantIndexSetting,
    tenantId: TenantId | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    if (tenantId === undefined || index === SINGLE_TENANT) return action();
    const scope = { index, tenant: TenantBoundary.from(tenantId).key, active: true };
    try {
      return await acceptedInput.run(scope, action);
    } finally {
      scope.active = false;
    }
  },

  /**
   * Reuses admission only for the same directory and complete tenant identity.
   */
  async requireRead(index, contextName, multitenant, tenantId): Promise<void> {
    const input = acceptedInput.getStore();
    if (
      multitenant &&
      input?.active &&
      index === input.index &&
      tenantId !== undefined &&
      input.tenant === TenantBoundary.from(tenantId).key
    )
      return;
    await TenantAdmissions.require(index, contextName, multitenant, tenantId);
  },

  /**
   * Requires live membership before tenant-specific work.
   *
   * @param index Receiving Bounded Context's marker or effective directory.
   * @param contextName Diagnostic context name.
   * @param multitenant Whether a tenant identity applies.
   * @param tenantId Complete supplied tenant identity, when applicable.
   * @returns Completion when current membership permits this input.
   */
  async require(index, contextName, multitenant, tenantId): Promise<void> {
    if (!multitenant) {
      if (tenantId !== undefined)
        throw new Error(`Single-tenant storage "${contextName}" does not accept context.tenantId.`);
      return;
    }
    if (tenantId === undefined)
      throw new Error(`Multitenant storage "${contextName}" requires context.tenantId.`);
    if (index === SINGLE_TENANT)
      throw new Error(`Multitenant storage "${contextName}" requires a tenant index.`);
    const boundary = TenantBoundary.from(tenantId);
    if (!(await index.contains(boundary.tenantId)))
      throw new TenantUnknownError(boundary.tenantId, contextName);
  },
});
