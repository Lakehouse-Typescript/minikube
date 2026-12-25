import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildContext, folder, home, kubeconfig, manifest, minikube, settings } from "./common.js";

const PROGRAM = fileURLToPath(new URL("../../bin/minikube.js", import.meta.url));
const NAME = `cli-${process.pid}`;

/** Runs the command line and gives back what it prints. Any exit code but the expected one is a failure. */
async function cli(words: readonly string[], options: { status?: number; input?: string } = {}): Promise<string> {
  const child = spawn(process.execPath, [PROGRAM, ...words], { env: { ...process.env, MINIKUBE_HOME: home, KUBECONFIG: kubeconfig, MINIKUBE_PROFILE: NAME }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(options.input ?? "");
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const status = await new Promise((resolve, reject) => { child.once("error", reject).once("close", resolve); });
  assert.equal(status, options.status ?? 0, `minikube ${words.join(" ")}\n${stdout}${stderr}`);
  return stdout;
}

const start = (...words: string[]): Promise<string> => cli(["start", `--driver=${settings.driver}`, `--container-runtime=${settings.containerRuntime}`, "--memory=2200", ...(settings.baseImage ? [`--base-image=${settings.baseImage}`] : []), ...(settings.force ? ["--force"] : []), ...words]);

describe("the command line with a real cluster", () => {
  let output: string;
  before(async () => { output = await start("--nodes=2", "--kubernetes-version=v1.36.0"); });
  after(async () => {
    if ((await minikube.clusters()).some(({ name }) => name === NAME)) await minikube.delete(NAME);
  });

  it("starts two nodes with an older Kubernetes", async () => {
    assert.match(output, /Done! kubectl is now configured to use/);
    const nodes = await cli(["kubectl", "--", "get", "nodes"]);
    assert.equal(nodes.match(/ Ready .* v1\.36\.0/g)?.length, 2, nodes);
    assert.match(await cli(["status"]), /host: Running\nkubelet: Running\napiserver: Running\nkubeconfig: Configured/);
    assert.match(await cli(["profile", "list"]), new RegExp(`${NAME} .*v1\\.36\\.0 .*OK`));
  });

  it("builds an image on all nodes, and gives the address of its service", async () => {
    const context = await buildContext(await minikube.cluster(NAME), join(folder, "cli-context"));
    await cli(["image", "build", "--all", "-t", "web:1", context]);
    await cli(["kubectl", "--", "apply", "-f", "-"], { input: manifest("web", "web:1", "NodePort") });
    const url = (await cli(["service", "web", "--url", "--wait=120"])).trim();
    assert.match(url, /^http:\/\/[\d.]+:\d+$/);
    // Where the nodes cannot be reached, the command stays in the foreground and this line is not reached.
    assert.equal(await (await fetch(`${url}/health`)).text(), "OK");
  });

  it("upgrades Kubernetes and keeps the images of the user", async () => {
    await start("--kubernetes-version=v1.37.0");
    const nodes = await cli(["kubectl", "--", "get", "nodes"]);
    assert.equal(nodes.match(/ Ready .* v1\.37\.0/g)?.length, 2, nodes);
    assert.match(await cli(["image", "ls"]), /web:1/);
    await cli(["kubectl", "--", "rollout", "status", "deployment/web", "--timeout=120s"]);
  });

  it("copies files and runs commands with their exit code", async () => {
    const file = join(folder, "note");
    await writeFile(file, "note\n");
    await cli(["cp", file, `${NAME}-m02:/home/docker/note`]);
    assert.equal(await cli(["ssh", "-n", "m02", "--", "cat", "/home/docker/note"]), "note\n");
    await cli(["ssh", "--", "exit 3"], { status: 3 });
  });

  it("enables and disables addons", async () => {
    await cli(["addons", "disable", "storage-provisioner"]);
    assert.match(await cli(["addons", "list"]), /storage-provisioner +│ [^│]+ │ disabled/);
    await cli(["addons", "enable", "storage-provisioner"]);
  });

  it("stops one node, all nodes, and deletes them", async () => {
    await cli(["node", "stop", "m02"]);
    await cli(["status"], { status: 7 });
    await cli(["node", "start", "m02"]);
    await cli(["stop"]);
    await cli(["status"], { status: 7 });
    await cli(["delete"]);
    await cli(["status"], { status: 85 });
  });
});
