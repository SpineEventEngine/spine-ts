import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The TS Entity kind that extends the JVM Entity option.
 */
export const agentKindAdaptation = Object.freeze({
  path: "packages/proto/proto/spine/options.proto",
  kind: "agent-kind",
  before: "        ENTITY = 4;",
  after:
    "        ENTITY = 4;\n\n        // An Agent. This kind is specific to Spine TS.\n        AGENT = 5;",
});

/**
 * The local FieldFilter requirement.
 */
export const targetFiltersAdaptation = Object.freeze({
  path: "packages/proto/proto/spine/client/filters.proto",
  kind: "target-filters-require",
  before: 'option (required_field) = "id_filter|filter";',
  after: 'option (require).fields = "id_filter|filter";',
});

/**
 * The exact local QueryService import and method addition.
 */
export const queryServiceAdaptation = Object.freeze({
  path: "packages/proto/proto/spine/client/query_service.proto",
  kind: "query-service-execute",
  imports: Object.freeze({
    before: 'import "spine/client/query.proto";',
    after: 'import "spine/client/query.proto";\nimport "spine/client/app_query.proto";',
  }),
  method: Object.freeze({
    before: "    rpc Read(Query) returns (QueryResponse);",
    after: [
      "    rpc Read(Query) returns (QueryResponse);",
      "",
      "    // Executes an application-defined Query and returns its paired Response.",
      "    rpc Execute(AppQuery) returns (AppQueryResponse);",
    ].join("\n"),
  }),
});

/**
 * The TS delivery work-observation service added to the pinned server contract.
 */
export const deliveryObservationAdaptation = Object.freeze({
  path: "packages/proto/proto/spine/delivery/message_delivery.proto",
  kind: "delivery-observation",
  before: "// A query to read `InboxMessage`s.",
  after: [
    "// Reports delivery work to application instances.",
    "service ShardObservingService {",
    "",
    "    // Reports free shards with at least one inbox message in TO_DELIVER status.",
    "    //",
    "    // On each connection, the server registers the subscriber before checking",
    "    // for existing work. It sends the shard identity to each subscriber.",
    "    // The stream stays open and silent while no shard is available.",
    "    //",
    "    // If nobody picks up a shard, the server repeats its notice after the",
    "    // configured interval (10 seconds by default). Further writes to that",
    "    // shard do not postpone the reminder. Reminders stop when a worker picks",
    "    // up the shard or the last pending message is removed.",
    "    //",
    "    // When ReleaseSession or ReleaseSessions frees a shard with pending work,",
    "    // the server reports it again. A reconnecting subscriber gets a notice",
    "    // for each shard available at that time.",
    "    //",
    "    // A notice identifies a shard the worker can try to pick up. By the time",
    "    // the worker calls PickShard, the shard may already be busy or empty.",
    "    //",
    "    rpc ObserveAll(google.protobuf.Empty) returns (stream ShardedWorkAvailable);",
    "}",
    "",
    "// Tells that some shard is free and has work waiting for delivery.",
    "message ShardedWorkAvailable {",
    "",
    "    // Identifies the free shard that had pending work when the server checked.",
    "    spine.server.delivery.ShardIndex shard = 1 [(required) = true];",
    "}",
    "",
    "// A query to read `InboxMessage`s.",
  ].join("\n"),
});

/**
 * Documents the inherited optional Inbox message field in the TS copy.
 */
export const deliveryObservationMessageField = Object.freeze({
  before: "    spine.server.delivery.InboxMessage message = 1;",
  after:
    "    // The found Inbox message, or absent when no message matched the request.\n" +
    "    spine.server.delivery.InboxMessage message = 1;",
});

/**
 * Reversible contract edits for copied JVM Proto sources.
 */
const typeNameContractEdits = Object.freeze({
  "packages/proto/proto/spine/core/diagnostics.proto": [
    {
      before: "// The type of the message.\n    string type_url = 2",
      after: "// The fully qualified Protobuf type name of the message.\n    string type_name = 2",
    },
  ],
  "packages/proto/proto/spine/server/delivery/inbox.proto": [
    {
      before: "// The type URL of the entity state.\n    string type_url = 2",
      after:
        "// The fully qualified Protobuf type name of the entity state.\n    string type_name = 2",
    },
  ],
  "packages/proto/proto/spine/server/integration/broker.proto": [
    {
      before:
        "// Type URL of the domain event (e.g. `io.spine.examples.TaskCreated`).\n    string type_url = 1",
      after:
        "// Full Protobuf type name of the domain event (e.g. `io.spine.examples.TaskCreated`).\n" +
        "    string type_name = 1",
    },
  ],
  "packages/proto/proto/spine/client/filters.proto": [
    {
      before: "// The type of the entity or event of interest.",
      after: "// The full Protobuf type name of the entity state or event of interest.",
    },
  ],
  "packages/proto/proto/spine/server/transport/transport.proto": [
    {
      before: "// The type URL of the messages transmitted through the channel.",
      after: "// The full Protobuf type name of the messages transmitted through the channel.",
    },
  ],
  "packages/proto/proto/spine/server/catchup/catch_up.proto": [
    {
      before: "// The type URLs of events to read from the Event Store.",
      after: "// The full Protobuf type names of events to read from the Event Store.",
    },
    {
      before: "// A type URL of the projection under catch-up.",
      after: "// The full Protobuf type name of the projection under catch-up.",
    },
  ],
});

/**
 * Restores upstream bytes by reversing the approved edits for this Proto source.
 *
 * @param source Manifest entry with optional local adaptation.
 * @param contents Local Proto source bytes.
 * @returns Original upstream bytes after reversing the approved delta.
 */
export function restoreUpstreamSource(source, contents) {
  if (source.localAdaptation === undefined) return contents;
  const adaptation = [
    agentKindAdaptation,
    targetFiltersAdaptation,
    queryServiceAdaptation,
    deliveryObservationAdaptation,
  ].find(
    (candidate) =>
      source.localPath === candidate.path && source.localAdaptation.kind === candidate.kind,
  );
  const contractEdits =
    source.localAdaptation.removedTypeUrlPrefix === true
      ? (typeNameContractEdits[source.localPath] ?? [])
      : [];
  let text = contents.toString("utf8");
  const edits = [
    ...contractEdits,
    ...(adaptation === targetFiltersAdaptation || adaptation === agentKindAdaptation
      ? [adaptation]
      : adaptation === queryServiceAdaptation
        ? [queryServiceAdaptation.method, queryServiceAdaptation.imports]
        : adaptation === deliveryObservationAdaptation
          ? [deliveryObservationAdaptation, deliveryObservationMessageField]
          : []),
  ];
  for (const { before, after } of edits) {
    if (text.split(after).length !== 2) {
      throw new Error(`${source.localPath}: adaptation must occur exactly once`);
    }
    text = text.replace(after, before);
  }
  if (source.localAdaptation.removedTypeUrlPrefix === true) {
    const marker = 'option (type_url_prefix) = "type.spine.io";\n';
    const insertion = source.localPath.endsWith("/client/command_service.proto")
      ? /^\/\/ We put gRPC-based classes/m
      : /^option /m;
    if (!insertion.test(text)) {
      throw new Error(`${source.localPath}: no insertion point for removed prefix`);
    }
    text = text.replace(insertion, (match) => marker + match);
  }
  return Buffer.from(text, "utf8");
}

function parseArgs(argv) {
  const options = {
    repoRoot: defaultRepoRoot,
    manifestPath: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];

    if (arg === "--repo-root" && value !== undefined) {
      options.repoRoot = resolve(value);
      index += 1;
      continue;
    }

    if (arg === "--manifest" && value !== undefined) {
      options.manifestPath = resolve(value);
      index += 1;
      continue;
    }

    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }

  return options;
}

function isUnderPath(candidate, parent) {
  const childRelativeToParent = relative(parent, candidate);

  return (
    childRelativeToParent !== "" &&
    !childRelativeToParent.startsWith("..") &&
    !isAbsolute(childRelativeToParent)
  );
}

function enumerateProtoFiles(directory, repoRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = resolve(directory, entry.name);
    const repoRelativePath = relative(repoRoot, entryPath).split(sep).join("/");

    if (entry.isDirectory()) {
      return enumerateProtoFiles(entryPath, repoRoot);
    }

    return repoRelativePath.endsWith(".proto") ? [repoRelativePath] : [];
  });
}

function validateStringField(source, field, failures) {
  if (typeof source[field] !== "string" || source[field].length === 0) {
    failures.push(`manifest source entry has invalid ${field}`);
    return undefined;
  }

  return source[field];
}

function validateSource(source, repoRoot, protoRoot, seenLocalPaths, failures) {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    failures.push("manifest source entry must be an object");
    return undefined;
  }

  const localPath = validateStringField(source, "localPath", failures);
  const repository = validateStringField(source, "repository", failures);
  const commit = validateStringField(source, "commit", failures);
  const upstreamPath = validateStringField(source, "upstreamPath", failures);
  const sourceUrl = validateStringField(source, "sourceUrl", failures);
  const rawUrl = validateStringField(source, "rawUrl", failures);
  const sha256 = validateStringField(source, "sha256", failures);

  if (
    localPath === undefined ||
    repository === undefined ||
    commit === undefined ||
    upstreamPath === undefined ||
    sourceUrl === undefined ||
    rawUrl === undefined ||
    sha256 === undefined
  ) {
    return undefined;
  }

  if (seenLocalPaths.has(localPath)) {
    failures.push(`${localPath}: duplicate manifest localPath`);
    return undefined;
  }
  seenLocalPaths.add(localPath);

  if (
    isAbsolute(localPath) ||
    localPath.includes("\\") ||
    localPath.split("/").includes("..") ||
    !localPath.startsWith("packages/proto/proto/") ||
    !localPath.endsWith(".proto")
  ) {
    failures.push(
      `${localPath}: localPath must be a relative packages/proto/proto/**/*.proto path without '..'`,
    );
    return undefined;
  }

  if (!/^[0-9a-f]{40}$/.test(commit)) {
    failures.push(`${localPath}: commit must be a 40-character lowercase hex SHA`);
  }

  if (!/^SpineEventEngine\/[A-Za-z0-9._-]+$/.test(repository)) {
    failures.push(`${localPath}: repository must be a SpineEventEngine owner/name path`);
  }

  if (
    !upstreamPath.endsWith(".proto") ||
    upstreamPath.includes("\\") ||
    upstreamPath.split("/").includes("..")
  ) {
    failures.push(`${localPath}: upstreamPath must be a relative .proto path without '..'`);
  }

  const expectedSourceUrl = `https://github.com/${repository}/blob/${commit}/${upstreamPath}`;
  const expectedRawUrl = `https://raw.githubusercontent.com/${repository}/${commit}/${upstreamPath}`;

  if (sourceUrl !== expectedSourceUrl) {
    failures.push(
      `${localPath}: sourceUrl must exactly match repository, commit, and upstreamPath`,
    );
  }

  if (rawUrl !== expectedRawUrl) {
    failures.push(`${localPath}: rawUrl must exactly match repository, commit, and upstreamPath`);
  }

  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    failures.push(`${localPath}: sha256 must be a 64-character lowercase hex digest`);
  }

  const adaptation = source.localAdaptation;
  if (
    adaptation !== undefined &&
    (adaptation === null ||
      typeof adaptation !== "object" ||
      Array.isArray(adaptation) ||
      !(
        [
          agentKindAdaptation,
          targetFiltersAdaptation,
          queryServiceAdaptation,
          deliveryObservationAdaptation,
        ].some((candidate) => localPath === candidate.path && adaptation.kind === candidate.kind) ||
        (adaptation.kind === "type-name-contract" && localPath in typeNameContractEdits) ||
        adaptation.kind === "prefix-removal"
      ) ||
      !/^[0-9a-f]{64}$/.test(adaptation.sha256) ||
      !["kind,sha256", "kind,removedTypeUrlPrefix,sha256"].includes(
        Object.keys(adaptation).sort().join(","),
      ) ||
      ("removedTypeUrlPrefix" in adaptation && adaptation.removedTypeUrlPrefix !== true))
  ) {
    failures.push(`${localPath}: unapproved local Proto adaptation`);
  }

  const filePath = resolve(repoRoot, localPath);

  if (!isUnderPath(filePath, protoRoot) && filePath !== protoRoot) {
    failures.push(`${localPath}: resolved path escapes proto`);
    return undefined;
  }

  let fileStat;

  try {
    fileStat = lstatSync(filePath);
  } catch (error) {
    failures.push(`${localPath}: unable to stat copied file (${error.message})`);
    return undefined;
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    failures.push(`${localPath}: copied file must be a non-symlink regular file`);
    return undefined;
  }

  return {
    localPath,
    filePath,
    sha256,
    localAdaptation: adaptation,
  };
}

function validateOwnedSource(source, repoRoot, protoRoot, seenLocalPaths, failures) {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    failures.push("owned manifest source entry must be an object");
    return undefined;
  }

  const localPath = validateStringField(source, "localPath", failures);
  const sha256 = validateStringField(source, "sha256", failures);

  if (localPath === undefined || sha256 === undefined) return undefined;
  if (seenLocalPaths.has(localPath)) {
    failures.push(`${localPath}: duplicate manifest localPath`);
    return undefined;
  }
  seenLocalPaths.add(localPath);
  if (
    isAbsolute(localPath) ||
    localPath.includes("\\") ||
    localPath.split("/").includes("..") ||
    !localPath.startsWith("packages/proto/proto/") ||
    !localPath.endsWith(".proto")
  ) {
    failures.push(
      `${localPath}: localPath must be a relative packages/proto/proto/**/*.proto path without '..'`,
    );
    return undefined;
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    failures.push(`${localPath}: sha256 must be a 64-character lowercase hex digest`);
  }

  const filePath = resolve(repoRoot, localPath);
  if (!isUnderPath(filePath, protoRoot) && filePath !== protoRoot) {
    failures.push(`${localPath}: resolved path escapes proto`);
    return undefined;
  }
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      failures.push(`${localPath}: owned file must be a non-symlink regular file`);
      return undefined;
    }
  } catch (error) {
    failures.push(`${localPath}: unable to stat owned file (${error.message})`);
    return undefined;
  }

  return { localPath, filePath, sha256 };
}

/**
 * Validates the canonical Proto source manifest against confined regular files and recorded SHA-256 digests.
 *
 * @param options Optional repository and manifest paths for verification fixtures.
 * @returns Zero when all source entries match their files, otherwise one after printing diagnostics.
 */
export function verifyProtoSources(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot);
  const manifestPath = resolve(
    options.manifestPath ?? resolve(repoRoot, "packages/proto/proto/spine-sources.json"),
  );
  const protoRoot = resolve(repoRoot, "packages/proto/proto");
  const failures = [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  if (
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.sources) ||
    (manifest.ownedSources !== undefined && !Array.isArray(manifest.ownedSources))
  ) {
    throw new Error("Invalid proto source manifest format.");
  }

  const seenLocalPaths = new Set();
  const validatedSources = [];

  for (const source of manifest.sources) {
    const validated = validateSource(source, repoRoot, protoRoot, seenLocalPaths, failures);

    if (validated !== undefined) {
      validatedSources.push(validated);
    }
  }
  for (const source of manifest.ownedSources ?? []) {
    const validated = validateOwnedSource(source, repoRoot, protoRoot, seenLocalPaths, failures);
    if (validated !== undefined) validatedSources.push(validated);
  }

  const actualProtoFiles = new Set(enumerateProtoFiles(protoRoot, repoRoot));
  const manifestProtoFiles = new Set(validatedSources.map((source) => source.localPath));

  for (const actualPath of actualProtoFiles) {
    if (!manifestProtoFiles.has(actualPath)) {
      failures.push(`${actualPath}: copied proto file is missing from manifest`);
    }
  }

  for (const manifestPathEntry of manifestProtoFiles) {
    if (!actualProtoFiles.has(manifestPathEntry)) {
      failures.push(`${manifestPathEntry}: manifest entry has no copied proto file`);
    }
  }

  for (const source of validatedSources) {
    const contents = readFileSync(source.filePath);
    const actual = createHash("sha256").update(contents).digest("hex");
    const expectedLocal = source.localAdaptation?.sha256 ?? source.sha256;

    if (actual !== expectedLocal) {
      failures.push(`${source.localPath}: expected ${expectedLocal}, got ${actual}`);
    }
    if (source.localAdaptation !== undefined) {
      try {
        const upstream = restoreUpstreamSource(source, contents);
        const upstreamDigest = createHash("sha256").update(upstream).digest("hex");
        if (upstreamDigest !== source.sha256) {
          failures.push(`${source.localPath}: upstream source checksum does not match original`);
        }
      } catch (error) {
        failures.push(`${source.localPath}: ${error.message}`);
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Copied Spine proto source verification failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`,
    );
  }

  return validatedSources.length;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const verifiedCount = verifyProtoSources(options);

    console.log(`Verified ${verifiedCount} Spine proto source file checksums.`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
