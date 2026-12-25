import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { parse } from "yaml";
import { MinikubeHome, goArch, goOs } from "../src/config/home.js";
import { ProfileStore, isValidProfileName } from "../src/config/profiles.js";
import { SettingsStore } from "../src/config/settings.js";
import { machineName, nodeName, nodeNumber } from "../src/config/types.js";
import { Kubeconfig, embeddedKubeconfig, kubeconfigPath } from "../src/kube/kubeconfig.js";
import { clusterFixture, nodeFixture } from "./helpers/cluster.js";

let folder: string;
before(async () => { folder = await mkdtemp(join(tmpdir(), "minikube-config-")); });
after(() => rm(folder, { recursive: true, force: true }));

describe("the minikube folder", () => {
  it("is where the original has it", () => {
    assert.equal(new MinikubeHome("/x").path, resolve("/x/.minikube"));
    assert.equal(new MinikubeHome("/x/.minikube").path, resolve("/x/.minikube"));
    assert.match(new MinikubeHome().path, /\.minikube$/);
    assert.deepEqual([goArch("x64"), goArch("arm64"), goArch("riscv64"), goOs("win32"), goOs("linux")], ["amd64", "arm64", "riscv64", "windows", "linux"]);
  });

  it("names nodes as the original does", () => {
    assert.deepEqual([1, 2, 12].map(nodeName), ["", "m02", "m12"]);
    assert.deepEqual(["", "m02", "m12"].map((Name) => nodeNumber({ Name })), [1, 2, 12]);
    assert.equal(machineName({ Name: "demo" }, { Name: "m02" }), "demo-m02");
    assert.equal(machineName({ Name: "demo" }, { Name: "" }), "demo");
  });
});

describe("profiles", () => {
  const store = (name: string): ProfileStore => new ProfileStore(new MinikubeHome(join(folder, name)));

  it("come back as they were saved, with everything that newer versions add", async () => {
    const profiles = store("a");
    const config = clusterFixture({ Name: "demo", Nodes: [nodeFixture()] });
    await profiles.save({ ...config, SomethingNew: { x: 1 } } as typeof config);
    assert.deepEqual(await profiles.load("demo"), { ...config, SomethingNew: { x: 1 } });
    assert.equal(await profiles.exists("demo"), true);
    await profiles.saveNode(config, nodeFixture({ Name: "m02", IP: "1.1.1.2" }));
    await profiles.saveNode(config, nodeFixture({ Name: "m02", IP: "1.1.1.3" }));
    assert.deepEqual((await profiles.require("demo")).Nodes.map(({ IP }) => IP), ["1.1.1.1", "1.1.1.3"]);
    await assert.rejects(profiles.assertNameIsFree("demo-m02"), { code: "MK_USAGE" });
    await profiles.assertNameIsFree("demo");
    await profiles.remove("demo");
    assert.equal(await profiles.load("demo"), undefined);
  });

  it("are listed also when they are broken", async () => {
    const profiles = store("b");
    assert.deepEqual(await profiles.list(), []);
    await profiles.save(clusterFixture({ Name: "good", Nodes: [nodeFixture()] }));
    for (const [name, content] of [["broken", "{"], ["wrong", "[]"], ["old", "{\"Name\":\"old\"}"]] as const) {
      await mkdir(join(folder, "b/.minikube/profiles", name), { recursive: true });
      await writeFile(join(folder, "b/.minikube/profiles", name, "config.json"), content);
    }
    assert.deepEqual((await profiles.list()).map(({ name, config }) => [name, config !== undefined]), [["broken", false], ["good", true], ["old", false], ["wrong", false]]);
    await assert.rejects(profiles.load("broken"), { code: "HOST_CONFIG_LOAD", advice: /delete -p broken/ });
    await assert.rejects(profiles.require("missing"), { code: "MK_USAGE_NO_PROFILE", exitCode: 85 });
  });

  it("cannot have names that lead out of the folder", async () => {
    assert.deepEqual(["ab", "a-1", "a", "-a", "../x", "a/b", "a b", ""].map(isValidProfileName), [true, true, false, false, false, false, false, false]);
    for (const name of ["../..", "a/b", ""]) await assert.rejects(store("c").remove(name), { code: "MK_USAGE" });
  });
});

describe("settings", () => {
  it("are checked and kept in order", async () => {
    const home = new MinikubeHome(join(folder, "settings"));
    const settings = new SettingsStore(home);
    assert.equal(await settings.set("memory", "4g"), true);
    assert.equal(await settings.set("WantUpdateNotification", "false"), false);
    await settings.set("dns-servers", "1.1.1.1, 8.8.8.8");
    await settings.set("cpus", "max");
    assert.equal(await readFile(home.settings, "utf8"), JSON.stringify({ WantUpdateNotification: false, cpus: "max", "dns-servers": ["1.1.1.1", "8.8.8.8"], memory: "4g" }, undefined, 4));
    for (const [name, value] of [["memory", "x"], ["cpus", "0"], ["driver", "kvm2"], ["WantUpdateNotification", "maybe"], ["dns-servers", "x"], ["ReminderWaitPeriodInHours", "1.5"], ["nope", "1"], ["constructor", "1"]] as const) {
      await assert.rejects(settings.set(name, value), { code: "MK_CONFIG_SET" }, name);
    }
    await settings.unset("memory");
    assert.equal(await settings.get("memory"), undefined);
    assert.equal(await settings.get("toString"), undefined);
    await assert.rejects(settings.unset("nope"), { code: "MK_CONFIG_UNSET" });
    await settings.setCachedImages(["b", "a", "b"]);
    assert.deepEqual(await settings.cachedImages(), ["a", "b"]);
    await writeFile(home.settings, "{");
    await assert.rejects(settings.all(), { code: "HOST_CONFIG_LOAD" });
  });
});

describe("kubeconfig", () => {
  const files = { ca: "/c/ca.crt", cert: "/c/client.crt", key: "/c/client.key" };
  const existing = `# my clusters
apiVersion: v1
kind: Config
current-context: work
clusters:
- name: work
  cluster: {server: "https://work:6443", extra: kept} # do not touch
contexts:
- name: work
  context: {cluster: work, user: me}
users:
- name: me
  user:
    exec: {command: login}
`;

  it("is the first file that KUBECONFIG names", () => {
    assert.equal(kubeconfigPath({ KUBECONFIG: process.platform === "win32" ? ";C:\\a;C:\\b" : ":/a:/b" }), process.platform === "win32" ? "C:\\a" : "/a");
    assert.equal(kubeconfigPath({ HOME: "/h" }), join("/h", ".kube", "config"));
  });

  it("gets a context and loses it, while everything else stays", async () => {
    const path = join(folder, "kube", "config");
    await mkdir(join(folder, "kube"));
    await writeFile(path, existing, { mode: 0o640 });
    const kubeconfig = new Kubeconfig(path);
    await kubeconfig.set({ name: "demo", server: "https://127.0.0.1:1", namespace: "team", files });
    const text = await readFile(path, "utf8");
    assert.match(text, /# my clusters/);
    assert.match(text, /extra: kept.*# do not touch/);
    const value = parse(text) as { clusters: { name: string; cluster: { server: string } }[]; contexts: { context: { namespace?: string } }[] };
    assert.deepEqual(value.clusters.map(({ name }) => name), ["work", "demo"]);
    assert.equal(value.contexts[1]?.context.namespace, "team");
    assert.deepEqual([await kubeconfig.current(), await kubeconfig.server("demo"), await kubeconfig.server("nope")], ["demo", "https://127.0.0.1:1", undefined]);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o640);

    assert.equal(await kubeconfig.setServer("demo", "https://127.0.0.1:2"), true);
    assert.equal(await kubeconfig.setServer("demo", "https://127.0.0.1:2"), false);
    await kubeconfig.set({ name: "demo", server: "https://127.0.0.1:3", files, keepContext: true, embed: { ca: "A", cert: "B", key: "C" } });
    assert.match(await readFile(path, "utf8"), /certificate-authority-data: QQ==/);
    await kubeconfig.use("work");
    await assert.rejects(kubeconfig.use("nope"), { code: "HOST_KUBECONFIG_UPDATE" });
    assert.equal(await kubeconfig.remove("demo"), true);
    assert.equal(await kubeconfig.remove("demo"), false);
    assert.equal(await kubeconfig.current(), "work");
    assert.deepEqual(parse(await readFile(path, "utf8")), parse(existing));
  });

  it("is made when it is missing, and is not replaced when it is broken or a link", { skip: process.platform === "win32" }, async () => {
    const path = join(folder, "new", "config");
    const kubeconfig = new Kubeconfig(path);
    assert.equal(await kubeconfig.remove("demo"), false);
    await kubeconfig.set({ name: "demo", server: "https://x", files });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const link = join(folder, "link");
    await symlink(path, link);
    await new Kubeconfig(link).set({ name: "other", server: "https://y", files });
    assert.equal(await kubeconfig.server("other"), "https://y");
    await writeFile(path, "a: b: c");
    await assert.rejects(kubeconfig.set({ name: "demo", server: "https://x", files }), { code: "HOST_KUBECONFIG_UPDATE" });
    assert.equal(await readFile(path, "utf8"), "a: b: c");
  });

  it("preserves unrelated contexts and shared cluster and user entries", async () => {
    const path = join(folder, "shared");
    await writeFile(path, existing);
    const kubeconfig = new Kubeconfig(path);
    assert.equal(await kubeconfig.remove("work"), false);
    assert.equal(await readFile(path, "utf8"), existing);
    await kubeconfig.set({ name: "demo", server: "https://demo", files });
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace("contexts:", "contexts:\n  - name: alias\n    context: {cluster: demo, user: demo}"));
    assert.equal(await kubeconfig.remove("demo"), true);
    const result = parse(await readFile(path, "utf8")) as Record<string, { name: string }[]>;
    assert.deepEqual(result.contexts?.map(({ name }) => name), ["alias", "work"]);
    for (const section of ["clusters", "users"]) assert.ok(result[section]?.some(({ name }) => name === "demo"));
  });

  it("can hold the certificates itself", () => {
    const value = parse(embeddedKubeconfig("demo", "https://x", { ca: "A", cert: "B", key: "C" })) as { users: { user: Record<string, string> }[] };
    assert.deepEqual(value.users[0]?.user, { "client-certificate-data": "Qg==", "client-key-data": "Qw==" });
  });
});
