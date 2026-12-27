# Minikube TypeScript — Local Kubernetes clusters

Start local Kubernetes clusters on Docker or Podman with a TypeScript API and minikube CLI. Automate a [minikube](https://minikube.sigs.k8s.io) environment directly from Node.js or manage it from your terminal.

Node.js 22.13.0+ · [`minikube` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/minikube/blob/main/FEATURES.md) · [Library](#library) · [Clusters in tests](#clusters-in-tests) · [Requirements](#requirements) ·
[Guides](#guides) · [Development](#development) · [License](#license)

This CLI uses the node images, kubeadm and Kubernetes versions from minikube v1.39.0.
It shares the same on-disk profiles. You can switch between CLIs as long as only one
manages a given cluster at a time.

## Quick start

Install the CLI with Node.js 22.13 or later and check the version.

```sh
npm install --global minikube
minikube version
```

With Docker or Podman running, start the default cluster and list Pods across all namespaces.

```sh
minikube start
minikube kubectl -- get pods -A
```

Allow about 900 MB for the first download of node and Kubernetes images. Later clusters using the same version can start offline from the cache. Run `minikube status` to check the node, control plane and kubeconfig.

To deploy a local app, run the next commands from its Dockerfile directory. See the [minikube documentation](https://minikube.sigs.k8s.io/docs/) for the full command reference.

```sh
# Use a Dockerfile for an HTTP app that listens on port 8080.
minikube image build -t my-app:local .
minikube kubectl -- create deployment my-app --image=my-app:local
minikube kubectl -- rollout status deployment/my-app
minikube kubectl -- expose deployment my-app --type=NodePort --port=8080
minikube service my-app
minikube addons enable ingress
minikube node add
minikube stop
minikube delete
```

`minikube stop` checks ownership of the profile’s containers before clearing a scheduled stop or ending mounts.
It stops workers first, then the control plane. If a container belongs to another profile, the existing
schedule and mounts stay in place while you resolve the name conflict.

`minikube completion --help` tells how to get completion for bash, zsh, fish and PowerShell.

## Library

Install the library in your project.

```sh
npm install minikube
```

Use a fresh `demo` profile and an `app` directory with a Dockerfile for a
server that listens on port 8080. This example closes the service tunnel
before deleting the cluster, including when the request fails.

```ts
import { Minikube } from "minikube";

const minikube = new Minikube();
const cluster = await minikube.start({ name: "demo", nodes: 2, kubernetesVersion: "v1.37.0" });

try {
  await cluster.images.build({ source: "./app", tag: "app:dev" });
  await cluster.apply(`
apiVersion: v1
kind: Pod
metadata: { name: app, labels: { app: app } }
spec: { containers: [{ name: app, image: "app:dev" }] }
---
apiVersion: v1
kind: Service
metadata: { name: app }
spec: { selector: { app: app }, ports: [{ port: 80, targetPort: 8080 }] }
`);

  {
    await using app = await cluster.services.open("app", { wait: 60_000 });
    console.log(await (await fetch(app.urls[0]!)).text());
  }

  console.log(await cluster.status());
} finally {
  await cluster.delete();
}
```

The library handles cluster commands directly. Use `cluster.kubeconfig()` to connect your preferred Kubernetes client.
Everything else is in the [library guide](docs/library.md).

## Clusters in tests

Each temporary cluster has a unique name and preserves your current kubeconfig context. Run several tests side by side.
With `await using`, the cluster is deleted whenever the block exits, including on exceptions.

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { Minikube } from "minikube";

test("the chart installs", async () => {
  await using cluster = await new Minikube().startTemporary();
  await cluster.kubectl(["create", "namespace", "shop"]);
  const { stdout } = await cluster.kubectl(["get", "namespace", "shop", "-o", "jsonpath={.status.phase}"]);
  assert.equal(stdout, "Active");
});
```

## Requirements

- Node.js 22.13 or newer
- [Docker](https://docs.docker.com/engine/install/) 20.10 or newer, or [Podman](https://podman.io) 4.9 or newer
- 2 CPUs and 2 GB of memory for the container engine

Choose one of the two supported container drivers, `docker` or `podman`.

## Guides

- [Command line](docs/cli.md): what differs from the original, settings, exit codes
- [Library](docs/library.md): clusters, nodes, images, services, progress, errors
- [How it works](docs/architecture.md)

## Run two clusters concurrently

With the [local requirements](#requirements) installed, give each client its own home and kubeconfig. Each temporary cluster gets a unique name. The two independent scopes release their clusters before removing local files, even when a status call fails.

```ts
import { Minikube } from "minikube";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function inspect(label: string) {
  const home = await mkdtemp(join(tmpdir(), label + "-"));
  try {
    const client = new Minikube({ home, kubeconfig: join(home, "config") });
    await using cluster = await client.startTemporary();
    return await cluster.status();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

console.log(await Promise.allSettled([inspect("blue"), inspect("green")]));
```

## Narrow caught errors

Import `isMinikubeError` from `minikube` or `minikube/errors`.

With `isMinikubeError(error, 'MK_INTERRUPTED')`, TypeScript narrows
`error.code` to `'MK_INTERRUPTED'`. Passing several codes narrows it to
their union. Calling `isMinikubeError(error)` keeps the full code type.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run test:live
```

`npm test` uses a local Docker fixture. `npm run test:live` creates real clusters using the settings in
[test/live/common.ts](test/live/common.ts).

### Check download reuse

The HTTP fixtures verify a pinned archive locally before reuse. They also
follow proxy selection, retry a temporary server failure and check the
installed file mode and checksum.

```sh
node --import tsx --test test/http.test.ts
```

## License

Apache License 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

This project is independent of the Kubernetes project. Kubernetes is a trademark of The Linux Foundation.

[lh-pkg]: https://www.npmjs.com/package/minikube
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
