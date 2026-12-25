import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** Name a cluster gets when none is given. */
export const DEFAULT_PROFILE = "minikube";

/** Where everything is kept on this computer. The layout is the one of the original minikube. */
export class MinikubeHome {
  /** The folder itself, such as `/home/me/.minikube`. */
  readonly path: string;

  /**
   * @param base what `MINIKUBE_HOME` would hold: the folder that has, or will have, `.minikube` in it
   */
  constructor(base?: string) {
    const root = base ? resolve(base) : homedir();
    this.path = basename(root) === ".minikube" ? root : join(root, ".minikube");
  }

  /** Joins path parts onto the folder. */
  join(...parts: string[]): string {
    return join(this.path, ...parts);
  }

  /** Folder of a profile. */
  profile(name: string): string {
    return this.join("profiles", name);
  }

  /** Folder of a machine, which is what a node is called on disk. */
  machine(name: string): string {
    return this.join("machines", name);
  }

  /** Identifies a temporary cluster across restarts and reuse of its name. */
  temporaryId(name: string): string {
    return join(this.profile(name), "temporary-id");
  }

  /** Log of the last operation on a profile. */
  eventLog(name: string): string {
    return this.join("profiles", name, "events.json");
  }

  /** The file that `config set` changes. */
  get settings(): string {
    return this.join("config", "config.json");
  }

  /** Certificate of the authority that all clusters share. */
  get caCertificate(): string {
    return this.join("ca.crt");
  }

  /** Folder for downloads. */
  cache(...parts: string[]): string {
    return this.join("cache", ...parts);
  }
}

/** Go's name for the processor of this computer. */
export function goArch(arch: string = process.arch): string {
  return { x64: "amd64", ia32: "386", ppc64: "ppc64le", arm64: "arm64", s390x: "s390x", arm: "arm" }[arch] ?? arch;
}

/** Go's name for the operating system of this computer. */
export function goOs(platform: string = process.platform): string {
  return platform === "win32" ? "windows" : platform;
}
