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
 * Nominal base class for a decorated standalone Command assignee.
 */
export abstract class AbstractAssignee {
  private readonly assigneeBrand!: never;
}

/**
 * Runs assigned Commands independently of the bus dispatch that admitted them.
 * A Bounded Context waits for these handlers and their produced signals during shutdown.
 */
export abstract class AsyncCommandHandler extends AbstractAssignee {}

/**
 * Nominal base class for a decorated standalone Command commander.
 */
export abstract class AbstractCommander {
  private readonly commanderBrand!: never;
}

/**
 * Nominal base class for a decorated standalone Event reactor.
 */
export abstract class AbstractEventReactor {
  private readonly eventReactorBrand!: never;
}

/**
 * Nominal base class for a decorated standalone Event subscriber.
 */
export abstract class AbstractEventSubscriber {
  private readonly eventSubscriberBrand!: never;

  /**
   * Returns whether this subscriber takes matching Events and state updates from
   * other Bounded Contexts. Override and return `false` for local-only intake.
   *
   * @returns `true` by default.
   */
  takesEventsOfOtherContexts(): boolean {
    return true;
  }
}

/**
 * Base class for a standalone subscriber of Events and Entity state updates.
 * A subscriber receives matching Events from every Bounded Context by default.
 */
export abstract class AbstractSubscriber extends AbstractEventSubscriber {}
