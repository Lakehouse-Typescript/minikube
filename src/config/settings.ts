import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { MinikubeError, messageOf } from "../errors.js";
import { ifExists, readIfExists, writeFileAtomic } from "../util/fs.js";
import { parseNetwork } from "../util/net.js";
import { parseMegabytes } from "../util/units.js";
import type { MinikubeHome } from "./home.js";

/** A value of the settings file. */
export type SettingValue = string | number | boolean | string[] | Record<string, null>;

type Kind = "string" | "int" | "bool" | "list" | "map";

interface Setting {
  kind: Kind;
  restart?: boolean;
  check?: (value: string) => string | undefined | Promise<string | undefined>;
}

const positive = (value: string): string | undefined => (Number(value) > 0 ? undefined : `${value} must be greater than 0`);
const size = (value: string): string | undefined => {
  try {
    parseMegabytes(value);
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
};

/** Every setting that `config set` accepts. Values become defaults for the option of the same name. */
export const SETTINGS: Readonly<Record<string, Setting>> = {
  driver: { kind: "string", restart: true, check: (value) => (["docker", "podman"].includes(value) ? undefined : `driver "${value}" is not supported: use docker or podman`) },
  "vm-driver": { kind: "string", restart: true, check: (value) => (["docker", "podman"].includes(value) ? undefined : `driver "${value}" is not supported: use docker or podman`) },
  "container-runtime": { kind: "string", restart: true, check: (value) => (["containerd", "docker", "crio", "cri-o"].includes(value) ? undefined : `runtime "${value}" is not supported: use containerd, docker or crio`) },
  "feature-gates": { kind: "string", restart: true },
  v: { kind: "int", check: positive },
  cpus: { kind: "string", restart: true, check: (value) => (value === "max" || value === "no-limit" ? undefined : positive(value)) },
  "disk-size": { kind: "string", restart: true, check: size },
  "host-only-cidr": { kind: "string", check: (value) => {
    try {
      parseNetwork(value);
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  } },
  memory: { kind: "string", restart: true, check: (value) => (value === "max" || value === "no-limit" ? undefined : size(value)) },
  log_dir: { kind: "string", check: async (value) => ((await ifExists(stat(value))) ? undefined : `${value} path is not valid`) },
  "kubernetes-version": { kind: "string" },
  "iso-url": { kind: "string" },
  WantUpdateNotification: { kind: "bool" },
  WantBetaUpdateNotification: { kind: "bool" },
  ReminderWaitPeriodInHours: { kind: "int" },
  WantNoneDriverWarning: { kind: "bool" },
  WantVirtualBoxDriverWarning: { kind: "bool" },
  profile: { kind: "string" },
  bootstrapper: { kind: "string" },
  "insecure-registry": { kind: "string" },
  "hyperv-virtual-switch": { kind: "string" },
  "disable-driver-mounts": { kind: "bool" },
  cache: { kind: "map" },
  EmbedCerts: { kind: "bool" },
  "native-ssh": { kind: "bool" },
  rootless: { kind: "bool" },
  MaxAuditEntries: { kind: "int" },
  "dns-servers": { kind: "list", check: (value) => value.split(",").map((ip) => (isIP(ip.trim()) ? undefined : `${ip} is not a valid IP address`)).find(Boolean) },
  mdns: { kind: "bool" },
};

/** Settings that apply to every command, kept in `config/config.json`. */
export class SettingsStore {
  constructor(private readonly home: MinikubeHome) {}

  /** All settings. */
  async all(): Promise<Record<string, SettingValue>> {
    const text = await readIfExists(this.home.settings);
    if (!text?.trim()) return {};
    try {
      return JSON.parse(text) as Record<string, SettingValue>;
    } catch (error) {
      throw new MinikubeError("HOST_CONFIG_LOAD", `${this.home.settings} is not valid JSON: ${messageOf(error)}`, { cause: error });
    }
  }

  /** One setting, or `undefined` when it is not set. */
  async get(name: string): Promise<SettingValue | undefined> {
    const all = await this.all();
    return Object.hasOwn(all, name) ? all[name] : undefined;
  }

  /** Checks a value and saves it. Gives true when it only takes effect after a delete and start. */
  async set(name: string, value: string): Promise<boolean> {
    const setting = known(name, "MK_CONFIG_SET");
    const complaint = await setting.check?.(value);
    if (complaint) throw new MinikubeError("MK_CONFIG_SET", `Set failed: ${name}: ${complaint}`);
    const all = await this.all();
    all[name] = parse(name, setting.kind, value);
    await this.write(all);
    return setting.restart === true;
  }

  /** Removes a setting. */
  async unset(name: string): Promise<void> {
    known(name, "MK_CONFIG_UNSET");
    const all = await this.all();
    if (!Object.hasOwn(all, name)) return;
    delete all[name];
    await this.write(all);
  }

  /** Images that `cache add` keeps. */
  async cachedImages(): Promise<string[]> {
    const cache = await this.get("cache");
    return typeof cache === "object" && !Array.isArray(cache) ? Object.keys(cache).sort() : [];
  }

  /** Changes the images that `cache add` keeps. */
  async setCachedImages(images: readonly string[]): Promise<void> {
    const all = await this.all();
    all["cache"] = Object.fromEntries([...new Set(images)].sort().map((image) => [image, null]));
    await this.write(all);
  }

  private async write(all: Record<string, SettingValue>): Promise<void> {
    const sorted = Object.fromEntries(Object.entries(all).sort(([left], [right]) => (left < right ? -1 : 1)));
    await writeFileAtomic(this.home.settings, JSON.stringify(sorted, undefined, "    "), 0o600);
  }
}

function known(name: string, code: "MK_CONFIG_SET" | "MK_CONFIG_UNSET"): Setting {
  const setting = Object.hasOwn(SETTINGS, name) ? SETTINGS[name] : undefined;
  if (!setting) throw new MinikubeError(code, `property name "${name}" not found`);
  return setting;
}

function parse(name: string, kind: Kind, value: string): SettingValue {
  switch (kind) {
    case "int":
      if (!/^-?\d+$/.test(value)) throw new MinikubeError("MK_CONFIG_SET", `Set failed: ${name}: ${JSON.stringify(value)} is not a whole number`);
      return Number(value);
    case "bool":
      if (!/^(1|0|t|f|true|false)$/i.test(value)) throw new MinikubeError("MK_CONFIG_SET", `Set failed: ${name}: ${JSON.stringify(value)} is not true or false`);
      return /^(1|t|true)$/i.test(value);
    case "list":
      return value.split(",").map((item) => item.trim());
    case "map":
      return Object.fromEntries(value.split(",").filter(Boolean).map((item) => [item, null]));
    default:
      return value;
  }
}
