# Message Board container images

Use these local images to run a Spine TS application built once, without
generating Protobuf code or compiling TypeScript at runtime. They are examples
for deployment work, not published images.

## 🚀 Build the images

From the repository root, build the workspace and then create all four images:

```bash
pnpm typecheck:build
pnpm images:build:local
```

The second command packs exact-version workspace packages into a temporary,
bounded build context. It installs those packages offline and removes the
temporary context after success, failure, `SIGINT`, or `SIGTERM`.

| Local tag                               | Default process                                 |
| --------------------------------------- | ----------------------------------------------- |
| `spine-ts/message-board:local`          | Combined browser gateway and application server |
| `spine-ts/standalone-gateway:local`     | Browser gateway for a separate application      |
| `spine-ts/simple-delivery-server:local` | The in-memory simple delivery server            |
| `spine-ts/message-board-web:local`      | Static browser assets and runtime configuration |

The combined and standalone Gateway images start the linked application bundles
at `dist/linked/combined-server.js` and `dist/linked/gateway-server.js`.
The build produces these bundles before the application package is packed.

The Message Board image also contains application-only and managed entrypoints. A
deployment can override its command with:

```text
node_modules/@spine-event-engine/example-message-board-app/dist/linked/multi-process-app.js
```

## ⚙️ Configure the processes

The images set `NODE_ENV=production`. Supply these values when starting them:

| Process                  | Required environment variables                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Managed application node | `HOST`, `PORT`, `DATASTORE_PROJECT_ID`, `DELIVERY_SERVER_URL`, `PROCESS_COUNT`, `DELIVERY_SHARD_COUNT`          |
| Combined                 | `HOST`, `PORT`, `DATASTORE_PROJECT_ID`, `DELIVERY_SERVER_URL`, `BROWSER_ORIGIN`                                 |
| Gateway (local)          | `HOST`, `PORT`, `DATASTORE_PROJECT_ID`, `BROWSER_ORIGIN`, `BACKEND_URLS`                                        |
| Gateway (GKE)            | `HOST`, `PORT`, `DATASTORE_PROJECT_ID`, `BROWSER_ORIGIN`, `BACKEND_DISCOVERY_SERVICE`, `BACKEND_DISCOVERY_PORT` |
| Delivery server          | `HOST`, `PORT`                                                                                                  |

Public mode requires no browser credential. For signed mode, set `MESSAGE_BOARD_AUTH_MODE=signed` and supply the same protected session issuer, audience, P-256 private key and key ID, and reader proof key to the application and Gateway. The web container receives only the auth mode; it never receives the keys. Issue credentials offline with `pnpm --dir examples/message-board/app session:issue` and the operator-controlled account configuration described in the [app guide](../../app/README.md).
Each process constructs a Datastore client from
`DATASTORE_PROJECT_ID` and passes that same client into its storage factory.

`DELIVERY_SERVER_URL` is the sole application Delivery setting. In these
references it is `http://delivery:8484` for Compose and
`http://simple-delivery-server:8484` for Kubernetes; `8484` is the delivery
server listener port, not an application browser port. Do not add separate
delivery host or port variables.

`PROCESS_COUNT` is the explicit number of full application replicas launched
inside one managed node. `DELIVERY_SHARD_COUNT` is selected independently by
the application; this reference uses two of each. Application code selects
Datastore for Message Board data. The standalone Gateway creates process-local
public browser subscription bindings; it does not need a separate subscription
store. Infrastructure passes these values; it does not choose a storage provider.

`BACKEND_URLS` is the comma-separated local Compose fixture. Production Kubernetes gateways use
`BACKEND_DISCOVERY_SERVICE` and `BACKEND_DISCOVERY_PORT` for GKE service DNS;
they do not configure a fixed backend list.

For example, start the native application against the local Datastore emulator:

```bash
docker network create message-board-local

docker run --detach --name message-board-datastore \
  --network message-board-local --network-alias datastore \
  google/cloud-sdk:578.0.0-emulators \
  gcloud emulators firestore start \
  --database-mode=datastore-mode --host-port=0.0.0.0:8081 --quiet

docker run --detach --name message-board-delivery \
  --network message-board-local --network-alias delivery \
  --env HOST=0.0.0.0 --env PORT=8484 \
  spine-ts/simple-delivery-server:local

until docker logs message-board-delivery 2>&1 | grep -q 'Delivery server listening'; do sleep 1; done

docker run --rm --name message-board-app \
  --network message-board-local --publish 8080:8080 \
  --env HOST=0.0.0.0 --env PORT=8080 \
  --env DATASTORE_PROJECT_ID=message-board-local \
  --env DATASTORE_EMULATOR_HOST=datastore:8081 \
  --env DELIVERY_SERVER_URL=http://delivery:8484 \
  --env PROCESS_COUNT=2 --env DELIVERY_SHARD_COUNT=2 \
  spine-ts/message-board:local \
  node_modules/@spine-event-engine/example-message-board-app/dist/linked/multi-process-app.js
```

Stop the application with `Ctrl-C`, then remove the Delivery server, emulator,
and network:

```bash
docker rm --force message-board-delivery
docker rm --force message-board-datastore
docker network rm message-board-local
```

This is a backend-only container exercise. Use the [complete Compose browser workflow](../README.md) for the stock UI through Envoy.

Node runs as PID 1. `SIGINT` and `SIGTERM` stop intake, close the server
environment facilities, and must finish within ten seconds. The images do not
add application health endpoints. Readiness is the process listener becoming
available.

## Limits

- No image or npm package is published by these commands.
- The simple delivery server keeps state only in memory and is neither durable
  nor highly available.
- These images do not provide TLS, cloud credentials, secrets management, or
  identity-provider configuration. A deployment supplies them at runtime.
- Multiple application replicas require the standalone gateway topology.

The deterministic Compose and Kubernetes examples build on these tags in the
next deployment layer.
