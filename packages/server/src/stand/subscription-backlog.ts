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
 * Keeps waiting subscription updates in arrival order. Reversing a batch
 * once lets each delivery remove the oldest entry from the end of an array.
 *
 * @typeParam T Queued delivery.
 */
export class SubscriptionBacklog<T> {
  #incoming: T[] = [];

  #outgoing: T[] = [];

  /**
   * Returns the number of waiting updates, excluding the update in progress.
   *
   * @returns Number of queued deliveries.
   */
  get length(): number {
    return this.#incoming.length + this.#outgoing.length;
  }

  /**
   * Adds an update behind all waiting deliveries.
   *
   * @param update Delivery to enqueue.
   */
  push(update: T): void {
    this.#incoming.push(update);
  }

  /**
   * Removes the oldest update.
   *
   * @returns The next delivery, or undefined when empty.
   */
  shift(): T | undefined {
    if (this.#outgoing.length === 0 && this.#incoming.length > 0) {
      this.#outgoing = this.#incoming.reverse();
      this.#incoming = [];
    }
    return this.#outgoing.pop();
  }

  /**
   * Clears waiting deliveries when a subscription closes.
   */
  clear(): void {
    this.#incoming.length = 0;
    this.#outgoing.length = 0;
  }
}
