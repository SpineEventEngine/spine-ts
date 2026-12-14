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

import type { Timestamp } from "@bufbuild/protobuf/wkt";

import type { InboxMessage } from "./inbox.js";

/**
 * One Inbox page with a receive-time boundary independent of its contents.
 */
export class InboxPage {
  readonly #boundary: Timestamp | undefined;

  /**
   * Creates a page from a completed read and its next-page lookup.
   * @param rows Messages selected for this page.
   * @param lookup Reads messages received strictly after the supplied time, or from the start.
   */
  constructor(
    private readonly rows: readonly InboxMessage[],
    private readonly lookup: (sinceWhen?: Timestamp) => Promise<readonly InboxMessage[]>,
  ) {
    const last = rows.at(-1);
    this.#boundary = last && { ...last.whenReceived };
    Object.freeze(this);
  }

  /**
   * Returns this page's messages in storage order.
   * @returns The messages returned by this read.
   */
  contents(): readonly InboxMessage[] {
    return this.rows;
  }

  /**
   * Loads the next page after this page's last receive time.
   * @returns The next nonempty page, or undefined at the end.
   */
  async next(): Promise<InboxPage | undefined> {
    const rows = await this.lookup(this.#boundary && { ...this.#boundary });
    return rows.length === 0 ? undefined : new InboxPage(rows, this.lookup);
  }
}
