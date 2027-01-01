# How it works

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

A node is a container that runs systemd, from the image `kicbase` of the original. In it run a container runtime, the kubelet, and on
control planes etcd and the API server, all set up by kubeadm. This package decides what has to happen and does it through
the programs `docker` or `podman` on this computer. It reuses the original manifests, templates and tables.

## A start

1. Read the profile, if there is one, and the options. Check both and make a plan (`src/cluster/options.ts`).
2. Download the image of the nodes, and the archive with the images of Kubernetes for the runtime (`src/download`). A checksum guards each.
3. Make the network, a volume with the archive unpacked, and the containers, all nodes side by side (`src/oci`, `src/cluster/provision.ts`).
4. Set up the runtime: control groups, registries, proxies (`src/runtime`).
5. Make certificates, write the files of the kubelet and of kubeadm, and run `kubeadm init` or, for a cluster that exists, only the
   steps that are needed (`src/pki`, `src/bootstrap`).
6. Apply the pod network, let the other nodes join, and enable the addons, at the same time (`src/cni`, `src/addons`).
7. Wait until all is healthy, and write the kubeconfig.

The profile is saved as soon as there is something to delete. Run `start` again to resume from the last usable step.

## Folders

| Folder | What it does |
| --- | --- |
| `src/api` | The public library: thin classes over the operations. |
| `src/cli` | The command line. `assets/commands.json` describes commands and options; `src/cli/commands` holds the code behind them. |
| `src/cluster` | Operations on clusters: start, stop, delete, pause, nodes, status, logs. |
| `src/oci`, `src/node` | Docker and Podman, and commands in a node. |
| `src/runtime` | containerd, CRI-O and Docker inside a node. |
| `src/bootstrap`, `src/cni`, `src/kube`, `src/addons` | Kubernetes itself. |
| `src/image`, `src/download` | Images, archives and binaries. |
| `src/network`, `src/mount` | Forwarded ports, tunnel, proxy, and a 9P2000.L file server for mounts. |
| `src/config`, `src/pki`, `src/output`, `src/util` | Files on disk, certificates, progress, helpers. |

Each operation has its own `Context` for the home folder, environment, reporter and abort signal.
Several operations can run together in one process.

## Tests

- `test/fixtures` holds output of the original: help texts, answers of commands, manifests of addons, and files for kubeadm. The
  tests compare with it.
- `test/helpers/fake-docker.mjs` stands in for `docker`, so tests run in seconds on the local Node.js runtime.
- `test/live` starts real clusters.
