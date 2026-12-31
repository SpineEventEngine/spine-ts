import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = process.argv[2];
if (scratch === undefined) {
  throw new Error("Pass a scratch directory outside the repository.");
}
const destination = mkdtempSync(join(resolve(scratch), "validation-probe-"));
const packages = ["proto", "base", "time", "validation"];
const require = createRequire(join(root, "examples/message-board/web/package.json"));
const { chromium } = require("@playwright/test");

/**
 * Runs a command in the selected directory and includes its output on failure.
 *
 * @param command Executable to run.
 * @param args Command arguments.
 * @param cwd Working directory.
 */
function run(command, args, cwd) {
  try {
    execFileSync(command, args, { cwd, stdio: "pipe" });
  } catch (error) {
    process.stderr.write(error.stdout?.toString() ?? "");
    process.stderr.write(error.stderr?.toString() ?? "");
    throw error;
  }
}

try {
  for (const name of packages) {
    run(
      "pnpm",
      [
        "--dir",
        `packages/${name}`,
        "pack",
        "--config.ignore-scripts=true",
        "--pack-destination",
        destination,
      ],
      root,
    );
  }
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const tarballs = Object.fromEntries(
    packages.map((name) => [
      `@spine-event-engine/${name}`,
      `file:${join(destination, `spine-event-engine-${name}-${version}.tgz`)}`,
    ]),
  );
  const consumer = join(destination, "consumer");
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { ...tarballs, "@bufbuild/protobuf": "2.12.1" },
    }),
  );
  writeFileSync(
    join(consumer, "pnpm-workspace.yaml"),
    "overrides:\n" +
      Object.entries(tarballs)
        .map(([name, path]) => `  ${JSON.stringify(name)}: ${JSON.stringify(path)}`)
        .join("\n") +
      "\n",
  );
  run("pnpm", ["install", "--ignore-scripts"], consumer);
  for (const name of ["core", "server"]) {
    if (
      readFileSync(join(consumer, "pnpm-lock.yaml"), "utf8").includes(`@spine-event-engine/${name}`)
    ) {
      throw new Error(`Standalone consumer installed ${name}.`);
    }
  }
  writeFileSync(
    join(consumer, "catalog.ts"),
    [
      'import { UserIdSchema } from "@spine-event-engine/proto";',
      "export const files = [UserIdSchema.file];",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(consumer, "index.ts"),
    [
      'import { create } from "@bufbuild/protobuf";',
      'import { AgentIdSchema } from "@spine-event-engine/proto/agent";',
      'import { FieldPathSchema, TemplateStringSchema, UserIdSchema } from "@spine-event-engine/proto";',
      'import { AnyPacker, KnownTypes, TypeRegistry } from "@spine-event-engine/base";',
      'import { FieldViolation, ValidatorRegistry, validate } from "@spine-event-engine/validation";',
      "",
      "const id = create(UserIdSchema, { value: 'rejected' });",
      "const registry = new TypeRegistry([UserIdSchema]);",
      "if (registry.getBySchema(UserIdSchema).fullTypeName !== UserIdSchema.typeName)",
      "  throw new Error('TypeRegistry failed');",
      "if (KnownTypes.instance().getBySchema(UserIdSchema).fullTypeName !== UserIdSchema.typeName)",
      "  throw new Error('KnownTypes failed');",
      "const packed = AnyPacker.pack(UserIdSchema, id);",
      "if (AnyPacker.unpack(packed).$typeName !== UserIdSchema.typeName) throw new Error('Any unpack failed');",
      "ValidatorRegistry.add(UserIdSchema, {",
      "  validate(message) {",
      "    return message.value === 'rejected' ? [new FieldViolation(",
      "      create(TemplateStringSchema, { withPlaceholders: 'ID rejected.' }),",
      "      create(FieldPathSchema, { fieldName: ['value'] }),",
      "    )] : [];",
      "  },",
      "});",
      "const agentId = create(AgentIdSchema, { stateTypeName: 'example.UserAgent', entityId: packed });",
      "const violations = validate(AgentIdSchema, agentId);",
      "if (violations.length !== 1 || violations[0]?.fieldPath?.fieldName.join('.') !== 'entity_id.value')",
      "  throw new Error(`Nested Any validation failed: ${JSON.stringify(violations)}`);",
      "(globalThis as { __validationProbePassed?: boolean }).__validationProbePassed = true;",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        target: "ES2024",
        strict: true,
        noEmit: true,
      },
      include: ["index.ts", "catalog.ts"],
    }),
  );
  run(
    process.execPath,
    [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
    consumer,
  );
  for (const platform of ["node", "browser"]) {
    const outfile = join(consumer, `${platform}.mjs`);
    const metafile = join(consumer, `${platform}-meta.json`);
    run(
      join(root, "node_modules/.bin/esbuild"),
      [
        "index.ts",
        "--bundle",
        `--outfile=${outfile}`,
        `--platform=${platform}`,
        "--format=esm",
        `--metafile=${metafile}`,
        `--alias:#spine-application-proto=${join(consumer, "catalog.ts")}`,
      ],
      consumer,
    );
    const inputs = Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs);
    if (inputs.some((path) => /@spine-event-engine\/(?:core|server)(?:\/|$)/u.test(path))) {
      throw new Error(`${platform} bundle includes core or server.`);
    }
    run(process.execPath, [outfile], consumer);
  }
  const server = createServer((request, response) => {
    if (request.url === "/browser.mjs") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(readFileSync(join(consumer, "browser.mjs")));
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end('<script type="module" src="/browser.mjs"></script>');
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const browserError = new Promise((_, reject) => page.on("pageerror", reject));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Probe server has no port.");
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await Promise.race([
      page.waitForFunction("globalThis.__validationProbePassed === true", undefined, {
        timeout: 0,
      }),
      browserError,
    ]);
    process.stdout.write(
      `Packed validation passed Node and Chromium ${browser.version()} probes.\n`,
    );
  } finally {
    await browser?.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
} finally {
  rmSync(destination, { recursive: true, force: true });
}
