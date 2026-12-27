import assert from "node:assert/strict";
import { readFile, stat, symlink } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Minikube } from "../src/index.js";
import { MinikubeHome } from "../src/config/home.js";
import { ProfileStore } from "../src/config/profiles.js";
import { poll } from "../src/util/async.js";
import { run } from "../src/util/exec.js";
import { clusterFixture, nodeFixture } from "./helpers/cluster.js";
import { Sandbox, profileLabels } from "./helpers/sandbox.js";

const posix = { skip: process.platform === "win32" && "the fake docker is a script", concurrency: 4 };
const client = (box: Sandbox): Minikube => new Minikube({ home: box.path, env: box.env });
const labels = profileLabels("demo");
const node = { status: "exited", labels, ip: "", ports: {} };
const otherContext = "current-context: demo\ncontexts: [{name: demo, context: {cluster: work, user: me}}]\n";

async function profile(box: Sandbox): Promise<void> {
  await new ProfileStore(new MinikubeHome(box.path)).save(clusterFixture({ Name: "demo", Driver: "docker", Nodes: [nodeFixture()] }));
}

describe("cluster cleanup", posix, () => {
  it("keeps the only profile when purge names another one", async () => {
    await using box = await Sandbox.create();
    await profile(box);
    const result = await box.cli(["delete", "-p", "typo", "--purge"]);
    assert.equal(result.status, 14);
    assert.match(result.stderr, /demo/);
    assert.equal((await client(box).cluster("demo")).name, "demo");
    assert.deepEqual(await box.dockerCalls(), []);
  });

  it("leaves an unrelated context and machine alone for an absent profile", async () => {
    await using box = await Sandbox.create();
    const path = await box.write("kubeconfig", otherContext);
    const machine = await box.write(".minikube/machines/demo/config.json", "other");
    assert.equal(await client(box).delete("demo"), false);
    assert.equal(await readFile(path, "utf8"), otherContext);
    assert.equal(await readFile(machine, "utf8"), "other");
  });

  it("counts orphaned volumes and networks and requires both ownership labels", async () => {
    const unrelated = { labels: { "name.minikube.sigs.k8s.io": "demo" } };
    for (const kind of ["volumes", "networks"] as const) {
      await using box = await Sandbox.create({ [kind]: { owned: { labels }, unrelated } });
      assert.equal(await client(box).delete("demo"), true);
      assert.deepEqual((await box.docker())[kind], { unrelated });
      assert.equal(await client(box).delete("demo"), false);
    }
  });

  it("keeps the profile and machine files when the engine cannot list resources", async () => {
    for (const command of ["ps", "volume ls", "network ls"]) {
      await using box = await Sandbox.create({ rules: [{ match: "^" + command, status: 1, stderr: "engine unavailable" }] });
      await profile(box);
      const file = await box.write(".minikube/machines/demo/config.json", "saved");
      await assert.rejects(client(box).delete("demo"), { code: "GUEST_DELETION", message: /engine unavailable/ });
      assert.equal(await readFile(file, "utf8"), "saved");
      await client(box).cluster("demo");
    }
  });

  it("keeps a profile when its driver is missing or its kubeconfig needs repair", async () => {
    await using box = await Sandbox.create();
    await profile(box);
    const missing = new Minikube({ home: box.path, env: { ...box.env, PATH: box.join("missing") } });
    await assert.rejects(missing.delete("demo"), { code: "GUEST_DELETION" });
    await box.write("kubeconfig", "bad: yaml: value");
    await assert.rejects(client(box).delete("demo"), { code: "HOST_KUBECONFIG_UPDATE" });
    await client(box).cluster("demo");
    await box.write("kubeconfig", "");
    assert.equal(await client(box).delete("demo"), true);
  });

  it("keeps a replacement container from a different profile", async () => {
    await using box = await Sandbox.create({ containers: { demo: { ...node, labels: profileLabels("other") } } });
    await profile(box);
    await assert.rejects(client(box).delete("demo"), { code: "GUEST_DELETION" });
    assert.ok((await box.docker()).containers.demo);
    await client(box).cluster("demo");
  });

  for (const driver of ["docker", "podman"] as const) {
    it(`preserves workers, mounts and scheduled stops when ${driver} reports a different control plane owner`, async () => {
      await using box = await Sandbox.create({ containers: {
        demo: { ...node, status: "running", labels: profileLabels("other") },
        "demo-m02": { ...node, status: "running" },
      } });
      if (driver === "podman") await symlink(box.join("bin", "docker"), box.join("bin", "podman"));
      const schedule = { InitiationTime: 1700000000, Duration: 3600000000000 };
      const store = new ProfileStore(new MinikubeHome(box.path));
      await store.save(clusterFixture({
        Name: "demo", Driver: driver, ScheduledStop: schedule,
        Nodes: [nodeFixture(), nodeFixture({ Name: "m02", ControlPlane: false })],
      }));
      const pid = await box.write(".minikube/profiles/demo/pid", "");
      const mount = await box.write(".minikube/profiles/demo/.mount-process", "");
      const cluster = await new Minikube({ home: box.path, env: box.env, rootless: true }).cluster("demo");
      await assert.rejects(cluster.stop(), { code: "GUEST_NOT_RUNNING", message: /demo/ });
      assert.deepEqual((await store.require("demo")).ScheduledStop, schedule);
      assert.equal(await readFile(pid, "utf8"), "");
      assert.equal(await readFile(mount, "utf8"), "");
      assert.equal((await box.docker()).containers["demo-m02"]?.status, "running");
      assert.ok((await box.dockerCalls()).every((args) => args.includes("inspect")));

      const state = await box.docker();
      await box.write("docker.json", JSON.stringify({ ...state, containers: { ...state.containers, demo: { ...node, status: "running" } } }));
      await cluster.stop();
      assert.deepEqual((await box.dockerCalls()).filter(([command]) => command === "stop").map((args) => args.at(-1)), ["demo-m02", "demo"]);
      assert.equal((await store.require("demo")).ScheduledStop, null);
      await assert.rejects(stat(pid), { code: "ENOENT" });
      await assert.rejects(stat(mount), { code: "ENOENT" });
    });
  }

  it("keeps the worker running if the engine loses contact during inspection", async () => {
    await using box = await Sandbox.create({
      containers: { "demo-m02": { ...node, status: "running" } },
      rules: [{ match: "^container inspect demo ", status: 1, stderr: "connection refused" }],
    });
    await new ProfileStore(new MinikubeHome(box.path)).save(clusterFixture({
      Name: "demo", Driver: "docker", Nodes: [nodeFixture(), nodeFixture({ Name: "m02", ControlPlane: false })],
    }));
    const cluster = await client(box).cluster("demo");
    await assert.rejects(cluster.stop(), { code: "DRV_DOCKER_NOT_RUNNING" });
    assert.equal((await box.docker()).containers["demo-m02"]?.status, "running");
    assert.ok((await box.dockerCalls()).every((args) => args.includes("inspect")));
  });

  it("checks all running nodes before pausing or resuming a cluster", async () => {
    await using box = await Sandbox.create({ containers: {
      demo: { ...node, status: "running" },
      "demo-m02": { ...node, status: "running", labels: profileLabels("other") },
    } });
    await new ProfileStore(new MinikubeHome(box.path)).save(clusterFixture({
      Name: "demo", Driver: "docker", Nodes: [nodeFixture(), nodeFixture({ Name: "m02", ControlPlane: false })],
    }));
    const cluster = await client(box).cluster("demo");
    await assert.rejects(cluster.pause(), { code: "GUEST_NOT_RUNNING", message: /demo-m02/ });
    await assert.rejects(cluster.unpause(), { code: "GUEST_NOT_RUNNING", message: /demo-m02/ });
    await assert.rejects(cluster.nodes.start("m02"), { code: "GUEST_NOT_RUNNING" });
    assert.ok((await box.dockerCalls()).every(([command]) => command !== "exec"));
  });

  it("keeps a worker in the profile while its volume is busy and retries cleanly", async () => {
    await using box = await Sandbox.create({
      containers: { "demo-m02": node },
      volumes: { "demo-m02": { labels } },
      rules: [{ match: "^volume rm ", status: 1, stderr: "volume busy" }],
    });
    const store = new ProfileStore(new MinikubeHome(box.path));
    await store.save(clusterFixture({
      Name: "demo", Nodes: [nodeFixture(), nodeFixture({ Name: "m02", ControlPlane: false })],
      KubernetesConfig: { KubernetesVersion: "v0.0.0" },
    }));
    const cluster = await client(box).cluster("demo");
    await assert.rejects(cluster.nodes.delete("m02"), /volume busy/);
    assert.equal((await cluster.nodes.list()).length, 2);
    await box.setDocker({ ...await box.docker(), rules: [] });
    await cluster.nodes.delete("m02");
    assert.equal((await cluster.nodes.list()).length, 1);
    assert.deepEqual((await box.docker()).volumes, {});
  });

  it("honors cancellation before touching profile files", async () => {
    await using box = await Sandbox.create();
    await profile(box);
    const log = await box.write(".minikube/profiles/demo/events.json", "previous");
    await assert.rejects(client(box).delete("demo", { signal: AbortSignal.abort() }), { code: "MK_INTERRUPTED" });
    assert.equal(await readFile(log, "utf8"), "previous");
    assert.deepEqual(await box.dockerCalls(), []);
  });
});

describe("scheduled stops", posix, () => {
  const schedule = { InitiationTime: 1700000000, Duration: 3600000000000 };

  async function scheduled(box: Sandbox) {
    const store = new ProfileStore(new MinikubeHome(box.path));
    await store.save(clusterFixture({ Name: "demo", Driver: "docker", Nodes: [nodeFixture()], ScheduledStop: schedule }));
    await box.write(".minikube/profiles/demo/pid", "1");
    return client(box).cluster("demo");
  }

  it("lets only one of several simultaneous cancellations claim the schedule", async () => {
    await using box = await Sandbox.create();
    const cluster = await scheduled(box);
    const results = await Promise.all(Array.from({ length: 5 }, () => cluster.cancelStop()));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await cluster.config()).ScheduledStop, null);
    await assert.rejects(stat(box.home("profiles/demo/pid")), { code: "ENOENT" });
  });

  it("preserves the timer on abort or failure to start a replacement", async () => {
    await using box = await Sandbox.create();
    const cluster = await scheduled(box);
    const signal = AbortSignal.abort();
    await assert.rejects(cluster.cancelStop({ signal }), { code: "MK_INTERRUPTED" });
    await assert.rejects(cluster.stopAfter("1s", { signal }), { code: "MK_INTERRUPTED" });
    await box.write(".minikube/logs", "not a directory");
    await assert.rejects(cluster.stopAfter("1s"), { code: "EEXIST" });
    assert.deepEqual((await cluster.config()).ScheduledStop, schedule);
    assert.equal(await readFile(box.home("profiles/demo/pid"), "utf8"), "1");
  });

  it("ignores a timer that wakes up after another one has taken its place", async () => {
    await using box = await Sandbox.create({ containers: { demo: { ...node, status: "running" } } });
    const cluster = await scheduled(box);
    const helper = fileURLToPath(new URL("../src/cluster/minikube-scheduled-stop.ts", import.meta.url));
    await run(process.execPath, ["--import", import.meta.resolve("tsx"), helper, box.path, "demo", "1", "false"], { env: box.env });
    assert.deepEqual(await box.dockerCalls(), []);
    assert.deepEqual((await cluster.config()).ScheduledStop, schedule);
    assert.equal(await readFile(box.home("profiles/demo/pid"), "utf8"), "1");
  });

  it("runs the active timer with the same rootless Podman setting", async () => {
    await using box = await Sandbox.create({ containers: { demo: { ...node, status: "running" } } });
    await symlink(box.join("bin", "docker"), box.join("bin", "podman"));
    const store = new ProfileStore(new MinikubeHome(box.path));
    await store.save(clusterFixture({ Name: "demo", Driver: "podman", Nodes: [nodeFixture()] }));
    const cluster = await new Minikube({ home: box.path, env: box.env, rootless: true }).cluster("demo");
    await cluster.stopAfter(1);
    await poll(async () => (await box.docker()).containers.demo?.status === "exited" ? true : undefined,
      { timeout: 30_000, onTimeout: () => new Error("scheduled stop did not run") });
    await store.withLock("demo", undefined, async () => {
      assert.equal((await cluster.config()).ScheduledStop, null);
      await assert.rejects(stat(box.home("profiles/demo/pid")), { code: "ENOENT" });
    });
  });

  it("rejects a negative CLI delay without stopping the cluster", async () => {
    await using box = await Sandbox.create({ containers: { demo: { ...node, status: "running" } } });
    await profile(box);
    const result = await box.cli(["stop", "-p", "demo", "--schedule=-1s"]);
    assert.equal(result.status, 14);
    assert.deepEqual(await box.dockerCalls(), []);
  });
});

const settings = { name: "demo", driver: "docker", force: true, memory: 3072, noKubernetes: true, baseImage: "local:1" } as const;

describe("temporary clusters", posix, () => {
  it("rejects modes that create no cluster and keeps failed validation out of profile lists", async () => {
    await using box = await Sandbox.create();
    const api = client(box);
    await assert.rejects(api.startTemporary({ ...settings, dryRun: true }), { code: "MK_USAGE" });
    await assert.rejects(api.startTemporary({ ...settings, downloadOnly: true }), { code: "MK_USAGE" });
    await assert.rejects(api.start({ ...settings, nodes: 0 }), { code: "MK_USAGE" });
    await assert.rejects(stat(box.home("profiles/demo")), { code: "ENOENT" });
  });

  it("checks names before starting and leaves an existing kubeconfig intact", async () => {
    await using box = await Sandbox.create();
    const path = await box.write("kubeconfig", otherContext);
    await assert.rejects(client(box).startTemporary(settings), { code: "MK_USAGE" });
    assert.equal(await readFile(path, "utf8"), otherContext);
    assert.deepEqual(await box.dockerCalls(), []);
  });

  it("checks worker names against existing profiles before provisioning", async () => {
    await using box = await Sandbox.create();
    const file = await box.write(".minikube/profiles/demo-m02/config.json", "existing");
    await assert.rejects(client(box).start({ ...settings, nodes: 2 }), { code: "MK_USAGE", message: /demo-m02/ });
    assert.equal(await readFile(file, "utf8"), "existing");
    assert.deepEqual((await box.docker()).networks, {});
  });

  it("leaves existing resources alone when startup cannot claim the name", async () => {
    await using box = await Sandbox.create({ containers: { demo: node }, volumes: { demo: { labels } } });
    await assert.rejects(client(box).startTemporary(settings), { code: "MK_USAGE" });
    assert.deepEqual((await box.docker()).containers, { demo: node });
    assert.deepEqual((await box.docker()).volumes, { demo: { labels } });
    await assert.rejects(stat(box.home("profiles/demo")), { code: "ENOENT" });
  });

  it("serializes simultaneous starts and disposes only its own instance", async () => {
    await using box = await Sandbox.create({ images: ["local:1"] });
    const api = client(box);
    const results = await Promise.allSettled([api.startTemporary({ ...settings, keepContext: false }), api.startTemporary({ ...settings, keepContext: false })]);
    const started = results.find((result) => result.status === "fulfilled");
    assert.ok(started, JSON.stringify(results));
    const failed = results.find((result) => result.status === "rejected");
    assert.ok(failed);
    assert.match(String(failed.reason), /already in use/);
    const cluster = started.value;
    assert.equal((await cluster.config()).KeepContext, true);
    assert.equal((await cluster.status()).condition, "running");
    await cluster.stop();
    assert.equal((await cluster.status()).condition, "stopped");
    await cluster.start({ force: true });
    assert.equal((await cluster.status()).condition, "running");
    await cluster[Symbol.asyncDispose]();
    assert.deepEqual(await api.clusters(), []);
    await profile(box);
    assert.equal(await cluster.delete(), false);
    await cluster[Symbol.asyncDispose]();
    await api.cluster("demo");
  });

  it("rolls back on cancellation even after saving the profile", async () => {
    await using box = await Sandbox.create({ images: ["local:1"] });
    const controller = new AbortController();
    const api = new Minikube({ home: box.path, env: box.env, signal: controller.signal, onProgress(event) {
      if (event.type === "step" && event.step === "Creating Container") controller.abort();
    } });
    await assert.rejects(api.startTemporary(settings), { code: "MK_INTERRUPTED" });
    assert.deepEqual((await box.docker()).networks, {});
    await assert.rejects(stat(box.home("profiles/demo")), { code: "ENOENT" });
  });

  it("reports rollback failures and keeps enough state to retry", async () => {
    await using box = await Sandbox.create({ images: ["local:1"], rules: [
      { match: "^run ", stderr: "no space left on device", status: 125 },
      { match: "^volume rm ", stderr: "volume busy", status: 1 },
    ] });
    await assert.rejects(client(box).startTemporary(settings), { code: "GUEST_DELETION", message: /no space left.*volume busy/s });
    await client(box).cluster("demo");
    await box.setDocker({ ...await box.docker(), rules: [] });
    assert.equal(await client(box).delete("demo"), true);
  });

  it("cleans up after container creation fails on a multi-node start", async () => {
    await using box = await Sandbox.create({ images: ["local:1"], rules: [{ match: "^run .*--name demo ", stderr: "no space left on device", status: 125 }] });
    await assert.rejects(client(box).startTemporary({ ...settings, nodes: 2, network: "custom" }), { code: "RSRC_DOCKER_STORAGE" });
    const { networks, volumes, containers } = await box.docker();
    assert.deepEqual([networks, volumes, containers], [{}, {}, {}]);
    await assert.rejects(stat(box.home("profiles/demo")), { code: "ENOENT" });
    await assert.rejects(stat(box.home("machines/demo-m02")), { code: "ENOENT" });
  });
});
