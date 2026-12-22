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

import { create, equals, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import type { AiFailure, AiRegistry } from "@spine-event-engine/ai";
import { AnyPacker } from "@spine-event-engine/core";
import { VersionSchema } from "@spine-event-engine/proto";
import type { AiOperationId } from "@spine-event-engine/proto/agent";
import type { CallModel } from "@spine-event-engine/proto/generated/spine/agent/commands_pb.js";
import type { ModelCallSucceeded } from "@spine-event-engine/proto/generated/spine/agent/events_pb.js";
import type { ModelCallFailed } from "@spine-event-engine/proto/generated/spine/agent/rejections_pb.js";
import {
  Agent,
  Aggregate,
  Assign,
  BoundedContext,
  Command,
  type BoundedContextBuilder,
  Projection,
  React,
  Subscribe,
  Throws,
  type RepositoryOptions,
} from "@spine-event-engine/server";

import {
  type CancelReleaseGeneration,
  type ChangeReleaseInputs,
  RequestReleaseGenerationSchema,
  type EditReleaseNotes,
  type OpenReleaseDraft,
  type PrepareReleaseNotesExport,
  type RequestReleaseGeneration,
} from "../../generated/spine/examples/releasenotes/commands_pb.js";
import {
  ReleaseInputsChangedSchema,
  ReleaseGenerationStatusChangedSchema as GenerationStatusSchema,
  ReleaseGenerationFailedSchema,
  ReleaseNotesProposedSchema,
  ReleaseGenerationCanceledSchema,
  ReleaseGenerationCancelIgnoredSchema as CancelIgnoredSchema,
  ReleaseNotesExportPreparedSchema as ExportPreparedSchema,
  ReleaseDraftOpenedSchema,
  ReleaseGenerationAlreadyRequestedSchema as GenerationAcknowledgedSchema,
  ReleaseGenerationRequestedSchema,
  ReleaseNotesEditedSchema,
  ReleaseNotesStagedSchema,
  ReleaseProposalDiscardedSchema,
  type ReleaseDraftOpened,
  type ReleaseInputsChanged,
  type ReleaseGenerationFailed,
  type ReleaseGenerationStatusChanged,
  type ReleaseGenerationCanceled,
  type ReleaseGenerationCancelIgnored,
  type ReleaseNotesExportPrepared,
  type ReleaseGenerationAlreadyRequested,
  type ReleaseGenerationRequested,
  type ReleaseNotesEdited,
  type ReleaseNotesProposed,
  type ReleaseNotesStaged,
  type ReleaseProposalDiscarded,
} from "../../generated/spine/examples/releasenotes/events_pb.js";
import {
  ReleaseDraftAlreadyOpen,
  ReleaseGenerationConflict,
  ReleaseGenerationInputsConflict,
  ReleaseExportUnavailable,
  ReleaseInputsConflict,
  StaleReleaseEdit,
  InvalidReleaseMarkdown,
} from "../../generated/spine/examples/releasenotes/rejections.js";
import {
  ReleaseDraftStateSchema,
  ReleaseDraftViewSchema,
  ReleaseNotesAgentStateSchema as AgentStateSchema,
} from "../../generated/spine/examples/releasenotes/states_pb.js";
import {
  ReleaseExportSnapshotSchema,
  ReleaseGenerationReceiptSchema,
  ReleaseMarkdownContentSchema,
  ReleaseNotesDocumentSchema,
  type ReleaseDraftId,
} from "../../generated/spine/examples/releasenotes/types_pb.js";
import { ReleaseMarkdown } from "./markdown.js";
import { draftReleaseNotes } from "./model.js";

const safeGenerationFailureCodes = new Set<AiFailure["code"]>([
  "INVALID_INPUT",
  "UNSUPPORTED_CAPABILITY",
  "AUTHENTICATION_REQUIRED",
  "RATE_LIMITED",
  "UNAVAILABLE",
  "REFUSED",
  "INVALID_OUTPUT",
  "BUDGET_EXCEEDED",
  "TOOL_FAILED",
  "TOOL_OUTCOME_UNKNOWN",
  "CANCELLED",
  "DEADLINE_EXCEEDED",
]);

/**
 * Retains an editor's current release draft and accepted generation identities.
 */
export class ReleaseDraft extends Aggregate<ReleaseDraftId, typeof ReleaseDraftStateSchema> {
  // prettier-ignore

  /**
   * Opens one draft with a fixed repository selection.
   *
   * @param command Initial editor inputs.
   * @returns The first authoritative draft event.
   */
  @Assign
  @Throws(ReleaseDraftAlreadyOpen)
  open(command: OpenReleaseDraft): ReleaseDraftOpened {
    if (this.version.number !== 0)
      throw ReleaseDraftAlreadyOpen.create({ id: this.id });
    this.update((state) => Object.assign(state, create(ReleaseDraftStateSchema, {
      id: this.id,
      title: command.title,
      comparison: command.comparison,
      audience: command.audience,
      markdown: create(ReleaseMarkdownContentSchema),
    })));
    return create(ReleaseDraftOpenedSchema, {
      id: this.id,
      title: command.title,
      comparison: command.comparison,
      audience: command.audience,
    });
  }

  // prettier-ignore

  /**
   * Replaces reviewed inputs while retaining the fixed repository selection.
   *
   * @param command New comparison and audience at the displayed Entity Version.
   * @returns Authoritative changed-input event.
   */
  @Assign
  @Throws(ReleaseInputsConflict)
  changeInputs(command: ChangeReleaseInputs): ReleaseInputsChanged {
    if (!command.expectedVersion || !equals(VersionSchema, command.expectedVersion, this.version) ||
        command.comparison?.repository?.value !== this.state.comparison?.repository?.value)
      throw ReleaseInputsConflict.create({ id: this.id });
    const comparisonChanged = command.comparison?.base?.value !== this.state.comparison?.base?.value ||
      command.comparison?.target?.value !== this.state.comparison?.target?.value ||
      command.comparison?.policy !== this.state.comparison?.policy;
    const markdown = comparisonChanged ? create(ReleaseMarkdownContentSchema) : this.state.markdown;
    this.update((state) => {
      state.comparison = command.comparison;
      state.audience = command.audience;
      state.markdown = markdown;
      state.pendingGeneration = undefined;
      state.pendingInputVersion = undefined;
      state.generationStatus = "inputs-changed";
    });
    return create(ReleaseInputsChangedSchema, {
      id: this.id, comparison: command.comparison,
      audience: command.audience, markdown,
    });
  }

  // prettier-ignore

  /**
   * Publishes a complete snapshot or acknowledges an exact accepted replay.
   *
   * @param command Trusted catalog, instruction, and fixed model selection.
   * @returns An Agent-triggering Event or an idempotent acknowledgement.
   */
  @Assign
  @Throws(ReleaseGenerationConflict, ReleaseGenerationInputsConflict)
  requestGeneration(command: RequestReleaseGeneration): ReleaseGenerationRequested | ReleaseGenerationAlreadyRequested {
    const inputDigest = createHash("sha256")
      .update(toBinary(RequestReleaseGenerationSchema, command)).digest("hex");
    const prior = this.state.receipts.find((receipt) =>
      receipt.generation?.value === command.generation?.value);
    if (prior !== undefined) {
      if (prior.inputDigest !== inputDigest)
        throw ReleaseGenerationConflict.create({ id: this.id, generation: command.generation });
      return create(GenerationAcknowledgedSchema, {
        id: this.id, generation: command.generation, inputDigest,
      });
    }
    if (!command.expectedVersion || !equals(VersionSchema, command.expectedVersion, this.version) ||
        command.conversation === undefined ||
        (this.state.conversation !== undefined &&
          this.state.conversation.value !== command.conversation.value))
      throw ReleaseGenerationInputsConflict.create({ id: this.id, generation: command.generation });
    return this.beginGeneration(command, inputDigest);
  }

  /**
   * Starts one accepted generation after the Aggregate checks its Version and identity.
   *
   * @param command Complete accepted input.
   * @param inputDigest Digest of the original submitted command.
   * @returns Snapshot for the per-draft Agent.
   */
  private beginGeneration(
    command: RequestReleaseGeneration,
    inputDigest: string,
  ): ReleaseGenerationRequested {
    this.update((state) => {
      state.pendingGeneration = command.generation;
      state.pendingInputVersion = this.version;
      state.generationStatus = "requested";
      state.conversation = command.conversation;
      state.receipts.push(
        create(ReleaseGenerationReceiptSchema, {
          generation: command.generation,
          inputDigest,
        }),
      );
    });
    return create(ReleaseGenerationRequestedSchema, {
      id: this.id,
      generation: command.generation,
      inputVersion: this.version,
      comparison: this.state.comparison,
      catalog: command.catalog,
      audience: this.state.audience,
      instruction: command.instruction,
      currentMarkdownText: new TextDecoder("utf-8", { fatal: true }).decode(
        this.state.markdown?.utf8,
      ),
      conversation: command.conversation,
      selection: command.selection,
      inputDigest,
      title: this.state.title,
    });
  }

  // prettier-ignore

  /**
   * Replaces exact Markdown and invalidates any outstanding proposal.
   *
   * @param command Editor replacement based on the displayed Entity Version.
   * @returns Authoritative edited-Markdown event.
   */
  @Assign
  @Throws(StaleReleaseEdit, InvalidReleaseMarkdown)
  edit(command: EditReleaseNotes): ReleaseNotesEdited {
    if (!command.expectedVersion || !equals(VersionSchema, command.expectedVersion, this.version) ||
        command.markdown === undefined)
      throw StaleReleaseEdit.create({ id: this.id });
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(command.markdown.utf8);
    } catch {
      throw InvalidReleaseMarkdown.create({ id: this.id });
    }
    this.update((state) => {
      state.markdown = command.markdown;
      state.pendingGeneration = undefined;
      state.pendingInputVersion = undefined;
      state.generationStatus = "edited";
    });
    return create(ReleaseNotesEditedSchema, { id: this.id, markdown: command.markdown });
  }

  // prettier-ignore

  /**
   * Stops only the matching pending generation without changing Markdown.
   *
   * @param command Exact generation selected for cancellation.
   * @returns Authoritative cancellation or no change for an older generation.
   */
  @Assign
  cancelGeneration(command: CancelReleaseGeneration): ReleaseGenerationCanceled | ReleaseGenerationCancelIgnored {
    if (command.generation?.value !== this.state.pendingGeneration?.value)
      return create(CancelIgnoredSchema, { id: this.id, generation: command.generation });
    this.update((state) => {
      state.pendingGeneration = undefined;
      state.pendingInputVersion = undefined;
      state.generationStatus = "canceled";
    });
    return create(ReleaseGenerationCanceledSchema, { id: this.id, generation: command.generation });
  }

  // prettier-ignore

  /**
   * Prepares the exact current Markdown as an immutable export snapshot.
   *
   * @param command Current Entity Version.
   * @returns Correlated snapshot for a trusted local export.
   */
  @Assign
  @Throws(ReleaseExportUnavailable)
  prepareExport(command: PrepareReleaseNotesExport): ReleaseNotesExportPrepared {
    const markdown = this.state.markdown;
    if (!markdown || !command.expectedVersion ||
        !equals(VersionSchema, command.expectedVersion, this.version))
      throw ReleaseExportUnavailable.create({ id: this.id });
    const bytes = new Uint8Array(markdown.utf8);
    return create(ExportPreparedSchema, {
      id: this.id,
      snapshot: create(ReleaseExportSnapshotSchema, {
        sourceVersion: this.version,
        digest: ReleaseMarkdown.digest(bytes),
        markdown: bytes,
      }),
    });
  }

  // prettier-ignore

  /**
   * Admits only the latest proposal against its historical input Version.
   *
   * @param event Agent proposal with audited operation identity.
   * @returns Staged notes or an explicit stale-proposal decision.
   */
  @React onProposed(event: ReleaseNotesProposed): ReleaseNotesStaged | ReleaseProposalDiscarded {
    if (event.generation?.value !== this.state.pendingGeneration?.value ||
        !event.inputVersion || !this.state.pendingInputVersion || !this.state.title || !event.document ||
        !equals(VersionSchema, event.inputVersion, this.state.pendingInputVersion))
      return create(ReleaseProposalDiscardedSchema, {
        id: this.id, generation: event.generation,
      });
    const markdown = create(ReleaseMarkdownContentSchema, {
      utf8: ReleaseMarkdown.render(this.state.title, event.document),
    });
    this.update((state) => {
      state.markdown = markdown;
      state.pendingGeneration = undefined;
      state.pendingInputVersion = undefined;
      state.generationStatus = "staged";
    });
    return create(ReleaseNotesStagedSchema, {
      id: this.id, generation: event.generation, markdown,
    });
  }

  // prettier-ignore

  /**
   * Records only a failure for the latest eligible generation.
   *
   * @param event Safe Agent failure with its original generation identity.
   * @returns Authoritative status or no change for an older generation.
   */
  @React onFailed(event: ReleaseGenerationFailed): ReleaseGenerationStatusChanged | undefined {
    if (event.generation?.value !== this.state.pendingGeneration?.value ||
        !event.inputVersion || !this.state.pendingInputVersion ||
        !equals(VersionSchema, event.inputVersion, this.state.pendingInputVersion)) return undefined;
    this.update((state) => {
      state.pendingGeneration = undefined;
      state.pendingInputVersion = undefined;
      state.generationStatus = `failed:${event.reason}`;
    });
    return create(GenerationStatusSchema, {
      id: this.id, generation: event.generation,
      reason: event.reason,
    });
  }
}

/**
 * Drafts one evidence-backed proposal per accepted generation Command.
 */
export class ReleaseNotesAgent extends Agent<ReleaseDraftId, typeof AgentStateSchema> {
  // prettier-ignore

  /**
   * Prepares a model Command from the accepted draft snapshot.
   *
   * @param event Original accepted Event and verified evidence catalog.
   * @returns Model Command submitted after this Agent turn commits.
   */
  @Command onRequested(event: ReleaseGenerationRequested): CallModel {
    if (!event.conversation || !event.generation || !event.inputVersion)
      throw new TypeError("Generation requires its conversation, identity, and input Version.");
    this.update((state) => {
      state.id = this.id;
      state.conversation = event.conversation;
      state.generation = event.generation;
    });
    return this.modelCommands.create(draftReleaseNotes, {
      conversation: event.conversation,
      input: event,
    });
  }

  // prettier-ignore

  /**
   * Returns a validated proposal for the latest accepted generation.
   *
   * @param event Typed reply to the prepared model Command.
   * @returns Proposal for Aggregate admission when the generation is current.
   */
  @React async onReplied(event: ModelCallSucceeded): Promise<ReleaseNotesProposed | undefined> {
    const request = await this.originalRequest(event.call?.id);
    if (request.generation?.value !== this.state.generation?.value) return undefined;
    const document = event.output && AnyPacker.tryUnpack(event.output, ReleaseNotesDocumentSchema);
    if (document === undefined) throw new TypeError("Model reply has no validated release document.");
    return create(ReleaseNotesProposedSchema, {
      id: this.id, generation: request.generation,
      inputVersion: request.inputVersion, document,
      operation: event.call?.id,
    });
  }

  // prettier-ignore

  /**
   * Records a safe failure for the latest accepted generation.
   *
   * @param rejection Declared model Command failure.
   * @returns Failure for Aggregate admission when the generation is current.
   */
  @React async onFailed(rejection: ModelCallFailed): Promise<ReleaseGenerationFailed | undefined> {
    const request = await this.originalRequest(rejection.call?.id);
    if (request.generation?.value !== this.state.generation?.value) return undefined;
    const code = safeGenerationFailureCodes.has(rejection.reason as AiFailure["code"]) ? rejection.reason : "other";
    console.error(`[Release Notes Studio generation] stage=invoke code=${code}`);
    return create(ReleaseGenerationFailedSchema, {
      id: this.id, generation: request.generation,
      inputVersion: request.inputVersion, reason: rejection.reason,
      operation: rejection.call?.id,
    });
  }

  /**
   * Reads the exact accepted generation Event that prepared a model call.
   *
   * @param callId Typed identity carried by the model outcome.
   * @returns Original generation request Event.
   */
  private async originalRequest(
    callId: AiOperationId | undefined,
  ): Promise<ReleaseGenerationRequested> {
    if (callId === undefined) throw new TypeError("Model outcome has no call identity.");
    const history = await this.modelCallHistory(callId);
    if (history?.source.case !== "event")
      throw new TypeError("Model request history has no original generation Event.");
    const event =
      history.source.value.message &&
      AnyPacker.tryUnpack(history.source.value.message, ReleaseGenerationRequestedSchema);
    if (event === undefined)
      throw new TypeError("Model request history has no generation request.");
    return event;
  }
}

/**
 * Shows only authoritative Aggregate decisions to the editor.
 */
export class ReleaseDraftProjection extends Projection<
  ReleaseDraftId,
  typeof ReleaseDraftViewSchema
> {
  /**
   * Records the initial draft after its Aggregate has committed.
   *
   * @param event Accepted draft opening.
   */
  @Subscribe onOpened(event: ReleaseDraftOpened): void {
    this.update((state) =>
      Object.assign(
        state,
        create(ReleaseDraftViewSchema, {
          id: event.id,
          title: event.title,
          comparison: event.comparison,
          audience: event.audience,
          markdown: create(ReleaseMarkdownContentSchema),
        }),
      ),
    );
  }

  /**
   * Records the latest accepted generation.
   *
   * @param event Authoritative accepted generation Event.
   */
  @Subscribe onRequested(event: ReleaseGenerationRequested): void {
    this.update((state) => {
      state.generation = event.generation;
      state.generationStatus = "requested";
    });
  }

  /**
   * Applies an authoritative comparison or audience change.
   *
   * @param event Accepted replacement inputs and resulting Markdown.
   */
  @Subscribe onInputsChanged(event: ReleaseInputsChanged): void {
    this.update((state) => {
      state.comparison = event.comparison;
      state.audience = event.audience;
      state.markdown = event.markdown;
      state.generationStatus = "inputs-changed";
    });
  }

  /**
   * Applies an authoritative editor change.
   *
   * @param event Committed editor replacement.
   */
  @Subscribe onEdited(event: ReleaseNotesEdited): void {
    this.update((state) => {
      state.markdown = event.markdown;
      state.generationStatus = "edited";
    });
  }

  /**
   * Applies a proposal admitted by the Aggregate.
   *
   * @param event Committed proposal decision.
   */
  @Subscribe onStaged(event: ReleaseNotesStaged): void {
    this.update((state) => {
      state.markdown = event.markdown;
      state.generationStatus = "staged";
      state.generation = event.generation;
    });
  }

  /**
   * Records an Aggregate-confirmed failure for the current generation.
   *
   * @param event Authoritative generation status.
   */
  @Subscribe onGenerationStatusChanged(event: ReleaseGenerationStatusChanged): void {
    this.update((state) => {
      state.generation = event.generation;
      state.generationStatus = `failed:${event.reason}`;
    });
  }

  /**
   * Updates cancellation of the exact pending generation into the draft view.
   *
   * @param event Authoritative cancellation.
   */
  @Subscribe onCanceled(event: ReleaseGenerationCanceled): void {
    this.update((state) => {
      state.generation = event.generation;
      state.generationStatus = "canceled";
    });
  }
}

/**
 * Private application inputs for assembling the Agent repository.
 */
export interface ReleaseContextOptions {
  /**
   * Resolves only the deployment bound to an accepted generation Event.
   */
  readonly resolveModel?: NonNullable<
    RepositoryOptions<typeof ReleaseNotesAgent>["ai"]
  >["resolveModel"];
}

/**
 * Builds the local ReleaseNotes Bounded Context with a trusted AI registry.
 */
export const ReleaseNotesContext: Readonly<{
  /**
   * Declares the Release Notes Bounded Context with trusted AI facilities.
   */
  create(ai: AiRegistry, options?: ReleaseContextOptions): BoundedContextBuilder;
}> = Object.freeze({
  /**
   * Declares the release-notes Bounded Context for an Application.
   *
   * @param ai Registry with an authorized concrete generation deployment.
   * @param options Application model resolver.
   * @returns Release Notes Bounded Context builder.
   */
  create(ai: AiRegistry, options: ReleaseContextOptions = {}): BoundedContextBuilder {
    const builder = BoundedContext.singleTenant("ReleaseNotes")

      .withAi(ai)
      .persistSystemEvents()
      .add(ReleaseDraft)
      .add(ReleaseNotesAgent, {
        ai: {
          models: [draftReleaseNotes],
          ...(options.resolveModel === undefined ? {} : { resolveModel: options.resolveModel }),
        },
      })
      .add(ReleaseDraftProjection);
    return builder;
  },
});
