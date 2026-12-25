import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { parseExtraConfig, parseWait, planCluster, suggestMemory, type Plan, type StartOptions } from "../src/cluster/options.js";
import { assignAddresses } from "../src/cluster/provision.js";
import { parseNetwork } from "../src/util/net.js";
import type { ClusterConfig } from "../src/config/types.js";
import { Engine } from "../src/oci/engine.js";
import { CallbackReporter, type ProgressEvent } from "../src/output/reporter.js";
import { silentLogger } from "../src/util/log.js";
import { DEFAULT_KUBERNETES_VERSION } from "../src/version.js";
import { Sandbox } from "./helpers/sandbox.js";

describe("the plan for a cluster", { skip: process.platform === "win32" && "the fake docker is a script" }, () => {
  let box: Sandbox;
  let engine: Engine;
  const events: ProgressEvent[] = [];
  before(async () => {
    box = await Sandbox.create({ info: { MemTotal: 16 * 1024 ** 3, NCPU: 8 } });
    engine = new Engine("docker", box.env, silentLogger, undefined);
  });
  after(() => box[Symbol.asyncDispose]());

  const plan = (options: StartOptions, existing?: ClusterConfig): Promise<Plan> => {
    events.length = 0;
    return planCluster({ name: "demo", options, existing, engine, report: new CallbackReporter((event) => events.push(event)), env: {} });
  };
  const warnings = (): string => events.filter(({ type }) => type === "warning").map((event) => (event as { message: string }).message).join("\n");

  it("has the defaults of the original", async () => {
    const { config, exists } = await plan({ memory: 4096 });
    assert.equal(exists, false);
    assert.deepEqual([config.Name, config.Driver, config.CPUs, config.Memory, config.DiskSize, config.APIServerPort, config.MultiNodeRequested], ["demo", "docker", 2, 4096, 20_000, 8443, false]);
    assert.deepEqual([config.KubernetesConfig.KubernetesVersion, config.KubernetesConfig.ContainerRuntime, config.KubernetesConfig.ServiceCIDR, config.KubernetesConfig.DNSDomain], [DEFAULT_KUBERNETES_VERSION, "containerd", "10.96.0.0/12", "cluster.local"]);
    assert.deepEqual(config.Nodes, [{ Name: "", IP: "", Port: 8443, KubernetesVersion: DEFAULT_KUBERNETES_VERSION, ContainerRuntime: "containerd", ControlPlane: true, Worker: true }]);
  });

  it("makes several control planes only for high availability", async () => {
    const shape = ({ config }: Plan): string => config.Nodes.map(({ Name, ControlPlane }) => `${Name || "first"}${ControlPlane ? "+" : ""}`).join(" ");
    assert.equal(shape(await plan({ nodes: 3 })), "first+ m02 m03");
    assert.equal(shape(await plan({ ha: true })), "first+ m02+ m03+");
    assert.equal(shape(await plan({ ha: true, nodes: 5 })), "first+ m02+ m03+ m04 m05");
    await assert.rejects(plan({ ha: true, nodes: 2 }), { code: "MK_USAGE", message: /require 3 or more/ });
    for (const nodes of [0, -1, 1.5, Number.NaN]) await assert.rejects(plan({ nodes }), { code: "MK_USAGE" }, String(nodes));
  });

  it("reserves the gateway, broadcast address and HA endpoint before provisioning", async () => {
    const subnet = "10.1.2.0/29";
    for (const options of [
      { subnet, nodes: 6 }, { subnet, nodes: 5, ha: true }, { subnet: "10.1.2.0/30", nodes: 2 },
      { staticIp: "10.1.2.254", nodes: 2 }, { staticIp: "10.1.2.252", ha: true },
      { nodes: Number.MAX_SAFE_INTEGER }, { serviceCidr: "10.244.128.0/20" }, { subnet: "192.168.0.0/15" },
    ]) await assert.rejects(plan(options), { code: "MK_USAGE" }, JSON.stringify(options));
    const { config } = await plan({ subnet, nodes: 4, ha: true });
    assignAddresses(config, parseNetwork(subnet));
    assert.deepEqual(config.Nodes.map((node) => node.IP), ["10.1.2.2", "10.1.2.3", "10.1.2.4", "10.1.2.5"]);
    assert.equal(config.KubernetesConfig.APIServerHAVIP, "10.1.2.6");
    for (const last of [0, 1, 3, 6, 7]) {
      config.Nodes[0]!.IP = `10.1.2.${last}`;
      assert.throws(() => assignAddresses(config, parseNetwork(subnet)), { code: "GUEST_NODE_ADD" });
    }
    const single = await plan({ staticIp: "10.1.2.254" });
    assignAddresses(single.config, parseNetwork("10.1.2.0/24"));
    assert.equal(single.config.Nodes[0]?.IP, "10.1.2.254");
  });

  it("takes sizes in many forms", async () => {
    const { config } = await plan({ cpus: "4", memory: "4g", diskSize: "30g", waitTimeout: "10m", certExpiration: 86_400_000 });
    assert.deepEqual([config.CPUs, config.Memory, config.DiskSize, config.StartHostTimeout, config.CertExpiration], [4, 4096, 30_720, 600e9, 86_400e9]);
    assert.deepEqual([(await plan({ cpus: "max" })).config.CPUs, (await plan({ cpus: "no-limit", memory: "no-limit" })).config.Memory, (await plan({ memory: "max" })).config.Memory], [8, 0, 16_384]);
  });

  it("refuses what cannot work, unless it is forced", async () => {
    const cases: [StartOptions, string][] = [
      [{ cpus: 1 }, "RSRC_INSUFFICIENT_CORES"], [{ cpus: 9 }, "RSRC_INSUFFICIENT_CORES"], [{ memory: 1000 }, "RSRC_INSUFFICIENT_REQ_MEMORY"], [{ memory: "9999g" }, "RSRC_OVER_ALLOC_MEM"], [{ diskSize: "1g" }, "MK_USAGE"], [{ kubernetesVersion: "v1.27.0" }, "K8S_OLD_UNSUPPORTED"],
    ];
    for (const [options, code] of cases) {
      await assert.rejects(plan(options), { code }, JSON.stringify(options));
      await plan({ ...options, force: true });
      assert.notEqual(warnings(), "", JSON.stringify(options));
    }
  });

  it("refuses values that are wrong, also when it is forced", async () => {
    const cases: [StartOptions, string][] = [
      [{ cpus: "x" }, "MK_USAGE"], [{ cpus: -1 }, "MK_USAGE"], [{ memory: "lots" }, "MK_USAGE"], [{ containerRuntime: "rkt" as "docker" }, "MK_USAGE"], [{ kubernetesVersion: "nonsense" }, "MK_USAGE"], [{ kubernetesVersion: "v1.10.0" }, "K8S_OLD_UNSUPPORTED"],
      [{ apiServerPort: 70_000 }, "MK_USAGE"], [{ apiServerIps: ["x"] }, "MK_USAGE"], [{ serviceCidr: "10.96.0.0" }, "MK_USAGE"], [{ subnet: "8.8.8.0/24" }, "MK_USAGE"], [{ staticIp: "8.8.8.8" }, "MK_USAGE"], [{ staticIp: "192.168.200.1" }, "MK_USAGE"],
      [{ listenAddress: "nowhere" }, "MK_USAGE"], [{ ports: ["x:80"] }, "MK_USAGE"], [{ mount: "/a" }, "MK_USAGE"], [{ registryMirror: ["mirror"] }, "MK_USAGE"], [{ cni: "nope" }, "HOST_PATH_MISSING"], [{ featureGates: "A" }, "MK_USAGE"], [{ extraConfig: ["a=b"] }, "MK_USAGE"],
      [{ waitTimeout: 0 }, "MK_USAGE"], [{ wait: "nothing" as "all" }, "MK_USAGE"], [{ gpus: "all" }, "MK_USAGE"], [{ noKubernetes: true, kubernetesVersion: "v1.37.0" }, "MK_USAGE"], [{ noKubernetes: true, addons: ["ingress"] }, "MK_USAGE"],
    ];
    for (const [options, code] of cases) await assert.rejects(plan({ ...options, force: true }), { code }, JSON.stringify(options));
  });

  it("keeps the settings of a cluster that exists, and warns about those that stay", async () => {
    const { config: first } = await plan({ memory: 4096, containerRuntime: "containerd", kubernetesVersion: "v1.36.0", nodes: 2, extraConfig: ["kubelet.max-pods=50"], apiServerNames: ["demo.test"] });
    const { config: same, exists } = await plan({}, first);
    assert.equal(exists, true);
    assert.deepEqual(same, first);
    const { config: changed } = await plan({ memory: 8192, cpus: 4, kubernetesVersion: "v1.37.0" }, first);
    assert.deepEqual([changed.Memory, changed.CPUs, changed.KubernetesConfig.KubernetesVersion, changed.Nodes.map(({ KubernetesVersion }) => KubernetesVersion)], [4096, 2, "v1.37.0", ["v1.37.0", "v1.37.0"]]);
    assert.match(warnings(), /cannot change the memory size[^]*cannot change the CPUs/);
    await assert.rejects(plan({ kubernetesVersion: "v1.35.0" }, first), { code: "K8S_DOWNGRADE_UNSUPPORTED" });
    assert.equal(first.KubernetesConfig.KubernetesVersion, "v1.36.0");
  });

  it("suggests memory as the original does", () => {
    const cases: [number, number, number, number][] = [[2048, 0, 1, 2048], [4096, 0, 1, 3072], [16_384, 0, 1, 4000], [65_536, 0, 1, 6144], [65_536, 4096, 1, 4048], [16_384, 0, 3, 3072], [16_384, 2048, 1, 2048]];
    for (const [system, container, nodes, expected] of cases) assert.equal(suggestMemory(system, container, nodes), expected, `${system}/${container}/${nodes}`);
  });

  it("reads settings for the parts of Kubernetes", () => {
    assert.deepEqual(parseExtraConfig(["kubelet.a=1", "apiserver.x-y=a=b,c", "kubelet.a=2"]), [{ Component: "kubelet", Key: "a", Value: "2" }, { Component: "apiserver", Key: "x-y", Value: "a=b,c" }]);
    for (const entry of ["kubelet", "kubelet.a", "nope.a=1", "kubeadm.nope=1", "kubelet.a=1\nb: 2"]) assert.throws(() => parseExtraConfig([entry]), { code: "MK_USAGE" }, entry);
    assert.deepEqual(parseWait(["apiserver"]).apiserver, true);
    assert.equal(Object.values(parseWait("none")).some(Boolean), false);
    assert.equal(Object.values(parseWait("all")).every(Boolean), true);
  });
});
