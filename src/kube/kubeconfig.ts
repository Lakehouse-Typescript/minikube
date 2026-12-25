import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Document, YAMLMap, YAMLSeq, isMap, isSeq, parseDocument } from "yaml";
import { MinikubeError, messageOf } from "../errors.js";
import { ifExists, readIfExists, withFileLock, writeFileAtomic } from "../util/fs.js";
import { MINIKUBE_VERSION } from "../version.js";

/** What a context in a kubeconfig needs. */
export interface ContextSettings {
  /** Name of the context, the cluster and the user. */
  name: string;
  server: string;
  namespace?: string | undefined;
  /** Paths of the certificates. */
  files: { ca: string; cert: string; key: string };
  /** PEM texts to put into the file in place of paths. */
  embed?: { ca: string; cert: string; key: string } | undefined;
  /** Leave the current context as it is. */
  keepContext?: boolean | undefined;
}

type Section = "clusters" | "contexts" | "users";

/** Finds the file that kubectl changes: the first one in `KUBECONFIG`, else `~/.kube/config`. */
export function kubeconfigPath(env: NodeJS.ProcessEnv): string {
  const first = (env["KUBECONFIG"] ?? "").split(delimiter).find(Boolean);
  return first ? resolve(first) : join(env["HOME"] || homedir(), ".kube", "config");
}

/** A kubeconfig file. Changes keep comments and entries that this package does not know. */
export class Kubeconfig {
  constructor(readonly path: string) {}

  private parse(text: string | undefined): Document {
    if (!text?.trim()) return new Document({ apiVersion: "v1", clusters: [], contexts: [], "current-context": "", kind: "Config", users: [] });
    const document = parseDocument(text);
    if (document.errors.length > 0 || !isMap(document.contents)) {
      throw new MinikubeError("HOST_KUBECONFIG_UPDATE", `${this.path} is not a valid kubeconfig: ${document.errors[0]?.message ?? "it holds no settings"}`, { advice: "Repair the file, or point KUBECONFIG to another one" });
    }
    return document;
  }

  private async edit(change: (document: Document) => boolean): Promise<boolean> {
    // Replacing a symbolic link would cut the link, so the file behind it is changed.
    const path = (await ifExists(realpath(this.path))) ?? this.path;
    try {
      return await withFileLock(path, async () => {
        const document = this.parse(await readIfExists(path));
        if (!change(document)) return false;
        const mode = (await ifExists(stat(path)))?.mode ?? 0o600;
        await writeFileAtomic(path, document.toString({ lineWidth: 0, flowCollectionPadding: false }), mode & 0o777);
        return true;
      });
    } catch (error) {
      if (error instanceof MinikubeError) throw error;
      throw new MinikubeError("HOST_KUBECONFIG_UPDATE", `cannot change ${this.path}: ${messageOf(error)}`, { cause: error });
    }
  }

  /** Checks every entry a temporary cluster would have to claim. */
  async hasName(name: string): Promise<boolean> {
    const document = this.parse(await readIfExists(this.path));
    return document.get("current-context") === name || (["contexts", "clusters", "users"] as const).some((section) => find(document, section, name));
  }

  /** Adds or replaces a context. */
  async set(settings: ContextSettings): Promise<void> {
    await this.edit((document) => {
      const stamp = (name: string): object[] => [{
        extension: { "last-update": new Date().toUTCString().replace("GMT", "UTC"), provider: "minikube.sigs.k8s.io", version: MINIKUBE_VERSION },
        name,
      }];
      const { files, embed, name } = settings;
      const base64 = (text: string): string => Buffer.from(text).toString("base64");
      put(document, "clusters", name, "cluster", {
        ...(embed ? { "certificate-authority-data": base64(embed.ca) } : { "certificate-authority": files.ca }),
        extensions: stamp("cluster_info"),
        server: settings.server,
      });
      put(document, "contexts", name, "context", { cluster: name, extensions: stamp("context_info"), ...(settings.namespace && { namespace: settings.namespace }), user: name });
      put(document, "users", name, "user", embed
        ? { "client-certificate-data": base64(embed.cert), "client-key-data": base64(embed.key) }
        : { "client-certificate": files.cert, "client-key": files.key });
      if (!settings.keepContext) document.set("current-context", name);
      return true;
    });
  }

  /** Removes a context with its cluster and user. */
  async remove(name: string): Promise<boolean> {
    if ((await readIfExists(this.path)) === undefined) return false;
    return this.edit((document) => {
      const context = find(document, "contexts", name);
      const extensions = context?.getIn(["context", "extensions"]);
      if (!isSeq(extensions) || !extensions.items.some((item) => isMap(item) && item.getIn(["extension", "provider"]) === "minikube.sigs.k8s.io")) return false;
      const contexts = document.get("contexts");
      if (!isSeq(contexts)) return false;
      contexts.items = contexts.items.filter((item) => item !== context);
      for (const [section, key] of [["clusters", "cluster"], ["users", "user"]] as const) {
        // Another context may share this cluster or user, even after the original context is removed.
        if (context?.getIn(["context", key]) !== name || contexts.items.some((item) => isMap(item) && item.getIn(["context", key]) === name)) continue;
        const list = document.get(section);
        if (isSeq(list)) list.items = list.items.filter((item) => !(isMap(item) && item.get("name") === name));
      }
      if (document.get("current-context") === name) document.set("current-context", "");
      return true;
    });
  }

  /** Makes a context the current one. An empty name leaves none. */
  async use(name: string): Promise<void> {
    await this.edit((document) => {
      if (name !== "" && !find(document, "contexts", name)) throw new MinikubeError("HOST_KUBECONFIG_UPDATE", `context "${name}" does not exist in ${this.path}`);
      if ((document.get("current-context") ?? "") === name) return false;
      document.set("current-context", name);
      return true;
    });
  }

  /** Changes the address of the API server of a cluster that is in the file. Gives false when nothing had to change. */
  async setServer(name: string, server: string): Promise<boolean> {
    return this.edit((document) => {
      const cluster = find(document, "clusters", name);
      if (!cluster || cluster.getIn(["cluster", "server"]) === server) return false;
      cluster.setIn(["cluster", "server"], server);
      return true;
    });
  }

  /** Name of the current context, or an empty text. */
  async current(): Promise<string> {
    const value = this.parse(await readIfExists(this.path)).get("current-context");
    return typeof value === "string" ? value : "";
  }

  /** Address of the API server of a context, or `undefined` when there is no such context. */
  async server(name: string): Promise<string | undefined> {
    const document = this.parse(await readIfExists(this.path));
    if (!find(document, "contexts", name)) return undefined;
    const server = find(document, "clusters", name)?.getIn(["cluster", "server"]);
    return typeof server === "string" ? server : undefined;
  }
}

function find(document: Document, section: Section, name: string): YAMLMap | undefined {
  const list = document.get(section);
  if (!isSeq(list)) return undefined;
  return list.items.find((item): item is YAMLMap => isMap(item) && item.get("name") === name);
}

function put(document: Document, section: Section, name: string, key: string, value: object): void {
  let list = document.get(section);
  if (!isSeq(list)) {
    list = new YAMLSeq();
    document.set(section, list);
  }
  const sequence = list as YAMLSeq;
  sequence.flow = false;
  const existing = find(document, section, name);
  if (existing) existing.set(key, document.createNode(value));
  else sequence.items.push(document.createNode({ [key]: value, name }));
}

/** Text of a kubeconfig that uses certificate files. This is what tools inside the node read. */
export function simpleKubeconfig(name: string, server: string, files: { ca: string; cert: string; key: string }): string {
  return new Document({
    apiVersion: "v1",
    clusters: [{ cluster: { "certificate-authority": files.ca, server }, name }],
    contexts: [{ context: { cluster: name, user: name }, name }],
    "current-context": name,
    kind: "Config",
    users: [{ name, user: { "client-certificate": files.cert, "client-key": files.key } }],
  }).toString();
}

/** Text of a kubeconfig that needs no other files. */
export function embeddedKubeconfig(name: string, server: string, pem: { ca: string; cert: string; key: string }): string {
  const base64 = (text: string): string => Buffer.from(text).toString("base64");
  return new Document({
    apiVersion: "v1",
    clusters: [{ cluster: { "certificate-authority-data": base64(pem.ca), server }, name }],
    contexts: [{ context: { cluster: name, user: name }, name }],
    "current-context": name,
    kind: "Config",
    users: [{ name, user: { "client-certificate-data": base64(pem.cert), "client-key-data": base64(pem.key) } }],
  }).toString({ lineWidth: 0 });
}
