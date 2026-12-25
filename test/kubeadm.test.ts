import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { kubeadmConfig, kubeletFlags, splitFeatureGates } from "../src/bootstrap/config.js";
import { Context } from "../src/cluster/context.js";
import { makeBootstrapper } from "../src/cluster/start.js";
import { MinikubeHome } from "../src/config/home.js";
import { KubeClient } from "../src/kube/client.js";
import { CallbackReporter } from "../src/output/reporter.js";
import { silentLogger } from "../src/util/log.js";
import type { ClusterConfig, ContainerRuntime, ExtraOption, NodeConfig } from "../src/config/types.js";
import { isMinikubeError } from "../src/errors.js";
import { clusterFixture, nodeFixture } from "./helpers/cluster.js";

// These files are test data of the original minikube, so they show what it writes.
const fixtures = fileURLToPath(new URL("fixtures/kubeadm/", import.meta.url));
const SOCKETS: Record<ContainerRuntime, string> = { docker: "/var/run/dockershim.sock", containerd: "/run/containerd/containerd.sock", crio: "/var/run/crio/crio.sock" };

const extra: ExtraOption[] = [
  { Component: "apiserver", Key: "fail-no-swap", Value: "true" },
  { Component: "controller-manager", Key: "kube-api-burst", Value: "32" },
  { Component: "scheduler", Key: "scheduler-name", Value: "mini-scheduler" },
  { Component: "kubeadm", Key: "ignore-preflight-errors", Value: "true" },
  { Component: "kubeadm", Key: "dry-run", Value: "true" },
  { Component: "kube-proxy", Key: "mode", Value: "iptables" },
];

const cases: Record<string, { runtime: ContainerRuntime; config?: Partial<ClusterConfig["KubernetesConfig"]>; node?: Partial<NodeConfig> }> = {
  default: { runtime: "docker" },
  containerd: { runtime: "containerd" },
  crio: { runtime: "crio" },
  options: { runtime: "docker", config: { ExtraOptions: extra } },
  "crio-options-gates": { runtime: "crio", config: { ExtraOptions: extra, FeatureGates: "a=b" } },
  "containerd-api-port": { runtime: "containerd", node: { Port: 12345 } },
  "containerd-pod-network-cidr": { runtime: "containerd", config: { ExtraOptions: [{ Component: "kubeadm", Key: "pod-network-cidr", Value: "192.168.32.0/20" }] } },
  "image-repository": { runtime: "docker", config: { ImageRepository: "test/repo" } },
  "etcd-extra-args": { runtime: "docker", config: { ExtraOptions: [{ Component: "etcd", Key: "listen-metrics-urls", Value: "http://0.0.0.0:2381" }] } },
  dns: { runtime: "docker", config: { DNSDomain: "minikube.local" } },
};

describe("kubeadm configuration", () => {
  for (const folder of readdirSync(fixtures)) {
    for (const file of readdirSync(`${fixtures}/${folder}`)) {
      const name = basename(file, ".yaml");
      it(`matches the original for ${folder} with ${name}`, async () => {
        const { runtime, config, node } = cases[name]!;
        const cluster = clusterFixture({ KubernetesConfig: { DNSDomain: "", ...config, ContainerRuntime: runtime, KubernetesVersion: `${folder}.0` } });
        const actual = await kubeadmConfig(cluster, nodeFixture({ Name: "mk", ...node }), { socket: SOCKETS[runtime], cgroupDriver: "systemd", cgroupVersion: 2 });
        assert.equal(actual, readFileSync(`${fixtures}/${folder}/${file}`, "utf8"));
      });
    }
  }

  it("puts feature gates of kubeadm below featureGates", async () => {
    const cluster = clusterFixture({ KubernetesConfig: { FeatureGates: "PublicKeysECDSA=true,Other=false" } });
    const text = await kubeadmConfig(cluster, nodeFixture(), { socket: "/run/containerd/containerd.sock", cgroupDriver: "cgroupfs", cgroupVersion: 1 });
    const [, configuration] = parseAllDocuments(text).map((document) => (document as { toJS(): unknown }).toJS()) as Record<string, unknown>[];
    assert.deepEqual(configuration!["featureGates"], { PublicKeysECDSA: true });
  });

  it("lets the kubelet run on old control groups, with either driver", async () => {
    for (const cgroupDriver of ["systemd", "cgroupfs"] as const) {
      const text = await kubeadmConfig(clusterFixture(), nodeFixture(), { socket: "/s", cgroupDriver, cgroupVersion: 1 });
      assert.match(text, /^failCgroupV1: false$/m);
    }
  });

  it("escapes values that hold quotes", async () => {
    for (const version of ["v1.30.0", "v1.37.0"]) {
      const cluster = clusterFixture({ KubernetesConfig: { KubernetesVersion: version, ExtraOptions: [{ Component: "apiserver", Key: "x", Value: 'a"b\\c' }] } });
      const text = await kubeadmConfig(cluster, nodeFixture(), { socket: "/s", cgroupDriver: "cgroupfs", cgroupVersion: 1 });
      assert.match(JSON.stringify(parseAllDocuments(text).map((document) => (document as { toJS(): unknown }).toJS())), /a\\"b\\\\c/);
    }
  });

  it("splits feature gates and refuses broken ones", () => {
    assert.deepEqual(splitFeatureGates("A=true, B=false"), { kubeadm: {}, components: "A=true,B=false" });
    assert.throws(() => splitFeatureGates("A"), (error) => isMinikubeError(error, "MK_USAGE"));
    assert.throws(() => splitFeatureGates("PublicKeysECDSA=maybe"), (error) => isMinikubeError(error, "MK_USAGE"));
  });

  it("gives the kubelet its options", () => {
    const cluster = clusterFixture({ KubernetesConfig: { ExtraOptions: [{ Component: "kubelet", Key: "max-pods", Value: "50" }, { Component: "kubelet", Key: "hairpin-mode", Value: "none" }] } });
    const flags = kubeletFlags(cluster, nodeFixture({ Name: "m02", IP: "192.168.49.3", ControlPlane: false }), { socket: "/s", cgroupDriver: "cgroupfs", cgroupVersion: 1 });
    assert.equal(flags["max-pods"], "50");
    assert.equal(flags["hostname-override"], "mk-m02");
    assert.equal(flags["node-ip"], "192.168.49.3");
    assert.equal(flags["hairpin-mode"], undefined);
  });
});

describe("control plane upgrades", () => {
  it("writes both sets of static pods before starting kubelet and preserves etcd on failure", async () => {
    const config = clusterFixture({ Driver: "docker", Nodes: [nodeFixture()] });
    const context = new Context({ home: new MinikubeHome("."), env: {}, report: new CallbackReporter(undefined), logger: silentLogger });
    const bootstrapper = makeBootstrapper(context, config, { cgroupDriver: "systemd", cgroupVersion: 2 });
    const runner = context.runner(config);
    const client = new KubeClient({ host: "localhost", port: 8443, ca: "" });
    const scripts: string[] = [];
    runner.script = (script) => {
      scripts.push(script);
      if (script.includes("init phase")) return Promise.reject(new Error("failed to write manifests"));
      if (script.includes("reset --force")) return Promise.reject(new Error("unexpected reset"));
      return Promise.resolve({ status: script.includes("diff -q") ? 1 : 0, stdout: script.includes("etcd/member") ? "existing" : "", stderr: "" });
    };
    try {
      await assert.rejects(bootstrapper.startControlPlane(runner, context.runtime(config, runner), client), /failed to write manifests/);
    } finally {
      client.close();
    }
    const phases = scripts.join("\n");
    assert.match(phases, /init phase control-plane all[\s\S]*init phase etcd local[\s\S]*init phase kubelet-start/);
    assert.doesNotMatch(phases, /reset --force/);
  });

  it("starts anew when the first start was cut short", async () => {
    const config = clusterFixture({ Driver: "docker", Nodes: [nodeFixture()] });
    const context = new Context({ home: new MinikubeHome("."), env: {}, report: new CallbackReporter(undefined), logger: silentLogger });
    const bootstrapper = makeBootstrapper(context, config, { cgroupDriver: "systemd", cgroupVersion: 2 });
    const runner = context.runner(config);
    const client = new KubeClient({ host: "localhost", port: 8443, ca: "" });
    const scripts: string[] = [];
    runner.unpack = () => Promise.resolve();
    runner.script = (script) => {
      scripts.push(script);
      return Promise.resolve({ status: 0, stdout: script.includes("echo unfinished") ? "unfinished" : "", stderr: "" });
    };
    try {
      assert.equal(await bootstrapper.startControlPlane(runner, context.runtime(config, runner), client), "created");
    } finally {
      client.close();
    }
    assert.match(scripts.join("\n"), /kubeadm reset --force[\s\S]*touch \/var\/lib\/minikube\/\.unfinished[\s\S]*kubeadm init --config[\s\S]*rm -f \/var\/lib\/minikube\/\.unfinished/);
  });
});
