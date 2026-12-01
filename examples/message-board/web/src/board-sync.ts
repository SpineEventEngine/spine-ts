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

import {
  useEntityQuery,
  useEntitySubscription,
  useSubscriptionLifecycle,
} from "@spine-event-engine/client-react";
import type {
  ClientRequest,
  SubscriptionDelivery,
  SubscriptionLifecycle,
} from "@spine-event-engine/client-web";
import type { BoardMessageView } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
import type { QueryResponse } from "@spine-event-engine/proto/client";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { BoardView } from "./board-view.js";
import { BoardPayloads } from "./board-payloads.js";

/**
 * Describes authoritative board state and its refresh operation.
 */
export interface BoardSyncResult {
  // prettier-ignore

  /**
   * Contains rows ordered from oldest to newest.
   */
  readonly rows: readonly BoardMessageView[];

  /**
   * Describes the current subscription lifecycle.
   */
  readonly lifecycle: SubscriptionLifecycle | undefined;

  /**
   * Schedules an authoritative board query.
   */
  readonly refresh: () => void;

  /**
   * Schedules a refresh after a successful post when live updates are not connected.
   */
  readonly onPosted: () => void;
}

/**
 * Returns one board's authoritative state and live update status.
 *
 * @param board Identifies the board to synchronize.
 * @param request Sends authoritative queries and subscription operations.
 * @returns The ordered rows, lifecycle, and refresh operation.
 */
export const useBoardSync = (board: string, request: ClientRequest): BoardSyncResult => {
  const [, onChange] = useReducer((value) => value + 1, 0);
  const feed = useMemo(() => new BoardFeed(board, request, onChange), [board, request]);
  const query = useEntityQuery(() => feed.view.query(), [feed]);
  const rows = feed.display(query.status === "success" ? query.value : undefined);
  const refresh = useCallback(() => {
    feed.refresh();
  }, [feed]);
  const onDelivery = useCallback(
    (delivery: SubscriptionDelivery) => {
      feed.receive(delivery);
    },
    [feed],
  );
  const observed = useRef<SubscriptionLifecycle | undefined>(undefined);
  const onLifecycle = useCallback((next: SubscriptionLifecycle) => {
    observed.current = next;
  }, []);
  const subscription = useEntitySubscription(
    feed.view.topic(),
    () => feed.view.query(),
    [feed],
    onDelivery,
    onLifecycle,
  );
  const lifecycle = useSubscriptionLifecycle(subscription);
  observed.current = lifecycle;
  const onPosted = useCallback(() => {
    if (observed.current?.state !== "connected") refresh();
  }, [refresh]);
  useBoardConnection(feed, lifecycle);
  return { rows, lifecycle, refresh, onPosted };
};

/**
 * Updates connection diagnostics and cancels outstanding reads when a board unmounts.
 *
 * @param feed The current board's live data.
 * @param lifecycle The most recent connection notice.
 */
const useBoardConnection = (
  feed: BoardFeed,
  lifecycle: SubscriptionLifecycle | undefined,
): void => {
  useEffect(() => {
    feed.start();
    return () => {
      feed.stop();
    };
  }, [feed]);
  useEffect(() => {
    if (lifecycle) feed.lifecycleChanged(lifecycle);
  }, [feed, lifecycle]);
};

/**
 * Applies live updates and refresh reads for one board.
 * One in-flight read can serve several refresh requests. A newer live update
 * takes precedence over a read that began before that update.
 */
class BoardFeed {
  readonly view: BoardView;

  private rows: readonly BoardMessageView[] = [];

  private live = false;

  private active = true;

  private revision = 0;

  private requested = 0;

  private reading: AbortController | undefined;

  /**
   * Binds the board's state and read operations to the current component.
   *
   * @param board The displayed board.
   * @param request The actor allowed to read it.
   * @param onChange Publishes changed rows to React.
   */
  constructor(
    private readonly board: string,
    private readonly request: ClientRequest,
    private readonly onChange: () => void,
  ) {
    this.view = new BoardView(board);
  }

  /**
   * Returns rows from the initial Query result until a refresh or live update supplies newer rows.
   *
   * @param response The initial Query result when available.
   * @returns The current visible rows.
   */
  display(response?: QueryResponse): readonly BoardMessageView[] {
    if (!this.live && response) this.rows = this.view.rows(response);
    return this.rows;
  }

  /**
   * Marks the component's live view as active.
   */
  start(): void {
    this.active = true;
    console.info("MessageBoard is activating live updates.", this.details());
  }

  /**
   * Cancels the current read on unmount or a board change.
   */
  stop(): void {
    this.active = false;
    this.reading?.abort();
    this.reading = undefined;
    console.info("MessageBoard is cancelling live updates.", this.details());
  }

  /**
   * Schedules a refresh for the latest board revision.
   */
  refresh(): void {
    if (!this.active) return;
    this.requested++;
    if (this.reading) return;
    this.reading = new AbortController();
    void this.read(this.reading);
  }

  /**
   * Retries a read when another refresh arrived while the previous one was pending.
   *
   * @param controller Cancels this board's in-flight read.
   * @returns Completion after the last requested read.
   */
  private async read(controller: AbortController): Promise<void> {
    try {
      let requested: number;
      do {
        requested = this.requested;
        const revision = this.revision;
        const response = await this.request
          .send(this.view.query(), { abortOn: controller.signal })
          .catch(() => undefined);
        if (controller.signal.aborted) return;
        if (response && this.revision === revision) this.replace(this.view.rows(response));
      } while (requested !== this.requested);
    } finally {
      if (this.reading === controller) this.reading = undefined;
    }
  }

  /**
   * Applies a matching live delivery, including a complete recovery replacement.
   *
   * @param delivery The wire update or replacement Query response.
   */
  receive(delivery: SubscriptionDelivery): void {
    if (delivery.kind === "resynchronization") {
      this.revision++;
      this.replace(this.view.rows(delivery.response));
      console.info("MessageBoard received authoritative board state after reconnecting.", {
        ...this.details(),
        rows: this.rows.length,
      });
      return;
    }
    const result = BoardPayloads.apply(this.board, this.rows, delivery.update);
    if (result.kind === "applied") {
      this.revision++;
      if (this.reading) this.requested++;
      this.replace(result.rows);
      console.info("MessageBoard applied a server payload.", {
        ...this.details(),
        rows: this.rows.length,
      });
    } else {
      console.warn("MessageBoard is refreshing after an unusable live update.", {
        ...this.details(),
        reason: result.reason,
      });
      this.refresh();
    }
  }

  /**
   * Records a connection change and refreshes the board when delivery may have stopped.
   *
   * @param lifecycle The latest subscription lifecycle notice.
   */
  lifecycleChanged(lifecycle: SubscriptionLifecycle): void {
    const details = { ...this.details(), generation: lifecycle.generation };
    if (lifecycle.state === "connecting") {
      if (lifecycle.attempt === 0)
        console.info("MessageBoard live updates are connecting.", details);
      else console.warn("MessageBoard live updates are reconnecting.", details);
    } else if (lifecycle.state === "connected") {
      console.info("MessageBoard live updates are connected.", details);
    } else if (lifecycle.state === "failed") {
      console.error("MessageBoard live updates failed.", details);
    } else if (lifecycle.state === "gapPossible") this.refresh();
  }

  /**
   * Publishes the latest visible rows.
   *
   * @param rows The complete board after the read or update.
   */
  private replace(rows: readonly BoardMessageView[]): void {
    this.rows = rows;
    this.live = true;
    this.onChange();
  }

  /**
   * Describes the board and its Topic in browser diagnostics.
   *
   * @returns The details shared by this view's status messages.
   */
  private details() {
    return { board: this.board, target: this.view.topic().target };
  }
}
