# Minikube TypeScript

Start a local Kubernetes cluster on Docker or Podman. Use the `minikube` CLI or the Node.js API to build an image, deploy it with `kubectl` and test the service in a browser or from your code.

Node.js 22.13+ · [`minikube` on npm](https://www.npmjs.com/package/minikube) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/minikube/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Requirements

- [Docker](https://docs.docker.com/engine/install/) 20.10 or newer, or [Podman](https://podman.io) 4.9 or newer
- 2 CPUs and 2 GB of memory for the container engine

## Quick start

Start a local cluster and check its status. First, install the CLI and verify the version.

```sh
npm install --global minikube
minikube version
```

Start the default cluster and list pods across all namespaces. The first start downloads about 900 MB of images.

```sh
minikube start
minikube kubectl -- get pods -A
```

You’ll see each pod’s namespace, name and status. For a closer look at the node, control plane and kubeconfig, run `minikube status`.

Use `minikube stop` when you’re done and `minikube start` to pick up where you left off.

## Library

Install the library with `npm install minikube`. The [TypeScript example](docs/recipes.md#library) starts two nodes, builds a local app and reads its response through a service tunnel.

## Clusters in tests

Use `startTemporary()` to create a cluster for one test. The [namespace example](docs/recipes.md#clusters-in-tests) checks that the namespace reaches `Active`.

## Run two clusters concurrently

Give each cluster a separate home and kubeconfig. [Run the parallel example](docs/recipes.md#run-two-clusters-concurrently) or explore the [CLI](docs/cli.md) and [library](docs/library.md).

This project is independent of the Kubernetes project. Kubernetes is a trademark of The Linux Foundation. See [third-party notices](THIRD_PARTY_NOTICES).

## Command line

Run `minikube --help` to see available options. Run `minikube --version` to check the installed version.

Use `minikube status` after the cluster starts to check the host, kubelet and API server. The [Helm example](https://github.com/Lakehouse-Typescript/helm-typescript) lets you preview a Deployment locally before using the cluster.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `minikube`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `minikube` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/minikube" --version
```
