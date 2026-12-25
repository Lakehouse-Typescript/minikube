import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { MinikubeHome } from "../config/home.js";
import type { ContainerRuntime } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { Engine } from "../oci/engine.js";
import type { Reporter } from "../output/reporter.js";
import { readJsonAsset } from "../util/assets.js";
import { throwIfAborted } from "../util/async.js";
import { statIfExists, withFileLock } from "../util/fs.js";
import type { Logger } from "../util/log.js";
import { KIC_BASE_IMAGE, KIC_FALLBACK_IMAGES, PRELOAD_VERSION } from "../version.js";
import { download, exists, fetchText, type HttpContext } from "./http.js";

/** Where preloaded images may come from. */
export type PreloadSource = "auto" | "github" | "gcs";

const LOCK = { timeout: 600_000, staleAfter: 600_000 };

/** What {@link Downloader} works with. */
export interface DownloaderOptions {
  home: MinikubeHome;
  http: HttpContext;
  report: Reporter;
  logger: Logger;
}

/** Fetches binaries, preloaded images and the node image, and keeps them in the cache. */
export class Downloader {
  constructor(private readonly options: DownloaderOptions) {}

  private onProgress(artifact: string): (received: number, total: number | undefined) => void {
    let last = 0;
    return (received, total) => {
      const now = Date.now();
      if (received !== total && now - last < 200) return;
      last = now;
      this.options.report.download(artifact, received, total);
    };
  }

  /** Downloads a Kubernetes program unless it is in the cache, and gives back its path. */
  async binary(name: "kubectl" | "kubeadm" | "kubelet", version: string, os: string, arch: string, mirror = ""): Promise<string> {
    const { home, http } = this.options;
    const file = os === "windows" ? `${name}.exe` : name;
    const path = home.cache(os, arch, version, file);
    if (await statIfExists(path)) return path;
    const base = (mirror || "https://dl.k8s.io/release").replace(/\/+$/, "");
    const url = `${base}/${version}/bin/${os}/${arch}/${file}`;
    try {
      return await withFileLock(path, async () => {
        if (await statIfExists(path)) return path;
        const sha256 = (await fetchText(`${url}.sha256`, http)).trim().split(/\s+/)[0];
        await download(url, path, http, { sha256, mode: 0o755, onProgress: this.onProgress(`${name} ${version}`) });
        await chmod(path, 0o755);
        return path;
      }, LOCK);
    } catch (error) {
      if (!isMinikubeError(error, "INET_DOWNLOAD")) throw error;
      throw new MinikubeError(name === "kubectl" ? "INET_CACHE_KUBECTL" : "INET_CACHE_BINARIES", `Failed to download ${name} ${version}: ${error.message}`, { cause: error });
    }
  }

  /** File name of the archive with all images of a release. */
  preloadName(version: string, runtime: ContainerRuntime, arch: string): string {
    const [name, storage] = runtime === "crio" ? ["cri-o", "overlay"] : [runtime, "overlay2"];
    return `preloaded-images-k8s-${PRELOAD_VERSION}-${version}-${name}-${storage}-${arch}.tar.lz4`;
  }

  /** Path of a preloaded archive in the cache. */
  preloadPath(version: string, runtime: ContainerRuntime, arch: string): string {
    return this.options.home.cache("preloaded-tarball", this.preloadName(version, runtime, arch));
  }

  /** Downloads the archive with all images of a release. Gives `undefined` when there is none. */
  async preload(version: string, runtime: ContainerRuntime, arch: string, source: PreloadSource = "auto"): Promise<string | undefined> {
    const { http, logger, report } = this.options;
    const name = this.preloadName(version, runtime, arch);
    const path = this.preloadPath(version, runtime, arch);
    const pinned = (await readJsonAsset<Record<string, string>>("preload-checksums.json"))[name];
    const usable = async (): Promise<boolean> => {
      throwIfAborted(http.signal);
      const status = await statIfExists(path);
      if (status?.isDirectory()) {
        // `docker run -v` makes a folder when the file is missing. That is never a valid cache entry.
        throw new MinikubeError("INET_CACHE_BINARIES", `${path} is a folder, but it should be a file`, { advice: `Remove it and try again: rmdir ${path}` });
      }
      if (!status) return false;
      if (!status.isFile()) throw new MinikubeError("INET_CACHE_BINARIES", `${path} must be a regular file`);
      if (!pinned) return status.size > 0;
      // Other minikube installations can share this cache. Validate a hit offline before extracting it.
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
        throwIfAborted(http.signal);
        hash.update(chunk as Buffer);
      }
      const actual = hash.digest("hex");
      if (actual !== pinned) {
        throw new MinikubeError("INET_CHECKSUM", `Cached archive ${path} has checksum ${actual}, expected ${pinned}`, {
          advice: `Move ${path} out of the cache and start again to download a fresh copy`,
        });
      }
      return true;
    };
    if (await usable()) return path;
    const candidates = [
      ...(source === "gcs" ? [] : [`https://github.com/kubernetes-sigs/minikube-preloads/releases/download/${PRELOAD_VERSION}/${name}`]),
      ...(source === "github" ? [] : [`https://storage.googleapis.com/minikube-preloaded-volume-tarballs/${PRELOAD_VERSION}/${version}/${name}`]),
    ];
    let unreachable: unknown;
    let url: string | undefined;
    for (const candidate of candidates) {
      try {
        if (await exists(candidate, http)) {
          url = candidate;
          break;
        }
      } catch (error) {
        if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
        logger.log("W", messageOf(error));
        unreachable = error;
      }
    }
    if (!url) {
      if (unreachable) report.warning(`Preloaded images are not used, because their server cannot be reached: ${messageOf(unreachable)}`);
      return undefined;
    }
    const from = url;
    return withFileLock(path, async () => {
      if (await usable()) return path;
      report.progress("fileDownload", `Downloading Kubernetes ${version} preload ...`);
      const sha256 = pinned ?? await this.preloadChecksum(name);
      if (!sha256) report.warning(`No checksum is known for ${name}. Its download is only protected by HTTPS.`);
      await download(from, path, http, { sha256, onProgress: this.onProgress(name) });
      return path;
    }, LOCK);
  }

  private async preloadChecksum(name: string): Promise<string | undefined> {
    try {
      const release = JSON.parse(await fetchText(`https://api.github.com/repos/kubernetes-sigs/minikube-preloads/releases/tags/${PRELOAD_VERSION}`, this.options.http, { accept: "application/vnd.github+json" })) as
        { assets?: { name: string; digest?: string | null }[] };
      const digest = release.assets?.find((asset) => asset.name === name)?.digest;
      return digest?.startsWith("sha256:") ? digest.slice("sha256:".length) : undefined;
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      this.options.logger.log("W", `cannot look up the checksum of ${name}: ${messageOf(error)}`);
      return undefined;
    }
  }

  /** Makes sure that the engine has the node image, and gives back the name to run it by. */
  async baseImage(engine: Engine, wanted: string): Promise<string> {
    const candidates = wanted === KIC_BASE_IMAGE ? [wanted, ...KIC_FALLBACK_IMAGES] : [wanted];
    for (const image of candidates) if (await engine.hasImage(image)) return image;
    const problems: string[] = [];
    for (const image of candidates) {
      try {
        if (image !== wanted) this.options.report.progress("pulling", `Pulling base image from ${image.split("@")[0]} ...`);
        await engine.run(["pull", "--platform", `linux/${engineArch()}`, image], { timeout: 1_800_000 });
        return image;
      } catch (error) {
        if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
        problems.push(messageOf(error));
      }
    }
    throw new MinikubeError("INET_BASE_IMAGE", `The node image could not be pulled:\n${problems.join("\n")}`, { advice: "Check the connection to the internet, or choose another image with --base-image" });
  }

  /** Copies a file that is in the cache into a stream. */
  read(path: string): ReturnType<typeof createReadStream> {
    return createReadStream(path);
  }

  /** Makes a folder of the cache. */
  async cacheFolder(...parts: string[]): Promise<string> {
    const folder = join(this.options.home.cache(...parts));
    await mkdir(folder, { recursive: true });
    return folder;
  }
}

/** Processor of the nodes, which is the one of this computer. */
export function engineArch(): string {
  return process.arch === "x64" ? "amd64" : process.arch === "ppc64" ? "ppc64le" : process.arch;
}
