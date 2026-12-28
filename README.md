# Minikube TypeScript — Local Kubernetes clusters on Docker or Podman

Start a Kubernetes cluster from Node.js or the minikube CLI. Build a local image, deploy it with kubectl and open the service from a test or your browser.

Node.js 22.13+ · [`minikube` on npm](https://www.npmjs.com/package/minikube) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/minikube/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Requirements

- [Docker](https://docs.docker.com/engine/install/) 20.10 or newer, or [Podman](https://podman.io) 4.9 or newer
- 2 CPUs and 2 GB of memory for the container engine

## Quick start

Start the default cluster and check its Pods across all namespaces.

```sh
npm install --global minikube
minikube version
```

```sh
minikube start
minikube kubectl -- get pods -A
```

Allow about 900 MB for the initial image download. Run `minikube status` to check the node, control plane and kubeconfig. Use `minikube stop` to pause the cluster and `minikube start` to resume.

## Library

Run `npm install minikube` in your project. The [TypeScript deployment](docs/recipes.md#library) starts two nodes, builds a local app and reads the response through a service tunnel.

## Clusters in tests

Use `startTemporary()` to create a cluster for one test. The [namespace example](docs/recipes.md#clusters-in-tests) checks that the namespace reaches `Active`.

## Run two clusters concurrently

Give each cluster a separate home and kubeconfig. [Run the parallel example](docs/recipes.md#run-two-clusters-concurrently) or explore the [CLI](docs/cli.md) and [library](docs/library.md).

This project is independent of the Kubernetes project. Kubernetes is a trademark of The Linux Foundation. See [third-party notices](THIRD_PARTY_NOTICES).
