# Changelog

## 0.1.0

First release.

- Runs clusters with real Kubernetes in containers on Docker or Podman, with the node images, on-disk formats and defaults of minikube v1.39.0. Both programs can manage the same clusters.
- All commands of minikube with the same options, help texts and exit codes: `start`, `stop`, `delete`, `pause`, `status`, `node`, `addons`, `image`, `service`, `tunnel`, `mount`, `dashboard`, `kubectl`, `ssh`, `cp`, `logs`, `docker-env` and the others.
- A typed library for Node.js with temporary clusters for tests, progress events, abort signals and error codes.
- containerd, CRI-O and Docker as container runtimes; one or several nodes; high availability with three or more control planes; Kubernetes 1.28 to 1.38.
