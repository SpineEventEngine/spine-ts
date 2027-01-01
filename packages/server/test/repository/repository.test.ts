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

import type { AggregateState } from "@spine-event-engine/core/codegen/entity-state.js";
import { create, getOption } from "@bufbuild/protobuf";
import { SignalEnvelopes } from "@spine-event-engine/core";
import { CommandContextSchema, entity, EntityOption_Kind } from "@spine-event-engine/proto";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  Aggregate,
  Agent,
  EntityHandlers,
  describeEntityMetadata,
  ProcessManager,
  Projection,
  Repository,
  RepositoryIdentityError,
  type DescriptorMessageSchema,
  type EntityOptions,
  type EntityFamily,
  type EntityMetadata,
  type RepositoryEntityType,
  type RepositoryIdentitySnapshot,
  type RepositoryOptions,
} from "../../src/index.js";
import { HandlerMetadataValues } from "../../src/handler/handler-metadata.js";
import {
  ProjectOverviewSchema,
  NativeSubscribedProjectSchema,
  ProjectSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import { ProjectSearchSchema } from "../../test-fixtures/generated/entity-metadata/invalid_entity_states_pb.js";
import { QueueAssignmentSchema } from "../../test-fixtures/generated/entity-metadata/visibility_states_pb.js";
import {
  SupportReplyDraftSchema,
  type SupportReplyAgentId,
  SupportReplyAgentIdSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  DraftSupportReplySchema,
  type DraftSupportReply,
} from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  SupportReplyDraftedSchema,
  type SupportReplyDrafted,
} from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import {
  type CreateReviewProject,
  CreateReviewProjectSchema,
} from "../../test-fixtures/generated/validation-refusal/project_commands_pb.js";

function expectRepositoryIdentityError(
  error: unknown,
  code: RepositoryIdentityError["code"],
  messageParts: readonly string[],
): void {
  expect(error).toBeInstanceOf(RepositoryIdentityError);
  const identityError = error as RepositoryIdentityError;
  expect(identityError.code).toBe(code);
  expect(identityError).not.toHaveProperty("details");

  for (const messagePart of messageParts) {
    expect(identityError.message).toContain(messagePart);
  }
}

class TaskAggregate extends Aggregate<string, typeof ProjectSchema> {}
class TaskProjection extends Projection<string, typeof ProjectOverviewSchema> {}
class TaskProcessManager extends ProcessManager<string, typeof QueueAssignmentSchema> {}
class SupportReplyAgent extends Agent<SupportReplyAgentId, typeof SupportReplyDraftSchema> {
  draft(command: DraftSupportReply): SupportReplyDrafted {
    void command;
    throw Error("Fixture method is not invoked.");
  }
}
class RequiredTaskAssignment extends ProcessManager<string, typeof QueueAssignmentSchema> {
  constructor(
    options: EntityOptions<string, typeof QueueAssignmentSchema>,
    readonly service: string,
  ) {
    super(options);
  }
}
class OptionalTaskAssignment extends ProcessManager<string, typeof QueueAssignmentSchema> {
  constructor(
    options: EntityOptions<string, typeof QueueAssignmentSchema>,
    readonly service?: string,
  ) {
    super(options);
  }
}
class RuntimeCheckedAggregate extends Aggregate<string, typeof ProjectSchema> {}
class CommandTransformingProjection extends Projection<string, typeof ProjectOverviewSchema> {
  transformTask(command: CreateReviewProject): CreateReviewProject {
    return command;
  }

  reactWithCommand(command: CreateReviewProject): CreateReviewProject {
    return command;
  }
}
class CommandTransformingAggregate extends Aggregate<string, typeof ProjectSchema> {
  transformTask(command: CreateReviewProject): CreateReviewProject {
    return command;
  }

  reactWithCommand(command: CreateReviewProject): CreateReviewProject {
    return command;
  }
}
const DomainEntityBase = {
  Aggregate,
};
const AggregateAlias = Aggregate;
abstract class DomainAggregateBase extends Aggregate<string, typeof ProjectSchema> {}
class OtherRepositoryEntityBase {
  otherBase(): string {
    return "other";
  }
}
class PlainEntityClass {
  noop(): string {
    return "plain";
  }
}

describe("repository identity", () => {
  it("rejects Agent history reads on a non-Agent repository", () => {
    const aggregate = new Repository({ entityType: TaskAggregate, schema: ProjectSchema });
    const compileOnly = () => {
      const projection = new Repository({
        entityType: TaskProjection,
        schema: ProjectOverviewSchema,
      });
      const processManager = new Repository({
        entityType: TaskProcessManager,
        schema: QueueAssignmentSchema,
      });
      // @ts-expect-error Aggregate repositories cannot request Agent history.
      aggregate.agentHistory("task-1", {});
      // @ts-expect-error Projection repositories cannot request Agent history.
      projection.agentHistory("task-1", {});
      // @ts-expect-error Process Manager repositories cannot request Agent history.
      processManager.agentHistory("task-1", {});
    };
    void compileOnly;
    const unchecked = aggregate as unknown as {
      agentHistory(id: string, scope: object): unknown;
    };
    expect(() => unchecked.agentHistory("task-1", {})).toThrow(
      "Agent read requires an Agent repository",
    );
  });

  it("accepts an Agent repository backed by the canonical ENTITY kind", () => {
    const repository = new Repository({
      entityType: SupportReplyAgent,
      schema: SupportReplyDraftSchema,
    });

    expect(repository.entityFamily).toBe("agent");
    expect(getOption(SupportReplyDraftSchema, entity).kind).toBe(EntityOption_Kind.AGENT);
    expectTypeOf<SupportReplyAgent["entityFamily"]>().toEqualTypeOf<"agent">();
  });

  it("routes an Agent assignment to its typed support-ticket identifier", async () => {
    const handlers = EntityHandlers.define(
      SupportReplyAgent,
      SupportReplyDraftSchema,
      (builder) => [builder.assign(DraftSupportReplySchema, "draft")],
    );
    const repository = new Repository({
      entityType: SupportReplyAgent,
      schema: SupportReplyDraftSchema,
      handlers,
      events: [SupportReplyDraftedSchema],
    });

    const agent = create(SupportReplyAgentIdSchema, { ticketNumber: "T-42" });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent, question: "Where is my order?" }),
      context: create(CommandContextSchema),
    });

    expect((await repository.routeCommand(command)).entityId).toEqual(agent);
  });

  it("rejects command substitutions on Aggregates", () => {
    expect(() =>
      HandlerMetadataValues.defineArity(
        CommandTransformingAggregate,
        ProjectSchema,
        (builder) => [builder.substitute(CreateReviewProjectSchema, "transformTask")],
        [{ kind: "command-substitution", methodName: "transformTask", parameterCount: 1 }],
      ),
    ).toThrow(/Process Manager/);
  });

  it("rejects command substitutions on projections before command readiness is exposed", () => {
    expect(() =>
      HandlerMetadataValues.defineArity(
        CommandTransformingProjection,
        ProjectOverviewSchema,
        (builder) => [builder.substitute(CreateReviewProjectSchema, "transformTask")],
        [{ kind: "command-substitution", methodName: "transformTask", parameterCount: 1 }],
      ),
    ).toThrow(/Process Manager/);
  });

  it("rejects command reactions on non-Process-Manager metadata", () => {
    expect(() =>
      HandlerMetadataValues.defineArity(
        CommandTransformingAggregate,
        ProjectSchema,
        (builder) => [builder.command(CreateReviewProjectSchema, "reactWithCommand")],
        [{ kind: "command-reaction", methodName: "reactWithCommand", parameterCount: 1 }],
      ),
    ).toThrow(/Process Manager/);
    expect(() =>
      HandlerMetadataValues.defineArity(
        CommandTransformingProjection,
        ProjectOverviewSchema,
        (builder) => [builder.command(CreateReviewProjectSchema, "reactWithCommand")],
        [{ kind: "command-reaction", methodName: "reactWithCommand", parameterCount: 1 }],
      ),
    ).toThrow(/Process Manager/);
  });

  it("constructs metadata-only identity for aggregate, projection, and process-manager entities", () => {
    const aggregate = new Repository({
      entityType: TaskAggregate,
      schema: ProjectSchema,
    });
    const projection = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });
    const processManager = new Repository({
      entityType: TaskProcessManager,
      schema: QueueAssignmentSchema,
    });

    expect(aggregate.entityType).toBe(TaskAggregate);
    expect(aggregate.entityFamily).toBe("aggregate");
    expect(aggregate.metadata).toEqual(describeEntityMetadata(ProjectSchema));
    expect(aggregate.stateFullTypeName).toBe(ProjectSchema.typeName);
    expect(aggregate.idField.name).toBe("id");
    expect(projection.entityFamily).toBe("projection");
    expect(projection.stateFullTypeName).toBe(ProjectOverviewSchema.typeName);
    expect(processManager.entityFamily).toBe("process-manager");
    expect(processManager.stateFullTypeName).toBe(QueueAssignmentSchema.typeName);
    expectTypeOf(aggregate.metadata).toEqualTypeOf<EntityMetadata<typeof ProjectSchema>>();
    expectTypeOf(aggregate.snapshot).toEqualTypeOf<
      RepositoryIdentitySnapshot<typeof TaskAggregate>
    >();
  });

  it("accepts valid same-realm subclass chains through aliases, members, and domain bases", () => {
    class AliasedAggregate extends AggregateAlias<string, typeof ProjectSchema> {}
    class MemberAggregate extends DomainEntityBase.Aggregate<string, typeof ProjectSchema> {}
    class DomainAggregate extends DomainAggregateBase {}

    for (const entityType of [AliasedAggregate, MemberAggregate, DomainAggregate]) {
      const repository = new Repository({
        entityType,
        schema: ProjectSchema,
      });

      expect(repository.entityFamily).toBe("aggregate");
      expect(repository.stateSchema).toBe(ProjectSchema);
    }
  });

  it("rejects an entity family whose constructor and state schema kind disagree", () => {
    expect(
      () =>
        new Repository({
          entityType: RuntimeCheckedAggregate,
          schema: ProjectOverviewSchema as unknown as typeof ProjectSchema,
        }),
    ).toThrow(RepositoryIdentityError);

    try {
      new Repository({
        entityType: RuntimeCheckedAggregate,
        schema: ProjectOverviewSchema as unknown as typeof ProjectSchema,
      });
      throw new Error("Expected repository identity construction to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
        "RuntimeCheckedAggregate",
        "supplied state schema",
      ]);
      expect((error as RepositoryIdentityError).message).not.toContain(
        ProjectOverviewSchema.typeName,
      );
      expect((error as RepositoryIdentityError).message).not.toContain("projection");
    }
  });

  it("rejects generic entity schemas and non-family constructors with simple errors", () => {
    expect(
      () =>
        new Repository({
          entityType: RuntimeCheckedAggregate,
          schema: ProjectSearchSchema as unknown as typeof ProjectSchema,
        }),
    ).toThrow(RepositoryIdentityError);

    try {
      new Repository({
        entityType: RuntimeCheckedAggregate,
        schema: ProjectSearchSchema as unknown as typeof ProjectSchema,
      });
      throw new Error("Expected generic state schema to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
        "RuntimeCheckedAggregate",
        "supplied state schema",
      ]);
    }

    try {
      new Repository({
        entityType: PlainEntityClass as unknown as typeof TaskProjection,
        schema: ProjectOverviewSchema,
      });
      throw new Error("Expected plain entity class to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ["PlainEntityClass"]);
    }

    try {
      new Repository({
        entityType: PlainEntityClass as unknown as typeof TaskProjection,
        schema: undefined as unknown as typeof ProjectOverviewSchema,
      });
      throw new Error("Expected unsupported entity type to fail before schema introspection.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ["PlainEntityClass"]);
    }

    const forgedAggregatePrototype = {};
    Object.setPrototypeOf(forgedAggregatePrototype, Aggregate.prototype);

    try {
      new Repository({
        entityType: {
          name: "FakeAggregate",
          prototype: forgedAggregatePrototype,
        } as unknown as typeof RuntimeCheckedAggregate,
        schema: ProjectSchema,
      });
      throw new Error("Expected forged non-function entity type to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ["FakeAggregate"]);
    }

    function ForgedAggregateConstructor() {
      return undefined;
    }
    Object.setPrototypeOf(ForgedAggregateConstructor, Aggregate);
    Object.setPrototypeOf(ForgedAggregateConstructor.prototype, Aggregate.prototype);

    try {
      new Repository({
        entityType: ForgedAggregateConstructor as unknown as typeof RuntimeCheckedAggregate,
        schema: ProjectSchema,
      });
      throw new Error("Expected forged function entity type to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", [
        "ForgedAggregateConstructor",
      ]);
    }
  });

  it("trusts same-realm ES classes that are explicitly reparented onto an entity family", () => {
    class ForgedAggregateClass {
      forged(): boolean {
        return true;
      }
    }
    Object.setPrototypeOf(ForgedAggregateClass, Aggregate);
    Object.setPrototypeOf(ForgedAggregateClass.prototype, Aggregate.prototype);

    class ForgedAggregateSubclass extends OtherRepositoryEntityBase {}
    Object.setPrototypeOf(ForgedAggregateSubclass, Aggregate);
    Object.setPrototypeOf(ForgedAggregateSubclass.prototype, Aggregate.prototype);

    for (const entityType of [ForgedAggregateClass, ForgedAggregateSubclass]) {
      const repository = new Repository({
        entityType: entityType as unknown as typeof RuntimeCheckedAggregate,
        schema: ProjectSchema,
      });

      expect(repository.entityType).toBe(entityType);
      expect(repository.entityFamily).toBe("aggregate");
      expect(repository.stateSchema).toBe(ProjectSchema);
    }
  });

  it("rejects malformed nameless entity types with simple errors", () => {
    const entityTypeWithThrowingName = {
      get name(): string {
        throw new Error("entity name accessor should not escape diagnostics");
      },
    };

    for (const entityType of [
      null,
      undefined,
      {},
      { name: undefined },
      { name: "" },
      entityTypeWithThrowingName,
    ]) {
      try {
        new Repository({
          entityType: entityType as unknown as typeof RuntimeCheckedAggregate,
          schema: ProjectSchema,
        });
        throw new Error("Expected malformed entity type to fail.");
      } catch (error) {
        expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ["(anonymous)"]);
      }
    }
  });

  it("uses one captured entity type display name per rejected identity diagnostic", () => {
    let nameReadCount = 0;
    const volatileNamedEntityType = {
      get name(): string {
        nameReadCount += 1;
        return `VolatileEntityType${String(nameReadCount)}`;
      },
    };

    try {
      new Repository({
        entityType: volatileNamedEntityType as unknown as typeof RuntimeCheckedAggregate,
        schema: ProjectSchema,
      });
      throw new Error("Expected volatile named entity type to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ['"VolatileEntityType1"']);
      expect(nameReadCount).toBe(1);
    }
  });

  it("rejects missing or malformed schemas for supported entity types with simple errors", () => {
    for (const schema of [undefined, null, {}, { typeName: "BrokenState" }, { typeName: "" }]) {
      try {
        new Repository({
          entityType: RuntimeCheckedAggregate,
          schema: schema as unknown as typeof ProjectSchema,
        });
        throw new Error("Expected malformed repository schema to fail.");
      } catch (error) {
        expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
          "RuntimeCheckedAggregate",
          "supplied state schema",
        ]);
      }
    }

    try {
      new Repository({
        entityType: RuntimeCheckedAggregate,
        schema: { typeName: "BrokenState" } as unknown as typeof ProjectSchema,
      });
      throw new Error("Expected malformed named schema to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
        "RuntimeCheckedAggregate",
        "supplied state schema",
      ]);
      expect((error as RepositoryIdentityError).message).not.toContain("BrokenState");
    }

    try {
      new Repository({
        entityType: RuntimeCheckedAggregate,
        schema: {
          get typeName(): string {
            throw new Error("schema typeName accessor should not escape diagnostics");
          },
        } as unknown as typeof ProjectSchema,
      });
      throw new Error("Expected malformed schema with throwing typeName to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
        "RuntimeCheckedAggregate",
        "supplied state schema",
      ]);
    }
  });

  it("rejects nullish options with simple errors", () => {
    for (const options of [null, undefined]) {
      try {
        new Repository(options as unknown as RepositoryOptions<typeof RuntimeCheckedAggregate>);
        throw new Error("Expected malformed repository options to fail.");
      } catch (error) {
        expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", [
          "Repository options must be a non-null object",
        ]);
      }
    }
  });

  it("rejects options whose entity type or schema cannot be read with simple errors", () => {
    const entityThrowingOptions = {
      get entityType(): typeof RuntimeCheckedAggregate {
        throw new Error("entityType accessor should not escape construction");
      },
      schema: ProjectSchema,
    } as unknown as RepositoryOptions<typeof RuntimeCheckedAggregate>;

    try {
      new Repository(entityThrowingOptions);
      throw new Error("Expected throwing entityType options to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", [
        "entityType must be readable",
      ]);
    }

    const schemaThrowingOptions = {
      entityType: RuntimeCheckedAggregate,
      get schema(): typeof ProjectSchema {
        throw new Error("schema accessor should not escape construction");
      },
    } as unknown as RepositoryOptions<typeof RuntimeCheckedAggregate>;

    try {
      new Repository(schemaThrowingOptions);
      throw new Error("Expected throwing schema options to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "ENTITY_SCHEMA_KIND_MISMATCH", [
        "RuntimeCheckedAggregate",
        "supplied state schema",
      ]);
    }

    const revokedOptions = Proxy.revocable(
      {
        entityType: RuntimeCheckedAggregate,
        schema: ProjectSchema,
      },
      {},
    );
    revokedOptions.revoke();

    try {
      new Repository(revokedOptions.proxy);
      throw new Error("Expected revoked proxy options to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", [
        "entityType must be readable",
      ]);
    }
  });

  it("rejects hostile entity inheritance chains with simple errors", () => {
    class HostileAggregate extends Aggregate<string, typeof ProjectSchema> {}
    class StaticParent {
      marker(): string {
        return "static-parent";
      }
    }
    const throwingStaticParent = new Proxy(StaticParent, {
      getPrototypeOf() {
        throw new Error("static prototype chain should not escape family validation");
      },
    });
    Object.setPrototypeOf(HostileAggregate, throwingStaticParent);

    try {
      new Repository({
        entityType: HostileAggregate,
        schema: ProjectSchema,
      });
      throw new Error("Expected hostile entity inheritance chain to fail.");
    } catch (error) {
      expectRepositoryIdentityError(error, "UNSUPPORTED_ENTITY_TYPE", ["HostileAggregate"]);
    }
  });

  it("uses the validated entity type and schema values captured at construction entry", () => {
    let entityTypeReadCount = 0;
    let schemaReadCount = 0;
    const options = {
      get entityType() {
        entityTypeReadCount += 1;
        return entityTypeReadCount === 1 ? TaskAggregate : TaskProjection;
      },
      get schema() {
        schemaReadCount += 1;
        return schemaReadCount === 1 ? ProjectSchema : ProjectOverviewSchema;
      },
    } as unknown as RepositoryOptions<typeof TaskAggregate>;

    const repository = new Repository(options);

    expect(repository.entityType).toBe(TaskAggregate);
    expect(repository.entityFamily).toBe("aggregate");
    expect(repository.stateSchema).toBe(ProjectSchema);
    expect(repository.snapshot.entityType).toBe(TaskAggregate);
    expect(entityTypeReadCount).toBe(1);
    expect(schemaReadCount).toBe(1);
  });

  it("returns frozen fresh snapshots for later builder duplicate and conflict checks", () => {
    const repository = new Repository({
      entityType: TaskProjection,
      schema: ProjectOverviewSchema,
    });

    const first = repository.snapshot;
    const second = repository.snapshot;

    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.idField).not.toBe(second.idField);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.idField)).toBe(true);
    expect(Object.isFrozen(second)).toBe(true);
    expect(() => {
      (first as { entityFamily: EntityFamily }).entityFamily = "aggregate";
    }).toThrow(TypeError);
  });

  it("allows repository subclasses to initialize their own fields after super", () => {
    class NamedProjectionRepository extends Repository<typeof TaskProjection> {
      readonly label: string;

      constructor() {
        super({
          entityType: TaskProjection,
          schema: ProjectOverviewSchema,
        });
        this.label = "task-projections";
      }
    }

    expect(new NamedProjectionRepository().label).toBe("task-projections");
  });

  it("does not expose direct registration as public repository API", () => {
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectSchema,
    });

    expect("isRegistered" in repository).toBe(false);
    expect("registeredContextName" in repository).toBe(false);
    expect("registerWith" in repository).toBe(false);
    expect("prepareRegistration" in repository).toBe(false);
    // @ts-expect-error registration state belongs to the built context.
    const statusMember: Extract<keyof typeof repository, "isRegistered"> = "isRegistered";
    // @ts-expect-error context names are not exposed by repositories.
    const contextNameMember: Extract<keyof typeof repository, "registeredContextName"> =
      "registeredContextName";
    // @ts-expect-error registration is context-owned; repositories do not expose a direct hook.
    const directRegistrationMember: Extract<keyof typeof repository, "registerWith"> =
      "registerWith";
    // @ts-expect-error preparation is framework-owned and not a repository API.
    const directPreparationMember: Extract<keyof typeof repository, "prepareRegistration"> =
      "prepareRegistration";
    void statusMember;
    void contextNameMember;
    void directRegistrationMember;
    void directPreparationMember;
  });

  it("keeps the repository brand check immutable", () => {
    expect(Object.isFrozen(Repository)).toBe(true);
    expect("hasInstance" in Repository).toBe(false);
    expect("snapshotOf" in Repository).toBe(false);
  });

  it("does not expose repository query, routing, cache, delivery, or default factory APIs", () => {
    const repository = new Repository({
      entityType: TaskAggregate,
      schema: ProjectSchema,
    });
    const forbiddenMembers = [
      "create",
      "store",
      "find",
      "index",
      "iterator",
      "dispatch",
      "invoke",
      "route",
      "cache",
      "repositoryCache",
      "delivery",
      "inbox",
      "stand",
      "defaultRepository",
      "of",
      "createEntity",
      "storage",
      "recordStorage",
      "openStorage",
      "registerWith",
    ];

    for (const member of forbiddenMembers) {
      expect(member in repository).toBe(false);
      expect(Object.hasOwn(repository, member)).toBe(false);
    }
  });

  it("constrains entity constructor and schema pairs at compile time", () => {
    const assertRepositoryOptionTypes = () => {
      new Repository({
        entityType: TaskAggregate,
        schema: ProjectSchema,
      });
      new Repository({
        entityType: TaskProjection,
        schema: ProjectOverviewSchema,
      });
      new Repository({
        entityType: TaskProcessManager,
        schema: QueueAssignmentSchema,
      });
      // @ts-expect-error required service constructor needs onCreate.
      new Repository({
        entityType: RequiredTaskAssignment,
        schema: QueueAssignmentSchema,
      });
      new Repository({
        entityType: RequiredTaskAssignment,
        schema: QueueAssignmentSchema,
        onCreate(options) {
          expectTypeOf(options).toEqualTypeOf<
            EntityOptions<string, typeof QueueAssignmentSchema>
          >();
          return new RequiredTaskAssignment(options, "ready");
        },
      });
      new Repository({
        entityType: OptionalTaskAssignment,
        schema: QueueAssignmentSchema,
      });
      new Repository({
        entityType: OptionalTaskAssignment,
        schema: QueueAssignmentSchema,
        onCreate: (options) => new OptionalTaskAssignment(options, "optional"),
      });
      new Repository({
        entityType: TaskProcessManager,
        schema: QueueAssignmentSchema,
        // @ts-expect-error onCreate must return the registered Process Manager.
        onCreate: () => new TaskAggregate({} as EntityOptions<string, typeof ProjectSchema>),
      });
      new Repository({
        entityType: TaskProcessManager,
        schema: QueueAssignmentSchema,
        // @ts-expect-error asynchronous creation is unsupported.
        onCreate: (options) => Promise.resolve(new TaskProcessManager(options)),
      });
      new Repository({
        entityType: TaskAggregate,
        // @ts-expect-error aggregate repository identity must use the aggregate's state schema.
        schema: ProjectOverviewSchema,
      });
      new Repository({
        entityType: TaskProjection,
        // @ts-expect-error projection repository identity must use the projection's state schema.
        schema: ProjectSchema,
      });
      new Repository({
        // @ts-expect-error plain classes are not valid repository entity constructors.
        entityType: PlainEntityClass,
        // @ts-expect-error a plain class supplies no state schema.
        schema: ProjectOverviewSchema,
      });
      new Repository({
        // @ts-expect-error non-function object literals are not valid repository entity constructors.
        entityType: {
          name: "ObjectLiteralAggregate",
          prototype: TaskAggregate.prototype,
        },
        // @ts-expect-error a plain object supplies no state schema.
        schema: ProjectSchema,
      });
      // @ts-expect-error bare RepositoryOptions annotations must not erase the constructor-carried schema.
      const erasedAnnotatedOptions: RepositoryOptions = {
        entityType: TaskAggregate,
        schema: ProjectOverviewSchema,
      };
      void erasedAnnotatedOptions;
      const mismatchedAnnotatedOptions: RepositoryOptions<typeof TaskAggregate> = {
        entityType: TaskAggregate,
        // @ts-expect-error annotated repository options must preserve the entity constructor's state schema.
        schema: ProjectOverviewSchema,
      };
      expectTypeOf(mismatchedAnnotatedOptions).not.toBeAny();
      // @ts-expect-error broad repository options must not erase constructor/schema pairing.
      const broadAnnotatedOptions: RepositoryOptions<RepositoryEntityType> = {
        entityType: TaskAggregate,
        schema: ProjectOverviewSchema,
      };
      void broadAnnotatedOptions;
      type BroadAggregateEntityType = RepositoryEntityType<
        Aggregate<string, DescriptorMessageSchema & AggregateState<string>>
      >;
      // @ts-expect-error family-broad repository options must not erase extracted state schemas.
      const familyBroadAnnotatedOptions: RepositoryOptions<BroadAggregateEntityType> = {
        entityType: TaskAggregate,
        // @ts-expect-error a Projection schema cannot describe an Aggregate.
        schema: ProjectOverviewSchema,
      };
      void familyBroadAnnotatedOptions;
      type ConcreteSchemaFamilyBroadAggregateEntityType = RepositoryEntityType<
        Aggregate<string, ProjectSchema>
      >;
      // @ts-expect-error family-broad repository options must not erase a concrete state schema.
      const concreteSchemaFamilyBroadAnnotatedOptions: RepositoryOptions<ConcreteSchemaFamilyBroadAggregateEntityType> =
        {
          entityType: TaskAggregate,
          schema: ProjectSchema,
        };
      void concreteSchemaFamilyBroadAnnotatedOptions;
      type TaskConstructorAlias = (abstract new (
        options: EntityOptions<string, typeof ProjectSchema>,
      ) => TaskAggregate) & {
        readonly name: string;
        readonly prototype: TaskAggregate;
      };
      const aliasedOptions: RepositoryOptions<TaskConstructorAlias> = {
        entityType: TaskAggregate,
        schema: ProjectSchema,
        onCreate: (options) => new TaskAggregate(options),
      };
      void aliasedOptions;
      const wrongAliasedSchema: RepositoryOptions<TaskConstructorAlias> = {
        entityType: TaskAggregate,
        // @ts-expect-error an alias cannot pair this Entity with a different state schema.
        schema: ProjectOverviewSchema,
        onCreate: (options) => new TaskAggregate(options),
      };
      void wrongAliasedSchema;
      const asyncAliasedCreation: RepositoryOptions<TaskConstructorAlias> = {
        entityType: TaskAggregate,
        schema: ProjectSchema,
        // @ts-expect-error an alias still requires synchronous Entity creation.
        onCreate: (options) => Promise.resolve(new TaskAggregate(options)),
      };
      void asyncAliasedCreation;
      type SchemaUnionAggregateEntityType = RepositoryEntityType<
        Aggregate<string, ProjectSchema | NativeSubscribedProjectSchema>
      >;
      // @ts-expect-error schema-union repository options must not erase the concrete state schema.
      const schemaUnionAnnotatedOptions: RepositoryOptions<SchemaUnionAggregateEntityType> = {
        entityType: TaskAggregate,
        schema: ProjectSchema,
      };
      void schemaUnionAnnotatedOptions;
      // @ts-expect-error union repository options must not erase constructor/schema pairing.
      const unionAnnotatedOptions: RepositoryOptions<typeof TaskAggregate | typeof TaskProjection> =
        {
          entityType: TaskAggregate,
          schema: ProjectOverviewSchema,
        };
      void unionAnnotatedOptions;
      // @ts-expect-error subclasses must bind the repository entity constructor type explicitly.
      abstract class UnboundRepositorySubclass extends Repository {}
      void UnboundRepositorySubclass;
      // @ts-expect-error subclasses must not bind the broad repository entity constructor type.
      abstract class BroadRepositorySubclass extends Repository<RepositoryEntityType> {}
      void BroadRepositorySubclass;
      abstract class FamilyBroadRepositorySubclass extends Repository<
        // @ts-expect-error subclasses must not bind family-broad repository entity constructor types.
        BroadAggregateEntityType
      > {}
      void FamilyBroadRepositorySubclass;
      abstract class ConcreteSchemaFamilyBroadRepositorySubclass extends Repository<
        // @ts-expect-error subclasses must not bind family-broad constructor types with concrete schemas.
        ConcreteSchemaFamilyBroadAggregateEntityType
      > {}
      void ConcreteSchemaFamilyBroadRepositorySubclass;
      abstract class SchemaUnionRepositorySubclass extends Repository<
        // @ts-expect-error subclasses must not bind schema-union repository entity constructor types.
        SchemaUnionAggregateEntityType
      > {}
      void SchemaUnionRepositorySubclass;
      abstract class UnionRepositorySubclass extends Repository<
        // @ts-expect-error subclasses must not bind a union of repository entity constructor types.
        typeof TaskAggregate | typeof TaskProjection
      > {}
      void UnionRepositorySubclass;
      class MismatchedRepositorySubclass extends Repository<typeof TaskProjection> {
        constructor() {
          super({
            entityType: TaskProjection,
            // @ts-expect-error subclass repository identity must preserve its bound entity schema.
            schema: ProjectSchema,
          });
        }
      }
      void MismatchedRepositorySubclass;
      type AggregateSnapshot = RepositoryIdentitySnapshot<typeof TaskAggregate>;
      expectTypeOf<AggregateSnapshot["stateSchema"]>().toEqualTypeOf<typeof ProjectSchema>();
      // @ts-expect-error repository snapshots derive the state schema from their constructor generic.
      const impossibleSnapshot: RepositoryIdentitySnapshot<
        typeof ProjectOverviewSchema,
        typeof TaskAggregate
      > = undefined as never;
      void impossibleSnapshot;
    };

    expectTypeOf(assertRepositoryOptionTypes).not.toBeAny();
  });
});
