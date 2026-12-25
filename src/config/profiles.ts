import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { MinikubeError, messageOf } from "../errors.js";
import { errnoOf, ifExists, readIfExists, statIfExists, withFileLock, writeFileAtomic } from "../util/fs.js";
import type { MinikubeHome } from "./home.js";
import { machineName, type ClusterConfig, type NodeConfig } from "./types.js";

/** A profile folder. `config` is missing when it cannot be used. */
export interface Profile {
  name: string;
  config?: ClusterConfig;
}

/** Reports whether a name can be used for a profile. */
export function isValidProfileName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9-]+$/.test(name);
}

/** Throws when a name cannot be used for a profile. This also keeps paths inside the minikube folder. */
export function assertProfileName(name: string): void {
  if (isValidProfileName(name)) return;
  throw new MinikubeError("MK_USAGE", `Profile name '${name}' is not valid: only letters, digits and dashes are permitted, at least 2 characters, starting with a letter or digit`);
}

/** Reads and writes `profiles/<name>/config.json`. */
export class ProfileStore {
  constructor(private readonly home: MinikubeHome) {}

  /** Serializes changes to one cluster across library calls and CLI processes. */
  withLock<T>(name: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    assertProfileName(name);
    return withFileLock(this.home.join("locks", `start-${name}`), action, { timeout: 30 * 60_000, signal });
  }

  private path(name: string): string {
    assertProfileName(name);
    return join(this.home.profile(name), "config.json");
  }

  /** Reads a profile, or gives `undefined` when there is none. */
  async load(name: string): Promise<ClusterConfig | undefined> {
    const path = this.path(name);
    let text: string | undefined;
    try {
      text = await readIfExists(path);
    } catch (error) {
      const denied = errnoOf(error) === "EACCES" || errnoOf(error) === "EPERM";
      throw new MinikubeError(denied ? "HOST_HOME_PERMISSION" : "HOST_CONFIG_LOAD", `Unable to load config: ${messageOf(error)}`, { cause: error });
    }
    if (text === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new MinikubeError("HOST_CONFIG_LOAD", `${path} is not valid JSON: ${messageOf(error)}`, {
        cause: error,
        advice: `Remove the broken cluster: minikube delete -p ${name}`,
      });
    }
    if (!isClusterConfig(value) || value.Name !== name) {
      throw new MinikubeError("HOST_CONFIG_LOAD", `${path} does not describe a cluster`, { advice: `Remove the broken cluster: minikube delete -p ${name}` });
    }
    return value;
  }

  /** Reads a profile that has to exist. */
  async require(name: string): Promise<ClusterConfig> {
    const config = await this.load(name);
    if (config) return config;
    throw new MinikubeError("MK_USAGE_NO_PROFILE", `Profile "${name}" not found. Run "minikube profile list" to view all profiles.`, {
      advice: `To start a cluster, run: "minikube start${name === "minikube" ? "" : ` -p ${name}`}"`,
      exitCode: 85,
    });
  }

  /** Writes a profile. */
  async save(config: ClusterConfig): Promise<void> {
    await writeFileAtomic(this.path(config.Name), JSON.stringify(config, undefined, "\t"), 0o600);
  }

  /** Writes a profile with a node added or replaced. */
  async saveNode(config: ClusterConfig, node: NodeConfig): Promise<void> {
    const index = config.Nodes.findIndex((candidate) => candidate.Name === node.Name);
    if (index === -1) config.Nodes.push(node);
    else config.Nodes[index] = node;
    await this.save(config);
  }

  /** Lists profiles, in the order of their names. Broken ones come without a `config`. */
  async list(): Promise<Profile[]> {
    const names = ((await ifExists(readdir(this.home.join("profiles")))) ?? []).filter(isValidProfileName).sort();
    return Promise.all(names.map(async (name): Promise<Profile> => {
      try {
        const config = await this.load(name);
        return config ? { name, config } : { name };
      } catch {
        return { name };
      }
    }));
  }

  /** Reports whether there is a folder for a profile, working or not. */
  async exists(name: string): Promise<boolean> {
    assertProfileName(name);
    return (await statIfExists(this.home.profile(name))) !== undefined;
  }

  /** Removes the folder of a profile. */
  async remove(name: string): Promise<void> {
    assertProfileName(name);
    await rm(this.home.profile(name), { recursive: true, force: true });
  }

  /** Throws when the name is taken by a node of another cluster, such as `demo-m02`. */
  async assertNameIsFree(name: string): Promise<void> {
    for (const { config } of await this.list()) {
      if (!config || config.Name === name) continue;
      const taken = config.Nodes.find((node) => machineName(config, node) === name);
      if (taken) throw new MinikubeError("MK_USAGE", `Profile name '${name}' is already the name of a machine in profile '${config.Name}': profile names should be unique`);
    }
  }
}

function isClusterConfig(value: unknown): value is ClusterConfig {
  if (value === null || typeof value !== "object") return false;
  const config = value as Partial<ClusterConfig>;
  return typeof config.Name === "string" && config.Name !== "" && typeof config.Driver === "string" && Array.isArray(config.Nodes) &&
    config.Nodes.length > 0 && config.Nodes.every((node: unknown) => node !== null && typeof node === "object" && "Name" in node && typeof node.Name === "string" && /^[a-zA-Z0-9-]*$/.test(node.Name)) &&
    typeof (config.KubernetesConfig ?? undefined) === "object" && !Array.isArray(config.KubernetesConfig);
}
