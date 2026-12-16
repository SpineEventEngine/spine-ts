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

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SUBSCRIPTION_RECONCILIATION_MS,
  SubscriptionCleanupRetry,
} from "../src/spi/subscription-lifecycle.js";

describe("Subscription expiry retries", () => {
  afterEach(() => vi.useRealTimers());

  it("retries through the latest failed cutoff and stops after success", async () => {
    vi.useFakeTimers();
    const purge = vi
      .fn<(cutoff: number) => Promise<void>>()
      .mockRejectedValueOnce(new Error("storage unavailable"))
      .mockResolvedValue(undefined);
    const cleanup = new SubscriptionCleanupRetry(purge);
    cleanup.retry(4);
    cleanup.retry(12);
    cleanup.retry(8);
    await vi.advanceTimersByTimeAsync(SUBSCRIPTION_RECONCILIATION_MS - 1);
    expect(purge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(purge.mock.calls).toEqual([[12]]);
    await vi.advanceTimersByTimeAsync(2 * SUBSCRIPTION_RECONCILIATION_MS);
    expect(purge.mock.calls).toEqual([[12], [12]]);
    expect(vi.getTimerCount()).toBe(0);
    cleanup.close();
  });

  it("cancels the timer on close and ignores later failures", async () => {
    vi.useFakeTimers();
    const purge = vi.fn(() => Promise.resolve());
    const cleanup = new SubscriptionCleanupRetry(purge);
    cleanup.retry(10);
    cleanup.close();
    cleanup.retry(20);
    await vi.advanceTimersByTimeAsync(SUBSCRIPTION_RECONCILIATION_MS);
    expect(purge).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
