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

declare const aggregateId: unique symbol;
declare const processManagerId: unique symbol;
declare const projectionId: unique symbol;
declare const agentId: unique symbol;

/**
 * Associates an Aggregate state schema with its identifier type.
 *
 * @typeParam Id The identifier type of the Aggregate.
 */
export interface AggregateState<Id> {
  /**
   * Checks the Aggregate identifier type in both directions.
   *
   * @param id The Aggregate identifier.
   * @returns The same identifier type.
   */
  readonly [aggregateId]: (id: Id) => Id;
}

/**
 * Associates a Process Manager state schema with its identifier type.
 *
 * @typeParam Id The identifier type of the Process Manager.
 */
export interface ProcessManagerState<Id> {
  /**
   * Checks the Process Manager identifier type in both directions.
   *
   * @param id The Process Manager identifier.
   * @returns The same identifier type.
   */
  readonly [processManagerId]: (id: Id) => Id;
}

/**
 * Associates a Projection state schema with its identifier type.
 *
 * @typeParam Id The identifier type of the Projection.
 */
export interface ProjectionState<Id> {
  /**
   * Checks the Projection identifier type in both directions.
   *
   * @param id The Projection identifier.
   * @returns The same identifier type.
   */
  readonly [projectionId]: (id: Id) => Id;
}

/**
 * Associates an Agent state schema with its identifier type.
 *
 * @typeParam Id The identifier type of the Agent.
 */
export interface AgentState<Id> {
  /**
   * Checks the Agent identifier type in both directions.
   *
   * @param id The Agent identifier.
   * @returns The same identifier type.
   */
  readonly [agentId]: (id: Id) => Id;
}
