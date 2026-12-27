import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { Engine, type NodeContainerOptions } from "../src/oci/engine.js";
import { silentLogger } from "../src/util/log.js";
import { Sandbox, profileLabels } from "./helpers/sandbox.js";

const engineOf = (box: Sandbox, env: NodeJS.ProcessEnv = {}): Engine => new Engine("docker", { ...box.env, ...env }, silentLogger, undefined);
const node: NodeContainerOptions = {
  name: "demo", profile: "demo", image: "kicbase:1", role: "control-plane", network: "demo", ip: "192.168.49.2", memoryMegabytes: 3072, cpus: 2, volumes: ["/src:/dst:ro"], publish: ["80:80"], ports: [22, 8443], listenAddress: "", environment: { A: "b c" }, gpus: "",
};

describe("subnet checks without host interfaces", { skip: process.platform === "win32" }, () => {
  it("warns and still rejects overlaps with engine networks when access is denied", async (t) => {
    await using box = await Sandbox.create({ networks: { old: { subnet: "192.168.49.0/24" } } });
    const denied = Object.assign(new Error("uv_interface_addresses"), { code: "ERR_SYSTEM_ERROR", errno: os.constants.errno.EPERM });
    t.mock.method(os, "networkInterfaces", () => { throw denied; });
    const warnings: string[] = [];
    const engine = new Engine("docker", box.env, silentLogger, undefined, false, { warnOnce: (message) => warnings.push(message) });
    await assert.rejects(engine.ensureNetwork("demo", { subnet: "192.168.49.0/24" }), { code: "IF_DEDICATED_NETWORK", message: /overlaps/ });
    assert.match(warnings[0]!, /Only docker networks/);
    assert.deepEqual(Object.keys((await box.docker()).networks), ["old"]);
  });

  it("does not create a network if both inventories are unavailable", async (t) => {
    await using box = await Sandbox.create({ rules: [{ match: "^network ls", status: 1, stderr: "engine unavailable" }] });
    t.mock.method(os, "networkInterfaces", () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
    await assert.rejects(engineOf(box).ensureNetwork("demo"), /engine unavailable/);
    assert.deepEqual((await box.docker()).networks, {});
  });

  it("propagates unrelated system errors", async (t) => {
    await using box = await Sandbox.create();
    const failure = Object.assign(new Error("no memory"), { code: "ERR_SYSTEM_ERROR", errno: os.constants.errno.ENOMEM });
    t.mock.method(os, "networkInterfaces", () => { throw failure; });
    await assert.rejects(engineOf(box).ensureNetwork("demo"), failure);
    assert.deepEqual((await box.docker()).networks, {});
  });
});

describe("the container engine", { skip: process.platform === "win32" && "the fake docker is a script", concurrency: true }, () => {
  it("starts a node with all it needs", async () => {
    await using box = await Sandbox.create();
    const engine = engineOf(box);
    await engine.createNode(node);
    const { containers } = await box.docker();
    const made = containers["demo"]!;
    assert.equal(made.image, "kicbase:1");
    assert.deepEqual(made.labels, { ...profileLabels("demo"), "role.minikube.sigs.k8s.io": "control-plane", "mode.minikube.sigs.k8s.io": "demo" });
    const { options = {} } = made;
    assert.deepEqual([options["--memory"], options["--memory-swap"], options["--cpus"], options["--volume"], options["--publish"], options["-e"]], [["3072mb"], ["3072mb"], ["2"], ["demo:/var", "/src:/dst:ro"], ["80:80", "127.0.0.1::22", "127.0.0.1::8443"], ["container=docker", "A=b c"]]);
    assert.deepEqual([await engine.state("demo"), await engine.state("other"), await engine.publishedPort("demo", 8443)], ["running", "missing", 32770]);
    await assert.rejects(engine.publishedPort("demo", 1), { code: "DRV_PORT_FORWARD" });
    await assert.rejects(engine.createNode(node), { code: "GUEST_PROVISION", message: /already in use/ });
  });

  it("leaves out limits that the engine cannot keep", async () => {
    await using box = await Sandbox.create({ info: { MemoryLimit: false, SwapLimit: false, CpuCfsQuota: false, CpuCfsPeriod: false } });
    await engineOf(box).createNode(node);
    const options = (await box.docker()).containers["demo"]?.options ?? {};
    assert.deepEqual([options["--memory"], options["--cpus"]], [undefined, undefined]);
  });

  it("explains why a node does not start", async () => {
    await using box = await Sandbox.create();
    const cases = [["Range of CPUs is from 0.01 to 1.00", "RSRC_INSUFFICIENT_CORES"], ["no space left on device", "RSRC_DOCKER_STORAGE"], ["Address already in use", "GUEST_PROVISION"]] as const;
    for (const [stderr, code] of cases) {
      await box.setDocker({ rules: [{ match: "^run ", stderr, status: 125 }] });
      await assert.rejects(engineOf(box).createNode(node), { code }, stderr);
    }
    await box.setDocker({ containers: { demo: { status: "exited", labels: {}, ip: "", ports: {} } }, rules: [{ match: "^run ", stdout: "id" }, { match: "^logs ", stdout: "Failed to mount cgroup" }] });
    await assert.rejects(engineOf(box).createNode(node), { code: "GUEST_PROVISION_CONTAINER_EXITED", message: /Failed to mount cgroup/ });
  });

  it("finds a subnet that is free", async () => {
    await using box = await Sandbox.create({ networks: { old: { subnet: "192.168.49.0/24" }, wide: { subnet: "192.168.56.0/21" }, six: { subnet: "fd00::/64" } }, busySubnets: ["192.168.67.0/24"] });
    const engine = engineOf(box);
    // 58 is part of 56/21, and the engine refuses 67.
    assert.equal((await engine.ensureNetwork("demo")).cidr, "192.168.76.0/24");
    assert.equal((await engine.ensureNetwork("demo")).cidr, "192.168.76.0/24");
    assert.deepEqual((await box.docker()).networks["demo"]?.labels, profileLabels("demo"));
    assert.equal((await engine.ensureNetwork("chosen", { subnet: "10.9.8.0/24" })).gateway, "10.9.8.1");
    assert.equal((await engine.ensureNetwork("static", { staticIp: "10.9.7.77" })).cidr, "10.9.7.0/24");
    await assert.rejects(engine.ensureNetwork("clash", { subnet: "10.9.8.0/24" }), { code: "IF_DEDICATED_NETWORK", message: /overlaps 10\.9\.8\.0\/24/ });
  });

  it("removes only what minikube made", async () => {
    const container = { status: "running", ip: "", ports: {} };
    await using box = await Sandbox.create({ containers: { mine: { ...container, labels: profileLabels("mine") }, frozen: { ...container, status: "paused", labels: profileLabels("mine") }, database: { ...container, labels: {} } } });
    const engine = engineOf(box);
    await engine.removeNode("mine");
    await engine.removeNode("frozen");
    await engine.removeNode("missing");
    await assert.rejects(engine.removeNode("database"), { code: "GUEST_DELETION", message: /not made by minikube/ });
    assert.deepEqual(Object.keys((await box.docker()).containers), ["database"]);
  });

  it("knows when only forwarded ports reach the nodes", async () => {
    await using box = await Sandbox.create();
    assert.equal(await engineOf(box, { DOCKER_HOST: "tcp://10.0.0.5:2376" }).needsPortForward(), true);
    assert.equal(engineOf(box, { DOCKER_HOST: "tcp://10.0.0.5:2376" }).daemonHost(), "10.0.0.5");
    assert.equal(engineOf(box, { DOCKER_HOST: "ssh://me@far" }).daemonHost(), "far");
    assert.equal(engineOf(box).daemonHost(), "127.0.0.1");
    if (process.platform === "linux") {
      assert.equal(await engineOf(box).needsPortForward(), false);
      await box.setDocker({ info: { OperatingSystem: "Docker Desktop" } });
      assert.equal(await engineOf(box).needsPortForward(), true);
    }
  });

  it("finds the images for nodes, with names that the engine takes", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const images = [`echo:1@${digest}`, "kicbase/stable:v0.0.51@<none>", `gcr.io/k8s-minikube/kicbase:v0.0.51@${digest}`, "gcr.io/k8s-minikube/kicbase:<none>@", `gcr.io/k8s-minikube/kicbase:<none>@${digest}`];
    await using box = await Sandbox.create({ images });
    assert.deepEqual(await engineOf(box).nodeImages(), ["kicbase/stable:v0.0.51", images[2], `gcr.io/k8s-minikube/kicbase@${digest}`]);
  });

  it("does not take a name for a network that the engine reads as something else", async () => {
    await using box = await Sandbox.create();
    for (const name of ["host", "pod", "none"]) await assert.rejects(engineOf(box).ensureNetwork(name), { code: "MK_USAGE" }, name);
  });

  it("reuses only the volumes of the same profile", async () => {
    await using box = await Sandbox.create({ volumes: { mine: { labels: profileLabels("demo") }, foreign: { labels: profileLabels("other") }, unrelated: {} } });
    const engine = engineOf(box);
    await engine.ensureVolume("mine", "demo");
    for (const name of ["foreign", "unrelated"]) await assert.rejects(engine.ensureVolume(name, "demo"), { code: "MK_USAGE" });
    assert.deepEqual((await box.docker()).volumes, { mine: { labels: profileLabels("demo") }, foreign: { labels: profileLabels("other") }, unrelated: {} });
  });

  it("is content with a volume that is there", async () => {
    await using box = await Sandbox.create({ volumes: { demo: { labels: profileLabels("demo") } }, rules: [{ match: "^volume create .* demo$", stderr: "Error: volume with name demo already exists: volume already exists", status: 125 }, { match: "^volume create", stderr: "disk full", status: 1 }] });
    await engineOf(box).ensureVolume("demo", "demo");
    await assert.rejects(engineOf(box).ensureVolume("other", "other"), { code: "GUEST_PROVISION", message: /disk full/ });
  });

  it("tells when the engine is missing or does not answer", async () => {
    await using box = await Sandbox.create({ rules: [{ match: "^(system|info)", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", status: 1 }] });
    await assert.rejects(engineOf(box).info(), { code: "DRV_DOCKER_NOT_RUNNING" });
    assert.equal(engineOf(box, { PATH: "/nowhere" }).isInstalled(), false);
    await assert.rejects(engineOf(box, { PATH: "/nowhere" }).info(), { code: "PROVIDER_NOT_FOUND" });
  });
});
