# Command line

`minikube` (also installed as `minikube`) takes the commands, options and environment variables of minikube
v1.39.0, prints the same texts, and ends with the same exit codes. `minikube <command> --help` shows them. This page tells
what is different, and what scripts can rely on.

## Working next to the original

Both programs keep their files in `~/.minikube` (or in `$MINIKUBE_HOME`) and in the same formats. A cluster that one of them
started can be used, stopped, started, upgraded and deleted by the other. Do not let both work on one cluster at the same time.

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
| 0 | It worked. |
| 1–7 of `status` | The sum of 1 (a node is not running), 2 (Kubernetes is not running), and 4 (the kubeconfig does not lead to the cluster). |
| 14 | An option or argument is wrong. |
| 85 | There is no such cluster or node. |
| others | The code of the kind of error, as in the [original](https://minikube.sigs.k8s.io/docs/contrib/errorcodes/). |

`ssh` and `kubectl` end with the exit code of the command that ran.

With `--output=json`, `start`, `stop`, `pause`, `unpause` and `delete` print one [CloudEvent](https://cloudevents.io) per line, in
the format of the original.

## Addons without access to their registry

Nodes download the images of addons themselves. Where they cannot reach the registry but this computer can, load the images and
name them in full, with their registry and without the digest. `addons images` lists the names that `--images` takes:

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

- Messages about a missing cluster go to standard error. In the original, `$(minikube ip)` captures them.
- `ssh` gives the output of the command unchanged. The original adds carriage returns.
- `status -o yaml` and other formats that do not exist are refused. The original prints nothing.
- `docker-env -o json|yaml|text` works with every shell.
- `image` commands and `cache reload` end with 85 when there is no cluster, like all others. The original uses 14.

Command validation

- An unknown subcommand, as in `addons enabel`, is an error with a suggestion. The original prints the help and ends with 0.
- `config unset` refuses names that are not settings.
- `delete -p` refuses names that no cluster can have.
- `--extra-config`, `--cni`, `--apiserver-ips` and similar are checked before anything is made.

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
- An upgrade stops the kubelet before the containers. In the original it may start the old API server again, which then keeps the port
  from the new one for minutes.
- With Podman, a proxy that only this computer reaches does not get into the nodes.
- With CRI-O, `--insecure-registry` and `--registry-mirror` have an effect; with containerd, `--registry-mirror` too.

Networking:

- `service` also opens services of type ClusterIP, through a port of this computer, and waits until a pod is ready.
- `tunnel --bind-address` listens on ports of this computer in place of a route, which needs no administrator.
- `dashboard` brings its own proxy, so no kubectl is needed.
- `mount` protects the file server with a secret. The one of the original serves your files to everybody who reaches its port.

Images:

- `image build` takes archives with any compression, standard input, and Git repositories on every kind of web server.
- `image build --push` and `image push` work with registries that were given as `--insecure-registry`.
- `image rm` removes the name you gave, and the image only when that was its last name.
- With containerd, `image save` and `image push` first get back the layers that containerd dropped after unpacking.

Other:

- `stop --schedule=30m` replaces any previous timer for the profile. Use `stop --cancel-scheduled` to cancel it.
  A delay of `0s` stops the cluster immediately. Negative delays are rejected.
- Completion offers values, such as profiles, addons, nodes and versions, and passes on to the completion of kubectl.
- `config defaults kubernetes-version` also lists versions that are newer than the default.
