import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { kubeadmConfig, kubeletFlags, splitFeatureGates } from "../src/bootstrap/config.js";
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
        const actual = await kubeadmConfig(cluster, nodeFixture({ Name: "mk", ...node }), { socket: SOCKETS[runtime], cgroupDriver: "systemd" });
        assert.equal(actual, readFileSync(`${fixtures}/${folder}/${file}`, "utf8"));
      });
    }
  }

  it("puts feature gates of kubeadm below featureGates", async () => {
    const cluster = clusterFixture({ KubernetesConfig: { FeatureGates: "PublicKeysECDSA=true,Other=false" } });
    const text = await kubeadmConfig(cluster, nodeFixture(), { socket: "/run/containerd/containerd.sock", cgroupDriver: "cgroupfs" });
    const [, configuration] = parseAllDocuments(text).map((document) => (document as { toJS(): unknown }).toJS()) as Record<string, unknown>[];
    assert.deepEqual(configuration!["featureGates"], { PublicKeysECDSA: true });
  });

  it("escapes values that hold quotes", async () => {
    for (const version of ["v1.30.0", "v1.37.0"]) {
      const cluster = clusterFixture({ KubernetesConfig: { KubernetesVersion: version, ExtraOptions: [{ Component: "apiserver", Key: "x", Value: 'a"b\\c' }] } });
      const text = await kubeadmConfig(cluster, nodeFixture(), { socket: "/s", cgroupDriver: "cgroupfs" });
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
    const flags = kubeletFlags(cluster, nodeFixture({ Name: "m02", IP: "192.168.49.3", ControlPlane: false }), { socket: "/s", cgroupDriver: "cgroupfs" });
    assert.equal(flags["max-pods"], "50");
    assert.equal(flags["hostname-override"], "mk-m02");
    assert.equal(flags["node-ip"], "192.168.49.3");
    assert.equal(flags["hairpin-mode"], undefined);
  });
});
