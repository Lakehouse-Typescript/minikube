import { createReadStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClusterConfig, NodeConfig } from "../config/types.js";
import type { Context } from "../cluster/context.js";
import { engineArch } from "../download/artifacts.js";
import { CommandError, MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { Engine } from "../oci/engine.js";
import type { Reporter } from "../output/reporter.js";
import { imageArgument } from "../runtime/index.js";
import { statIfExists, withFileLock } from "../util/fs.js";

/** Where the archive of an image is kept. */
export function cachedImagePath(context: Context, image: string): string {
  const at = image.lastIndexOf(":");
  const file = at > image.lastIndexOf("/") ? `${image.slice(0, at)}_${image.slice(at + 1)}` : image;
  return context.home.cache("images", engineArch(), ...file.replaceAll(":", "_").split("/").filter((part) => part !== ".." && part !== "."));
}

/** Where an image may come from. */
export interface ImageSources {
  /** The container engine of this computer has it. */
  daemon: boolean;
  /** It can be downloaded. */
  remote: boolean;
}

/** Puts the archive of an image into the cache, unless a usable one is there. Gives back its path. */
export async function cacheImage(context: Context, engine: Engine, image: string, options: ImageSources & { overwrite: boolean }): Promise<string> {
  imageArgument(image);
  const path = cachedImagePath(context, image);
  return withFileLock(path, async () => {
    if (!options.overwrite && (await statIfExists(path))) return path;
    const present = await engine.hasImage(image);
    if (!(present && options.daemon)) {
      if (!options.remote) throw new MinikubeError("GUEST_IMAGE_LOAD", `The image '${image}' was not found in ${engine.driver}`, { advice: `Look at: ${engine.driver} images` });
      try {
        await engine.run(["pull", "--platform", `linux/${engineArch()}`, image], { timeout: 1_800_000 });
      } catch (error) {
        if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
        // An image that cannot be downloaded but is in the cache is still good.
        if (await statIfExists(path)) return path;
        throw new MinikubeError("GUEST_IMAGE_LOAD", `The image '${image}' was not found; unable to add it to cache: ${messageOf(error)}`, { cause: error });
      }
    }
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      await saveFromEngine(engine, image, temporary, context.report);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    // What was only fetched for the cache does not have to stay in the engine as well.
    if (!present) await engine.run(["image", "rm", image], { allowFailure: true });
    return path;
  }, { timeout: 1_800_000, signal: context.signal });
}

/** Writes one image into an archive. Engines that keep several platforms are asked for the one of the nodes. */
async function saveFromEngine(engine: Engine, image: string, path: string, report: Reporter): Promise<void> {
  try {
    if (engine.driver === "docker") {
      await engine.run(["save", "--platform", `linux/${engineArch()}`, "-o", path, image], { timeout: 900_000 });
      return;
    }
  } catch (error) {
    if (!(error instanceof CommandError) || !/unknown flag|platform/i.test(error.stderr)) throw error;
    if (!/unknown flag/i.test(error.stderr)) report.warning(`The image '${image}' does not match arch of the container runtime, use a multi-arch image instead`);
  }
  await engine.run(["save", "-o", path, image], { timeout: 900_000 });
}

/** Loads the archives that `cache add` keeps into a node, unless it has the images. */
export async function loadCachedImages(context: Context, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const images = await context.settings.cachedImages();
  if (images.length === 0) return;
  const runtime = context.runtime(config, context.runner(config, node));
  const engine = context.engine(config.Driver);
  for (const image of images) {
    if (await runtime.hasImages([image])) continue;
    const path = await cacheImage(context, engine, image, { daemon: true, remote: true, overwrite: false });
    await runtime.loadImages(createReadStream(path));
  }
}

/**
 * Hands an image to a node by way of this computer, so that several nodes do not download it one by one. When that does
 * not work, the node gets it on its own.
 */
export async function seedImage(context: Context, config: ClusterConfig, node: NodeConfig, image: string): Promise<void> {
  const runtime = context.runtime(config, context.runner(config, node));
  try {
    if (await runtime.hasImages([image])) return;
    const path = await cacheImage(context, context.engine(config.Driver), image, { daemon: true, remote: true, overwrite: false });
    await runtime.loadImages(createReadStream(path));
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    context.logger.log("W", `${image} was not copied to ${node.Name || config.Name}: ${messageOf(error)}`);
  }
}
