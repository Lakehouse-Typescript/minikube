import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Minikube, type Cluster, type ContainerRuntime, type DriverName, type StartOptions } from "../../src/index.js";

// These tests make real clusters. Settings by environment variables:
//   MINIKUBE_HOME          keeps downloads for the next run (default: a new folder)
//   MINIKUBE_TEST_DRIVER   docker (default) or podman
//   MINIKUBE_TEST_RUNTIME  containerd (default), crio or docker
//   MINIKUBE_TEST_IMAGE    image of the nodes (default: that of the package)

/** A folder that goes away with the process. */
export const folder = mkdtempSync(join(tmpdir(), "minikube-ts-live-"));
process.once("exit", () => { rmSync(folder, { recursive: true, force: true }); });

/** Where the clusters are kept. */
export const home = process.env["MINIKUBE_HOME"] ?? folder;
/** The kubeconfig of the tests. The one of the user is left alone. */
export const kubeconfig = join(folder, "kubeconfig");

/** Options for every cluster. */
export const settings: StartOptions = {
  driver: (process.env["MINIKUBE_TEST_DRIVER"] ?? "docker") as DriverName,
  containerRuntime: (process.env["MINIKUBE_TEST_RUNTIME"] ?? "containerd") as ContainerRuntime,
  baseImage: process.env["MINIKUBE_TEST_IMAGE"],
  memory: 2200,
  // The administrator has to say that running containers with all rights is fine.
  force: process.getuid?.() === 0,
};

/** The library, with a home and a kubeconfig for tests. */
export const minikube = new Minikube({ home, kubeconfig });

/**
 * Makes the build context of a web server that needs no download: CoreDNS, which runs in every cluster, answers
 * `OK` on its health port.
 */
export async function buildContext(cluster: Cluster, path: string): Promise<string> {
  await mkdir(path);
  await writeFile(join(path, "Dockerfile"), 'FROM scratch\nCOPY coredns Corefile /\nENTRYPOINT ["/coredns", "-conf", "/Corefile"]\n');
  await writeFile(join(path, "Corefile"), ".:5353 {\n  health :8080\n}\n");
  await cluster.kubectl(["rollout", "status", "deployment/coredns", "-n", "kube-system", "--timeout=180s"]);
  await using file = await open(join(path, "coredns"), "w", 0o755);
  await cluster.exec(["bash", "-c", "cat /proc/$(pgrep -xo coredns)/exe"], { onStdout: (chunk) => file.writeFile(chunk) });
  return path;
}

/** A deployment of the web server, and a service for it. */
export function manifest(name: string, image: string, type = "ClusterIP"): string {
  return JSON.stringify({
    apiVersion: "v1", kind: "List", items: [
      {
        apiVersion: "apps/v1", kind: "Deployment", metadata: { name },
        spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: "web", image, imagePullPolicy: "Never", ports: [{ containerPort: 8080 }] }] } } },
      },
      { apiVersion: "v1", kind: "Service", metadata: { name }, spec: { type, selector: { app: name }, ports: [{ port: 80, targetPort: 8080 }] } },
    ],
  });
}
