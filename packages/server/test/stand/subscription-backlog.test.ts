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

import { expect, it } from "vitest";
import { SubscriptionBacklog } from "../../src/stand/subscription-backlog.js";

it("delivers older updates before new arrivals and releases both batches on close", () => {
  const backlog = new SubscriptionBacklog<number>();
  backlog.push(1);
  backlog.push(2);
  expect(backlog.shift()).toBe(1);
  backlog.push(3);
  expect(backlog.length).toBe(2);
  expect(backlog.shift()).toBe(2);
  expect(backlog.shift()).toBe(3);
  expect(backlog.shift()).toBeUndefined();

  backlog.push(4);
  backlog.push(5);
  expect(backlog.shift()).toBe(4);
  backlog.push(6);
  backlog.clear();
  expect(backlog.length).toBe(0);
  expect(backlog.shift()).toBeUndefined();
});
