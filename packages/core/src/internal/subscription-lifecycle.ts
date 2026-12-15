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
 * Gives the client time to activate a newly registered subscription.
 */
export const SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS = 30_000;

/**
 * Interval between subscription reconciliations, including failed expiry cleanup.
 */
export const SUBSCRIPTION_RECONCILIATION_MS = 10_000;

declare const setTimeout: (
  callback: () => void,
  delay: number,
) => {
  /**
   * Removes the timer's hold on the Node.js process during a pending retry.
   */
  unref?(): void;
};
declare const clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;

/**
 * Coalesces failed expiry passes into a single retry through the latest failed cutoff.
 * Healthy registries require no timer here.
 */
export class SubscriptionCleanupRetry {
  readonly #purge: (cutoff: number) => Promise<void>;

  #timer: ReturnType<typeof setTimeout> | undefined;

  #cutoff = Number.NEGATIVE_INFINITY;

  #closed = false;

  /**
   * Handles failures of a single subscription registry.
   *
   * @param purge Removes subscriptions expired at or before the supplied millisecond.
   */
  constructor(purge: (cutoff: number) => Promise<void>) {
    this.#purge = purge;
  }

  /**
   * Schedules failed work even when no further subscriptions expire.
   *
   * @param cutoff Latest expiry included in the failed pass.
   */
  retry(cutoff: number): void {
    if (this.#closed) return;
    this.#cutoff = Math.max(this.#cutoff, cutoff);
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const through = this.#cutoff;
      this.#cutoff = Number.NEGATIVE_INFINITY;
      // spine-log-boundary: core.subscription_expiry_retry
      void this.#purge(through).catch(() => {
        this.retry(through);
      });
    }, SUBSCRIPTION_RECONCILIATION_MS);
    this.#timer.unref?.();
  }

  /**
   * Cancels scheduled work and ignores failures reported after shutdown.
   */
  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
