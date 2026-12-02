// Checks that local images contain the entrypoints used by the documented topologies.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";
import { runInNewContext } from "node:vm";

const containerRoot = new URL(".", import.meta.url);
const datastoreEmulator = "google/cloud-sdk:578.0.0-emulators";

test("local image builds regenerate application output before packing it", () => {
  const builder = readFileSync(new URL("build-local-images.mjs", containerRoot), "utf8");
  assert.match(builder, /phase\("build Message Board application"\)/u);
  assert.match(builder, /\["proto:generate"\]/u);
  assert.match(builder, /"scripts\/link-node-applications\.mjs", "examples\/message-board\/app"/u);
  assert.ok(
    builder.indexOf('phase("build Message Board application")') <
      builder.indexOf('phase("pack local artifacts")'),
  );
});

test("local image artifacts include same-release runtime package dependencies", () => {
  const builder = readFileSync(new URL("build-local-images.mjs", containerRoot), "utf8");
  const list = builder.match(/const fullPackages = (\[[\s\S]*?\]);/u)?.[1];
  assert.ok(list, "the local image package list is present");
  const paths = runInNewContext(list);
  const manifests = paths.map((path) =>
    JSON.parse(readFileSync(join(process.cwd(), path, "package.json"), "utf8")),
  );
  const names = new Set(manifests.map(({ name }) => name));
  for (const manifest of manifests) {
    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
      if (
        name.startsWith("@spine-event-engine/") &&
        (version === manifest.version || version.startsWith("workspace:"))
      )
        assert.ok(names.has(name), `${manifest.name} requires a local ${name} artifact`);
    }
  }
});

test("the Delivery-only image target prepares only Delivery runtime artifacts", () => {
  const builder = readFileSync(new URL("build-local-images.mjs", containerRoot), "utf8");
  const plan = builder.slice(
    builder.indexOf('"simple-delivery-server": {'),
    builder.indexOf("const requestedTarget"),
  );

  assert.match(plan, /packages\/delivery-server/u);
  assert.match(plan, /packages\/core/u);
  assert.match(plan, /pnpm", \["exec", "tsc", "-b", "packages\/delivery-server"\]/u);
  assert.doesNotMatch(plan, /examples\/message-board\/web/u);
  assert.doesNotMatch(plan, /\["typecheck:build"\]/u);
});

test("local images have a fixed build contract", () => {
  assert.equal(existsSync(new URL("Dockerfile", containerRoot)), true);
  assert.equal(existsSync(new URL("build-local-images.mjs", containerRoot)), true);
  assert.equal(
    existsSync(join(process.cwd(), "examples/message-board/app/dist/linked/combined-server.js")),
    true,
  );
  assert.equal(
    existsSync(join(process.cwd(), "examples/message-board/app/dist/linked/application-server.js")),
    true,
  );
  assert.equal(
    existsSync(join(process.cwd(), "examples/message-board/app/dist/linked/gateway-server.js")),
    true,
  );
  assert.equal(
    existsSync(join(process.cwd(), "examples/message-board/app/dist/linked/multi-process-app.js")),
    true,
  );
  const dockerfile = readFileSync(new URL("Dockerfile", containerRoot), "utf8");
  const helper = readFileSync(new URL("build-local-images.mjs", containerRoot), "utf8");
  assert.match(dockerfile, /corepack pnpm install --offline/u);
  assert.match(dockerfile, /pnpm-workspace\.yaml/u);
  assert.match(dockerfile, /ENTRYPOINT \["node"\]/u);
  assert.match(
    dockerfile,
    /message-board\nCMD \["node_modules\/[^"\n]+\/dist\/linked\/combined-server\.js"\]/u,
  );
  assert.match(
    dockerfile,
    /standalone-gateway\nCMD \["node_modules\/[^"\n]+\/dist\/linked\/gateway-server\.js"\]/u,
  );
  assert.match(helper, /COPYFILE_DISABLE/u);
  assert.match(helper, /-exec", "xattr", "-c"/u);
  assert.match(helper, /-exec", "xattr", "-s", "-c"/u);
  assert.match(datastoreEmulator, /:578\.0\.0-emulators$/u);
});

test("stock Message Board UI image serves the built single-page application", () => {
  const dockerfile = readFileSync(new URL("Dockerfile", containerRoot), "utf8");
  const helper = readFileSync(new URL("build-local-images.mjs", containerRoot), "utf8");

  assert.match(helper, /"build"/u);
  assert.match(helper, /packages\/client-react/u);
  assert.match(helper, /examples\/message-board\/web/u);
  assert.match(dockerfile, /message-board-web[\s\S]*scripts\/static-server\.mjs/u);
});

test("final images contain only runtime artifacts and no runtime secret", () => {
  const directory = mkdtempSync(join(tmpdir(), "spine-t0095-image-inspection-"));
  const sentinel = "spine-t0095-runtime-secret-sentinel";
  const images = ["message-board", "standalone-gateway", "simple-delivery-server"];
  try {
    for (const target of images) {
      const image = `spine-ts/${target}:local`;
      const config = execFileSync("docker", ["image", "inspect", image], { encoding: "utf8" });
      assert.doesNotMatch(config, new RegExp(sentinel, "u"));
      assert.match(config, /"Entrypoint":\s*\[\s*"node"/u);
      assert.match(config, /"NODE_ENV=production"/u);
      const history = execFileSync("docker", ["history", "--no-trunc", image], {
        encoding: "utf8",
      });
      assert.doesNotMatch(history, new RegExp(sentinel, "u"));
      const container = execFileSync(
        "docker",
        ["create", "--env", `T0095_SECRET=${sentinel}`, image],
        {
          encoding: "utf8",
        },
      ).trim();
      const archive = join(directory, `${target}.tar`);
      try {
        execFileSync("sh", ["-c", `docker export ${container} > ${archive}`]);
        const listing = join(directory, `${target}.files`);
        execFileSync("sh", [
          "-c",
          `tar -tf ${JSON.stringify(archive)} > ${JSON.stringify(listing)}`,
        ]);
        const files = readFileSync(listing, "utf8");
        assert.doesNotMatch(
          files,
          /(^|\/)(tarballs|\.git|pnpm-store|tests?)(\/|$)|\.ts(?:$|\n)|\.map(?:$|\n)/u,
        );
        const protos = files.split("\n").filter((file) => file.endsWith(".proto"));
        assert.equal(protos.length > 0, true);
        for (const proto of protos) {
          assert.match(proto, /@google-cloud\/datastore\/build\/protos\//u);
        }
        assert.doesNotMatch(files, new RegExp(sentinel, "u"));
      } finally {
        execFileSync("docker", ["container", "rm", "-f", container]);
      }
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("MessageBoard commands share one artifact and required compiled modules import", () => {
  const messageBoard = "spine-ts/message-board:local";
  const identity = execFileSync(
    "docker",
    ["image", "inspect", messageBoard, "--format", "{{.Id}}"],
    {
      encoding: "utf8",
    },
  ).trim();
  assert.match(identity, /^sha256:[a-f0-9]{64}$/u);
  const hashes = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "sha256sum",
      messageBoard,
      "node_modules/@spine-event-engine/example-message-board-app/dist/application-generated/application-proto.js",
      "node_modules/@spine-event-engine/example-message-board-app/dist/generated/spine-bootstrap.js",
      "node_modules/@spine-event-engine/example-message-board-app/dist/linked/combined-server.js",
      "node_modules/@spine-event-engine/example-message-board-app/dist/linked/gateway-server.js",
    ],
    { encoding: "utf8" },
  );
  assert.equal(hashes.trim().split("\n").length, 4);
  for (const image of [messageBoard, "spine-ts/standalone-gateway:local"]) {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "node",
        image,
        "--input-type=module",
        "-e",
        "const { files } = await import('/app/node_modules/@spine-event-engine/example-message-board-app/dist/application-generated/application-proto.js'); if (!files.some(f => f.messages.some(m => m.name === 'MessagePosted'))) throw Error('Missing MessagePosted descriptor');",
      ],
      { stdio: "inherit" },
    );
  }
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "node",
      "spine-ts/simple-delivery-server:local",
      "--input-type=module",
      "-e",
      "await import('@spine-event-engine/delivery-server');",
    ],
    { stdio: "inherit" },
  );
});

test("runtime commands keep Node as PID 1 and stop cleanly", () => {
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  const network = `spine-t0095-${suffix}`;
  const emulator = `spine-t0095-emulator-${suffix}`;
  const owned = [emulator];
  const messageBoard = "spine-ts/message-board:local";
  try {
    docker(["network", "create", network]);
    start([
      "--name",
      emulator,
      "--network",
      network,
      "--network-alias",
      "datastore",
      datastoreEmulator,
      "gcloud",
      "emulators",
      "firestore",
      "start",
      "--database-mode=datastore-mode",
      "--host-port=0.0.0.0:8081",
      "--quiet",
    ]);
    waitForLog(emulator, /Dev App Server is now running\./u);
    for (const signal of ["TERM", "INT"]) {
      const containers = startRuntimeMatrix({ messageBoard, network, owned, signal, suffix });
      const identity = docker(["image", "inspect", messageBoard, "--format", "{{.Id}}"]).trim();
      assert.equal(containerImage(containers[1]), identity);
      assert.equal(containerImage(containers[2]), identity);
      for (const name of containers.toReversed()) {
        const executable = docker(["exec", name, "readlink", "/proc/1/exe"]).trim();
        assert.match(executable, /\/node$/u);
        stopWithin(name, signal);
        docker(["container", "rm", name]);
        owned.splice(owned.indexOf(name), 1);
      }
    }
  } finally {
    for (const name of owned) {
      try {
        execFileSync("docker", ["container", "rm", "-f", name], { stdio: "ignore" });
      } catch {
        // The resource may not have been created before a prior step failed.
      }
    }
    try {
      execFileSync("docker", ["network", "rm", network], { stdio: "ignore" });
    } catch {
      // The network may not have been created before a prior step failed.
    }
  }
});

function docker(arguments_) {
  return execFileSync("docker", arguments_, { encoding: "utf8", timeout: 30_000 });
}

function start(arguments_) {
  docker(["run", "--detach", ...arguments_]);
}

function startRuntimeMatrix({ messageBoard, network, owned, signal, suffix }) {
  const application = `spine-t0095-application-${signal}-${suffix}`;
  const combined = `spine-t0095-combined-${signal}-${suffix}`;
  const gateway = `spine-t0095-gateway-${signal}-${suffix}`;
  const delivery = `spine-t0095-delivery-${signal}-${suffix}`;
  owned.unshift(delivery);
  start([
    "--name",
    delivery,
    "--network",
    network,
    "--network-alias",
    "delivery",
    "--env",
    "HOST=0.0.0.0",
    "--env",
    "PORT=18083",
    "spine-ts/simple-delivery-server:local",
  ]);
  waitForLog(delivery, /Delivery server listening/u);
  owned.unshift(application);
  start([
    "--name",
    application,
    "--network",
    network,
    "--network-alias",
    "backend",
    "--env",
    "HOST=0.0.0.0",
    "--env",
    "PORT=18080",
    "--env",
    "DATASTORE_PROJECT_ID=spine-t0095",
    "--env",
    "DATASTORE_EMULATOR_HOST=datastore:8081",
    "--env",
    "DELIVERY_SERVER_URL=http://delivery:18083",
    "--env",
    "PROCESS_COUNT=1",
    "--env",
    "DELIVERY_SHARD_COUNT=1",
    messageBoard,
    "node_modules/@spine-event-engine/example-message-board-app/dist/linked/multi-process-app.js",
  ]);
  waitForLog(application, /MessageBoard managed coordinator ready/u);
  owned.unshift(combined);
  start([
    "--name",
    combined,
    "--network",
    network,
    "--network-alias",
    "combined",
    "--env",
    "HOST=0.0.0.0",
    "--env",
    "PORT=18081",
    "--env",
    "BROWSER_ORIGIN=http://localhost:18081",
    "--env",
    "DATASTORE_PROJECT_ID=spine-t0095",
    "--env",
    "DATASTORE_EMULATOR_HOST=datastore:8081",
    "--env",
    "DELIVERY_SERVER_URL=http://delivery:18083",
    messageBoard,
  ]);
  waitForLog(combined, /MessageBoard combined server ready/u);
  exerciseRegistry(network, "http://combined:18081", "http://localhost:18081", messageBoard);
  owned.unshift(gateway);
  start([
    "--name",
    gateway,
    "--network",
    network,
    "--network-alias",
    "gateway",
    "--env",
    "HOST=0.0.0.0",
    "--env",
    "PORT=18082",
    "--env",
    "BROWSER_ORIGIN=http://localhost:18082",
    "--env",
    "BACKEND_URLS=http://backend:18080",
    "--env",
    "DATASTORE_PROJECT_ID=spine-t0095",
    "--env",
    "DATASTORE_EMULATOR_HOST=datastore:8081",
    "spine-ts/standalone-gateway:local",
  ]);
  waitForLog(gateway, /MessageBoard gateway ready/u);
  const activationStarted = Date.now();
  try {
    exerciseRegistry(network, "http://gateway:18082", "http://localhost:18082", messageBoard);
  } catch (error) {
    throw new Error(
      `Browser subscription activation failed after ${String(Date.now() - activationStarted)}ms.\n` +
        `Coordinator (${application}) logs:\n${containerLogs(application)}\n` +
        `Gateway (${gateway}) logs:\n${containerLogs(gateway)}`,
      { cause: error },
    );
  }
  return [delivery, application, combined, gateway];
}

function waitForLog(container, expected) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const logs = containerLogs(container);
    if (expected.test(logs)) return;
    const state = docker(["inspect", container, "--format", "{{.State.Status}}"]).trim();
    assert.equal(state, "running", `${container} stopped before readiness.\n${logs}`);
    execFileSync("sleep", ["1"]);
  }
  assert.fail(`${container} did not become ready.\n${containerLogs(container)}`);
}

function containerLogs(container) {
  const result = spawnSync("docker", ["logs", container], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return `${result.stdout}${result.stderr}`;
}

function stopWithin(container, signal) {
  docker(["kill", `--signal=${signal}`, container]);
  try {
    const exitCode = execFileSync("docker", ["wait", container], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    assert.equal(exitCode, "0");
  } catch (error) {
    assert.fail(
      `${container} did not stop successfully within 10 seconds after SIG${signal}.\n` +
        `${containerLogs(container)}\n${String(error)}`,
    );
  }
}

function exerciseRegistry(network, target, origin, image) {
  const script = `
    import { create } from "@bufbuild/protobuf";
    import { Client } from "@spine-event-engine/client-web";
    import { AnyPacker, TypeUrls } from "@spine-event-engine/core";
    import { ActorContextSchema } from "@spine-event-engine/proto";
    import {
      CompositeFilterSchema,
      CompositeFilter_CompositeOperator,
      FilterSchema,
      Filter_Operator,
      QueryIdSchema,
      QuerySchema,
      TargetFiltersSchema,
      TargetSchema,
      TopicIdSchema,
      TopicSchema,
    } from "@spine-event-engine/proto/client";
    import {
      BoardIdSchema,
      BoardMessageViewSchema,
    } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
    const board = create(BoardIdSchema, { value: "general" });
    const target = create(TargetSchema, {
      type: TypeUrls.derive(BoardMessageViewSchema),
      criterion: {
        case: "filters",
        value: create(TargetFiltersSchema, {
          filter: [create(CompositeFilterSchema, {
            operator: CompositeFilter_CompositeOperator.ALL,
            filter: [create(FilterSchema, {
              fieldPath: { fieldName: ["board"] },
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(BoardIdSchema, board),
            })],
          })],
        }),
      },
    });
    const query = create(QuerySchema, {
      id: create(QueryIdSchema, { value: "image-registry-check" }),
      context: create(ActorContextSchema),
      target,
    });
    const topic = create(TopicSchema, {
      id: create(TopicIdSchema, { value: "image-registry-check" }),
      context: create(ActorContextSchema),
      target,
    });
    const client = Client.forConnect(process.env.TARGET, {
      onRequestMetadata: () => {
        const metadata = new Headers();
        metadata.set("origin", process.env.ORIGIN);
        return metadata;
      },
    });
    const subscription = await client.onBehalfOf("ada").createSubscription(topic, {
      kind: "entity",
      queryOnReconnect: () => query,
    });
    await subscription.activate();
    await subscription.cancel();
    await client.close();
  `;
  docker([
    "run",
    "--rm",
    "--network",
    network,
    "--env",
    `TARGET=${target}`,
    "--env",
    `ORIGIN=${origin}`,
    "--workdir",
    "/app/node_modules/@spine-event-engine/example-message-board-app",
    "--entrypoint",
    "node",
    image,
    "--input-type=module",
    "-e",
    script,
  ]);
}

function containerImage(container) {
  return docker(["inspect", container, "--format", "{{.Image}}"]).trim();
}
