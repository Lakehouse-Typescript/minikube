# Minikube TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line)

## Start local clusters

- Create Kubernetes clusters on Docker or Podman from the CLI or the TypeScript library.
- Choose a Kubernetes version and node count and inspect cluster status.

## Deploy applications

- Build a container image, apply Kubernetes resources and open a service from your program.
- Run kubectl commands against the cluster or obtain a kubeconfig for another client.

## Isolate tests

- Use temporary clusters with scoped cleanup at the end of each test.
- Give parallel clients separate homes and kubeconfigs to keep their state independent.

[Library](README.md#library) · [Clusters in tests](README.md#clusters-in-tests) · [Run two clusters concurrently](README.md#run-two-clusters-concurrently) · [CLI guide](docs/cli.md)
