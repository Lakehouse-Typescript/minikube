# Command line

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Working next to the original](#working-next-to-the-original) · [Restarting a cluster](#restarting-a-cluster) · [Where values come from](#where-values-come-from) · [Exit codes](#exit-codes) · [Load addon images from the host](#load-addon-images-from-the-host) · [Drivers and Kubernetes versions](#drivers-and-kubernetes-versions) · [CLI behavior](#cli-behavior)

Use `minikube <command> --help` to inspect the commands, options and environment variables
for minikube v1.39.0. This page covers scripting conventions, exit codes and differences
from the upstream CLI.

## Working next to the original

Both CLIs use the same profile formats in `~/.minikube` or `$MINIKUBE_HOME`.
Either CLI can start, stop, upgrade or delete a cluster created with the other.
Run one CLI at a time for each cluster.

Called through a link with the name `kubectl`, the program behaves like kubectl:

```sh
ln -s "$(command -v minikube)" ~/.local/bin/kubectl
```

## Restarting a cluster

By default, a failed control plane restart keeps the existing etcd data. Use `minikube logs -p NAME` to investigate
and `minikube start -p NAME` to retry. Use `--delete-on-failure` only for a cluster you are happy to recreate from scratch.

## Where values come from

For every option: the command line, then the environment variable `MINIKUBE_<OPTION>` (as in `MINIKUBE_DRIVER=podman`), then
`minikube config set <option> <value>`, then the default.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command succeeded. |
| 1–7 of `status` | Add the flags for the checks that need attention. A stopped node contributes 1, a stopped Kubernetes service 2 and a kubeconfig pointing elsewhere 4. |
| 14 | Check options and arguments against the command’s help. |
| 85 | Check the selected profile and node name. |
| others | The code of the kind of error, as in the [original](https://minikube.sigs.k8s.io/docs/contrib/errorcodes/). |

`ssh` and `kubectl` end with the exit code of the command that ran.

With `--output=json`, `start`, `stop`, `pause`, `unpause` and `delete` print one [CloudEvent](https://cloudevents.io) per line, in
the format of the original.

## Load addon images from the host

Nodes normally download addon images directly. If only the host has registry access,
pull and load each image there. Use the full registry name and tag, omitting the digest.
Run `minikube addons images` to find the names accepted by `--images`.

```sh
docker pull registry.k8s.io/metrics-server/metrics-server:v0.9.0
minikube image load registry.k8s.io/metrics-server/metrics-server:v0.9.0
minikube addons enable metrics-server --images=MetricsServer=registry.k8s.io/metrics-server/metrics-server:v0.9.0
```

## Drivers and Kubernetes versions

- Choose `docker` or `podman` as the driver. Both accept and ignore virtual machine options.
- Use Kubernetes 1.28 or later for a standard start. Versions 1.23–1.27 require `--force`. The minimum version is 1.23.
- The `efk` addon stays disabled because its images contain known vulnerabilities.
- Use `docker-env` with Docker or containerd and `podman-env` with CRI-O.

## CLI behavior

Output for scripts:

- Cluster lookup diagnostics go to standard error. In the original, `$(minikube ip)` captures them.
- `ssh` gives the output of the command unchanged. The original adds carriage returns.
- Use `status -o json` for scripts. Formats outside the supported set, including `status -o yaml`, return an error here and empty output upstream.
- `docker-env -o json|yaml|text` works with every shell.
- `image` commands and `cache reload` return 85 for an absent cluster. Upstream uses 14.

Command validation

- The CLI suggests a correction for a typo such as `addons enabel` and returns an error. Upstream prints help and returns 0.
- Give `config unset` a recognized setting and `delete -p` a valid profile name.
- The CLI validates these names, `--extra-config`, `--cni` and `--apiserver-ips` before creating resources.

Clusters:

- `start` waits until the default service account is there, so that pods can be made at once.
- If the operating system denies access to host network interfaces, `start` warns and checks the container engine's
  networks. Conflicts with host-only networks can go undetected. Use `--subnet` to choose a known free range.
- Nodes join side by side, and `node add` waits until the node is ready.
- `node add` on a cluster with one node and the container runtime docker changes the pod network to one that spans nodes. The pods start
  again with new addresses. The original keeps the network for a single node until the next start.
- An archive with images is checked against a pinned checksum before it is used.
- `delete` checks the owner and profile labels on containers, volumes and networks. The profile stays available for retries
  until cleanup succeeds. Kubeconfig entries shared by other contexts stay in place.
- `delete -p demo --purge` clears the minikube home when `demo` is the only profile. Use `delete --all --purge` to clear every profile.
- Upgrades keep the images that you built or loaded.
- `stop` works on a paused cluster.
- A cluster that was interrupted while it was changed is set right at the next start. If its first start was cut short, it is made anew.
- `--force-systemd` also works with Kubernetes 1.35 and newer on a kernel with cgroup v1.
- An upgrade stops the kubelet before the containers so the new API server can acquire its port promptly.
- Podman keeps host-only proxies on the host. Choose a proxy reachable by the nodes for cluster traffic.
- CRI-O applies both `--insecure-registry` and `--registry-mirror`. Containerd also applies `--registry-mirror`.

Networking:

- `service` also opens services of type ClusterIP, through a port of this computer, and waits until a pod is ready.
- `tunnel --bind-address` listens on local ports and runs as an ordinary user.
- `dashboard` includes its own proxy and runs independently of kubectl.
- `mount` requires a secret for file access. The upstream implementation grants access to clients that reach the file server port.

Images:

- `image build` takes archives with any compression, standard input, and Git repositories on every kind of web server.
- `image build --push` and `image push` work with registries that were given as `--insecure-registry`.
- `image rm` removes the name you gave, and the image only when that was its last name.
- With containerd, `image save` and `image push` first get back the layers that containerd dropped after unpacking.

Other:

- `stop --schedule=30m` replaces any previous timer for the profile. Use `stop --cancel-scheduled` to cancel it.
  Choose a nonnegative delay. A delay of `0s` stops the cluster immediately.
- Completion offers values, such as profiles, addons, nodes and versions, and passes on to the completion of kubectl.
- `config defaults kubernetes-version` also lists versions that are newer than the default.
