# Library

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

```ts
import { Minikube } from "minikube";

const minikube = new Minikube();
```

`Minikube` makes and finds clusters. `Cluster` reads the current profile on each call. The CLI and library take turns
when starting, stopping, pausing, deleting or changing nodes in the same profile. Separate profiles can run in parallel.

- [Settings](#settings)
- [Start, find and delete](#start-find-and-delete)
- [Look at a cluster](#look-at-a-cluster)
- [Kubernetes objects](#kubernetes-objects)
- [Images](#images)
- [Services](#services)
- [Nodes and addons](#nodes-and-addons)
- [Files and programs in a node](#files-and-programs-in-a-node)
- [Progress](#progress)
- [Cancel](#cancel)
- [Errors](#errors)
- [Test suites](#test-suites)

## Settings

```ts
import { Minikube } from "minikube";

const minikube = new Minikube({
  home: "/var/tmp/clusters", // default: $MINIKUBE_HOME, else your home folder
  kubeconfig: "/var/tmp/clusters/kubeconfig", // default: $KUBECONFIG, else ~/.kube/config
  env: { ...process.env, DOCKER_HOST: "ssh://build@server" },
});
```

## Start, find and delete

```ts
import { Minikube } from "minikube";

const minikube = new Minikube();
const cluster = await minikube.start({
  name: "demo",
  nodes: 3,
  kubernetesVersion: "v1.37.0",
  containerRuntime: "crio",
  cpus: 4,
  memory: "4g",
  addons: ["metrics-server"],
  extraConfig: ["kubelet.max-pods=150"],
});

const same = await minikube.cluster("demo"); // rejects when there is no such cluster
const all = await minikube.clusters();

await same.stop();
await same.start({ kubernetesVersion: "v1.38.0" }); // an upgrade; everything else stays as it was
await cluster.delete(); // false when it was gone already
console.log(all.map(({ name }) => name));
```

`start` resolves when the cluster is ready to use. `minikube.download({ kubernetesVersion })` gets everything that a start needs, for
a computer that will run offline.

Use `await cluster.stopAfter("30m")` to schedule a stop. Each cluster has one timer. A new schedule replaces the old one
once it is saved. `await cluster.cancelStop()` returns `true` if it cancelled a pending stop. Once the cluster starts stopping,
cancellation waits for it to finish and returns `false`.

## Look at a cluster

```ts
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
const { condition, nodes } = await cluster.status();
if (condition === "degraded") console.log(nodes.filter((node) => node.kubelet !== "running"));

const { kubernetesVersion, containerRuntime } = await cluster.info();
for (const { name, text } of await cluster.problems()) console.log(name, text);
console.log(kubernetesVersion, containerRuntime);
```

`condition` is `running`, `paused`, `stopped`, `degraded` or `missing`.

## Kubernetes objects

`kubectl` runs in the cluster, in the version that fits. This computer needs none.

```ts
import { readFile } from "node:fs/promises";
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
await cluster.apply(await readFile("deployment.yaml", "utf8"), { namespace: "shop" });
await cluster.kubectl(["rollout", "status", "deployment/shop", "-n", "shop", "--timeout=60s"]);

const { stdout } = await cluster.kubectl(["get", "pods", "-n", "shop", "-o", "json"]);
const pods = JSON.parse(stdout) as { items: { metadata: { name: string } }[] };
console.log(pods.items.map(({ metadata }) => metadata.name));
```

For a Kubernetes client, `connection()` gives the address and the certificates, and `kubeconfig()` the text of a file with both.

## Images

```ts
import { Minikube } from "minikube";

const { images } = await new Minikube().cluster("demo");
await images.build({ source: ".", file: "deploy/Dockerfile", tag: "app:dev", onOutput: (chunk) => process.stdout.write(chunk) });
await images.load("postgres:18"); // from Docker on this computer, or else from its registry
await images.save("app:dev", "app.tar");
```

`build` and `load` give an image to all nodes. With `node: "m02"`, `build` works on that one only.

Set `imagePullPolicy` to `Never` or `IfNotPresent` for images with the tag `latest`, or Kubernetes tries to download them.

## Services

```ts
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
{
  await using web = await cluster.services.open("web", { namespace: "shop", wait: 60_000 });
  const page = await fetch(web.urls[0]!);
  console.log(page.status);
} // closed here

await using tunnel = await cluster.tunnel({ bindAddress: "127.0.0.1" });
console.log(tunnel.status);
```

`open` works for services of every type and on every operating system. Services of type NodePort also have a `url` in
`cluster.services.list()` where the nodes can be reached directly, which is so on Linux.

For a Kubernetes ServiceList you already have, call `describeServices` with a reachable node IP.
It uses the same formatting as the cluster API, including brackets around IPv6 addresses.
Cluster list calls follow continuation pages and retain the label selector.

```ts
import { describeServices } from "minikube";

const serviceList = {
  items: [{
    metadata: { namespace: "sales", name: "receipts" },
    spec: { type: "NodePort", ports: [{ name: "http", port: 80, nodePort: 31080 }] },
  }],
};
const services = describeServices(serviceList, { nodeIp: "2001:db8::7" });
const urls = services.flatMap(service => service.ports.flatMap(port => port.url ? [port.url] : []));
```

## Nodes and addons

```ts
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
const { name } = await cluster.nodes.add();
await cluster.nodes.stop(name);
await cluster.nodes.start("m02"); // name, short name or number
await cluster.nodes.delete(name);

await cluster.addons.enable("ingress");
console.log((await cluster.addons.list()).filter(({ enabled }) => enabled));
```

`minikube.start({ ha: true })` makes three control planes behind one address.

## Files and programs in a node

```ts
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
await cluster.writeFile("/etc/app/settings.json", "{}", { mode: 0o600 });
const { status, stdout } = await cluster.exec(["ls", "/etc/app"], { node: "m02", allowFailure: true });
console.log(status, stdout);

await using mount = await cluster.mount({ source: "./data", target: "/data" });
console.log(mount.target);
```

Arguments go directly to the program, bypassing shell expansion.

## Progress

```ts
import { Minikube } from "minikube";

const minikube = new Minikube({
  onProgress: (event) => {
    if (event.type === "step") console.log(`${event.index}/${event.total} ${event.message}`);
    if (event.type === "download") console.log(`${event.artifact}: ${event.received} of ${event.total ?? "?"} bytes`);
    if (event.type === "warning") console.warn(event.message);
  },
});
await minikube.start({ name: "demo" });
```

The library itself prints nothing.

## Cancel

Every operation takes a `signal`, and the constructor takes one for all operations.

```ts
import { Minikube, isMinikubeError } from "minikube";

const minikube = new Minikube();
try {
  await minikube.start({ name: "demo", signal: AbortSignal.timeout(180_000) });
} catch (error) {
  if (!isMinikubeError(error, "MK_INTERRUPTED")) throw error;
  await minikube.delete("demo");
}
```

## Errors

Everything that goes wrong is a `MinikubeError` with a `code`, which stays the same between versions, a message, often an `advice`,
and the `exitCode` that the command line would end with.

```ts
import { CommandError, Minikube, isMinikubeError } from "minikube";

const minikube = new Minikube();
try {
  const cluster = await minikube.cluster("demo");
  await cluster.kubectl(["get", "pod", "nope"]);
} catch (error) {
  if (error instanceof CommandError) console.error(error.status, error.stderr);
  else if (isMinikubeError(error, "MK_USAGE_NO_PROFILE", "GUEST_NOT_RUNNING")) console.error(error.message, error.advice);
  else throw error;
}
```

`ERRORS` describes all codes.

## Test suites

`startTemporary()` picks a unique name and preserves the current kubeconfig context. For a custom name, choose one
that is free in both the minikube home and the kubeconfig. Use `start({ dryRun: true })` to check options and
`download()` to prepare the cache. A temporary cluster always performs a full start.

With `await using`, cleanup runs even after cancellation. If cleanup needs a retry, the error includes the profile name
and the command to run. Reusing a name after deletion gives the new cluster its own lifetime.

Making a cluster takes a while, so a test suite usually shares one and gives each test a namespace of its own.

```ts
import { after, before, describe, it } from "node:test";
import { Minikube, type TemporaryCluster } from "minikube";

describe("the operator", () => {
  let cluster: TemporaryCluster;
  let dispose: (() => Promise<void>) | undefined;
  before(async () => {
    cluster = await new Minikube().startTemporary();
    dispose = () => cluster[Symbol.asyncDispose]();
    await cluster.images.build({ source: ".", tag: "operator:test" });
  });
  after(() => dispose?.());

  it("runs", async () => {
    await cluster.kubectl(["create", "namespace", "one"]);
  });
});
```

On GitHub Actions this works on the `ubuntu` runners without further steps. Keep `~/.minikube/cache` between runs to save the download.
