import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { addonCatalog, addonFiles, addonImages, isEnabled, listAddons } from "../src/addons/index.js";
import type { ClusterConfig } from "../src/config/types.js";
import { clusterFixture, nodeFixture } from "./helpers/cluster.js";

const expected = JSON.parse(await readFile(new URL("fixtures/addons/rendered.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;
const MINUTE = 60e9;

/** The clusters that the original minikube rendered its templates for. */
const clusters: Record<string, ClusterConfig> = {
  "containerd-137": clusterFixture({ Name: "p", AutoPauseInterval: MINUTE, Nodes: [nodeFixture({ IP: "192.168.49.2" })], KubernetesConfig: { KubernetesVersion: "v1.37.0", ContainerRuntime: "containerd" } }),
  "crio-124": clusterFixture({ Name: "p", AutoPauseInterval: MINUTE, Nodes: [nodeFixture({ IP: "192.168.49.2" })], KubernetesConfig: { KubernetesVersion: "v1.24.0", ContainerRuntime: "crio" } }),
  "docker-118": clusterFixture({ Name: "p", AutoPauseInterval: MINUTE, Nodes: [nodeFixture({ IP: "10.0.0.2", Port: 6443 })], KubernetesConfig: { KubernetesVersion: "v1.18.0", ContainerRuntime: "docker" } }),
  mirror: clusterFixture({ Name: "p", AutoPauseInterval: 1.5 * MINUTE, Nodes: [nodeFixture({ IP: "192.168.49.2" })], KubernetesConfig: {
    KubernetesVersion: "v1.37.0", ContainerRuntime: "docker", ImageRepository: "mirror.example.com/k8s", LoadBalancerStartIP: "192.168.49.100",
    LoadBalancerEndIP: "192.168.49.120", CustomIngressCert: "kube-system/mkcert", RegistryAliases: "a.test b.test",
  } }),
};

describe("addon manifests match minikube 1.39.0", { skip: process.arch !== "x64" && "the expected files are for amd64" }, async () => {
  const catalog = await addonCatalog();
  for (const [scenario, config] of Object.entries(clusters)) {
    it(scenario, async () => {
      const wrong: string[] = [];
      let checked = 0;
      for (const [name, addon] of Object.entries(catalog)) {
        const files = await addonFiles(config, addon).catch((error: unknown) => {
          wrong.push(`${name}: ${String(error)}`);
          return [];
        });
        files.forEach((file, index) => {
          const { source, template } = addon.files[index]!;
          if (!template) return;
          checked++;
          const hash = createHash("sha256").update(file.content).digest("hex");
          if (hash !== expected[scenario]![`${name}:${source}`]) wrong.push(`${name}:${source}`);
        });
      }
      assert.deepEqual(wrong, []);
      assert.equal(checked, Object.keys(expected[scenario]!).length);
    });
  }
});

describe("addons", async () => {
  const catalog = await addonCatalog();

  it("enables the default addons until the profile says otherwise", () => {
    const config = clusterFixture();
    assert.equal(isEnabled(config, "storage-provisioner", catalog["storage-provisioner"]!), true);
    assert.equal(isEnabled(config, "ingress", catalog["ingress"]!), false);
    config.Addons = { "storage-provisioner": false, ingress: true };
    assert.equal(isEnabled(config, "storage-provisioner", catalog["storage-provisioner"]!), false);
    assert.equal(isEnabled(config, "ingress", catalog["ingress"]!), true);
  });

  it("lists every addon once, in order", async () => {
    const names = (await listAddons(clusterFixture())).map((addon) => addon.name);
    assert.deepEqual(names, [...new Set(names)].sort());
    assert.equal(names.length, 40);
  });

  it("uses images and registries that were chosen for an addon", () => {
    const config = clusterFixture({ CustomAddonImages: { MetricsServer: "mine/metrics:1" }, CustomAddonRegistries: { MetricsServer: "localhost:5000" } });
    assert.deepEqual(addonImages(config, catalog["metrics-server"]!), ["localhost:5000/mine/metrics:1"]);
    assert.deepEqual(addonImages(clusterFixture({ CustomAddonImages: { MetricsServer: "mine/metrics:1" } }), catalog["metrics-server"]!), ["mine/metrics:1"]);
  });
});
