import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import type { TemporaryCluster } from "../../src/index.js";
import { buildContext, folder, kubeconfig, manifest, minikube, settings } from "./common.js";

describe("the library with a real cluster", () => {
  let cluster: TemporaryCluster;
  let dispose: (() => Promise<void>) | undefined;
  before(async () => {
    cluster = await minikube.startTemporary(settings);
    dispose = () => cluster[Symbol.asyncDispose]();
  });
  after(() => dispose?.());

  it("runs Kubernetes, and leaves the context of the user alone", async () => {
    const status = await cluster.status();
    assert.equal(status.condition, "running");
    assert.equal(status.nodes.length, 1);
    assert.match((await cluster.kubectl(["get", "nodes", "-o", "name"])).stdout, new RegExp(`^node/${cluster.name}$`, "m"));
    assert.doesNotMatch(await readFile(kubeconfig, "utf8"), new RegExp(`current-context: ${cluster.name}`));
  });

  it("builds an image, runs it and opens its service", async () => {
    await cluster.images.build({ source: await buildContext(cluster, join(folder, "context")), tag: "web:1" });
    assert.ok((await cluster.images.list()).some(({ repoTags }) => repoTags.some((tag) => tag.endsWith("web:1"))));
    await cluster.apply(manifest("web", "web:1"));
    await using web = await cluster.services.open("web", { wait: 120_000 });
    assert.equal(await (await fetch(`${web.urls[0]}/health`)).text(), "OK");
  });

  it("moves images in and out", async () => {
    const archive = join(folder, "web.tar");
    await cluster.images.save("web:1", archive);
    assert.ok((await stat(archive)).size > 1_000_000);
    await cluster.images.tag("web:1", "copy:1");
    await cluster.images.remove("copy:1");
    assert.ok(!(await cluster.images.list()).some(({ repoTags }) => repoTags.some((tag) => tag.endsWith("copy:1"))));
    await cluster.images.load(archive);
    const stream = new PassThrough().resume();
    await cluster.images.save("web:1", stream);
  });

  it("works with files and programs in the node", async () => {
    await cluster.writeFile("/tmp/a b/c.txt", "héllo", { mode: 0o600 });
    assert.equal(await cluster.readFile("/tmp/a b/c.txt"), "héllo");
    assert.equal((await cluster.exec(["stat", "-c", "%a %U", "/tmp/a b/c.txt"])).stdout, "600 root\n");
    assert.equal((await cluster.exec(["bash", "-c", "echo $X; cat"], { environment: { X: "1" }, input: "in" })).stdout, "1\nin");
  });

  it("serves the API to other programs", async () => {
    await using proxy = await cluster.proxy();
    const { gitVersion } = (await (await fetch(`http://127.0.0.1:${proxy.port}/version`)).json()) as { gitVersion: string };
    assert.equal(gitVersion, (await cluster.info()).kubernetesVersion);
    assert.match(await cluster.kubeconfig(), /client-key-data/);
  });

  it("pauses and goes on", async () => {
    assert.ok((await cluster.pause()) > 0);
    assert.equal((await cluster.status()).condition, "paused");
    await cluster.unpause();
    assert.equal((await cluster.status()).condition, "running");
  });

  it("gets another node, and loses it", async () => {
    const node = await cluster.nodes.add();
    assert.equal(node.name, `${cluster.name}-m02`);
    assert.match((await cluster.kubectl(["get", "node", node.name])).stdout, / Ready /);
    await cluster.images.build({ source: join(folder, "context"), tag: "both:1" });
    assert.match((await cluster.exec(["crictl", "images"], { node: "m02" })).stdout, /^(\S+\/)?both /m);
    await cluster.nodes.delete("m02");
    assert.equal((await cluster.kubectl(["get", "node", node.name], { allowFailure: true })).status, 1);
  });

  it("keeps everything over a stop", async () => {
    await cluster.stop();
    assert.equal((await cluster.status()).condition, "stopped");
    await cluster.start({ force: settings.force });
    await using web = await cluster.services.open("web", { wait: 120_000 });
    assert.equal(await (await fetch(`${web.urls[0]}/health`)).text(), "OK");
    assert.ok((await cluster.logs({ lines: 5 })).some(({ name }) => name === "kubelet"));
  });
});
