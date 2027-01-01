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

import { Buffer } from "node:buffer";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

import type * as Protobuf from "@bufbuild/protobuf";
import type * as ProtobufWkt from "@bufbuild/protobuf/wkt";
import ts from "typescript";

/**
 * Handler role recognized in generated repository metadata.
 */
type GeneratedHandlerKind =
  | "command-assignment"
  | "command-substitution"
  | "command-reaction"
  | "event-subscription"
  | "state-subscription"
  | "event-reaction";

/**
 * Supported arity of decorated handler methods.
 */
type GeneratedHandlerParameterCount = 1 | 2;

/**
 * Build-time analysis result for bare decorated receiver handler methods.
 */
export interface BuildHandlerAnalysis {
  // prettier-ignore

  /**
   * All generated Entity and standalone receiver declarations.
   */
  readonly receivers: readonly BuildReceiverHandlers[];

  /**
   * Concrete application query implementations paired to generated schemas.
   */
  readonly appQueries?: readonly BuildAppQueryHandler[];

  /**
   * Deterministic diagnostics for unsupported handler declarations.
   */
  readonly diagnostics: readonly BuildHandlerDiagnostic[];
}

/**
 * Passive build-time description of one concrete application query handler.
 */
export interface BuildAppQueryHandler {
  /**
   * Exported implementation class.
   *
   */
  readonly className: string;

  /**
   * Whether the implementation uses a default export.
   *
   */
  readonly defaultExport?: boolean;

  /**
   * Source file containing the implementation.
   *
   */
  readonly sourceFile: string;

  /**
   * Exact generated request message name.
   *
   */
  readonly queryTypeName: string;

  /**
   * Exact generated request schema.
   *
   */
  readonly querySchema: SchemaReference;

  /**
   * Exact generated result schema.
   *
   */
  readonly responseSchema: SchemaReference;
}

/**
 * Build-time entity group shaped for later generated registry rendering.
 */
export interface BuildEntityHandlers {
  // prettier-ignore

  /**
   * Entity class declaration name.
   */
  readonly className: string;

  /**
   * Whether the class is imported from a default export.
   */
  readonly defaultExport?: boolean;

  /**
   * Marks this declaration as an Entity receiver.
   */
  readonly receiverKind: "entity";

  /**
   * Source file where the entity class is declared.
   */
  readonly sourceFile: string;

  /**
   * Importable generated schema reference for entity state.
   */
  readonly stateSchema: SchemaReference;

  /**
   * Analyzed bare-decorator handler records.
   */
  readonly handlers: readonly BuildHandlerRecord[];
}

/**
 * Build-time standalone receiver declaration.
 */
export interface BuildStandaloneHandlers {
  // prettier-ignore

  /**
   * Marks this declaration as a standalone receiver.
   */
  readonly receiverKind: "standalone";

  /**
   * Standalone receiver class declaration name.
   */
  readonly className: string;

  /**
   * Indicates that the receiver class is a default export.
   */
  readonly defaultExport?: boolean;

  /**
   * Source file that declares the standalone receiver class.
   */
  readonly sourceFile: string;

  /**
   * Analyzed decorated handler records in declaration order.
   */
  readonly handlers: readonly BuildHandlerRecord[];
}

/**
 * One generated receiver declaration.
 */
export type BuildReceiverHandlers = BuildEntityHandlers | BuildStandaloneHandlers;

/**
 * Importable generated schema reference used by later source rendering.
 */
export interface SchemaReference {
  // prettier-ignore

  /**
   * Module specifier exactly as declared by analyzed source.
   */
  readonly moduleSpecifier: string;

  /**
   * Generated schema export name in that module.
   */
  readonly exportName: string;
}

/**
 * Build-time handler record before generated source rendering.
 */
export interface BuildHandlerRecord {
  // prettier-ignore

  /**
   * Handler role inferred from the bare decorator.
   */
  readonly kind: GeneratedHandlerKind;

  /**
   * String method name selected by the generated metadata.
   */
  readonly methodName: string;

  /**
   * Generated schema accepted by the first handler parameter.
   */
  readonly input: BuildHandlerInput;

  /**
   * Generated schemas returned normally or declared as thrown rejections.
   */
  readonly outcomes: BuildHandlerOutcomes;

  /**
   * Public method arity: `handler(signal)` or `handler(signal, context)`.
   */
  readonly parameterCount: GeneratedHandlerParameterCount;
}

/**
 * Input metadata for one generated handler.
 */
export interface BuildHandlerInput {
  // prettier-ignore

  /**
   * Generated schema accepted by the handler.
   */
  readonly schema: SchemaReference;

  /**
   * Optional generated Event field filter.
   */
  readonly where?: BuildWhereOptions;
}

/**
 * Normal and declared rejection outcomes for one generated handler.
 */
export interface BuildHandlerOutcomes {
  // prettier-ignore

  /**
   * Generated schemas returned normally by the handler.
   */
  readonly returned: readonly SchemaReference[];

  /**
   * Generated rejection schemas that the handler may throw.
   */
  readonly thrown: readonly SchemaReference[];
}

/**
 * Build-time representation of one `@Where` declaration.
 */
export interface BuildWhereOptions {
  // prettier-ignore

  /**
   * Proto source-name path selected by the declaration.
   */
  readonly eventField: string;

  /**
   * Declared field value in Stringifier text form.
   */
  readonly equals: string;
}

/**
 * Parsed method, decorators, and source scope awaiting handler validation.
 */
interface AnalyzedMethodInput {
  readonly node: ts.MethodDeclaration;
  readonly handler: HandlerDecoratorUse;
  readonly whereUses: readonly DecoratorUse[];
  readonly throwsUses: readonly DecoratorUse[];
  readonly className: string;
  readonly scope: AnalyzerScope;
  readonly method: string | undefined;
}

/**
 * Stable diagnostic codes emitted by build-time handler analysis.
 */
export type BuildHandlerDiagnosticCode =
  | "FRAMEWORK_ENVELOPE_RETURN"
  | "INVALID_EMITTED_SCHEMA"
  | "INVALID_HANDLER_NAME"
  | "INVALID_HANDLER_CONTEXT"
  | "INVALID_HANDLER_VISIBILITY"
  | "INVALID_PARAMETER_COUNT"
  | "INVALID_SIGNAL_TYPE"
  | "INVALID_APP_QUERY_PAIR"
  | "INVALID_SUBSCRIBE_RETURN"
  | "INVALID_THROWS"
  | "INVALID_WHERE"
  | "MISSING_EMITTED_SCHEMAS"
  | "MISSING_ENTITY_STATE_SCHEMA"
  | "MISSING_RETURN_TYPE"
  | "MISSING_SIGNAL_TYPE"
  | "MULTIPLE_HANDLER_DECORATORS"
  | "NON_EXPORTED_RECEIVER_CLASS"
  | "SCHEMA_BEARING_DECORATOR"
  | "TYPESCRIPT_SYNTAX_ERROR"
  | "UNSUPPORTED_ASSIGN_HANDLER"
  | "UNSUPPORTED_COMMAND_HANDLER"
  | "UNSUPPORTED_REACT_HANDLER"
  | "UNSUPPORTED_RECEIVER_PLACEMENT"
  | "UNSUPPORTED_SUBSCRIBE_HANDLER"
  | "UNSUPPORTED_RETURN_TYPE";

/**
 * One build-time analyzer diagnostic.
 */
export interface BuildHandlerDiagnostic {
  // prettier-ignore

  /**
   * Stable machine-readable diagnostic code.
   */
  readonly code: BuildHandlerDiagnosticCode;

  /**
   * Source file where the diagnostic was found.
   */
  readonly sourceFile: string;

  /**
   * One-based source line.
   */
  readonly line: number;

  /**
   * One-based source column.
   */
  readonly column: number;

  /**
   * Human-readable diagnostic message.
   */
  readonly message: string;

  /**
   * Entity class name when available.
   */
  readonly className?: string;

  /**
   * Handler method name when available.
   */
  readonly methodName?: string;
}

/**
 * Inspects configured TypeScript source files for bare Spine handler decorators.
 */
export interface BuildHandlerAnalyzer {
  // prettier-ignore

  /**
   * Inspects source files and returns receiver handler records with deterministic diagnostics.
   *
   * @param program TypeScript program that owns the source files and diagnostics.
   * @param sourceFiles Application source files to inspect; defaults to program files.
   * @returns Receiver handler records and deterministic diagnostics.
   */
  analyze(program: ts.Program, sourceFiles?: readonly ts.SourceFile[]): BuildHandlerAnalysis;
}

/**
 * Provides build-time analysis for bare Spine handler decorators.
 */
export const BuildHandlerAnalyzer: BuildHandlerAnalyzer = Object.freeze({
  // prettier-ignore

  /**
   * Inspects source files and returns receiver handler records with deterministic diagnostics.
   *
   * @param program TypeScript program that owns the source files and diagnostics.
   * @param sourceFiles Application source files to inspect; defaults to program files.
   * @returns Receiver handler records and deterministic diagnostics.
   */
  analyze(
    program: ts.Program,
    sourceFiles: readonly ts.SourceFile[] = HandlerSources.appSourceFiles(program),
  ): BuildHandlerAnalysis {
    PackageDependencies.load(program);
    const receivers: BuildReceiverHandlers[] = [];
    const appQueries: BuildAppQueryHandler[] = [];
    const diagnostics: BuildHandlerDiagnostic[] = [];

    for (const source of sourceFiles) {
      const syntaxDiagnostics = program.getSyntacticDiagnostics(source);
      if (syntaxDiagnostics.length > 0) {
        diagnostics.push(
          ...syntaxDiagnostics.map((diagnostic) =>
            HandlerTypes.syntaxDiagnostic(source, diagnostic),
          ),
        );
        continue;
      }

      const scope = {
        program,
        source,
        imports: HandlerSources.buildImportState(source, program),
        diagnostics,
      };
      const sourceReceivers = HandlerSources.analyzeSource(scope);
      receivers.push(...sourceReceivers);
      appQueries.push(...AppQuerySources.analyzeSource(scope));
    }

    return { receivers, appQueries, diagnostics };
  },
});

/**
 * TypeScript source and imported symbols used by one analysis pass.
 */
interface AnalyzerScope {
  readonly program: ts.Program;
  readonly source: ts.SourceFile;
  readonly imports: ImportState;
  readonly diagnostics: BuildHandlerDiagnostic[];
}

/**
 * Resolved Entity or standalone base class for a decorated receiver.
 */
type ReceiverLineage =
  | {
      readonly receiverKind: "entity";
      readonly base: string;
      readonly stateSchema: SchemaReference | undefined;
    }
  | {
      readonly receiverKind: "standalone";
      readonly base: string;
      readonly stateSchema: undefined;
    };

/**
 * Read-only symbol bindings discovered from source imports.
 */
interface ImportState {
  /**
   * Resolves application aliases to the actual Server exports in this compilation.
   */
  readonly program: ts.Program;

  readonly generatedNamespaces: ReadonlyMap<string, GeneratedNamespace>;
  readonly generatedSymbols: ReadonlyMap<string, GeneratedSymbol>;
  readonly rejectionNamespaces: ReadonlyMap<string, RejectionNamespace>;
  readonly rejectionSymbols: ReadonlyMap<string, SchemaReference>;
  readonly localTypeAliases: ReadonlyMap<string, ts.TypeNode>;
  readonly serverNamespaces: ReadonlySet<string>;
  readonly serverSymbols: ReadonlyMap<string, string>;
  readonly protoNamespaces: ReadonlySet<string>;
  readonly protoSymbols: ReadonlySet<string>;
  readonly protoContextSymbols: ReadonlyMap<string, "CommandContext" | "EventContext">;
}

/**
 * Symbol bindings accumulated while scanning source imports.
 */
interface MutableImportState {
  /**
   * Compiler program supplying symbol identities.
   */
  readonly program: ts.Program;

  readonly generatedNamespaces: Map<string, GeneratedNamespace>;
  readonly generatedSymbols: Map<string, GeneratedSymbol>;
  readonly rejectionNamespaces: Map<string, RejectionNamespace>;
  readonly rejectionSymbols: Map<string, SchemaReference>;
  readonly localTypeAliases: Map<string, ts.TypeNode>;
  readonly serverNamespaces: Set<string>;
  readonly serverSymbols: Map<string, string>;
  readonly protoNamespaces: Set<string>;
  readonly protoSymbols: Set<string>;
  readonly protoContextSymbols: Map<string, "CommandContext" | "EventContext">;
}

/**
 * Generated module exports and the import specifier that supplies them.
 */
interface GeneratedNamespace {
  readonly exports: GeneratedExports;
  readonly moduleSpecifier: string;
}

/**
 * Generated rejection module exports and their import specifier.
 */
interface RejectionNamespace {
  readonly exports: GeneratedExports;
  readonly moduleSpecifier: string;
}

/**
 * Imported generated symbol with its signal role and schema association.
 */
interface GeneratedSymbol extends GeneratedNamespace {
  readonly exportName: string;
  readonly kind: SignalKind | undefined;
  readonly schemaExportName: string | undefined;
  readonly schemaValue: boolean;
}

/**
 * Signal kind and source reference resolved from a generated schema use.
 */
interface SchemaUse {
  readonly kind: SignalKind | undefined;
  readonly reference: SchemaReference;
}

/**
 * Type, value, and schema-role inventory for one generated module.
 */
interface GeneratedExports {
  readonly types: Set<string>;
  readonly values: Set<string>;
  readonly schemaRoles: Map<string, SignalKind | undefined>;
}

/**
 * Generated source file and its analyzed message descriptors.
 */
interface GeneratedFile {
  readonly sourceFile: string;
  readonly packageName: string;
  readonly messages: readonly DescriptorMessage[];
}

/**
 * Descriptor message shape needed to classify Entity and nested message uses.
 */
interface DescriptorMessage {
  readonly name: string;
  readonly isEntityState: boolean;
  readonly nested: readonly DescriptorMessage[];
}

/**
 * Descriptor selected for one generated export name and nested type path.
 */
interface DescriptorMessageSelection {
  readonly descriptor: DescriptorMessage;
  readonly exportName: string;
  readonly typePath: string;
}

/**
 * Remaining and visited types while resolving inherited handler declarations.
 */
interface TypeWalk {
  remaining: number;
  readonly seen: Set<string>;
}

/**
 * Handler decorator names recognized by build-time analysis.
 */
type HandlerDecorator = "Assign" | "Command" | "React" | "Subscribe";

/**
 * Server decorator names permitted on generated handlers.
 */
type ServerDecorator = HandlerDecorator | "Where" | "Throws";

/**
 * Domain signal role assigned to a referenced generated schema.
 */
type SignalKind = "command" | "event" | "rejection" | "state" | "app-query" | "app-response";

/**
 * Syntax and argument presence of one recognized Server decorator.
 */
interface DecoratorUse {
  readonly hasArguments: boolean;
  readonly name: ServerDecorator;
  readonly node: ts.Decorator;
}

/**
 * Server exports indexed by their declarations, shared by every file in one compiler program.
 */
const serverExportNames = new WeakMap<ts.Program, ReadonlyMap<ts.Symbol, string>>();

/**
 * Resolves receiver bases and decorators through direct imports and local re-exports.
 */
const ServerExports = Object.freeze({
  /**
   * Finds the Server export referenced by an expression in application code.
   *
   * @param expression A decorator or the base class of a receiver.
   * @param imports Imports indexed for this source file.
   * @returns The original Server export name, if the expression refers to one.
   */
  name(expression: ts.Expression, imports: ImportState): string | undefined {
    const checker = imports.program.getTypeChecker();
    const seen = new Set<ts.Symbol>();
    let reference = expression;
    while (ts.isIdentifier(reference) || ts.isPropertyAccessExpression(reference)) {
      const binding = ts.isIdentifier(reference) ? reference : reference.name;
      const symbol = checker.getSymbolAtLocation(binding);
      const direct = ServerExports.directName(reference, checker);
      if (direct !== undefined) return direct;
      if (symbol === undefined) return undefined;
      const target = ServerExports.target(checker, symbol);
      const exported = ServerExports.index(imports.program).get(target);
      if (exported !== undefined) return exported;
      if (seen.has(target)) return undefined;
      seen.add(target);
      const variable = target.valueDeclaration;
      if (
        !variable ||
        !ts.isVariableDeclaration(variable) ||
        !ts.isVariableDeclarationList(variable.parent)
      )
        return undefined;
      if (!(variable.parent.flags & ts.NodeFlags.Const) || !variable.initializer) return undefined;
      reference = variable.initializer;
    }
    return undefined;
  },

  /**
   * Finds the Server import at the use site, including namespace members.
   *
   * @param expression An identifier or property access used by the receiver.
   * @param checker Type checker for its application.
   * @returns The imported Server name, if the binding comes directly from Server.
   */
  directName(
    expression: ts.Identifier | ts.PropertyAccessExpression,
    checker: ts.TypeChecker,
  ): string | undefined {
    const local = ts.isIdentifier(expression) ? expression : expression.expression;
    const declaration = checker.getSymbolAtLocation(local)?.declarations?.[0];
    if (!declaration || (!ts.isImportSpecifier(declaration) && !ts.isNamespaceImport(declaration)))
      return undefined;
    const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
    if (
      !statement ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@spine-event-engine/server"
    )
      return undefined;
    if (ts.isImportSpecifier(declaration) && ts.isIdentifier(expression))
      return (declaration.propertyName ?? declaration.name).text;
    if (ts.isNamespaceImport(declaration) && ts.isPropertyAccessExpression(expression))
      return expression.name.text;
    return undefined;
  },

  /**
   * Collects Server symbols once so a local export can rename or forward them.
   *
   * @param program Compilation containing the imported Server package.
   * @returns Export names keyed by the original TypeScript declarations.
   */
  index(program: ts.Program): ReadonlyMap<ts.Symbol, string> {
    const cached = serverExportNames.get(program);
    if (cached !== undefined) return cached;
    const checker = program.getTypeChecker();
    const names = new Map<ts.Symbol, string>();
    const modules = new Set<ts.Symbol>();
    for (const source of program.getSourceFiles()) {
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
        const specifier = statement.moduleSpecifier;
        if (
          !specifier ||
          !ts.isStringLiteral(specifier) ||
          specifier.text !== "@spine-event-engine/server"
        )
          continue;
        const module = checker.getSymbolAtLocation(specifier);
        if (!module || modules.has(module)) continue;
        modules.add(module);
        for (const exported of checker.getExportsOfModule(module)) {
          const declaration = ServerExports.target(checker, exported);
          if (declaration.declarations?.length) names.set(declaration, exported.name);
        }
      }
    }
    serverExportNames.set(program, names);
    return names;
  },

  /**
   * Resolves an alias through any intermediate TypeScript modules.
   *
   * @param checker Type checker for the source program.
   * @param symbol A local import, re-export, or original declaration.
   * @returns The original declaration symbol.
   */
  target(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
    return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  },
});

/**
 * Handler-specific decorator accepted on a receiver method.
 */
interface HandlerDecoratorUse extends DecoratorUse {
  readonly name: HandlerDecorator;
}

const handlerDecorators = new Set<HandlerDecorator>(["Assign", "Command", "React", "Subscribe"]);
const entityBaseNames = new Set(["Aggregate", "Projection", "ProcessManager", "Agent"]);
const standaloneBaseNames = new Set([
  "AbstractAssignee",
  "AsyncCommandHandler",
  "AbstractCommander",
  "AbstractEventReactor",
  "AbstractEventSubscriber",
  "AbstractSubscriber",
]);
const maxAliasDepth = 50;
// `spine.options.entity` in the frozen `spine/options.proto` contract.
const entityOptionFieldNumber = 73903;
let packageDependencies:
  { readonly protobuf: typeof Protobuf; readonly protobufWkt: typeof ProtobufWkt } | undefined;

const HandlerSources = Object.freeze({
  /**
   * Gets non-declaration source files from the program.
   *
   * @param program The TypeScript program supplying source files and type information.
   * @returns The program's source files, excluding declaration files.
   */
  appSourceFiles(program: ts.Program): readonly ts.SourceFile[] {
    return program.getSourceFiles().filter((source) => !source.isDeclarationFile);
  },

  /**
   * Collects module-level receivers and reports decorated local class forms.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The receiver records found in the source file.
   */
  analyzeSource(scope: AnalyzerScope): readonly BuildReceiverHandlers[] {
    const receivers: BuildReceiverHandlers[] = [];

    for (const statement of scope.source.statements) {
      if (
        !ts.isClassDeclaration(statement) ||
        (statement.name === undefined &&
          !HandlerTypes.hasModifier(statement, ts.SyntaxKind.DefaultKeyword))
      ) {
        continue;
      }

      const receiver = HandlerSources.analyzeClass(statement, scope);
      if (receiver !== undefined) {
        receivers.push(receiver);
      }
    }

    HandlerSources.reportLocalClasses(scope);

    return receivers;
  },

  /**
   * Records decorated class forms that generated imports cannot address.
   *
   * @param scope Source and diagnostic collection for the class traversal.
   */
  reportLocalClasses(scope: AnalyzerScope): void {
    const visit = (node: ts.Node, parent: ts.Node): void => {
      if (ts.isClassExpression(node) || (ts.isClassDeclaration(node) && parent !== scope.source)) {
        const binding = ts.isVariableDeclaration(parent)
          ? parent.name.getText(scope.source)
          : undefined;
        HandlerSources.reportPlacement(
          node,
          node.name?.text ?? binding ?? "LocalReceiver",
          scope,
          "UNSUPPORTED_RECEIVER_PLACEMENT",
          "Declare this receiver at module level and export it.",
        );
      }
      ts.forEachChild(node, (child) => {
        visit(child, node);
      });
    };
    ts.forEachChild(scope.source, (child) => {
      visit(child, scope.source);
    });
  },

  /**
   * Validates a decorated class and assembles its receiver record.
   *
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The receiver record, or undefined when the class is ineligible.
   */
  analyzeClass(node: ts.ClassDeclaration, scope: AnalyzerScope): BuildReceiverHandlers | undefined {
    const className = node.name?.text ?? "DefaultReceiver";
    const exportIssue = HandlerSources.receiverExportIssue(node, scope.source);
    if (exportIssue !== undefined) {
      HandlerSources.reportPlacement(node, className, scope, exportIssue.code, exportIssue.message);
      return undefined;
    }
    const lineage = HandlerSources.receiverLineage(node, scope);
    const handlers = HandlerSources.analyzeMethods(node, className, lineage, scope);
    if (lineage === undefined || handlers.length === 0) {
      return undefined;
    }
    return HandlerSources.receiverRecord(node, className, lineage, handlers, scope.source.fileName);
  },

  /**
   * Collects valid decorated handler methods from a class.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param lineage The resolved receiver base and state schema, when available.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The valid handler records found in the class.
   */
  analyzeMethods(
    node: ts.ClassDeclaration,
    className: string,
    lineage: ReceiverLineage | undefined,
    scope: AnalyzerScope,
  ): readonly BuildHandlerRecord[] {
    const handlers: BuildHandlerRecord[] = [];
    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member)) {
        if (HandlerSources.memberDecorators(member, scope.imports).length > 0) {
          HandlerTypes.pushDiagnostic(
            scope,
            "UNSUPPORTED_RECEIVER_PLACEMENT",
            member.name ?? member,
            "Spine handler decorators require a method. Fields and accessors cannot declare handlers.",
            className,
            member.name?.getText(scope.source),
          );
        }
        continue;
      }
      const handler = HandlerSources.analyzeMethod(
        member,
        className,
        lineage?.base,
        lineage?.stateSchema,
        lineage?.receiverKind,
        scope,
      );
      if (handler === undefined) continue;
      handlers.push(handler);
    }
    return handlers;
  },

  /**
   * Builds the entity or standalone receiver record from its lineage and handlers.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param handlers The validated handlers found on the receiver.
   * @param lineage The resolved receiver base and state schema, when available.
   * @param node The syntax node being inspected.
   * @param sourceFile The receiver source path.
   * @returns The receiver record, or undefined when entity state is unresolved.
   */
  receiverRecord(
    node: ts.ClassDeclaration,
    className: string,
    lineage: ReceiverLineage,
    handlers: readonly BuildHandlerRecord[],
    sourceFile: string,
  ): BuildReceiverHandlers | undefined {
    return lineage.receiverKind === "entity"
      ? lineage.stateSchema === undefined
        ? undefined
        : {
            receiverKind: "entity",
            className,
            ...(HandlerTypes.hasModifier(node, ts.SyntaxKind.DefaultKeyword)
              ? { defaultExport: true }
              : {}),
            sourceFile,
            stateSchema: lineage.stateSchema,
            handlers,
          }
      : {
          receiverKind: "standalone",
          className,
          ...(HandlerTypes.hasModifier(node, ts.SyntaxKind.DefaultKeyword)
            ? { defaultExport: true }
            : {}),
          sourceFile,
          handlers,
        };
  },

  /**
   * Finds a handler decorator and validates one method.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param entityBase The resolved entity base class, when present.
   * @param node The syntax node being inspected.
   * @param receiverKind The resolved entity or standalone receiver kind, when present.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param stateSchema The resolved entity state schema, when present.
   * @returns The handler record, or undefined when validation fails.
   */
  analyzeMethod(
    node: ts.MethodDeclaration,
    className: string,
    entityBase: string | undefined,
    stateSchema: SchemaReference | undefined,
    receiverKind: "entity" | "standalone" | undefined,
    scope: AnalyzerScope,
  ): BuildHandlerRecord | undefined {
    const decorators = HandlerSources.memberDecorators(node, scope.imports);
    const handlers = decorators.filter(HandlerSources.isHandlerUse);
    const handler = handlers[0];
    const whereUses = decorators.filter((decorator) => decorator.name === "Where");
    const throwsUses = decorators.filter((decorator) => decorator.name === "Throws");
    const method = HandlerTypes.methodName(node);
    if (HandlerSources.reportMultipleHandlers(handlers, node, scope, className, method))
      return undefined;
    const use = {
      node,
      handler,
      whereUses,
      throwsUses,
      className,
      entityBase,
      stateSchema,
      receiverKind,
      scope,
      method,
    };
    if (!HandlerSources.validMethodUse(use)) return undefined;
    return HandlerSources.analyzeValidMethod(use);
  },

  /**
   * Rejects methods with more than one primary handler decorator.
   *
   * @param handlers Primary decorators found on the method.
   * @param node Method containing the decorators.
   * @param scope Current source and diagnostic collection.
   * @param className Class used in the diagnostic.
   * @param method Method name used in the diagnostic.
   * @returns Whether multiple primary decorators were found.
   */
  reportMultipleHandlers(
    handlers: readonly HandlerDecoratorUse[],
    node: ts.MethodDeclaration,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (handlers.length <= 1) return false;
    HandlerTypes.pushDiagnostic(
      scope,
      "MULTIPLE_HANDLER_DECORATORS",
      handlers[1]?.node ?? node,
      "A method must declare exactly one primary handler decorator.",
      className,
      method,
    );
    return true;
  },

  /**
   * Resolves a validated method's input, context, outcomes, and declarations.
   *
   * @param input The collected method or validation input.
   * @returns The handler record, or undefined when a declaration is invalid.
   */
  analyzeValidMethod(input: AnalyzedMethodInput): BuildHandlerRecord | undefined {
    const { className, handler, method, node, scope } = input;
    const parameters = node.parameters;
    const firstType = parameters[0]?.type;
    if (firstType === undefined) return undefined;
    const schemas = HandlerSources.methodSchemaUses(node, handler, firstType, scope);
    if (schemas === undefined || method === undefined) return undefined;
    const { signal, returnedSchemas } = schemas;
    if (!HandlerSources.validContextParameter(parameters, signal.kind, scope, className, method))
      return undefined;
    const declarations = HandlerSources.methodDeclarations(input, signal.kind, method);
    if (declarations === undefined) return undefined;
    return HandlerSources.buildHandlerRecord(
      node,
      handler,
      signal,
      method,
      returnedSchemas,
      declarations.thrown,
      declarations.where,
    );
  },

  /**
   * Validates the Where and Throws declarations attached to a handler.
   *
   * @param input The collected method or validation input.
   * @param methodName The handler method name used in diagnostics.
   * @param signalKind The resolved input signal kind.
   * @returns The validated filter and rejection schemas, or undefined on failure.
   */
  methodDeclarations(
    input: AnalyzedMethodInput,
    signalKind: SignalKind | undefined,
    methodName: string,
  ):
    | { readonly where: BuildWhereOptions | undefined; readonly thrown: readonly SchemaReference[] }
    | undefined {
    const { className, handler, scope, throwsUses, whereUses } = input;
    const where = HandlerSources.whereDeclaration(
      whereUses,
      handler,
      signalKind,
      scope,
      className,
      methodName,
    );
    if (whereUses.length > 0 && where === undefined) return undefined;
    const thrown = HandlerSources.throwsDeclaration(
      throwsUses,
      handler,
      signalKind,
      scope,
      className,
      methodName,
    );
    return throwsUses.length > 0 && thrown === undefined
      ? undefined
      : { where, thrown: thrown ?? [] };
  },

  /**
   * Resolves the input signal and emitted message schemas of a handler.
   *
   * @param handler The recognized handler decorator.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param signalType The handler's declared input type.
   * @returns The input and output schemas, or undefined when resolution fails.
   */
  methodSchemaUses(
    node: ts.MethodDeclaration,
    handler: HandlerDecoratorUse,
    signalType: ts.TypeNode,
    scope: AnalyzerScope,
  ):
    | { readonly signal: SchemaUse; readonly returnedSchemas: readonly SchemaReference[] }
    | undefined {
    const signal = HandlerSources.schemaUseFromType(signalType, scope.imports);
    const returned = HandlerSources.emittedSchemaUses(
      node.type === undefined ? undefined : HandlerSources.unwrapOuterPromise(node.type, scope),
      HandlerSources.handlerKind(handler.name, signal?.kind),
      scope,
    );
    return signal === undefined || returned === undefined
      ? undefined
      : { signal, returnedSchemas: returned.map((schema) => schema.reference) };
  },

  /**
   * Builds the generated handler record from resolved method metadata.
   *
   * @param handler The recognized handler decorator.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param returnedSchemas The generated schemas emitted by the handler.
   * @param signal The resolved input schema and signal kind.
   * @param thrownSchemas The rejection schemas declared by the handler.
   * @param where The validated event filter, when declared.
   * @returns The generated handler record.
   */
  buildHandlerRecord(
    node: ts.MethodDeclaration,
    handler: HandlerDecoratorUse,
    signal: SchemaUse,
    method: string,
    returnedSchemas: readonly SchemaReference[],
    thrownSchemas: readonly SchemaReference[],
    where: BuildWhereOptions | undefined,
  ): BuildHandlerRecord {
    return {
      kind: HandlerSources.handlerKind(handler.name, signal.kind),
      methodName: method,
      input: { schema: signal.reference, ...(where === undefined ? {} : { where }) },
      outcomes: { returned: returnedSchemas, thrown: thrownSchemas },
      parameterCount: node.parameters.length as GeneratedHandlerParameterCount,
    };
  },

  /**
   * Rejects unsupported decorator combinations and receiver placements.
   *
   * @param input The collected method or validation input.
   * @returns Whether the decorator combination and receiver placement are valid.
   */
  validMethodUse(input: {
    readonly node: ts.MethodDeclaration;
    readonly handler: HandlerDecoratorUse | undefined;
    readonly whereUses: readonly DecoratorUse[];
    readonly throwsUses: readonly DecoratorUse[];
    readonly className: string;
    readonly entityBase: string | undefined;
    readonly stateSchema: SchemaReference | undefined;
    readonly receiverKind: "entity" | "standalone" | undefined;
    readonly scope: AnalyzerScope;
    readonly method: string | undefined;
  }): input is typeof input & { readonly handler: HandlerDecoratorUse } {
    if (input.handler === undefined) return HandlerSources.reportMissingHandler(input);
    const { className, handler, method, node, scope } = input;
    if (!HandlerSources.validHandlerKind({ ...input, handler })) return false;
    if (!HandlerSources.validBareHandlerDecorator(handler, scope, className, method)) return false;
    return !HandlerSources.validateHandlerNode(
      node,
      handler.name,
      input.receiverKind === "entity" ? input.stateSchema : undefined,
      input.receiverKind !== "standalone",
      scope,
      className,
      method,
    );
  },

  /**
   * Resolves declared rejection schemas for a handler.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param handler The recognized handler decorator.
   * @param methodName The handler method name used in diagnostics.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param signalKind The resolved input signal kind.
   * @param uses The decorator uses under inspection.
   * @returns The declared rejection schemas, or undefined on failure.
   */
  throwsDeclaration(
    uses: readonly DecoratorUse[],
    handler: HandlerDecoratorUse,
    signalKind: SignalKind | undefined,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): readonly SchemaReference[] | undefined {
    if (uses.length === 0) return [];
    const expression = HandlerSources.throwsCall(
      uses,
      handler,
      signalKind,
      scope,
      className,
      methodName,
    );
    if (expression === undefined) return undefined;
    return HandlerSources.thrownSchemas(expression, scope, className, methodName);
  },

  /**
   * Reads rejection schema references from a Throws decorator call.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param handler The recognized handler decorator.
   * @param methodName The handler method name used in diagnostics.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param signalKind The resolved input signal kind.
   * @param uses The decorator uses under inspection.
   * @returns The schema expressions in the decorator call, or undefined when invalid.
   */
  throwsCall(
    uses: readonly DecoratorUse[],
    handler: HandlerDecoratorUse,
    signalKind: SignalKind | undefined,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): ts.CallExpression | undefined {
    const use = uses[0];
    const commandReceptor =
      handler.name === "Assign" || (handler.name === "Command" && signalKind === "command");
    if (uses.length !== 1 || !commandReceptor || use === undefined) {
      HandlerSources.invalidThrows(
        scope,
        use?.node ?? handler.node,
        "@Throws is allowed once on a command-accepting @Assign or @Command handler.",
        className,
        methodName,
      );
      return undefined;
    }
    const expression = use.node.expression;
    if (ts.isCallExpression(expression) && expression.arguments.length > 0) return expression;
    HandlerSources.invalidThrows(
      scope,
      use.node,
      "@Throws requires at least one generated rejection companion.",
      className,
      methodName,
    );
    return undefined;
  },

  /**
   * Resolves rejection schemas named by a Throws declaration.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param expression The expression being inspected.
   * @param methodName The handler method name used in diagnostics.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The resolved rejection schemas, or undefined when invalid.
   */
  thrownSchemas(
    expression: ts.CallExpression,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): readonly SchemaReference[] | undefined {
    const schemas = expression.arguments.map((argument) =>
      HandlerSources.rejectionSchemaFromExpression(argument, scope.imports),
    );
    if (schemas.some((schema) => schema === undefined)) {
      HandlerSources.invalidThrows(
        scope,
        expression,
        "@Throws accepts only generated rejection companions.",
        className,
        methodName,
      );
      return undefined;
    }
    const resolved = schemas as readonly SchemaReference[];
    const keys = resolved.map((schema) => `${schema.moduleSpecifier}\u0000${schema.exportName}`);
    if (new Set(keys).size !== keys.length) {
      HandlerSources.invalidThrows(
        scope,
        expression,
        "@Throws cannot declare the same rejection more than once.",
        className,
        methodName,
      );
      return undefined;
    }
    return resolved;
  },

  /**
   * Records an invalid Throws declaration at its decorator.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param message The descriptor message or diagnostic text being inspected.
   * @param methodName The handler method name used in diagnostics.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   */
  invalidThrows(
    scope: AnalyzerScope,
    node: ts.Node,
    message: string,
    className: string,
    methodName: string,
  ): undefined {
    HandlerTypes.pushDiagnostic(scope, "INVALID_THROWS", node, message, className, methodName);
    return undefined;
  },

  /**
   * Resolves a rejection schema referenced by a decorator expression.
   *
   * @param expression The expression being inspected.
   * @param imports The imports indexed for the current source.
   * @returns The imported rejection schema, or undefined when unresolved.
   */
  rejectionSchemaFromExpression(
    expression: ts.Expression,
    imports: ImportState,
  ): SchemaReference | undefined {
    const unwrapped = HandlerSources.unwrapExpression(expression);
    if (ts.isIdentifier(unwrapped)) return imports.rejectionSymbols.get(unwrapped.text);
    if (!ts.isPropertyAccessExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression)) {
      return undefined;
    }
    const namespace = imports.rejectionNamespaces.get(unwrapped.expression.text);
    const schemaName = `${unwrapped.name.text}Schema`;
    return namespace?.exports.schemaRoles.get(schemaName) !== "rejection"
      ? undefined
      : { moduleSpecifier: namespace.moduleSpecifier, exportName: schemaName };
  },

  /**
   * Records Where or Throws decorators without a handler decorator.
   *
   * @param input The collected method or validation input.
   * @returns False to stop analysis when no handler decorator is present.
   */
  reportMissingHandler(input: {
    readonly whereUses: readonly DecoratorUse[];
    readonly throwsUses: readonly DecoratorUse[];
    readonly node: ts.MethodDeclaration;
    readonly scope: AnalyzerScope;
    readonly className: string;
    readonly method: string | undefined;
  }): false {
    if (input.whereUses.length > 0)
      HandlerTypes.pushDiagnostic(
        input.scope,
        "INVALID_WHERE",
        input.whereUses[0]?.node ?? input.node,
        "@Where requires an Event-consuming @Subscribe, @React, or @Command handler.",
        input.className,
        input.method,
      );
    if (input.throwsUses.length > 0)
      HandlerTypes.pushDiagnostic(
        input.scope,
        "INVALID_THROWS",
        input.throwsUses[0]?.node ?? input.node,
        "@Throws requires an @Assign handler.",
        input.className,
        input.method,
      );
    return false;
  },

  /**
   * Checks that a handler decorator has no arguments.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param handler The recognized handler decorator.
   * @param method The handler method name.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the handler decorator is bare.
   */
  validBareHandlerDecorator(
    handler: HandlerDecoratorUse,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (!handler.hasArguments) return true;
    HandlerTypes.pushDiagnostic(
      scope,
      "SCHEMA_BEARING_DECORATOR",
      handler.node,
      `@${handler.name}(...) is not supported in analyzed app source.`,
      className,
      method,
    );
    return false;
  },

  /**
   * Checks that a handler decorator fits the receiver kind.
   *
   * @param input The collected method or validation input.
   * @returns Whether the decorator fits the receiver kind.
   */
  validHandlerKind(input: {
    readonly handler: HandlerDecoratorUse;
    readonly entityBase: string | undefined;
    readonly receiverKind: "entity" | "standalone" | undefined;
    readonly scope: AnalyzerScope;
    readonly className: string;
    readonly method: string | undefined;
  }): boolean {
    if (input.receiverKind === undefined)
      return HandlerSources.unsupported(
        input.scope,
        "UNSUPPORTED_RECEIVER_PLACEMENT",
        input.handler.node,
        `Class does not support @${input.handler.name}.`,
        input.className,
        input.method,
      );
    return (
      HandlerSources.validEntityHandlerKind(input) &&
      HandlerSources.validStandaloneHandlerKind(input)
    );
  },

  /**
   * Checks an entity handler against its declared Entity family.
   *
   * @param input The collected method or validation input.
   * @returns Whether the entity base supports this handler kind.
   */
  validEntityHandlerKind(input: {
    readonly handler: HandlerDecoratorUse;
    readonly entityBase: string | undefined;
    readonly scope: AnalyzerScope;
    readonly className: string;
    readonly method: string | undefined;
  }): boolean {
    const issue = HandlerSources.entityDecoratorIssue(input.entityBase, input.handler.name);
    return (
      issue === undefined || HandlerSources.unsupportedEntity(input, issue.code, issue.message)
    );
  },

  /**
   * Describes a handler decorator that the Entity family cannot receive.
   *
   * @param entityBase Framework Entity family.
   * @param decorator Primary handler decorator.
   * @returns Diagnostic code and message, or undefined for a supported pairing.
   */
  entityDecoratorIssue(
    entityBase: string | undefined,
    decorator: HandlerDecoratorUse["name"],
  ): { code: BuildHandlerDiagnosticCode; message: string } | undefined {
    if (
      decorator === "Subscribe" &&
      (entityBase === "Agent" || entityBase === "Aggregate" || entityBase === "ProcessManager")
    )
      return {
        code: "UNSUPPORTED_SUBSCRIBE_HANDLER",
        message:
          entityBase === "ProcessManager"
            ? [
                "Process Manager does not support @Subscribe.",
                "Use @React for an Event. A reaction that only updates state declares and returns undefined.",
              ].join(" ")
            : `${entityBase} does not support @Subscribe.`,
      };
    if (entityBase === "Projection" && decorator === "React")
      return { code: "UNSUPPORTED_REACT_HANDLER", message: "Projection does not support @React." };
    if (entityBase === "Projection" && decorator === "Assign")
      return {
        code: "UNSUPPORTED_ASSIGN_HANDLER",
        message: "Projection does not support @Assign.",
      };
    if ((entityBase === "Aggregate" || entityBase === "Projection") && decorator === "Command")
      return {
        code: "UNSUPPORTED_COMMAND_HANDLER",
        message: `${entityBase} does not support @Command.`,
      };
    return undefined;
  },

  /**
   * Records an Entity handler role that its family cannot receive.
   *
   * @param input Collected Entity handler and diagnostic context.
   * @param code Diagnostic category for this role mismatch.
   * @param message Human-readable role constraint.
   * @returns False after recording the diagnostic.
   */
  unsupportedEntity(
    input: {
      readonly handler: HandlerDecoratorUse;
      readonly scope: AnalyzerScope;
      readonly className: string;
      readonly method: string | undefined;
    },
    code: BuildHandlerDiagnosticCode,
    message: string,
  ): false {
    return HandlerSources.unsupported(
      input.scope,
      code,
      input.handler.node,
      message,
      input.className,
      input.method,
    );
  },

  /**
   * Checks a standalone handler against its receiver base.
   *
   * @param input The collected method or validation input.
   * @returns Whether the standalone base supports this handler kind.
   */
  validStandaloneHandlerKind(input: {
    readonly handler: HandlerDecoratorUse;
    readonly entityBase: string | undefined;
    readonly receiverKind: "entity" | "standalone" | undefined;
    readonly scope: AnalyzerScope;
    readonly className: string;
    readonly method: string | undefined;
  }): boolean {
    const { className, entityBase, handler, method, receiverKind, scope } = input;
    return (
      receiverKind !== "standalone" ||
      HandlerSources.allowsStandaloneDecorator(entityBase, handler.name) ||
      HandlerSources.unsupported(
        scope,
        "UNSUPPORTED_COMMAND_HANDLER",
        handler.node,
        `@${handler.name} is not legal for standalone ${entityBase ?? "receiver"}.`,
        className,
        method,
      )
    );
  },

  /**
   * Records an unsupported handler configuration.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param code The diagnostic code to report.
   * @param message The descriptor message or diagnostic text being inspected.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns False after recording the unsupported configuration.
   */
  unsupported(
    scope: AnalyzerScope,
    code: BuildHandlerDiagnosticCode,
    node: ts.Node,
    message: string,
    className: string,
    method: string | undefined,
  ): false {
    HandlerTypes.pushDiagnostic(scope, code, node, message, className, method);
    return false;
  },

  /**
   * Validates and reads the event filter declared by Where.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param handler The recognized handler decorator.
   * @param methodName The handler method name used in diagnostics.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param signalKind The resolved input signal kind.
   * @param uses The decorator uses under inspection.
   * @returns The validated event filter, or undefined when absent or invalid.
   */
  whereDeclaration(
    uses: readonly DecoratorUse[],
    handler: HandlerDecoratorUse,
    signalKind: SignalKind | undefined,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): BuildWhereOptions | undefined {
    if (uses.length === 0) return undefined;
    const use = uses[0];
    if (
      uses.length !== 1 ||
      (handler.name !== "Subscribe" && handler.name !== "React" && handler.name !== "Command") ||
      (signalKind !== "event" && signalKind !== "rejection") ||
      use === undefined
    ) {
      HandlerSources.invalidWhere(
        scope,
        use?.node ?? handler.node,
        "@Where is allowed once on an Event-consuming @Subscribe, @React, or @Command handler.",
        className,
        methodName,
      );
      return undefined;
    }
    return HandlerSources.whereOptions(use, scope, className, methodName);
  },

  /**
   * Reads the object literal from one Where decorator.
   *
   * @param use Where decorator to inspect.
   * @param scope Current analysis context.
   * @param className Receiver class name.
   * @param methodName Handler method name.
   * @returns Parsed filter, or undefined when invalid.
   */
  whereOptions(
    use: DecoratorUse,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): BuildWhereOptions | undefined {
    const expression = use.node.expression;
    if (!ts.isCallExpression(expression) || expression.arguments.length !== 1) {
      HandlerSources.invalidWhere(
        scope,
        use.node,
        "@Where requires one object literal.",
        className,
        methodName,
      );
      return undefined;
    }
    const options = expression.arguments[0];
    if (options === undefined || !ts.isObjectLiteralExpression(options)) {
      HandlerSources.invalidWhere(
        scope,
        expression,
        "@Where options must be an object literal.",
        className,
        methodName,
      );
      return undefined;
    }
    return HandlerSources.whereProperties(options, scope, className, methodName);
  },

  /**
   * Validates string-valued Where filter properties.
   *
   * @param options Object literal supplied to Where.
   * @param scope Current analysis context.
   * @param className Receiver class name.
   * @param methodName Handler method name.
   * @returns Parsed filter, or undefined when invalid.
   */
  whereProperties(
    options: ts.ObjectLiteralExpression,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): BuildWhereOptions | undefined {
    const values = new Map<string, string>();
    for (const property of options.properties) {
      if (!HandlerSources.readWhereProperty(property, values, scope, className, methodName))
        return undefined;
    }
    const eventField = values.get("eventField"),
      equals = values.get("equals");
    if (eventField === undefined || eventField.trim().length === 0 || equals === undefined) {
      HandlerSources.invalidWhere(
        scope,
        options,
        "@Where requires non-empty eventField and string equals.",
        className,
        methodName,
      );
      return undefined;
    }
    return Object.freeze({ eventField, equals });
  },

  /**
   * Reads one literal Where filter property.
   *
   * @param property Object-literal member to inspect.
   * @param values Parsed filter entries.
   * @param scope Current analysis context.
   * @param className Receiver class name.
   * @param methodName Handler method name.
   * @returns Whether the property was accepted.
   */
  readWhereProperty(
    property: ts.ObjectLiteralElementLike,
    values: Map<string, string>,
    scope: AnalyzerScope,
    className: string,
    methodName: string,
  ): boolean {
    if (
      !ts.isPropertyAssignment(property) ||
      (property.name.kind !== ts.SyntaxKind.Identifier && !ts.isStringLiteralLike(property.name)) ||
      !ts.isStringLiteralLike(property.initializer)
    ) {
      HandlerSources.invalidWhere(
        scope,
        property,
        "@Where accepts only eventField and equals string literals.",
        className,
        methodName,
      );
      return false;
    }
    const name = property.name.text;
    if ((name !== "eventField" && name !== "equals") || values.has(name)) {
      HandlerSources.invalidWhere(
        scope,
        property,
        "@Where accepts each of eventField and equals exactly once.",
        className,
        methodName,
      );
      return false;
    }
    values.set(name, property.initializer.text);
    return true;
  },

  /**
   * Checks an invalid Where declaration and records its diagnostic.
   *
   * @param scope Current analysis context.
   * @param node Invalid syntax node.
   * @param message Diagnostic message.
   * @param className Receiver class name.
   * @param methodName Handler method name.
   */
  invalidWhere(
    scope: AnalyzerScope,
    node: ts.Node,
    message: string,
    className: string,
    methodName: string,
  ): void {
    HandlerTypes.pushDiagnostic(scope, "INVALID_WHERE", node, message, className, methodName);
  },

  /**
   * Records each decorated member that generated registry imports cannot reach.
   *
   * @param node Receiver in an unsupported position or with an unsuitable export.
   * @param className Name of the receiver or its variable.
   * @param scope Source, compiler program and diagnostic collection.
   * @param code Reason the receiver cannot be used.
   * @param message Explanation for the application developer.
   */
  reportPlacement(
    node: ts.ClassLikeDeclaration,
    className: string,
    scope: AnalyzerScope,
    code: BuildHandlerDiagnosticCode,
    message: string,
  ): void {
    for (const member of node.members) {
      if (HandlerSources.memberDecorators(member, scope.imports).length === 0) continue;
      HandlerTypes.pushDiagnostic(
        scope,
        code,
        member.name ?? member,
        message,
        className,
        member.name?.getText(scope.source),
      );
    }
  },

  /**
   * Finds the export problem that prevents generated receiver imports.
   *
   * @param node The syntax node being inspected.
   * @param source The source file being inspected.
   * @returns Whether the source exports the class by name.
   */
  receiverExportIssue(
    node: ts.ClassDeclaration,
    source: ts.SourceFile,
  ): { readonly code: BuildHandlerDiagnosticCode; readonly message: string } | undefined {
    if (HandlerTypes.hasModifier(node, ts.SyntaxKind.DefaultKeyword)) return undefined;
    if (HandlerTypes.hasModifier(node, ts.SyntaxKind.ExportKeyword)) {
      return undefined;
    }
    if (node.name !== undefined && HandlerSources.hasNamedClassExport(node.name.text, source)) {
      return undefined;
    }

    return {
      code: "NON_EXPORTED_RECEIVER_CLASS",
      message: "Decorated receiver classes must be exported for generated registry imports.",
    };
  },

  /**
   * Checks whether a class is exported by name from its source.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param source The source file being inspected.
   * @returns Whether the export clause includes the class name.
   */
  hasNamedClassExport(className: string, source: ts.SourceFile): boolean {
    return source.statements.some(
      (statement) =>
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier === undefined &&
        statement.exportClause !== undefined &&
        HandlerSources.namedExportIncludes(statement.exportClause, className),
    );
  },

  /**
   * Checks whether an export clause names a class.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param clause The named export clause to inspect.
   * @returns Whether the named export clause includes the class.
   */
  namedExportIncludes(clause: ts.NamedExportBindings, className: string): boolean {
    return (
      ts.isNamedExports(clause) &&
      clause.elements.some(
        (element) =>
          element.name.text === className &&
          (element.propertyName === undefined || element.propertyName.text === className),
      )
    );
  },

  /**
   * Checks the method declaration and its decorator before schema analysis.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param decorator The decorator under inspection.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param requiresEntityState Whether the receiver requires a generated entity state schema.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param stateSchema The resolved entity state schema, when present.
   * @returns Whether the method can be analyzed.
   */
  validateHandlerNode(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    stateSchema: SchemaReference | undefined,
    requiresEntityState: boolean,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    return [
      HandlerSources.validateEntityState(
        node,
        stateSchema,
        requiresEntityState,
        scope,
        className,
        method,
      ),
      HandlerSources.validateName(node, scope, className),
      HandlerSources.validateVisibility(node, scope, className, method),
      HandlerSources.validateParameters(node, decorator, scope, className, method),
      HandlerSources.validateReturn(node, decorator, scope, className, method),
    ].some(Boolean);
  },

  /**
   * Checks that an entity receiver declares a generated state schema.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param requiresEntityState Whether the receiver requires a generated entity state schema.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param stateSchema The resolved entity state schema, when present.
   * @returns Whether the entity state schema is valid.
   */
  validateEntityState(
    node: ts.MethodDeclaration,
    stateSchema: SchemaReference | undefined,
    requiresEntityState: boolean,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (!requiresEntityState || stateSchema !== undefined) {
      return false;
    }

    HandlerTypes.pushDiagnostic(
      scope,
      "MISSING_ENTITY_STATE_SCHEMA",
      node,
      "Decorated handlers must be declared on an entity class with an inferred state schema.",
      className,
      method,
    );
    return true;
  },

  /**
   * Checks that a handler method has an importable name.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the method name is importable.
   */
  validateName(node: ts.MethodDeclaration, scope: AnalyzerScope, className: string): boolean {
    if (HandlerTypes.methodName(node) !== undefined) {
      return false;
    }

    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_HANDLER_NAME",
      node.name,
      "Decorated handlers must use a string method name.",
      className,
    );
    return true;
  },

  /**
   * Checks that a handler method is publicly callable.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the handler method is public.
   */
  validateVisibility(
    node: ts.MethodDeclaration,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (
      !HandlerTypes.hasModifier(node, ts.SyntaxKind.StaticKeyword) &&
      !HandlerTypes.hasModifier(node, ts.SyntaxKind.PrivateKeyword) &&
      !HandlerTypes.hasModifier(node, ts.SyntaxKind.ProtectedKeyword)
    ) {
      return false;
    }

    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_HANDLER_VISIBILITY",
      node.name,
      "Decorated handlers must be public instance methods.",
      className,
      method,
    );
    return true;
  },

  /**
   * Checks the parameter count and required input declaration.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param decorator The decorator under inspection.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the input and context parameters are valid.
   */
  validateParameters(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (HandlerSources.parameterShapeIssue(node, decorator, scope, className, method)) return true;
    const signal = HandlerSources.schemaUseFromType(node.parameters[0]?.type, scope.imports);
    if (signal !== undefined && HandlerSources.acceptsSignalKind(decorator, signal.kind)) {
      return false;
    }
    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_SIGNAL_TYPE",
      node.parameters[0]?.type ?? node,
      `@${decorator} first parameter must be ${HandlerSources.signalMessage(decorator)}.`,
      className,
      method,
    );
    return true;
  },

  /**
   * Checks handler parameter count and explicit input annotation.
   *
   * @param node Handler method declaration.
   * @param decorator Handler decorator.
   * @param scope Current analysis context.
   * @param className Receiver class name.
   * @param method Handler method name.
   * @returns Whether a parameter-shape issue was reported.
   */
  parameterShapeIssue(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (node.parameters.length !== 1 && node.parameters.length !== 2) {
      HandlerTypes.pushDiagnostic(
        scope,
        "INVALID_PARAMETER_COUNT",
        node,
        "Decorated handlers must declare one or two public parameters.",
        className,
        method,
      );
      return true;
    }
    if (node.parameters[0]?.type === undefined) {
      HandlerTypes.pushDiagnostic(
        scope,
        "MISSING_SIGNAL_TYPE",
        node,
        `@${decorator} handlers require an explicit first parameter type.`,
        className,
        method,
      );
      return true;
    }
    return false;
  },

  /**
   * Checks the explicit return shape required by a handler decorator.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param decorator The decorator under inspection.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the return declaration meets the handler contract.
   */
  validateReturn(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (decorator === "Subscribe")
      return HandlerSources.validateSubscribeReturn(node, scope, className, method);
    if (node.type === undefined) {
      HandlerTypes.pushDiagnostic(
        scope,
        "MISSING_RETURN_TYPE",
        node,
        `@${decorator} handlers require an explicit return type.`,
        className,
        method,
      );
      return true;
    }

    const returnType = HandlerSources.unwrapOuterPromise(node.type, scope);
    if (HandlerSources.rejectFrameworkEnvelope(node, returnType, scope, className, method))
      return true;

    return HandlerSources.validateEmittedReturn(
      node,
      decorator,
      scope,
      className,
      method,
      returnType,
      HandlerSources.resolvedHandlerKind(node, decorator, scope),
    );
  },

  /**
   * Checks for a framework envelope used as an application handler return.
   *
   * @param node Decorated handler method.
   * @param returnType Unwrapped declared return type.
   * @param scope Current source and import context.
   * @param className Receiver class name for diagnostics.
   * @param method Handler method name for diagnostics.
   * @returns Whether an invalid framework envelope was reported.
   */
  rejectFrameworkEnvelope(
    node: ts.MethodDeclaration,
    returnType: ts.TypeNode,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    const envelope = HandlerSources.frameworkEnvelope(returnType, scope.imports);
    if (envelope === undefined) return false;
    HandlerTypes.pushDiagnostic(
      scope,
      "FRAMEWORK_ENVELOPE_RETURN",
      node.type ?? node,
      `Handler return type must not be framework ${envelope}.`,
      className,
      method,
    );
    return true;
  },

  /**
   * Resolves a handler role from its input signal.
   *
   * @param node Decorated handler method.
   * @param decorator Handler decorator under inspection.
   * @param scope Current source and import context.
   * @returns The concrete generated handler role.
   */
  resolvedHandlerKind(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    scope: AnalyzerScope,
  ): GeneratedHandlerKind {
    const first = node.parameters[0]?.type;
    const signal = HandlerSources.schemaUseFromType(first, scope.imports);
    return HandlerSources.handlerKind(decorator, signal?.kind);
  },

  /**
   * Checks that a subscription handler explicitly returns void.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether the return type is explicitly void.
   */
  validateSubscribeReturn(
    node: ts.MethodDeclaration,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
  ): boolean {
    if (
      node.type !== undefined &&
      HandlerSources.isSubscriberVoidReturn(node.type, scope.program)
    ) {
      return false;
    }

    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_SUBSCRIBE_RETURN",
      node,
      "@Subscribe handlers must return explicit void.",
      className,
      method,
    );
    return true;
  },

  /**
   * Checks the generated messages emitted by a handler.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param decorator The decorator under inspection.
   * @param kind The resolved handler role.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param returnType The declared handler return type.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns Whether emitted schemas meet the handler contract.
   */
  validateEmittedReturn(
    node: ts.MethodDeclaration,
    decorator: HandlerDecorator,
    scope: AnalyzerScope,
    className: string,
    method: string | undefined,
    returnType = node.type,
    kind: GeneratedHandlerKind = HandlerSources.handlerKind(decorator, undefined),
  ): boolean {
    const schemas = HandlerSources.emittedSchemaUses(returnType, kind, scope);
    const issue = HandlerSources.emittedIssue(schemas, decorator, kind, returnType, scope);
    return issue === undefined
      ? false
      : HandlerSources.returnDiagnostic(
          scope,
          issue.code,
          returnType ?? node,
          issue.message,
          className,
          method,
        );
  },

  /**
   * Finds the first invalid emitted return shape.
   *
   * @param decorator The decorator under inspection.
   * @param kind The resolved handler role.
   * @param returnType The declared handler return type.
   * @param schemas The generated schemas under inspection.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The first invalid return condition, or undefined when valid.
   */
  emittedIssue(
    schemas: readonly SchemaUse[] | undefined,
    decorator: HandlerDecorator,
    kind: GeneratedHandlerKind,
    returnType: ts.TypeNode | undefined,
    scope: AnalyzerScope,
  ): { readonly code: BuildHandlerDiagnostic["code"]; readonly message: string } | undefined {
    if (schemas === undefined)
      return {
        code: "UNSUPPORTED_RETURN_TYPE",
        message: `@${decorator} return type must resolve to generated schema references.`,
      };
    const expected = HandlerSources.emittedSignalKind(decorator);
    if (expected !== undefined && schemas.some((schema) => schema.kind !== expected))
      return {
        code: "INVALID_EMITTED_SCHEMA",
        message: `@${decorator} return type must emit generated ${expected} schemas.`,
      };
    if (HandlerSources.missingRequiredOutput(kind, schemas, returnType, scope))
      return {
        code: "MISSING_EMITTED_SCHEMAS",
        message: `@${decorator} handlers must emit at least one schema.`,
      };
    if (HandlerSources.missingReactionOutput(kind, schemas, returnType, scope))
      return {
        code: HandlerSources.isExplicitVoidType(returnType)
          ? "UNSUPPORTED_RETURN_TYPE"
          : "MISSING_EMITTED_SCHEMAS",
        message: `@${decorator} no-output reactions must declare undefined.`,
      };
    return undefined;
  },

  /**
   * Checks whether a required-output handler lacks a guaranteed Event.
   *
   * @param kind Resolved handler role.
   * @param schemas Resolved output schemas.
   * @param returnType Declared return type.
   * @param scope Current TypeScript analysis context.
   * @returns Whether the handler lacks a guaranteed output.
   */
  missingRequiredOutput(
    kind: GeneratedHandlerKind,
    schemas: readonly SchemaUse[],
    returnType: ts.TypeNode | undefined,
    scope: AnalyzerScope,
  ): boolean {
    return (
      (kind === "command-assignment" || kind === "command-substitution") &&
      (schemas.length === 0 || HandlerSources.optionalOnlyTuple(returnType, scope))
    );
  },

  /**
   * Checks whether a reaction omits its explicit undefined result.
   *
   * @param kind Resolved handler role.
   * @param schemas Resolved output schemas.
   * @param returnType Declared return type.
   * @param scope Current TypeScript analysis context.
   * @returns Whether the reaction return is invalid.
   */
  missingReactionOutput(
    kind: GeneratedHandlerKind,
    schemas: readonly SchemaUse[],
    returnType: ts.TypeNode | undefined,
    scope: AnalyzerScope,
  ): boolean {
    if (kind !== "event-reaction" && kind !== "command-reaction") return false;
    if (schemas.length !== 0) return false;
    if (returnType === undefined) return true;
    const type = scope.program.getTypeChecker().getTypeFromTypeNode(returnType);
    return (type.flags & ts.TypeFlags.Undefined) === 0;
  },

  /**
   * Checks a result tuple whose members can all be absent.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param typeNode The declared type node under inspection.
   * @returns Whether every tuple member may be absent.
   */
  optionalOnlyTuple(typeNode: ts.TypeNode | undefined, scope: AnalyzerScope): boolean {
    if (typeNode === undefined) return false;
    const checker = scope.program.getTypeChecker();
    const type = checker.getTypeFromTypeNode(typeNode);
    return (type.isUnion() ? type.types : [type]).some((branch) => {
      if (!checker.isTupleType(branch)) return false;
      const tuple = branch as ts.TupleTypeReference;
      const members = checker.getTypeArguments(tuple);
      return !members.some(
        (member, index) =>
          ((tuple.target.elementFlags[index] ?? 0) & ts.ElementFlags.Required) !== 0 &&
          !HandlerSources.includesUndefined(member),
      );
    });
  },

  /**
   * Checks for an undefined alternative in a resolved tuple member.
   *
   * @param type Resolved TypeScript member type.
   * @returns Whether the member can be undefined.
   */
  includesUndefined(type: ts.Type): boolean {
    return type.isUnion()
      ? type.types.some(HandlerSources.includesUndefined)
      : (type.flags & ts.TypeFlags.Undefined) !== 0;
  },

  /**
   * Records an invalid handler return shape.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param code The diagnostic code to report.
   * @param message The descriptor message or diagnostic text being inspected.
   * @param method The handler method name.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns True after adding the return diagnostic.
   */
  returnDiagnostic(
    scope: AnalyzerScope,
    code: BuildHandlerDiagnostic["code"],
    node: ts.Node,
    message: string,
    className: string,
    method: string | undefined,
  ): true {
    HandlerTypes.pushDiagnostic(scope, code, node, message, className, method);
    return true;
  },

  /**
   * Collects recognized Spine decorators attached to a class member.
   *
   * @param imports The imports indexed for the current source.
   * @param node The syntax node being inspected.
   * @returns The recognized decorators attached to the member.
   */
  memberDecorators(node: ts.ClassElement, imports: ImportState): readonly DecoratorUse[] {
    if (!ts.canHaveDecorators(node)) return [];
    return (ts.getDecorators(node) ?? []).flatMap((decorator) => {
      const expression = ts.isCallExpression(decorator.expression)
        ? decorator.expression.expression
        : decorator.expression;
      const name = HandlerSources.serverDecoratorName(expression, imports);

      return name === undefined
        ? []
        : [{ hasArguments: ts.isCallExpression(decorator.expression), name, node: decorator }];
    });
  },

  /**
   * Resolves a decorator expression to its imported Spine name.
   *
   * @param expression The expression being inspected.
   * @param imports The imports indexed for the current source.
   * @returns The imported Spine decorator name, or undefined when unrecognized.
   */
  serverDecoratorName(
    expression: ts.Expression,
    imports: ImportState,
  ): ServerDecorator | undefined {
    return HandlerTypes.serverDecorator(ServerExports.name(expression, imports));
  },

  /**
   * Checks a recognized decorator to a handler decorator.
   *
   * @param decorator The decorator under inspection.
   * @returns Whether the decorator is a handler decorator.
   */
  isHandlerUse(decorator: DecoratorUse): decorator is HandlerDecoratorUse {
    return handlerDecorators.has(decorator.name as HandlerDecorator);
  },

  /**
   * Checks whether a standalone receiver base permits a handler decorator.
   *
   * @param base The resolved framework receiver base, when present.
   * @param decorator The decorator under inspection.
   * @returns Whether the base permits this handler decorator.
   */
  allowsStandaloneDecorator(base: string | undefined, decorator: HandlerDecorator): boolean {
    return (
      ((base === "AbstractAssignee" || base === "AsyncCommandHandler") && decorator === "Assign") ||
      (base === "AbstractCommander" && decorator === "Command") ||
      (base === "AbstractEventReactor" && decorator === "React") ||
      ((base === "AbstractEventSubscriber" || base === "AbstractSubscriber") &&
        decorator === "Subscribe")
    );
  },

  /**
   * Resolves a class to its entity or standalone receiver ancestry.
   *
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param seen The declarations already visited during traversal.
   * @returns The resolved receiver ancestry, or undefined when unsupported.
   */
  receiverLineage(
    node: ts.ClassDeclaration,
    scope: AnalyzerScope,
    seen: ReadonlySet<ts.ClassDeclaration> = new Set(),
  ):
    | {
        readonly receiverKind: "entity";
        readonly base: string;
        readonly stateSchema: SchemaReference | undefined;
      }
    | {
        readonly receiverKind: "standalone";
        readonly base: string;
        readonly stateSchema: undefined;
      }
    | undefined {
    if (seen.has(node)) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(node);

    for (const clause of node.heritageClauses ?? []) {
      for (const type of clause.types) {
        const direct = HandlerSources.directReceiverLineage(type, scope);
        if (direct !== undefined) return direct;
        const inherited = HandlerSources.inheritedReceiverLineage(type.expression, scope, nextSeen);
        if (inherited !== undefined) return inherited;
      }
    }

    return undefined;
  },

  /**
   * Resolves a class's direct framework receiver base.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param type The checked or declared type under inspection.
   * @returns The direct receiver ancestry, or undefined when absent.
   */
  directReceiverLineage(
    type: ts.ExpressionWithTypeArguments,
    scope: AnalyzerScope,
  ):
    | {
        readonly receiverKind: "entity";
        readonly base: string;
        readonly stateSchema: SchemaReference | undefined;
      }
    | {
        readonly receiverKind: "standalone";
        readonly base: string;
        readonly stateSchema: undefined;
      }
    | undefined {
    const base = HandlerSources.directEntityBaseName(type.expression, scope.imports);
    if (base !== undefined) {
      const stateType = type.typeArguments?.[1];
      const stateSchema =
        stateType === undefined
          ? undefined
          : HandlerSources.schemaFromTypeQuery(
              stateType,
              scope.imports,
              HandlerSources.newTypeWalk(),
            );
      return { receiverKind: "entity", base, stateSchema };
    }
    const standalone = HandlerSources.directStandaloneBaseName(type.expression, scope.imports);
    if (standalone !== undefined)
      return { receiverKind: "standalone", base: standalone, stateSchema: undefined };
  },

  /**
   * Resolves receiver ancestry through a local base class.
   *
   * @param expression The expression being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param seen The declarations already visited during traversal.
   * @returns The inherited receiver ancestry, or undefined when unresolved.
   */
  inheritedReceiverLineage(
    expression: ts.Expression,
    scope: AnalyzerScope,
    seen: ReadonlySet<ts.ClassDeclaration>,
  ):
    | {
        readonly receiverKind: "entity";
        readonly base: string;
        readonly stateSchema: SchemaReference | undefined;
      }
    | {
        readonly receiverKind: "standalone";
        readonly base: string;
        readonly stateSchema: undefined;
      }
    | undefined {
    const parent = HandlerSources.classDeclarationFor(expression, scope);
    if (parent === undefined) return undefined;
    const source = parent.getSourceFile();
    return HandlerSources.receiverLineage(
      parent,
      { ...scope, source, imports: HandlerSources.buildImportState(source, scope.program) },
      seen,
    );
  },

  /**
   * Finds the framework entity base named by an extends expression.
   *
   * @param expression The expression being inspected.
   * @param imports The imports indexed for the current source.
   * @returns The entity base name, or undefined when absent.
   */
  directEntityBaseName(expression: ts.Expression, imports: ImportState): string | undefined {
    const name = ServerExports.name(expression, imports);
    return name !== undefined && entityBaseNames.has(name) ? name : undefined;
  },

  /**
   * Finds the framework standalone base named by an extends expression.
   *
   * @param expression The expression being inspected.
   * @param imports The imports indexed for the current source.
   * @returns The standalone base name, or undefined when absent.
   */
  directStandaloneBaseName(expression: ts.Expression, imports: ImportState): string | undefined {
    const name = ServerExports.name(expression, imports);
    return name !== undefined && standaloneBaseNames.has(name) ? name : undefined;
  },

  /**
   * Finds the local class declaration referenced by an extends expression.
   *
   * @param expression The expression being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @returns The local base class declaration, or undefined when absent.
   */
  classDeclarationFor(
    expression: ts.Expression,
    scope: AnalyzerScope,
  ): ts.ClassDeclaration | undefined {
    const checker = scope.program.getTypeChecker();
    const location = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    let symbol = checker.getSymbolAtLocation(location);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    const declaration = symbol?.declarations?.find(ts.isClassDeclaration);
    if (declaration !== undefined) return declaration;
    const declarations = checker.getTypeAtLocation(expression).getSymbol()?.declarations;
    return declarations === undefined ? undefined : declarations.find(ts.isClassDeclaration);
  },

  /**
   * Checks whether an extends expression names an entity base.
   *
   * @param expression The expression being inspected.
   * @param imports The imports indexed for the current source.
   * @returns Whether the expression names a framework entity base.
   */
  isEntityBase(expression: ts.Expression, imports: ImportState): boolean {
    return HandlerSources.directEntityBaseName(expression, imports) !== undefined;
  },

  /**
   * Resolves an entity state schema referenced by a type query.
   *
   * @param imports The imports indexed for the current source.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns The referenced generated schema, or undefined when unresolved.
   */
  schemaFromTypeQuery(
    typeNode: ts.TypeNode,
    imports: ImportState,
    walk: TypeWalk,
  ): SchemaReference | undefined {
    if (!HandlerSources.consumeTypeWalk(walk)) return undefined;
    if (ts.isParenthesizedTypeNode(typeNode)) {
      return HandlerSources.schemaFromTypeQuery(typeNode.type, imports, walk);
    }
    if (ts.isTypeReferenceNode(typeNode)) {
      const name = typeNode.typeName;
      if (ts.isIdentifier(name)) {
        const alias = imports.localTypeAliases.get(name.text);
        if (alias !== undefined)
          return HandlerSources.resolveAlias(name.text, alias, walk, (resolved) =>
            HandlerSources.schemaFromTypeQuery(resolved, imports, walk),
          );
      }
      return HandlerSources.schemaFromEntityName(name, imports, true);
    }
    if (!ts.isTypeQueryNode(typeNode)) {
      return undefined;
    }

    return HandlerSources.schemaFromEntityName(typeNode.exprName, imports);
  },

  /**
   * Collects generated schemas allowed by a handler's return type.
   *
   * @param kind The resolved handler role.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param typeNode The declared type node under inspection.
   * @returns The emitted schema uses, or undefined when the return type is invalid.
   */
  emittedSchemaUses(
    typeNode: ts.TypeNode | undefined,
    kind: GeneratedHandlerKind,
    scope: AnalyzerScope,
  ): readonly SchemaUse[] | undefined {
    if (kind === "event-subscription" || kind === "state-subscription") return [];
    if (typeNode?.kind === ts.SyntaxKind.VoidKeyword) {
      return [];
    }
    if (typeNode === undefined) {
      return undefined;
    }
    const optional = kind === "event-reaction" || kind === "command-reaction";
    const direct = HandlerSources.schemaListFromType(
      typeNode,
      scope,
      HandlerSources.newTypeWalk(),
      optional,
    );
    if (direct !== undefined) return direct;
    const unwrapped = HandlerSources.unwrapReadonly(typeNode);
    if (
      ts.isTupleTypeNode(unwrapped) &&
      unwrapped.elements.some(
        (member) =>
          ts.isRestTypeNode(member) ||
          (ts.isNamedTupleMember(member) && member.dotDotDotToken !== undefined),
      )
    )
      return undefined;
    return (
      HandlerSources.checkedPromiseSchemas(typeNode, scope, optional) ??
      HandlerSources.checkedSchemas(typeNode, scope, optional)
    );
  },

  /**
   * Resolves one built-in Promise layer after TypeScript expands a whole-return alias.
   *
   * @param typeNode Declared handler return type.
   * @param scope Source and checker context.
   * @param optional Whether the reaction may return no result.
   * @returns Inner generated schemas, or undefined for a non-Promise or invalid result.
   */
  checkedPromiseSchemas(
    typeNode: ts.TypeNode,
    scope: AnalyzerScope,
    optional: boolean,
  ): readonly SchemaUse[] | undefined {
    if (!ts.isMethodDeclaration(typeNode.parent) && !ts.isTypeAliasDeclaration(typeNode.parent))
      return undefined;
    const checker = scope.program.getTypeChecker();
    const type = checker.getTypeFromTypeNode(typeNode);
    const symbol = type.getSymbol();
    if (
      symbol?.getName() !== "Promise" ||
      !symbol.declarations?.some((declaration) =>
        scope.program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
      )
    )
      return undefined;
    const [inner] = checker.getTypeArguments(type as ts.TypeReference);
    return inner === undefined
      ? undefined
      : HandlerSources.fromCheckedType(
          inner,
          checker,
          scope,
          HandlerSources.newTypeWalk(),
          optional,
        );
  },

  /**
   * Resolves concrete generated schemas from a checked TypeScript type.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param typeNode The declared type node under inspection.
   * @param optional Whether a whole reaction result may be absent.
   * @returns The generated schema uses, or undefined when expansion fails.
   */
  checkedSchemas(
    typeNode: ts.TypeNode,
    scope: AnalyzerScope,
    optional = false,
  ): readonly SchemaUse[] | undefined {
    const checker = scope.program.getTypeChecker();
    return HandlerSources.fromCheckedType(
      checker.getTypeFromTypeNode(typeNode),
      checker,
      scope,
      HandlerSources.newTypeWalk(),
      optional,
    );
  },

  /**
   * Collects generated schemas from checked union, array, or tuple types.
   *
   * @param checker The TypeScript type checker for the program.
   * @param optional Whether this checked branch may be absent.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param type The checked or declared type under inspection.
   * @param walk The bounded alias traversal state.
   * @param collectionDepth Number of array or tuple containers already entered.
   * @returns The schema uses, or undefined when a checked type is unsupported.
   */
  fromCheckedType(
    type: ts.Type,
    checker: ts.TypeChecker,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional = false,
    collectionDepth = 0,
  ): readonly SchemaUse[] | undefined {
    if (!HandlerSources.consumeTypeWalk(walk)) return undefined;
    if (optional && (type.flags & ts.TypeFlags.Undefined) !== 0) return [];
    if (type.isUnion()) {
      return HandlerSources.checkedBranches(
        type.types,
        checker,
        scope,
        walk,
        optional,
        collectionDepth,
      );
    }
    if (checker.isTupleType(type)) {
      return HandlerSources.fromCheckedTuple(type, checker, scope, walk, collectionDepth);
    }
    if (checker.isArrayType(type)) {
      return HandlerSources.fromCheckedArray(type, checker, scope, walk, optional, collectionDepth);
    }
    const schema = HandlerSources.checkedMessage(type, scope);
    return schema === undefined ? undefined : [schema];
  },

  /**
   * Resolves one checked array without permitting nested collections.
   *
   * @param type Checked array type.
   * @param checker TypeScript type checker.
   * @param scope Current source and imports.
   * @param walk Bounded alias traversal state.
   * @param optional Whether undefined may occur within the array.
   * @param collectionDepth Number of enclosing collections.
   * @returns Array member schemas, or undefined for an invalid shape.
   */
  fromCheckedArray(
    type: ts.Type,
    checker: ts.TypeChecker,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional: boolean,
    collectionDepth: number,
  ): readonly SchemaUse[] | undefined {
    if (collectionDepth > 0) return undefined;
    const member = checker.getTypeArguments(type as ts.TypeReference)[0];
    return member === undefined
      ? undefined
      : HandlerSources.fromCheckedType(member, checker, scope, walk, optional, collectionDepth + 1);
  },

  /**
   * Resolves one checked tuple without permitting nested collection shapes.
   *
   * @param type Checked tuple type.
   * @param checker TypeScript checker for its member types.
   * @param scope Current source and diagnostic context.
   * @param walk Bounded alias traversal state.
   * @param collectionDepth Number of prior tuple or array containers.
   * @returns Member schemas, or undefined for nested or variadic tuples.
   */
  fromCheckedTuple(
    type: ts.Type,
    checker: ts.TypeChecker,
    scope: AnalyzerScope,
    walk: TypeWalk,
    collectionDepth: number,
  ): readonly SchemaUse[] | undefined {
    if (collectionDepth > 0) return undefined;
    const tuple = type as ts.TupleTypeReference;
    if (tuple.target.combinedFlags & ts.ElementFlags.Variable) return undefined;
    return HandlerSources.checkedBranches(
      checker.getTypeArguments(tuple),
      checker,
      scope,
      walk,
      true,
      collectionDepth + 1,
    );
  },

  /**
   * Collects schemas across checked alternatives and optional branches.
   *
   * @param checker The TypeScript type checker for the program.
   * @param optional Whether this checked branch may be absent.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param types The checked type alternatives to inspect.
   * @param walk The bounded alias traversal state.
   * @param collectionDepth Number of array or tuple containers already entered.
   * @returns The schema uses across all branches, or undefined when one cannot resolve.
   */
  checkedBranches(
    types: readonly ts.Type[],
    checker: ts.TypeChecker,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional: boolean,
    collectionDepth: number,
  ): readonly SchemaUse[] | undefined {
    const branches = types.map((type) =>
      HandlerSources.fromCheckedType(type, checker, scope, walk, optional, collectionDepth),
    );
    return branches.some((branch) => branch === undefined)
      ? undefined
      : branches.flatMap((branch) => branch ?? []);
  },

  /**
   * Maps a checked generated message type to its schema reference.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param type The checked or declared type under inspection.
   * @returns The generated message schema, or undefined when unresolved.
   */
  checkedMessage(type: ts.Type, scope: AnalyzerScope): SchemaUse | undefined {
    const declaration =
      type.aliasSymbol?.declarations?.find(ts.isTypeAliasDeclaration) ??
      type.getSymbol()?.declarations?.find(ts.isInterfaceDeclaration);
    if (declaration === undefined) return HandlerSources.checkedEmptyMessage(type, scope);
    const source = declaration.getSourceFile();
    if (!/(^|\/)generated\/.+_pb\.ts$/u.test(source.fileName))
      return HandlerSources.checkedEmptyMessage(type, scope);
    const schemaName = `${declaration.name.text}Schema`;
    const exports = HandlerSources.exportedNames(source);
    if (!exports.types.has(declaration.name.text) || !exports.values.has(schemaName))
      return undefined;
    const path = relative(dirname(scope.source.fileName), source.fileName).replace(/\.ts$/u, ".js");
    return {
      kind: exports.schemaRoles.get(schemaName),
      reference: {
        moduleSpecifier: path.startsWith(".") ? path : `./${path}`,
        exportName: schemaName,
      },
    };
  },

  /**
   * Finds an empty generated message alias after TypeScript collapses its intersection.
   *
   * @param type The checked message type without a generated alias symbol.
   * @param scope The current source, imports, and compiler program.
   * @returns A generated schema only for an identical checked alias body.
   */
  checkedEmptyMessage(type: ts.Type, scope: AnalyzerScope): SchemaUse | undefined {
    if (type.aliasSymbol?.getName() !== "Message") return undefined;
    const checker = scope.program.getTypeChecker();
    for (const source of scope.program.getSourceFiles()) {
      if (!/(^|\/)generated\/.+_pb\.ts$/u.test(source.fileName)) continue;
      const exports = HandlerSources.exportedNames(source);
      for (const statement of source.statements) {
        if (!ts.isTypeAliasDeclaration(statement)) continue;
        const schemaName = `${statement.name.text}Schema`;
        if (!exports.types.has(statement.name.text) || !exports.values.has(schemaName)) continue;
        if (checker.getTypeFromTypeNode(statement.type) !== type) continue;
        const path = relative(dirname(scope.source.fileName), source.fileName).replace(
          /\.ts$/u,
          ".js",
        );
        return {
          kind: exports.schemaRoles.get(schemaName),
          reference: {
            moduleSpecifier: path.startsWith(".") ? path : `./${path}`,
            exportName: schemaName,
          },
        };
      }
    }
    return undefined;
  },

  /**
   * Collects generated schemas from a declared return type.
   *
   * @param scope The current source, imports, and compiler program.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @param optional Whether a whole reaction result may be absent.
   * @param collectionDepth Number of enclosing array or tuple collections.
   * @returns The emitted schemas, or undefined when the declared type is unsupported.
   */
  schemaListFromType(
    typeNode: ts.TypeNode,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional = false,
    collectionDepth = 0,
  ): readonly SchemaUse[] | undefined {
    if (!HandlerSources.consumeTypeWalk(walk)) return undefined;
    const unwrapped = HandlerSources.unwrapReadonly(typeNode);
    if (optional && unwrapped.kind === ts.SyntaxKind.UndefinedKeyword) return [];
    if (ts.isUnionTypeNode(unwrapped)) {
      const branches = unwrapped.types.map((branch) =>
        HandlerSources.schemaListFromType(branch, scope, walk, optional, collectionDepth),
      );
      return branches.some((branch) => branch === undefined)
        ? undefined
        : branches.flatMap((branch) => branch ?? []);
    }
    if (
      ts.isArrayTypeNode(unwrapped) ||
      ts.isTupleTypeNode(unwrapped) ||
      (ts.isTypeReferenceNode(unwrapped) &&
        HandlerSources.isArrayReferenceType(unwrapped, scope.program))
    ) {
      return HandlerSources.schemaListFromCollection(
        unwrapped,
        scope,
        walk,
        optional,
        collectionDepth,
      );
    }
    const schema = HandlerSources.schemaUseFromType(unwrapped, scope.imports, walk);
    return schema === undefined ? undefined : [schema];
  },

  /**
   * Resolves a declared array or tuple collection return.
   *
   * @param typeNode Declared collection type.
   * @param scope The current source, imports, and compiler program.
   * @param walk Bounded alias traversal state.
   * @param optional Whether undefined is permitted in a reaction result.
   * @param collectionDepth Number of enclosing collections.
   * @returns Collection member schemas, or undefined for an invalid shape.
   */
  schemaListFromCollection(
    typeNode: ts.TypeNode,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional: boolean,
    collectionDepth: number,
  ): readonly SchemaUse[] | undefined {
    if (collectionDepth > 0) return undefined;
    if (ts.isTupleTypeNode(typeNode))
      return HandlerSources.schemaListFromTuple(typeNode, scope, walk);
    const member = ts.isArrayTypeNode(typeNode)
      ? typeNode.elementType
      : ts.isTypeReferenceNode(typeNode)
        ? typeNode.typeArguments?.[0]
        : undefined;
    return member === undefined
      ? undefined
      : HandlerSources.schemaListFromType(member, scope, walk, optional, collectionDepth + 1);
  },

  /**
   * Collects generated schemas from a tuple return type.
   *
   * @param scope The current source, imports, and compiler program.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns The tuple's emitted schemas, or undefined when a member is invalid.
   */
  schemaListFromTuple(
    typeNode: ts.TupleTypeNode,
    scope: AnalyzerScope,
    walk: TypeWalk,
  ): readonly SchemaUse[] | undefined {
    const schemas: SchemaUse[] = [];

    for (const element of typeNode.elements) {
      const member = HandlerSources.schemaFromTupleElement(element, scope, walk, true);
      if (member === undefined) {
        return undefined;
      }
      schemas.push(...member);
    }

    return schemas;
  },

  /**
   * Resolves a generated schema from one tuple member.
   *
   * @param scope The current source, imports, and compiler program.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @param optional Whether this tuple member may be absent.
   * @returns The member's schema use, or undefined when it cannot resolve.
   */
  schemaFromTupleElement(
    typeNode: ts.TypeNode | ts.NamedTupleMember,
    scope: AnalyzerScope,
    walk: TypeWalk,
    optional: boolean,
  ): readonly SchemaUse[] | undefined {
    const member = ts.isNamedTupleMember(typeNode) ? typeNode.type : typeNode;
    if (ts.isNamedTupleMember(typeNode) && typeNode.dotDotDotToken !== undefined) return undefined;
    if (ts.isRestTypeNode(member)) return undefined;
    const candidate = HandlerSources.unwrapReadonly(
      ts.isOptionalTypeNode(member) ? member.type : member,
    );
    const optionalMember = ts.isNamedTupleMember(typeNode)
      ? typeNode.questionToken !== undefined
      : ts.isOptionalTypeNode(member);
    return HandlerSources.schemaListFromType(candidate, scope, walk, optional || optionalMember, 1);
  },

  /**
   * Wraps one resolved tuple schema as a schema list.
   *
   * @param imports The imports indexed for the current source.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns The single schema as a list, or undefined when it is unresolved.
   */
  singleSchema(
    typeNode: ts.TypeNode,
    imports: ImportState,
    walk: TypeWalk,
  ): readonly SchemaUse[] | undefined {
    const schema = HandlerSources.schemaUseFromType(typeNode, imports, walk);
    return schema === undefined ? undefined : [schema];
  },

  /**
   * Resolves a generated signal schema from a type node.
   *
   * @param imports The imports indexed for the current source.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns The generated schema use, or undefined when unresolved.
   */
  schemaUseFromType(
    typeNode: ts.TypeNode | undefined,
    imports: ImportState,
    walk: TypeWalk = HandlerSources.newTypeWalk(),
  ): SchemaUse | undefined {
    if (typeNode === undefined) {
      return undefined;
    }
    if (!HandlerSources.consumeTypeWalk(walk)) {
      return undefined;
    }
    const unwrapped = HandlerSources.unwrapReadonly(typeNode);
    if (!ts.isTypeReferenceNode(unwrapped)) {
      return undefined;
    }
    if (ts.isIdentifier(unwrapped.typeName)) {
      const alias = imports.localTypeAliases.get(unwrapped.typeName.text);
      if (alias !== undefined) {
        return HandlerSources.resolveAlias(unwrapped.typeName.text, alias, walk, (resolved) =>
          HandlerSources.schemaUseFromType(resolved, imports, walk),
        );
      }

      return HandlerSources.schemaUseFromSymbol(unwrapped.typeName.text, imports);
    }
    if (ts.isQualifiedName(unwrapped.typeName)) {
      return HandlerSources.schemaUseFromName(unwrapped.typeName, imports);
    }

    return undefined;
  },

  /**
   * Resolves an imported generated symbol to its schema.
   *
   * @param imports The imports indexed for the current source.
   * @param name The symbol, class, or member name to resolve.
   * @returns The generated schema use, or undefined when unresolved.
   */
  schemaUseFromSymbol(name: string, imports: ImportState): SchemaUse | undefined {
    const symbol = imports.generatedSymbols.get(name);
    if (symbol?.schemaExportName === undefined) {
      return undefined;
    }

    return {
      kind: symbol.kind,
      reference: { moduleSpecifier: symbol.moduleSpecifier, exportName: symbol.schemaExportName },
    };
  },

  /**
   * Resolves a qualified generated type name to its schema.
   *
   * @param imports The imports indexed for the current source.
   * @param name The symbol, class, or member name to resolve.
   * @returns The generated schema use, or undefined when unresolved.
   */
  schemaUseFromName(name: ts.QualifiedName, imports: ImportState): SchemaUse | undefined {
    if (!ts.isIdentifier(name.left)) {
      return undefined;
    }
    const namespace = imports.generatedNamespaces.get(name.left.text);
    const schemaName = `${name.right.text}Schema`;

    return namespace === undefined ||
      !HandlerTypes.hasGeneratedType(namespace.exports, name.right.text) ||
      !namespace.exports.values.has(schemaName)
      ? undefined
      : {
          kind: namespace.exports.schemaRoles.get(schemaName),
          reference: { moduleSpecifier: namespace.moduleSpecifier, exportName: schemaName },
        };
  },

  /**
   * Resolves a generated entity name to its schema reference.
   *
   * @param imports The imports indexed for the current source.
   * @param name The symbol, class, or member name to resolve.
   * @param requireTypeExport Whether a direct type reference needs a matching schema type.
   * @returns The generated schema reference, or undefined when unresolved.
   */
  schemaFromEntityName(
    name: ts.EntityName,
    imports: ImportState,
    requireTypeExport = false,
  ): SchemaReference | undefined {
    if (ts.isIdentifier(name)) {
      const symbol = imports.generatedSymbols.get(name.text);
      if (symbol === undefined) return undefined;
      const valid = requireTypeExport
        ? symbol.exports.types.has(symbol.exportName) &&
          symbol.exports.values.has(symbol.exportName) &&
          symbol.exports.schemaRoles.get(symbol.exportName) === "state"
        : symbol.schemaValue;
      return !valid
        ? undefined
        : { moduleSpecifier: symbol.moduleSpecifier, exportName: symbol.exportName };
    }
    if (ts.isQualifiedName(name) && ts.isIdentifier(name.left)) {
      const namespace = imports.generatedNamespaces.get(name.left.text);
      if (namespace === undefined) return undefined;
      const valid = requireTypeExport
        ? namespace.exports.types.has(name.right.text) &&
          namespace.exports.values.has(name.right.text) &&
          namespace.exports.schemaRoles.get(name.right.text) === "state"
        : namespace.exports.values.has(name.right.text);
      return !valid
        ? undefined
        : { moduleSpecifier: namespace.moduleSpecifier, exportName: name.right.text };
    }

    return undefined;
  },

  /**
   * Checks a framework Command or Event envelope return type.
   *
   * @param imports The imports indexed for the current source.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns Whether the type is a framework Command or Event envelope.
   */
  frameworkEnvelope(
    typeNode: ts.TypeNode,
    imports: ImportState,
    walk: TypeWalk = HandlerSources.newTypeWalk(),
  ): string | undefined {
    if (!HandlerSources.consumeTypeWalk(walk)) {
      return undefined;
    }
    const unwrapped = HandlerSources.unwrapReadonly(typeNode);
    if (!ts.isTypeReferenceNode(unwrapped)) {
      return undefined;
    }
    if (ts.isIdentifier(unwrapped.typeName)) {
      const alias = imports.localTypeAliases.get(unwrapped.typeName.text);
      if (alias !== undefined) {
        return HandlerSources.resolveAlias(unwrapped.typeName.text, alias, walk, (resolved) =>
          HandlerSources.frameworkEnvelope(resolved, imports, walk),
        );
      }

      return imports.protoSymbols.has(unwrapped.typeName.text)
        ? unwrapped.typeName.text
        : undefined;
    }
    if (ts.isQualifiedName(unwrapped.typeName) && ts.isIdentifier(unwrapped.typeName.left)) {
      const namespace = unwrapped.typeName.left.text;
      const name = unwrapped.typeName.right.text;
      return imports.protoNamespaces.has(namespace) && (name === "Event" || name === "Command")
        ? `${namespace}.${name}`
        : undefined;
    }

    return undefined;
  },

  /**
   * Removes a Readonly wrapper from a declared type.
   *
   * @param typeNode The declared type node under inspection.
   * @returns The inner type when wrapped in Readonly, otherwise the original type.
   */
  unwrapReadonly(typeNode: ts.TypeNode): ts.TypeNode {
    if (ts.isParenthesizedTypeNode(typeNode)) {
      return HandlerSources.unwrapReadonly(typeNode.type);
    }
    if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
      return HandlerSources.unwrapReadonly(typeNode.type);
    }

    return typeNode;
  },

  /**
   * Removes a top-level Promise wrapper from a declared return type.
   *
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @returns The inner type when wrapped in Promise, otherwise the original type.
   */
  unwrapOuterPromise(
    typeNode: ts.TypeNode,
    scope: AnalyzerScope,
    walk: TypeWalk = HandlerSources.newTypeWalk(),
  ): ts.TypeNode {
    if (!HandlerSources.consumeTypeWalk(walk)) return typeNode;
    const unwrapped = HandlerSources.unwrapReadonly(typeNode);
    if (!ts.isTypeReferenceNode(unwrapped) || !ts.isIdentifier(unwrapped.typeName)) {
      return typeNode;
    }
    const alias = scope.imports.localTypeAliases.get(unwrapped.typeName.text);
    if (alias !== undefined && unwrapped.typeArguments?.length === undefined) {
      return (
        HandlerSources.resolveAlias(unwrapped.typeName.text, alias, walk, (resolved) =>
          HandlerSources.unwrapOuterPromise(resolved, scope, walk),
        ) ?? typeNode
      );
    }
    const imported = HandlerSources.importedPromiseAlias(unwrapped, scope);
    if (imported !== undefined) {
      return (
        HandlerSources.resolveAlias(unwrapped.typeName.text, imported, walk, (resolved) =>
          HandlerSources.unwrapOuterPromise(resolved, scope, walk),
        ) ?? typeNode
      );
    }
    if (unwrapped.typeName.text !== "Promise" || unwrapped.typeArguments?.length !== 1)
      return typeNode;
    if (!HandlerSources.isBuiltInPromise(unwrapped, scope.program)) return typeNode;
    return unwrapped.typeArguments[0] ?? typeNode;
  },

  /**
   * Finds a concrete imported alias to the built-in Promise type.
   *
   * @param reference Imported type reference in a handler declaration.
   * @param scope Current compiler program and source context.
   * @returns The Promise alias body, or undefined for other references.
   */
  importedPromiseAlias(
    reference: ts.TypeReferenceNode,
    scope: AnalyzerScope,
  ): ts.TypeNode | undefined {
    if (reference.typeArguments?.length) return undefined;
    const checker = scope.program.getTypeChecker();
    const symbol = checker.getSymbolAtLocation(reference.typeName);
    if (symbol === undefined || (symbol.flags & ts.SymbolFlags.Alias) === 0) return undefined;
    const alias = checker.getAliasedSymbol(symbol);
    const declaration = alias.declarations?.find(ts.isTypeAliasDeclaration);
    if (declaration === undefined || declaration.typeParameters?.length) return undefined;
    const body = HandlerSources.unwrapReadonly(declaration.type);
    return ts.isTypeReferenceNode(body) &&
      ts.isIdentifier(body.typeName) &&
      body.typeName.text === "Promise" &&
      HandlerSources.isBuiltInPromise(body, scope.program)
      ? declaration.type
      : undefined;
  },

  /**
   * Checks whether a type reference resolves to the built-in Promise.
   *
   * @param program The TypeScript program supplying source files and type information.
   * @param typeNode The declared type node under inspection.
   * @returns Whether the type is the built-in Promise.
   */
  isBuiltInPromise(typeNode: ts.TypeReferenceNode, program: ts.Program): boolean {
    const symbol = program.getTypeChecker().getTypeFromTypeNode(typeNode).getSymbol();
    return (
      symbol?.getName() === "Promise" &&
      symbol.declarations?.some((declaration) =>
        program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
      ) === true
    );
  },

  /**
   * Accepts void or one built-in Promise<void> after concrete alias instantiation.
   *
   * @param typeNode Subscriber's declared return type.
   * @param program Compiler program resolving generic and imported aliases.
   * @returns Whether the concrete result contains exactly the permitted void shape.
   */
  isSubscriberVoidReturn(typeNode: ts.TypeNode, program: ts.Program): boolean {
    const checker = program.getTypeChecker();
    const resolved = checker.getTypeFromTypeNode(typeNode);
    if ((resolved.flags & ts.TypeFlags.Void) !== 0) return true;
    if ((resolved.flags & ts.TypeFlags.Object) === 0) return false;
    const reference = resolved as ts.TypeReference;
    const symbol = reference.getSymbol();
    if (
      symbol?.getName() !== "Promise" ||
      symbol.declarations?.some((declaration) =>
        program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
      ) !== true
    )
      return false;
    const arguments_ = checker.getTypeArguments(reference);
    return arguments_.length === 1 && ((arguments_[0]?.flags ?? 0) & ts.TypeFlags.Void) !== 0;
  },

  /**
   * Checks whether a declared type is explicitly void.
   *
   * @param typeNode The declared type node under inspection.
   * @returns Whether the declared type is explicitly void.
   */
  isExplicitVoidType(typeNode: ts.TypeNode | undefined): boolean {
    if (typeNode === undefined) {
      return false;
    }
    if (ts.isParenthesizedTypeNode(typeNode)) {
      return HandlerSources.isExplicitVoidType(typeNode.type);
    }

    return typeNode.kind === ts.SyntaxKind.VoidKeyword;
  },

  /**
   * Checks whether a type reference resolves to a built-in array type.
   *
   * @param typeNode The declared type node under inspection.
   * @param program The program resolving the reference.
   * @returns Whether the reference is a built-in array type.
   */
  isArrayReferenceType(typeNode: ts.TypeReferenceNode, program: ts.Program): boolean {
    if (!ts.isIdentifier(typeNode.typeName)) return false;
    const name = typeNode.typeName.text;
    if (name !== "Array" && name !== "ReadonlyArray") return false;
    const symbol = program.getTypeChecker().getSymbolAtLocation(typeNode.typeName);
    return (
      symbol?.getName() === name &&
      symbol.declarations?.some((declaration) =>
        program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
      ) === true
    );
  },

  /**
   * Maps a handler decorator and input signal to the generated handler kind.
   *
   * @param decorator The decorator under inspection.
   * @param signalKind The resolved input signal kind.
   * @returns The generated handler kind for the decorator and input signal.
   */
  handlerKind(
    decorator: HandlerDecorator,
    signalKind: SignalKind | undefined,
  ): GeneratedHandlerKind {
    switch (decorator) {
      case "Assign":
        return "command-assignment";
      case "Command":
        return signalKind === "command" ? "command-substitution" : "command-reaction";
      case "React":
        return "event-reaction";
      case "Subscribe":
        return signalKind === "state" ? "state-subscription" : "event-subscription";
    }
  },

  /**
   * Checks whether a decorator accepts the resolved input signal kind.
   *
   * @param decorator The decorator under inspection.
   * @param kind The signal, modifier, or syntax kind being checked.
   * @returns Whether the decorator accepts the input signal kind.
   */
  acceptsSignalKind(decorator: HandlerDecorator, kind: SignalKind | undefined): boolean {
    if (decorator === "Command") {
      return kind === "command" || kind === "event" || kind === "rejection";
    }
    if (decorator === "Assign") {
      return kind === "command";
    }

    return (
      kind === "event" || kind === "rejection" || (decorator === "Subscribe" && kind === "state")
    );
  },

  /**
   * Describes the input signal expected by a handler decorator.
   *
   * @param decorator The decorator under inspection.
   * @returns The diagnostic description of the expected input signal.
   */
  signalMessage(decorator: HandlerDecorator): string {
    if (decorator === "Command") {
      return "a generated command, event, or rejection type";
    }
    if (decorator === "Assign") {
      return "a generated command type";
    }

    return decorator === "Subscribe"
      ? "a generated event, rejection, or Entity state type"
      : "a generated event or rejection type";
  },

  /**
   * Determines the generated signal kind emitted by a handler decorator.
   *
   * @param decorator The decorator under inspection.
   * @returns The emitted signal kind, or undefined for no emission.
   */
  emittedSignalKind(decorator: HandlerDecorator): SignalKind | undefined {
    if (decorator === "Command") {
      return "command";
    }
    if (decorator === "Assign" || decorator === "React") {
      return "event";
    }

    return undefined;
  },

  /**
   * Checks the optional context parameter for the input signal kind.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param method The handler method name.
   * @param parameters The handler parameter declarations.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param signalKind The resolved input signal kind.
   * @returns Whether the context parameter matches the signal kind.
   */
  validContextParameter(
    parameters: readonly ts.ParameterDeclaration[],
    signalKind: SignalKind | undefined,
    scope: AnalyzerScope,
    className: string,
    method: string,
  ): boolean {
    if (parameters.length !== 2) return true;
    const context = parameters[1]?.type;
    const expected = signalKind === "command" ? "CommandContext" : "EventContext";
    if (context !== undefined && HandlerSources.isCanonicalContext(context, expected, scope)) {
      return true;
    }
    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_HANDLER_CONTEXT",
      context ?? parameters[1] ?? scope.source,
      `Two-argument handlers receiving ${
        signalKind === "command" ? "Commands" : "Events, rejections, or Entity states"
      } must declare ${expected} as their second parameter.`,
      className,
      method,
    );
    return false;
  },

  /**
   * Checks that a context type references the framework declaration.
   *
   * @param expected The canonical framework context type expected for this signal.
   * @param scope The current source, imports, program, and diagnostic collection.
   * @param type The checked or declared type under inspection.
   * @returns Whether the type is the framework context declaration.
   */
  isCanonicalContext(
    type: ts.TypeNode,
    expected: "CommandContext" | "EventContext",
    scope: AnalyzerScope,
  ): boolean {
    if (!ts.isTypeReferenceNode(type)) return false;
    if (ts.isIdentifier(type.typeName)) {
      return scope.imports.protoContextSymbols.get(type.typeName.text) === expected;
    }
    return (
      ts.isIdentifier(type.typeName.left) &&
      scope.imports.protoNamespaces.has(type.typeName.left.text) &&
      type.typeName.right.text === expected
    );
  },

  /**
   * Creates a bounded traversal state for recursive type aliases.
   *
   * @returns A fresh bounded alias traversal state.
   */
  newTypeWalk(): TypeWalk {
    return { remaining: maxAliasDepth, seen: new Set() };
  },

  /**
   * Checks one alias traversal step and rejects repeated or excessive recursion.
   *
   * @param walk The bounded alias traversal state.
   * @returns Whether alias traversal can continue.
   */
  consumeTypeWalk(walk: TypeWalk): boolean {
    walk.remaining -= 1;

    return walk.remaining >= 0;
  },

  /**
   * Resolves a local type alias while guarding against recursive expansion.
   *
   * @param name The symbol, class, or member name to resolve.
   * @param resolveType The callback that inspects the expanded alias type.
   * @param typeNode The declared type node under inspection.
   * @param walk The bounded alias traversal state.
   * @typeParam T The result type produced by the alias callback.
   * @returns The callback result, or undefined when alias expansion cannot continue.
   */
  resolveAlias<T>(
    name: string,
    typeNode: ts.TypeNode,
    walk: TypeWalk,
    resolveType: (resolved: ts.TypeNode) => T | undefined,
  ): T | undefined {
    if (walk.seen.has(name)) {
      return undefined;
    }

    walk.seen.add(name);
    const resolved = resolveType(typeNode);
    walk.seen.delete(name);

    return resolved;
  },

  /**
   * Records framework and generated imports used by a source file.
   *
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @returns The indexed imports and local aliases.
   */
  buildImportState(source: ts.SourceFile, program: ts.Program): ImportState {
    const state: MutableImportState = {
      program,
      generatedNamespaces: new Map(),
      generatedSymbols: new Map(),
      rejectionNamespaces: new Map(),
      rejectionSymbols: new Map(),
      localTypeAliases: new Map(),
      serverNamespaces: new Set(),
      serverSymbols: new Map(),
      protoNamespaces: new Set(),
      protoSymbols: new Set(),
      protoContextSymbols: new Map(),
    };

    for (const statement of source.statements) {
      HandlerSources.recordImportStatement(statement, source, program, state);
    }

    return state;
  },

  /**
   * Records one source import or local type alias.
   *
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @param state The mutable import index receiving declarations.
   * @param statement The declaration or import statement being indexed.
   */
  recordImportStatement(
    statement: ts.Statement,
    source: ts.SourceFile,
    program: ts.Program,
    state: MutableImportState,
  ): void {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      HandlerSources.recordImportDeclaration(
        statement,
        statement.moduleSpecifier.text,
        source,
        program,
        state,
      );
    }
    if (ts.isTypeAliasDeclaration(statement)) {
      state.localTypeAliases.set(statement.name.text, statement.type);
    }
  },

  /**
   * Records the named bindings of an import declaration.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @param state The mutable import index receiving declarations.
   * @param statement The declaration or import statement being indexed.
   */
  recordImportDeclaration(
    statement: ts.ImportDeclaration,
    moduleSpecifier: string,
    source: ts.SourceFile,
    program: ts.Program,
    state: MutableImportState,
  ): void {
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) return;
    HandlerSources.recordFrameworkImport(bindings, moduleSpecifier, state);
    if (HandlerSources.isGeneratedModule(moduleSpecifier)) {
      HandlerSources.recordGeneratedImport(
        bindings,
        moduleSpecifier,
        statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword,
        source,
        program,
        state,
      );
    }
    if (!HandlerSources.isRejectionCompanion(moduleSpecifier)) return;
    HandlerSources.recordRejectionCompanionImport(
      bindings,
      moduleSpecifier,
      source,
      program,
      state,
    );
  },

  /**
   * Records declarations imported from a framework module.
   *
   * @param bindings The named import bindings being indexed.
   * @param moduleSpecifier The imported module path to resolve.
   * @param state The mutable import index receiving declarations.
   */
  recordFrameworkImport(
    bindings: ts.NamedImportBindings,
    moduleSpecifier: string,
    state: MutableImportState,
  ): void {
    if (moduleSpecifier === "@spine-event-engine/server") {
      HandlerSources.recordServerImport(bindings, state);
    }
    if (moduleSpecifier === "@spine-event-engine/proto") {
      HandlerSources.recordProtoImport(bindings, state);
    }
  },

  /**
   * Records rejection schemas from a generated companion module.
   *
   * @param bindings The named import bindings being indexed.
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @param state The mutable import index receiving declarations.
   */
  recordRejectionCompanionImport(
    bindings: ts.NamedImportBindings,
    moduleSpecifier: string,
    source: ts.SourceFile,
    program: ts.Program,
    state: MutableImportState,
  ): void {
    const schemaModule = HandlerSources.rejectionSchemaModule(moduleSpecifier);
    const companion = HandlerSources.generatedModuleSource(source, moduleSpecifier, program);
    const companionSchemaModule =
      companion === undefined ? undefined : HandlerSources.rejectionSchemaImport(companion);
    const exported = HandlerSources.generatedModuleExports(
      companion ?? source,
      companionSchemaModule ?? schemaModule,
      program,
    );
    if (exported === undefined) return;
    if (ts.isNamespaceImport(bindings)) {
      state.rejectionNamespaces.set(bindings.name.text, {
        exports: exported,
        moduleSpecifier: schemaModule,
      });
      return;
    }
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const exportName = element.propertyName?.text ?? element.name.text;
      const schemaName = `${exportName}Schema`;
      if (exported.schemaRoles.get(schemaName) !== "rejection") continue;
      state.rejectionSymbols.set(element.name.text, {
        moduleSpecifier: schemaModule,
        exportName: schemaName,
      });
    }
  },

  /**
   * Finds the generated message module paired with a rejection companion.
   *
   * @param source The source file being inspected.
   * @returns The paired generated message module, or undefined when absent.
   */
  rejectionSchemaImport(source: ts.SourceFile): string | undefined {
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue;
      }
      const bindings = statement.importClause?.namedBindings;
      if (
        bindings !== undefined &&
        !ts.isNamespaceImport(bindings) &&
        bindings.elements.some((element) =>
          (element.propertyName?.text ?? element.name.text).endsWith("Schema"),
        )
      ) {
        return statement.moduleSpecifier.text;
      }
    }
    return undefined;
  },

  /**
   * Records server decorators and receiver bases from an import.
   *
   * @param bindings The named import bindings being indexed.
   * @param state The mutable import index receiving declarations.
   */
  recordServerImport(bindings: ts.NamedImportBindings, state: MutableImportState): void {
    if (ts.isNamespaceImport(bindings)) {
      state.serverNamespaces.add(bindings.name.text);
      return;
    }

    for (const element of bindings.elements) {
      state.serverSymbols.set(element.name.text, element.propertyName?.text ?? element.name.text);
    }
  },

  /**
   * Records framework context and signal types from an import.
   *
   * @param bindings The named import bindings being indexed.
   * @param state The mutable import index receiving declarations.
   */
  recordProtoImport(bindings: ts.NamedImportBindings, state: MutableImportState): void {
    if (ts.isNamespaceImport(bindings)) {
      state.protoNamespaces.add(bindings.name.text);
      return;
    }

    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (imported === "Event" || imported === "Command") {
        state.protoSymbols.add(element.name.text);
      }
      if (imported === "CommandContext" || imported === "EventContext") {
        state.protoContextSymbols.set(element.name.text, imported);
      }
    }
  },

  /**
   * Records generated message types and schema values from an import.
   *
   * @param bindings The named import bindings being indexed.
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @param state The mutable import index receiving declarations.
   * @param valueImport Whether the import includes a runtime value.
   */
  recordGeneratedImport(
    bindings: ts.NamedImportBindings,
    moduleSpecifier: string,
    valueImport: boolean,
    source: ts.SourceFile,
    program: ts.Program,
    state: MutableImportState,
  ): void {
    const exported = HandlerSources.generatedModuleExports(source, moduleSpecifier, program);
    if (exported === undefined) {
      return;
    }

    if (ts.isNamespaceImport(bindings)) {
      state.generatedNamespaces.set(bindings.name.text, { exports: exported, moduleSpecifier });
      return;
    }

    for (const element of bindings.elements) {
      const exportName = element.propertyName?.text ?? element.name.text;
      if (!HandlerTypes.hasGeneratedType(exported, exportName)) {
        continue;
      }

      const schemaExportName = `${exportName}Schema`;
      state.generatedSymbols.set(element.name.text, {
        exports: exported,
        moduleSpecifier,
        exportName,
        kind: exported.schemaRoles.get(schemaExportName),
        schemaExportName: exported.values.has(schemaExportName) ? schemaExportName : undefined,
        schemaValue: valueImport && !element.isTypeOnly && exported.values.has(exportName),
      });
    }
  },

  /**
   * Checks whether a module path denotes generated code.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @returns Whether the module path denotes generated code.
   */
  isGeneratedModule(moduleSpecifier: string): boolean {
    return /(^|\/)generated\/.+_pb(\.js)?$/.test(moduleSpecifier);
  },

  /**
   * Checks whether a module path denotes a rejection companion.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @returns Whether the module path denotes a rejection companion.
   */
  isRejectionCompanion(moduleSpecifier: string): boolean {
    return /(^|\/)generated\/(?:.+\/)?(?:[^/]+_)?rejections(\.js)?$/u.test(moduleSpecifier);
  },

  /**
   * Finds the message module paired with a rejection companion.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @returns The paired generated message module path.
   */
  rejectionSchemaModule(moduleSpecifier: string): string {
    return moduleSpecifier.endsWith(".js")
      ? moduleSpecifier.replace(/\.js$/u, "_pb.js")
      : `${moduleSpecifier}_pb`;
  },

  /**
   * Reads generated type, value, and schema exports from a module.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @returns The generated module's indexed exports, or undefined when unresolved.
   */
  generatedModuleExports(
    source: ts.SourceFile,
    moduleSpecifier: string,
    program: ts.Program,
  ): GeneratedExports | undefined {
    const module = HandlerSources.generatedModuleSource(source, moduleSpecifier, program);

    if (module === undefined) return undefined;
    const declarations = HandlerSources.exportedNames(module);
    const runtime = HandlerSources.pairedRuntimeExports(module);
    if (runtime === undefined) return declarations;
    return {
      types: declarations.types,
      values: runtime.values,
      schemaRoles: runtime.schemaRoles,
    };
  },

  /**
   * Finds runtime exports paired with generated type declarations.
   *
   * @param declarations The generated declaration source file.
   * @returns The paired runtime export index, or undefined when absent.
   */
  pairedRuntimeExports(declarations: ts.SourceFile): GeneratedExports | undefined {
    if (!declarations.isDeclarationFile) return undefined;
    const runtimePath = declarations.fileName.replace(/\.d\.ts$/u, ".js");
    try {
      return HandlerSources.exportedNames(
        ts.createSourceFile(runtimePath, readFileSync(runtimePath, "utf8"), ts.ScriptTarget.Latest),
      );
    } catch {
      return undefined;
    }
  },

  /**
   * Resolves the source file for a generated module.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @returns The generated module source file, or undefined when unresolved.
   */
  generatedModuleSource(
    source: ts.SourceFile,
    moduleSpecifier: string,
    program: ts.Program,
  ): ts.SourceFile | undefined {
    const imported = HandlerSources.importedModuleSource(source, moduleSpecifier, program);
    if (imported !== undefined) return imported;
    const resolved = ts.resolveModuleName(
      moduleSpecifier,
      source.fileName,
      program.getCompilerOptions(),
      ts.sys,
    ).resolvedModule?.resolvedFileName;
    const base = resolve(dirname(source.fileName), moduleSpecifier);
    const candidates = HandlerSources.uniqueStrings([
      ...(resolved === undefined ? [] : [resolved]),
      base.replace(/\.js$/, ".ts"),
      `${base}.ts`,
      base,
      base.replace(/\.js$/, ".d.ts"),
      `${base}.d.ts`,
    ]);
    const sourceFiles = new Map(
      program.getSourceFiles().map((candidate) => [resolve(candidate.fileName), candidate]),
    );

    for (const candidate of candidates) {
      const sourceFile = sourceFiles.get(candidate);
      if (sourceFile !== undefined) return sourceFile;
    }

    return undefined;
  },

  /**
   * Resolves a module import to a source file in the program.
   *
   * @param moduleSpecifier The imported module path to resolve.
   * @param program The TypeScript program supplying source files and type information.
   * @param source The source file being inspected.
   * @returns The imported source file, or undefined when unresolved.
   */
  importedModuleSource(
    source: ts.SourceFile,
    moduleSpecifier: string,
    program: ts.Program,
  ): ts.SourceFile | undefined {
    const declaration = source.statements.find(
      (statement): statement is ts.ImportDeclaration =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === moduleSpecifier,
    );
    if (declaration === undefined) return undefined;

    const symbol = program.getTypeChecker().getSymbolAtLocation(declaration.moduleSpecifier);
    const imported = symbol?.declarations
      ?.map((candidate) => candidate.getSourceFile())
      .find((candidate) => candidate !== source);
    return imported;
  },

  /**
   * Returns strings while preserving their first occurrence.
   *
   * @param values The strings to deduplicate.
   * @returns The distinct strings in first-seen order.
   */
  uniqueStrings(values: readonly string[]): readonly string[] {
    return [...new Set(values)];
  },

  /**
   * Records generated type, value, and schema exports in a source file.
   *
   * @param source The source file being inspected.
   * @returns The indexed type, value, and schema exports.
   */
  exportedNames(source: ts.SourceFile): GeneratedExports {
    const files = HandlerSources.generatedFiles(source);
    const schemaRoles = new Map<string, SignalKind | undefined>();
    const exports = { types: new Set<string>(), values: new Set<string>(), schemaRoles };

    for (const statement of source.statements) {
      HandlerSources.recordExportedNames(statement, exports, files);
    }

    return exports;
  },

  /**
   * Records file descriptors declared by generated code.
   *
   * @param source The source file being inspected.
   * @returns The generated file descriptors indexed by declaration.
   */
  generatedFiles(source: ts.SourceFile): ReadonlyMap<string, GeneratedFile> {
    const files = new Map<string, GeneratedFile>();

    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) {
        continue;
      }
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          continue;
        }
        const descriptor = HandlerSources.fileDescriptor(declaration.initializer);
        if (descriptor !== undefined) {
          files.set(declaration.name.text, descriptor);
        }
      }
    }

    return files;
  },

  /**
   * Records an exported declaration and its schema role.
   *
   * @param exports The generated export index to update or inspect.
   * @param files The generated file descriptors indexed for this source.
   * @param statement The declaration or import statement being indexed.
   */
  recordExportedNames(
    statement: ts.Statement,
    exports: GeneratedExports,
    files: ReadonlyMap<string, GeneratedFile>,
  ): void {
    if (
      ts.isVariableStatement(statement) &&
      HandlerTypes.hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          exports.values.add(declaration.name.text);
          const schemaRole = HandlerSources.schemaRoleFromInitializer(
            declaration.name.text,
            declaration.initializer,
            files,
          );
          if (schemaRole.found) {
            exports.schemaRoles.set(declaration.name.text, schemaRole.kind);
          }
        }
      }
    }

    if (HandlerTypes.hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      HandlerTypes.recordNamedExport(statement, exports);
    }
  },

  /**
   * Determines a generated schema's signal role from its initializer.
   *
   * @param files The generated file descriptors indexed for this source.
   * @param initializer The generated declaration initializer to inspect.
   * @param schemaExportName The generated schema export name being classified.
   * @returns The schema's signal kind, or undefined when unknown.
   */
  schemaRoleFromInitializer(
    schemaExportName: string,
    initializer: ts.Expression | undefined,
    files: ReadonlyMap<string, GeneratedFile>,
  ): { readonly found: boolean; readonly kind: SignalKind | undefined } {
    const call = HandlerSources.callExpression(initializer, "messageDesc");
    if (call === undefined) {
      return { found: false, kind: undefined };
    }
    const fileName = call.arguments[0];
    if (fileName === undefined || !ts.isIdentifier(fileName)) {
      return { found: false, kind: undefined };
    }
    const file = files.get(fileName.text);
    if (file === undefined) {
      return { found: true, kind: undefined };
    }
    const indexes = HandlerSources.messageDescIndexes(call);
    const message = HandlerSources.descriptorMessageAt(file, indexes);
    const messageName = message?.exportName;
    const expectedName = schemaExportName.replace(/Schema$/, "");
    if (messageName === undefined || messageName !== expectedName) {
      return { found: true, kind: undefined };
    }

    return {
      found: true,
      kind: message?.descriptor.isEntityState
        ? "state"
        : file.sourceFile.endsWith("_queries.proto")
          ? HandlerSources.appQueryKind(indexes, message)
          : HandlerSources.signalKindFromProto(file.sourceFile, indexes),
    };
  },

  /**
   * Determines only nested Query/Response messages in an application query operation. This
   * distinguishes application pairs from unrelated generated nested messages.
   *
   * @param indexes Descriptor path beneath the source file.
   * @param message Resolved nested descriptor and generated export name.
   * @returns The query member role, or undefined for unrelated messages.
   */
  appQueryKind(
    indexes: readonly number[] | undefined,
    message: DescriptorMessageSelection | undefined,
  ): SignalKind | undefined {
    if (indexes?.length !== 2) return undefined;
    if (message?.descriptor.name === "Query") return "app-query";
    return message?.descriptor.name === "Response" ? "app-response" : undefined;
  },

  /**
   * Finds descriptor message indexes in a generated declaration call.
   *
   * @param call The call expression being inspected.
   * @returns The descriptor index path, or undefined when absent.
   */
  messageDescIndexes(call: ts.CallExpression): readonly number[] | undefined {
    const indexes: number[] = [];
    for (const argument of call.arguments.slice(1)) {
      if (!ts.isNumericLiteral(argument)) {
        return undefined;
      }
      const index = Number(argument.text);
      if (!Number.isInteger(index) || index < 0) {
        return undefined;
      }
      indexes.push(index);
    }

    return indexes.length === 0 ? undefined : indexes;
  },

  /**
   * Gets a nested message descriptor by index path.
   *
   * @param file The generated file descriptor or source path under inspection.
   * @param indexes The nested descriptor index path.
   * @returns The selected nested descriptor, or undefined for invalid indexes.
   */
  descriptorMessageAt(
    file: GeneratedFile,
    indexes: readonly number[] | undefined,
  ): DescriptorMessageSelection | undefined {
    if (indexes === undefined) {
      return undefined;
    }
    let messages = file.messages;
    let message: DescriptorMessage | undefined;
    const path: string[] = [];

    for (const index of indexes) {
      message = messages[index];
      if (message === undefined) {
        return undefined;
      }
      path.push(message.name);
      messages = message.nested;
    }

    return message === undefined
      ? undefined
      : {
          descriptor: message,
          exportName: path.join("_"),
          typePath: path.join("."),
        };
  },

  /**
   * Reads a file descriptor from a generated initializer.
   *
   * @param initializer The generated declaration initializer to inspect.
   * @returns The decoded file descriptor, or undefined when invalid.
   */
  fileDescriptor(initializer: ts.Expression | undefined): GeneratedFile | undefined {
    const call = HandlerSources.callExpression(initializer, "fileDesc");
    const descriptor = call?.arguments[0];
    if (descriptor === undefined || !ts.isStringLiteralLike(descriptor)) {
      return undefined;
    }

    try {
      const { protobuf, protobufWkt } = PackageDependencies.current();
      const file = protobuf.fromBinary(
        protobufWkt.FileDescriptorProtoSchema,
        Buffer.from(descriptor.text, "base64"),
      );
      return file.name === ""
        ? undefined
        : {
            sourceFile: file.name,
            packageName: file.package,
            messages: file.messageType.map(HandlerSources.descriptorMessage),
          };
    } catch {
      return undefined;
    }
  },

  /**
   * Removes an expression when it calls a named function.
   *
   * @param expression The expression being inspected.
   * @param functionName The expected called function name.
   * @returns The matching call expression, or undefined when the function differs.
   */
  callExpression(
    expression: ts.Expression | undefined,
    functionName: string,
  ): ts.CallExpression | undefined {
    if (expression === undefined) {
      return undefined;
    }
    const unwrapped = HandlerSources.unwrapExpression(expression);
    if (!ts.isCallExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression)) {
      return undefined;
    }

    return unwrapped.expression.text === functionName ? unwrapped : undefined;
  },

  /**
   * Removes syntactic wrappers from an expression.
   *
   * @param expression The expression being inspected.
   * @returns The expression after removing syntactic wrappers.
   */
  unwrapExpression(expression: ts.Expression): ts.Expression {
    if (ts.isParenthesizedExpression(expression)) {
      return HandlerSources.unwrapExpression(expression.expression);
    }
    if (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
      return HandlerSources.unwrapExpression(expression.expression);
    }

    return expression;
  },

  /**
   * Determines a generated message's signal kind from its descriptor.
   *
   * @param messageIndexes The nested message indexes within the file descriptor.
   * @param sourceFile The receiver source path.
   * @returns The message's signal kind, or undefined when unresolved.
   */
  signalKindFromProto(
    sourceFile: string,
    messageIndexes: readonly number[] | undefined,
  ): SignalKind | undefined {
    const sourceName = sourceFile.split(/[\\/]/u).at(-1);
    if (sourceName === "rejections.proto" || sourceName?.endsWith("_rejections.proto") === true) {
      return messageIndexes?.length === 1 ? "rejection" : undefined;
    }
    if (sourceName === "commands.proto" || sourceName?.endsWith("_commands.proto") === true) {
      return "command";
    }
    if (sourceName === "events.proto" || sourceName?.endsWith("_events.proto") === true) {
      return "event";
    }

    return undefined;
  },

  /**
   * Reads a message name, entity option, and nested descriptors.
   *
   * @param message The descriptor message or diagnostic text being inspected.
   * @returns The message descriptor summary including nested messages.
   */
  descriptorMessage(message: ProtobufWkt.DescriptorProto): DescriptorMessage {
    return {
      name: message.name,
      isEntityState:
        message.options?.$unknown?.some((field) => field.no === entityOptionFieldNumber) === true,
      nested: message.nestedType.map(HandlerSources.descriptorMessage),
    };
  },
});

/**
 * Generated Query schema reference and its resolved signal kind.
 */
interface QuerySchemaUse {
  readonly kind: SignalKind | undefined;
  readonly typeName: string;
  readonly reference: SchemaReference;
}

/**
 * App Query base clause with generic bindings resolved from its class hierarchy.
 */
interface AppQueryBase {
  readonly clause: ts.ExpressionWithTypeArguments;
  readonly bindings: ReadonlyMap<ts.Symbol, ts.TypeNode>;
}

/**
 * Resolves concrete App Query subclasses through the same generated descriptor inventory.
 */
const AppQuerySources = Object.freeze({
  /**
   * Finds exported concrete App Query implementations in one source file.
   *
   * @param scope The source, imports, and diagnostic collection.
   * @returns Concrete query implementations found in the source.
   */
  analyzeSource(scope: AnalyzerScope): readonly BuildAppQueryHandler[] {
    const records: BuildAppQueryHandler[] = [];
    for (const statement of scope.source.statements) {
      if (
        !ts.isClassDeclaration(statement) ||
        HandlerTypes.hasModifier(statement, ts.SyntaxKind.AbstractKeyword)
      )
        continue;
      const base = AppQuerySources.baseFor(statement, scope, new Set());
      if (base === undefined) continue;
      const record = AppQuerySources.record(statement, base, scope);
      if (record !== undefined) records.push(record);
    }
    return records;
  },

  /**
   * Finds the declared AppQueryHandler base through imported concrete or abstract classes.
   *
   * @param node Class whose ancestry is inspected.
   * @param scope Source and imports for this class.
   * @param seen Class declarations already visited on this ancestry path.
   * @param bindings Concrete type substitutions collected from the subclass.
   * @returns The framework base clause, or undefined for unrelated classes.
   */
  baseFor(
    node: ts.ClassDeclaration,
    scope: AnalyzerScope,
    seen: Set<ts.ClassDeclaration>,
    bindings: ReadonlyMap<ts.Symbol, ts.TypeNode> = new Map(),
  ): AppQueryBase | undefined {
    if (seen.has(node)) return undefined;
    seen.add(node);
    for (const clause of node.heritageClauses ?? [])
      for (const type of clause.types) {
        if (AppQuerySources.isBase(type.expression, scope)) return { clause: type, bindings };
        const parent = HandlerSources.classDeclarationFor(type.expression, scope);
        if (parent === undefined) continue;
        const source = parent.getSourceFile();
        const inherited = AppQuerySources.baseFor(
          parent,
          {
            ...scope,
            source,
            imports: HandlerSources.buildImportState(source, scope.program),
          },
          seen,
          AppQuerySources.bindings(parent, type, scope, bindings),
        );
        if (inherited !== undefined) return inherited;
      }
    return undefined;
  },

  /**
   * Maps an imported parent class's generic parameters to concrete child arguments.
   *
   * @param parent Resolved parent class declaration.
   * @param use Child's instantiated heritage clause.
   * @param scope Child source and TypeScript program.
   * @param inherited Existing substitutions from a lower subclass.
   * @returns Substitutions available when walking the parent.
   */
  bindings(
    parent: ts.ClassDeclaration,
    use: ts.ExpressionWithTypeArguments,
    scope: AnalyzerScope,
    inherited: ReadonlyMap<ts.Symbol, ts.TypeNode>,
  ): ReadonlyMap<ts.Symbol, ts.TypeNode> {
    const bound = new Map(inherited);
    const checker = scope.program.getTypeChecker();
    for (const [index, parameter] of (parent.typeParameters ?? []).entries()) {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      const argument = use.typeArguments?.[index];
      if (symbol === undefined || argument === undefined) continue;
      const inheritedSymbol = ts.isTypeReferenceNode(argument)
        ? checker.getSymbolAtLocation(argument.typeName)
        : undefined;
      bound.set(
        symbol,
        inheritedSymbol === undefined ? argument : (inherited.get(inheritedSymbol) ?? argument),
      );
    }
    return bound;
  },

  /**
   * Checks for only the framework AppQueryHandler import or namespace member. This
   * excludes lookalike classes that did not import the server contract.
   *
   * @param expression Base-class expression in an extends clause.
   * @param scope Source, import index and TypeScript program.
   * @returns Whether the expression names the framework base.
   */
  isBase(expression: ts.Expression, scope: AnalyzerScope): boolean {
    const imports = scope.imports;
    if (ts.isIdentifier(expression))
      if (imports.serverSymbols.get(expression.text) === "AppQueryHandler") return true;
    if (
      ts.isPropertyAccessExpression(expression) &&
      ts.isIdentifier(expression.expression) &&
      imports.serverNamespaces.has(expression.expression.text) &&
      expression.name.text === "AppQueryHandler"
    )
      return true;
    const checker = scope.program.getTypeChecker();
    const location = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    const found = checker.getSymbolAtLocation(location);
    const symbol =
      found?.flags && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found;
    return (
      symbol?.declarations?.some(
        (declaration) =>
          ts.isClassDeclaration(declaration) &&
          declaration.name?.text === "AppQueryHandler" &&
          PackageIdentity.nameFor(declaration.getSourceFile().fileName) ===
            "@spine-event-engine/server",
      ) === true
    );
  },

  /**
   * Validates generated Query/Response provenance and their shared operation.
   *
   * @param node Concrete implementation class.
   * @param base AppQueryHandler heritage clause.
   * @param scope The source, imports, and diagnostic collection.
   * @returns Passive description after both generated members are paired.
   */
  record(
    node: ts.ClassDeclaration,
    base: AppQueryBase,
    scope: AnalyzerScope,
  ): BuildAppQueryHandler | undefined {
    const className = node.name?.text ?? "DefaultAppQueryHandler";
    const issue = HandlerSources.receiverExportIssue(node, scope.source);
    if (issue !== undefined) {
      HandlerTypes.pushDiagnostic(scope, issue.code, node, issue.message, className);
      return undefined;
    }
    const pair = AppQuerySources.validatedPair(base, scope, className);
    if (pair === undefined) return undefined;
    return {
      className,
      sourceFile: scope.source.fileName,
      queryTypeName: pair.query.typeName,
      querySchema: pair.query.reference,
      responseSchema: pair.response.reference,
      ...(HandlerTypes.hasModifier(node, ts.SyntaxKind.DefaultKeyword)
        ? { defaultExport: true }
        : {}),
    };
  },

  /**
   * Resolves and checks a complete generated request/result pair.
   *
   * @param base AppQueryHandler heritage clause.
   * @param scope The source, imports, and diagnostic collection.
   * @param className Implementation name for a located diagnostic.
   * @returns The paired generated schema uses, or undefined on error.
   */
  validatedPair(
    base: AppQueryBase,
    scope: AnalyzerScope,
    className: string,
  ): { readonly query: QuerySchemaUse; readonly response: QuerySchemaUse } | undefined {
    const [queryNode, responseNode] = base.clause.typeArguments ?? [];
    const query = AppQuerySources.resolve(queryNode, scope, new Set(), base.bindings);
    const response = AppQuerySources.resolve(responseNode, scope, new Set(), base.bindings);
    const pair = AppQuerySources.pair(query, response);
    if (pair !== undefined) return pair;
    HandlerTypes.pushDiagnostic(
      scope,
      "INVALID_APP_QUERY_PAIR",
      base.clause,
      "AppQueryHandler requires a matching generated _queries.proto Query/Response pair.",
      className,
    );
    return undefined;
  },

  /**
   * Matches operation names from generated Query and Response descriptors. Both
   * members must come from the same declared application operation.
   *
   * @param query Resolved request type and schema.
   * @param response Resolved result type and schema.
   * @returns The matched pair, or undefined when the declarations differ.
   */
  pair(
    query: QuerySchemaUse | undefined,
    response: QuerySchemaUse | undefined,
  ): { readonly query: QuerySchemaUse; readonly response: QuerySchemaUse } | undefined {
    if (query?.kind !== "app-query" || response?.kind !== "app-response") return undefined;
    return query.typeName.slice(0, -".Query".length) ===
      response.typeName.slice(0, -".Response".length)
      ? { query, response }
      : undefined;
  },

  /**
   * Reads imported and grouped type aliases to the generated message declaration. Symbol
   * identity prevents accepting a structurally compatible unrelated type.
   *
   * @param node Declared generic message type argument.
   * @param scope The source, imports, and program.
   * @param seen Alias symbols already visited on this path.
   * @param bindings Concrete generic type substitutions from handler ancestry.
   * @returns Generated schema use and message name, if resolved.
   */
  resolve(
    node: ts.TypeNode | undefined,
    scope: AnalyzerScope,
    seen: Set<ts.Symbol>,
    bindings: ReadonlyMap<ts.Symbol, ts.TypeNode> = new Map(),
  ): QuerySchemaUse | undefined {
    if (node === undefined || !ts.isTypeReferenceNode(node)) return undefined;
    const checker = scope.program.getTypeChecker();
    const found = checker.getSymbolAtLocation(node.typeName);
    if (found === undefined || seen.has(found)) return undefined;
    seen.add(found);
    const bound = bindings.get(found);
    if (bound !== undefined) return AppQuerySources.resolve(bound, scope, seen, bindings);
    const symbol = found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found;
    for (const declaration of symbol.declarations ?? []) {
      if (!ts.isTypeAliasDeclaration(declaration)) continue;
      const source = declaration.getSourceFile();
      if (/(^|\/)generated\/.+_pb\.d\.ts$/u.test(source.fileName))
        return AppQuerySources.installed(declaration, source, scope);
      if (/(^|\/)generated\/.+_pb\.ts$/u.test(source.fileName))
        return AppQuerySources.generated(declaration, source, scope);
      const alias = AppQuerySources.resolve(declaration.type, scope, seen, bindings);
      if (alias !== undefined) return alias;
    }
    return undefined;
  },

  /**
   * Checks a packaged declaration against its published Proto manifest and descriptor JS.
   *
   * @param declaration Generated message type declaration.
   * @param source Published declaration module.
   * @param scope Handler source and TypeScript program.
   * @returns Schema reference through the package export when provenance agrees.
   */
  installed(
    declaration: ts.TypeAliasDeclaration,
    source: ts.SourceFile,
    scope: AnalyzerScope,
  ): QuerySchemaUse | undefined {
    const packageRoot = PackageIdentity.rootFor(source.fileName);
    if (packageRoot === undefined) return undefined;
    try {
      const modulePath = relative(packageRoot, source.fileName)
        .replace(/^dist\//u, "")
        .replace(/\.d\.ts$/u, ".js");
      const name = AppQuerySources.publishedPackage(packageRoot, modulePath);
      if (name === undefined) return undefined;
      return AppQuerySources.publishedSchema(
        declaration,
        source,
        scope,
        packageRoot,
        name,
        modulePath,
      );
    } catch {
      return undefined;
    }
  },

  /**
   * Resolves a generated module to its package after checking the published Proto provenance.
   *
   * @param root Installed package location.
   * @param modulePath Generated module path relative to the package's dist directory.
   * @returns Published package name when its manifest contains this query source.
   */
  publishedPackage(root: string, modulePath: string): string | undefined {
    const info = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
    };
    const manifest = JSON.parse(readFileSync(join(root, "spine-proto-manifest.json"), "utf8")) as {
      packageName?: string;
      packageVersion?: string;
      protoFiles?: string[];
      generatedExports?: Record<string, string>;
    };
    if (
      !info.name ||
      manifest.packageName !== info.name ||
      manifest.packageVersion !== info.version
    )
      return undefined;
    const proto = Object.entries(manifest.generatedExports ?? {}).find(
      ([, exported]) => exported === modulePath,
    )?.[0];
    return proto?.endsWith("_queries.proto") && manifest.protoFiles?.includes(proto)
      ? info.name
      : undefined;
  },

  /**
   * Parses published generated JavaScript as data without evaluating package code.
   *
   * @param path Published runtime module.
   * @returns Source syntax containing descriptor initializers.
   */
  publishedRuntime(path: string): ts.SourceFile {
    return ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.JS,
    );
  },

  /**
   * Reads a published runtime descriptor without importing or executing the module.
   *
   * @param declaration Generated message type declaration.
   * @param source Published declaration module.
   * @param scope Handler source and TypeScript program.
   * @param root Installed package location.
   * @param name Package export name.
   * @param modulePath Manifest-listed generated module path.
   * @returns Verified schema reference for emitted metadata.
   */
  publishedSchema(
    declaration: ts.TypeAliasDeclaration,
    source: ts.SourceFile,
    scope: AnalyzerScope,
    root: string,
    name: string,
    modulePath: string,
  ): QuerySchemaUse | undefined {
    const specifier = `${name}/${modulePath}`;
    const runtimePath = createRequire(scope.source.fileName).resolve(specifier);
    if (realpathSync(runtimePath) !== realpathSync(join(root, "dist", modulePath)))
      return undefined;
    const runtime = AppQuerySources.publishedRuntime(runtimePath);
    const schemaName = `${declaration.name.text}Schema`;
    const declarations = HandlerSources.exportedNames(source);
    const exported = HandlerSources.exportedNames(runtime);
    const typeName = AppQuerySources.typeName(declaration);
    if (
      !declarations.types.has(declaration.name.text) ||
      !declarations.values.has(schemaName) ||
      !exported.values.has(schemaName) ||
      typeName === undefined ||
      typeName !== AppQuerySources.descriptorName(runtime, schemaName)
    )
      return undefined;
    return {
      kind: exported.schemaRoles.get(schemaName),
      typeName,
      reference: { moduleSpecifier: specifier, exportName: schemaName },
    };
  },

  /**
   * Checks one generated declaration against its decoded Proto descriptor role.
   *
   * @param declaration Generated message type alias.
   * @param source Generated Protobuf-ES module.
   * @param scope The handler source and program.
   * @returns Its exact schema use, if the generated declaration is coherent.
   */
  generated(
    declaration: ts.TypeAliasDeclaration,
    source: ts.SourceFile,
    scope: AnalyzerScope,
  ): QuerySchemaUse | undefined {
    const schemaName = `${declaration.name.text}Schema`;
    const exports = HandlerSources.exportedNames(source);
    const kind = exports.schemaRoles.get(schemaName);
    const typeName = AppQuerySources.typeName(declaration);
    if (
      !exports.types.has(declaration.name.text) ||
      !exports.values.has(schemaName) ||
      typeName === undefined ||
      typeName !== AppQuerySources.descriptorName(source, schemaName)
    )
      return undefined;
    const path = relative(dirname(scope.source.fileName), source.fileName).replace(/\.ts$/u, ".js");
    return {
      kind,
      typeName,
      reference: {
        moduleSpecifier: path.startsWith(".") ? path : `./${path}`,
        exportName: schemaName,
      },
    };
  },

  /**
   * Reads the canonical message name from the generated schema's binary file descriptor.
   *
   * @param source Generated Protobuf-ES module.
   * @param schemaName Generated schema export name.
   * @returns Descriptor-derived message name, if the schema initializer is coherent.
   */
  descriptorName(source: ts.SourceFile, schemaName: string): string | undefined {
    const declarations = source.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations]);
    const schema = declarations.find(
      (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === schemaName,
    );
    const call = HandlerSources.callExpression(schema?.initializer, "messageDesc");
    const fileName = call?.arguments[0];
    if (call === undefined || fileName === undefined || !ts.isIdentifier(fileName))
      return undefined;
    const file = HandlerSources.generatedFiles(source).get(fileName.text);
    if (file === undefined) return undefined;
    const selected = HandlerSources.descriptorMessageAt(
      file,
      HandlerSources.messageDescIndexes(call),
    );
    return selected === undefined ? undefined : `${file.packageName}.${selected.typePath}`;
  },

  /**
   * Reads Protobuf-ES's literal Message type argument without trusting a structural lookalike.
   *
   * @param declaration Generated message type alias.
   * @returns Its literal Protobuf name, if present.
   */
  typeName(declaration: ts.TypeAliasDeclaration): string | undefined {
    const parts = ts.isIntersectionTypeNode(declaration.type)
      ? declaration.type.types
      : [declaration.type];
    const message = parts.find(
      (part) =>
        ts.isTypeReferenceNode(part) &&
        ts.isIdentifier(part.typeName) &&
        part.typeName.text === "Message",
    );
    if (message === undefined || !ts.isTypeReferenceNode(message)) return undefined;
    const name = message.typeArguments?.[0];
    return name !== undefined && ts.isLiteralTypeNode(name) && ts.isStringLiteral(name.literal)
      ? name.literal.text
      : undefined;
  },
});

/**
 * Finds the package identity that owns an analyzed source file.
 */
export const PackageIdentity: Readonly<{
  /**
   * Finds the package name declared above an analyzed source file.
   */
  nameFor(sourceFile: string): string | undefined;

  /**
   * Finds the nearest package directory above an analyzed source file.
   */
  rootFor(sourceFile: string): string | undefined;
}> = Object.freeze({
  /**
   * Locates the nearest package manifest above a declaration.
   *
   * @param sourceFile Source within the package.
   * @returns Package directory when a manifest exists.
   */
  rootFor(sourceFile: string): string | undefined {
    let directory = resolve(dirname(sourceFile));
    while (!existsSync(join(directory, "package.json"))) {
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
    return directory;
  },

  /**
   * Reads the nearest package's declared name.
   *
   * @param sourceFile Source within the package.
   * @returns Declared package name, if readable.
   */
  nameFor(sourceFile: string): string | undefined {
    const root = PackageIdentity.rootFor(sourceFile);
    if (root === undefined) return undefined;
    try {
      const { name } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        name?: unknown;
      };
      return typeof name === "string" ? name : undefined;
    } catch {
      return undefined;
    }
  },
});

const PackageDependencies = Object.freeze({
  /**
   * Loads Protobuf dependencies for the analyzed program.
   *
   * @param program The TypeScript program supplying source files and type information.
   */
  load(program: ts.Program): void {
    packageDependencies ??= {
      protobuf: PackageDependencies.require("@bufbuild/protobuf", program) as typeof Protobuf,
      protobufWkt: PackageDependencies.require(
        "@bufbuild/protobuf/wkt",
        program,
      ) as typeof ProtobufWkt,
    };
  },

  /**
   * Returns the Protobuf dependencies loaded for analysis.
   *
   * @returns The loaded Protobuf runtime modules.
   */
  current(): { readonly protobuf: typeof Protobuf; readonly protobufWkt: typeof ProtobufWkt } {
    if (packageDependencies === undefined)
      throw new Error("Build handler analyzer dependencies are not loaded.");
    return packageDependencies;
  },

  /**
   * Resolves a dependency from the analyzer or application package boundary.
   *
   * @param program The TypeScript program supplying source files and type information.
   * @param specifier The dependency module specifier.
   * @returns The resolved module exports.
   */
  require(specifier: string, program: ts.Program): unknown {
    try {
      return createRequire(import.meta.url)(specifier);
    } catch (directError) {
      const appRoot = program.getRootFileNames()[0];
      if (appRoot === undefined) throw directError;
      const applicationRequire = createRequire(appRoot);
      try {
        return applicationRequire(specifier);
      } catch {
        // The in-repository generator transpiles this module into a temporary
        // cache directory. A fresh workspace install has the descriptor
        // package at the application's resolution boundary, while the
        // temporary module has no package boundary of its own.
      }
      try {
        const toolingEntry = applicationRequire.resolve("@spine-event-engine/proto-tools");
        return createRequire(join(PackageDependencies.rootFor(toolingEntry), "package.json"))(
          specifier,
        );
      } catch {
        throw directError;
      }
    }
  },

  /**
   * Finds the package directory containing an entry point.
   *
   * @param entry The resolved package entry path.
   * @returns The containing package directory.
   */
  rootFor(entry: string): string {
    let directory = dirname(entry);
    while (!existsSync(join(directory, "package.json"))) {
      const parent = dirname(directory);
      if (parent === directory) throw new Error("Cannot locate proto-tools package manifest.");
      directory = parent;
    }
    return directory;
  },
});

const HandlerTypes = Object.freeze({
  /**
   * Records a generated declaration's type and value exports.
   *
   * @param exports The generated export index to update or inspect.
   * @param statement The declaration or import statement being indexed.
   */
  recordNamedExport(statement: ts.Statement, exports: GeneratedExports): void {
    if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      const name = statement.name;
      if (name !== undefined) {
        exports.types.add(name.text);
        exports.values.add(name.text);
      }
      return;
    }
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name;
      if (name !== undefined) {
        exports.values.add(name.text);
      }
      return;
    }
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      exports.types.add(statement.name.text);
    }
  },

  /**
   * Checks whether generated exports contain a named type or value.
   *
   * @param exports The generated export index to update or inspect.
   * @param name The symbol, class, or member name to resolve.
   * @returns Whether the exports include the named generated type or value.
   */
  hasGeneratedType(exports: GeneratedExports, name: string): boolean {
    return exports.types.has(name) || exports.values.has(name);
  },

  /**
   * Checks a Spine server decorator name.
   *
   * @param name The symbol, class, or member name to resolve.
   * @returns The recognized server decorator name, or undefined otherwise.
   */
  serverDecorator(name: string | undefined): ServerDecorator | undefined {
    return name === "Assign" ||
      name === "Command" ||
      name === "React" ||
      name === "Subscribe" ||
      name === "Where" ||
      name === "Throws"
      ? name
      : undefined;
  },

  /**
   * Reads a handler method's identifier or string literal name.
   *
   * @param node The syntax node being inspected.
   * @returns The identifier or string literal method name, or undefined otherwise.
   */
  methodName(node: ts.MethodDeclaration): string | undefined {
    if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
      return node.name.text;
    }

    return undefined;
  },

  /**
   * Checks whether a syntax node carries a modifier.
   *
   * @param kind The signal, modifier, or syntax kind being checked.
   * @param node The syntax node being inspected.
   * @returns Whether the node has the requested modifier.
   */
  hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
    return (
      ts.canHaveModifiers(node) &&
      (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)
    );
  },

  /**
   * Reads a dotted name from an identifier or property access.
   *
   * @param expression The expression being inspected.
   * @returns The dotted expression name, or undefined for unsupported expressions.
   */
  expressionName(expression: ts.Expression): string | undefined {
    if (ts.isIdentifier(expression)) {
      return expression.text;
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const prefix = HandlerTypes.expressionName(expression.expression);
      return prefix === undefined ? undefined : `${prefix}.${expression.name.text}`;
    }

    return undefined;
  },

  /**
   * Adds a located handler diagnostic to the analysis scope.
   *
   * @param className The receiver class name used in records and diagnostics.
   * @param code The diagnostic code to report.
   * @param message The descriptor message or diagnostic text being inspected.
   * @param methodNameValue The optional method name included in the diagnostic.
   * @param node The syntax node being inspected.
   * @param scope The current source, imports, program, and diagnostic collection.
   */
  pushDiagnostic(
    scope: AnalyzerScope,
    code: BuildHandlerDiagnosticCode,
    node: ts.Node,
    message: string,
    className?: string,
    methodNameValue?: string,
  ): void {
    const location = scope.source.getLineAndCharacterOfPosition(node.getStart(scope.source));
    const base = {
      code,
      sourceFile: scope.source.fileName,
      line: location.line + 1,
      column: location.character + 1,
      message,
    };

    scope.diagnostics.push({
      ...base,
      ...(className === undefined ? {} : { className }),
      ...(methodNameValue === undefined ? {} : { methodName: methodNameValue }),
    });
  },

  /**
   * Converts a TypeScript syntax error to a handler diagnostic.
   *
   * @param diagnostic The TypeScript diagnostic to convert.
   * @param source The source file being inspected.
   * @returns A located handler diagnostic for the syntax error.
   */
  syntaxDiagnostic(
    source: ts.SourceFile,
    diagnostic: ts.DiagnosticWithLocation,
  ): BuildHandlerDiagnostic {
    const location = source.getLineAndCharacterOfPosition(diagnostic.start);

    return {
      code: "TYPESCRIPT_SYNTAX_ERROR",
      sourceFile: source.fileName,
      line: location.line + 1,
      column: location.character + 1,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    };
  },
});
