import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { describe, it } from "node:test";
import { Minikube, isMinikubeError, type ProgressEvent } from "../src/index.js";
import { FakeCluster } from "./helpers/api-server.js";
import { Sandbox, profileLabels } from "./helpers/sandbox.js";

const posix = { skip: process.platform === "win32" && "the fake docker is a script", concurrency: true };
const make = (box: Sandbox, events: ProgressEvent[] = []): Minikube => new Minikube({ home: box.path, env: box.env, onProgress: (event) => events.push(event) });

describe("a cluster", posix, () => {
  it("tells what it is made of and how it is", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { nodes: 2, changes: { Addons: { "storage-provisioner": true, "default-storageclass": false } } });
    const cluster = await make(box).cluster("demo");
    const node = { controlPlane: true, worker: true, ip: "127.0.0.1" };
    assert.deepEqual(await cluster.info(), {
      name: "demo", driver: "docker", containerRuntime: "containerd", kubernetesVersion: "v1.37.0", cpus: 2, memory: fake.config.Memory, addons: ["storage-provisioner"], nodes: [{ name: "demo", ...node }, { name: "demo-m02", ...node, controlPlane: false }],
    });
    assert.deepEqual(await cluster.status(), {
      condition: "running", kubeconfig: true,
      nodes: [{ name: "demo", ...node, host: "running", kubelet: "running", apiServer: "running" }, { name: "demo-m02", ...node, controlPlane: false, host: "running", kubelet: "running" }],
    });
    const state = await box.docker();
    state.containers["demo-m02"]!.status = "exited";
    await box.setDocker(state);
    assert.equal((await cluster.status()).condition, "degraded");
    state.containers["demo"]!.status = "exited";
    await box.setDocker(state);
    assert.equal((await cluster.status()).condition, "stopped");
    await box.setDocker({});
    assert.equal((await cluster.status()).condition, "missing");
  });

  it("has the same state on the command line, with the exit codes of the original", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { name: "demo" });
    assert.deepEqual(await box.cli(["status", "-p", "demo"]), { status: 0, stderr: "", stdout: "demo\ntype: Control Plane\nhost: Running\nkubelet: Running\napiserver: Running\nkubeconfig: Configured\n\n" });
    const json = await box.cli(["status", "-p", "demo", "-o", "json"]);
    assert.deepEqual(JSON.parse(json.stdout), { Name: "demo", Host: "Running", Kubelet: "Running", APIServer: "Running", Kubeconfig: "Configured", Worker: false });
    assert.equal((await box.cli(["status", "-p", "demo", "--format", "{{.Host}}/{{.APIServer}}"])).stdout, "Running/Running");
    await fake[Symbol.asyncDispose]();
    const state = await box.docker();
    state.containers["demo"]!.status = "exited";
    await box.setDocker(state);
    const { status, stdout } = await box.cli(["status", "-p", "demo"]);
    assert.equal(status, 7);
    assert.match(stdout, /^host: Stopped\nkubelet: Stopped\napiserver: Stopped\nkubeconfig: Stopped$/m);
  });

  it("runs programs, reads and writes files, and uses kubectl in a node", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { nodes: 2 });
    const state = await box.docker();
    state.rules.push({ match: "^exec .* cat -- /etc/hostname$", stdout: "demo" }, { match: "^exec .* cat -- /missing$", stderr: "cat: /missing: No such file or directory", status: 1 }, { match: "^exec .* false$", stderr: "bad", status: 3 }, { match: "kubectl .*get pods", stdout: "pods" });
    await box.setDocker(state);
    const cluster = await make(box).cluster(fake.config.Name);
    assert.equal(await cluster.readFile("/etc/hostname"), "demo\n");
    assert.equal(await cluster.readFile("/missing"), undefined);
    await assert.rejects(cluster.exec(["false"]), { code: "MK_COMMAND", status: 3 });
    assert.equal((await cluster.exec(["false"], { allowFailure: true, node: "m02", user: "docker", environment: { A: "1" } })).status, 3);
    assert.deepEqual((await box.dockerCalls()).at(-1), ["exec", "--privileged", "--user", "docker", "-e", "A=1", "demo-m02", "false"]);
    assert.equal((await cluster.kubectl(["get", "pods"])).stdout, "pods\n");
    await assert.rejects(cluster.writeFile("relative", ""), { code: "MK_USAGE" });
    await assert.rejects(cluster.exec(["true"], { node: "m09" }), { code: "GUEST_NODE_RETRIEVE" });
  });

  it("gives other clients what they need", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box);
    const cluster = await make(box).cluster("demo");
    const { server, ca } = await cluster.connection();
    assert.equal(server, `https://127.0.0.1:${fake.port}`);
    assert.match(ca, /BEGIN CERTIFICATE/);
    assert.match(await cluster.kubeconfig(), /certificate-authority-data: /);
  });

  it("shows its services and opens them", async () => {
    await using box = await Sandbox.create();
    const metadata = { name: "web", namespace: "default" };
    await using fake = await FakeCluster.create(box, { routes: { "GET /api/v1/namespaces/default/pods": { items: [{ metadata, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } }] } } });
    const service = { metadata, spec: { type: "NodePort", clusterIP: "10.96.7.7", selector: { app: "web" }, ports: [{ name: "http", port: fake.port, nodePort: fake.port }] } };
    Object.assign(fake.routes, { "GET /api/v1/services": { items: [service] }, "GET /api/v1/namespaces/default/services/web": service });
    const cluster = await make(box).cluster("demo");
    assert.deepEqual(await cluster.services.list(), [{ namespace: "default", name: "web", type: "NodePort", clusterIp: "10.96.7.7", ports: [{ name: `http/${fake.port}`, port: fake.port, protocol: "TCP", nodePort: fake.port, url: process.platform === "linux" ? `http://127.0.0.1:${fake.port}` : undefined }] }], "nodes have an address of their own only on Linux");
    await using open = await cluster.services.open("web", { https: true });
    assert.match(open.urls[0]!, /^https:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(fake.requests.some(({ line }) => line === "GET /api/v1/namespaces/default/pods?labelSelector=app%3Dweb"));
    await assert.rejects(cluster.services.get("other", { wait: 0 }), { code: "SVC_NOT_FOUND" });
  });

  it("stops, and leaves the kubeconfig without its context", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { nodes: 2 });
    const events: ProgressEvent[] = [];
    const cluster = await make(box, events).cluster(fake.config.Name);
    await cluster.stop();
    assert.deepEqual(Object.values((await box.docker()).containers).map(({ status }) => status), ["exited", "exited"]);
    assert.doesNotMatch(await readFile(box.join("kubeconfig"), "utf8"), /demo/);
    assert.deepEqual(events.at(-1), { type: "step", operation: "stop", step: "Done", index: 2, total: 2, style: "stopped", message: "2 nodes stopped." });
    await assert.rejects(cluster.kubectl(["get", "pods"]), { code: "GUEST_NOT_RUNNING" });
  });

  it("is deleted with all that belongs to it, and nothing else", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { nodes: 2 });
    const state = await box.docker();
    const other = { status: "running", labels: profileLabels("other"), ip: "", ports: {} };
    await box.setDocker({ ...state, containers: { ...state.containers, other, database: { ...other, labels: {} } }, volumes: { ...state.volumes, data: {} } });
    const minikube = make(box);
    assert.equal(await minikube.delete(fake.config.Name), true);
    const left = await box.docker();
    assert.deepEqual([Object.keys(left.containers), Object.keys(left.volumes), Object.keys(left.networks)], [["other", "database"], ["data"], []]);
    assert.deepEqual(await minikube.clusters(), []);
    assert.equal(await minikube.delete("demo"), false);
    await assert.rejects(stat(box.home("profiles/demo")), { code: "ENOENT" });
    await assert.rejects(minikube.delete("../x"), { code: "MK_USAGE" });
  });

  it("keeps its profile when it cannot be deleted, so that this can be tried again", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box);
    const state = await box.docker();
    await box.setDocker({ ...state, rules: [...state.rules, { match: "^rm ", stderr: "device or resource busy", status: 1 }] });
    const minikube = make(box);
    await assert.rejects(minikube.delete("demo"), { code: "GUEST_DELETION", message: /device or resource busy/ });
    assert.equal((await minikube.clusters())[0]?.name, fake.config.Name);
    await box.setDocker(state);
    assert.equal(await minikube.delete("demo"), true);
  });
});

describe("minikube as a library", posix, () => {
  it("finds clusters, and says when there is none", async () => {
    await using box = await Sandbox.create();
    const minikube = make(box);
    assert.deepEqual(await minikube.clusters(), []);
    await assert.rejects(minikube.cluster("nope"), (error) => isMinikubeError(error, "MK_USAGE_NO_PROFILE") && error.exitCode === 85);
    assert.deepEqual((await minikube.drivers()).map(({ driver, installed, healthy }) => [driver, installed, healthy]), [["docker", true, true], ["podman", false, false]]);
  });

  it("makes nothing in a dry run", async () => {
    await using box = await Sandbox.create();
    const minikube = make(box);
    await minikube.start({ name: "demo", dryRun: true, driver: "docker", force: true, memory: 3072 });
    assert.deepEqual((await box.docker()).containers, {});
    assert.deepEqual(await minikube.clusters(), []);
  });

  it("stops when the signal aborts", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box);
    const cluster = await make(box).cluster(fake.config.Name);
    await assert.rejects(cluster.exec(["true"], { signal: AbortSignal.abort() }), { code: "MK_INTERRUPTED" });
    const minikube = new Minikube({ home: box.path, env: box.env, signal: AbortSignal.abort() });
    await assert.rejects(minikube.start({ name: "other", driver: "docker", force: true }), { code: "MK_INTERRUPTED" });
  });

  it("cleans up a temporary cluster that does not start", async () => {
    await using box = await Sandbox.create({ rules: [{ match: "^(run|pull) ", stderr: "no space left on device", status: 125 }] });
    const minikube = make(box);
    await assert.rejects(minikube.startTemporary({ driver: "docker", noKubernetes: true, force: true, memory: 3072, baseImage: "local:1" }));
    assert.deepEqual(await minikube.clusters(), []);
    const { networks, volumes } = await box.docker();
    assert.deepEqual([networks, volumes], [{}, {}]);
  });
});
