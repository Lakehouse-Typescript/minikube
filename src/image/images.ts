import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { download } from "../download/http.js";
import { CommandError, MinikubeError, isMinikubeError, messageOf, type ErrorCode } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import { normalizeImage, type NodeImage, type Runtime } from "../runtime/index.js";
import { run, shellQuote, which } from "../util/exec.js";
import { readIfExists, statIfExists } from "../util/fs.js";
import { dockerIgnore, packFolder } from "../util/pack.js";
import { packTar } from "../util/tar.js";
import { cacheImage, cachedImagePath } from "./cache.js";

/** Folder on a node where images are built. */
const BUILD_ROOT = "/var/lib/minikube/build";

interface Target {
  runner: NodeRunner;
  runtime: Runtime;
}

/** Does something on all running nodes and reports every node where it fails. */
async function onNodes(context: Context, config: ClusterConfig, code: ErrorCode, what: string, action: (target: Target) => Promise<void>, nodes?: readonly Target[]): Promise<void> {
  const targets = nodes ?? (await context.runningNodes(config));
  const results = await Promise.allSettled(targets.map((target) => action(target)));
  const failures = results.flatMap((result, index) => (result.status === "rejected" ? [{ name: targets[index]!.runner.name, error: result.reason as unknown }] : []));
  if (failures.length === 0) return;
  const interrupted = failures.find(({ error }) => isMinikubeError(error, "MK_INTERRUPTED", "MK_USAGE"));
  if (interrupted) throw interrupted.error;
  throw new MinikubeError(code, `${what}: ${failures.map(({ name, error }) => (messageOf(error).includes(name) ? messageOf(error) : `${name}: ${messageOf(error)}`)).join("; ")}`, { cause: failures[0]!.error });
}

/** Lists the images of a cluster. An image that several nodes have is listed once. */
export async function listImages(context: Context, config: ClusterConfig): Promise<NodeImage[]> {
  const lists = await Promise.all((await context.runningNodes(config)).map(({ runtime }) => runtime.images()));
  const images = new Map<string, NodeImage>();
  for (const image of lists.flat()) {
    const known = images.get(image.id);
    if (!known) images.set(image.id, { ...image, repoTags: [...image.repoTags], repoDigests: [...image.repoDigests] });
    else {
      known.repoTags = [...new Set([...known.repoTags, ...image.repoTags])];
      known.repoDigests = [...new Set([...known.repoDigests, ...image.repoDigests])];
    }
  }
  return [...images.values()];
}

/** Where to look for images that are loaded. */
export interface LoadImageOptions {
  /** Let the nodes download the images themselves. */
  pull?: boolean | undefined;
  /** Look in the container engine of this computer. Default: here first, then in the registry. */
  daemon?: boolean | undefined;
  /** Look in the registry. */
  remote?: boolean | undefined;
  /** Replace an image of the same name. Default true. */
  overwrite?: boolean | undefined;
}

/** Loads images into all nodes. A source is the name of an image, the path of an archive, or a stream of an archive. */
export async function loadImages(context: Context, config: ClusterConfig, sources: readonly (string | Readable)[], options: LoadImageOptions = {}): Promise<void> {
  if (options.pull) return pullImages(context, config, sources.filter((source) => typeof source === "string"));
  for (const source of sources) {
    if (typeof source !== "string") await withSpooledFile(source, (path) => loadArchive(context, config, path));
    else if (!options.daemon && !options.remote && (await isArchive(source))) await loadArchive(context, config, source);
    else await loadNamed(context, config, source, options);
  }
}

async function isArchive(source: string): Promise<boolean> {
  return source.startsWith("/") || source.startsWith(".") || (await statIfExists(source)) !== undefined;
}

async function loadArchive(context: Context, config: ClusterConfig, path: string): Promise<void> {
  const found = await statIfExists(path);
  if (!found?.isFile()) throw new MinikubeError("GUEST_IMAGE_LOAD", `Failed to load image: ${path} is not a file`);
  await onNodes(context, config, "GUEST_IMAGE_LOAD", "Failed to load image", ({ runtime }) => runtime.loadImages(createReadStream(path)));
}

async function loadNamed(context: Context, config: ClusterConfig, name: string, options: LoadImageOptions): Promise<void> {
  const targets = await context.runningNodes(config);
  const overwrite = options.overwrite ?? true;
  const lacking = overwrite ? targets : (await Promise.all(targets.map(async (target) => ((await target.runtime.hasImages([name])) ? [] : [target])))).flat();
  if (lacking.length === 0) return;
  const path = await cacheImage(context, context.engine(config.Driver), name, { daemon: options.daemon ?? !options.remote, remote: options.remote ?? !options.daemon, overwrite });
  await onNodes(context, config, "GUEST_IMAGE_LOAD", "Failed to load image", ({ runtime }) => runtime.loadImages(createReadStream(path)), lacking);
}

/** Copies a stream into a temporary file, since several nodes have to read it. */
async function withSpooledFile<T>(stream: Readable, action: (path: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "minikube-image-"));
  try {
    const path = join(folder, "archive.tar");
    await pipeline(stream, createWriteStream(path, { mode: 0o600 }));
    return await action(path);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Finds a node that has an image. */
async function nodeWithImage(context: Context, config: ClusterConfig, name: string): Promise<Target> {
  for (const target of await context.runningNodes(config)) if (await target.runtime.hasImages([name])) return target;
  throw new MinikubeError("GUEST_IMAGE_SAVE", `Failed to save image: no node of ${config.Name} has the image ${name}`, { advice: `Look at: minikube image ls${config.Name === "minikube" ? "" : ` -p ${config.Name}`}` });
}

/** Writes an archive with an image into a file or a stream. */
export async function saveImage(context: Context, config: ClusterConfig, name: string, destination: string | Writable): Promise<void> {
  const { runtime } = await nodeWithImage(context, config, name);
  if (typeof destination !== "string") {
    await runtime.saveImage(name, (chunk) => writeChunk(destination, chunk));
    return;
  }
  const temporary = join(dirname(resolve(destination)), `.${basename(destination)}.${process.pid}.tmp`);
  const file = await open(temporary, "w", 0o644);
  try {
    await runtime.saveImage(name, async (chunk) => {
      await file.writeFile(chunk);
    });
    await file.close();
    await rename(temporary, destination);
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(temporary, { force: true });
    if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    throw new MinikubeError("GUEST_IMAGE_SAVE", `Failed to save image: ${messageOf(error)}`, { cause: error });
  }
}

function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

/** Saves an image into the cache of this computer, and from there into its container engine or its registry. */
export async function exportImage(context: Context, config: ClusterConfig, name: string, options: { daemon?: boolean | undefined; remote?: boolean | undefined } = {}): Promise<string> {
  const path = cachedImagePath(context, name);
  await mkdir(dirname(path), { recursive: true });
  await saveImage(context, config, name, path);
  if (options.daemon || options.remote) {
    const engine = context.engine(config.Driver);
    await engine.run(["load", "-i", path], { timeout: 900_000 });
    if (options.remote) await engine.run(["push", name], { timeout: 1_800_000 });
  }
  return path;
}

/** Removes images from all nodes. */
export async function removeImages(context: Context, config: ClusterConfig, names: readonly string[]): Promise<void> {
  const targets = await context.runningNodes(config);
  for (const name of names) {
    // Not every node has every image, so only an image that no node has is a mistake.
    const results = await Promise.allSettled(targets.map(({ runtime }) => runtime.removeImage(name)));
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length === targets.length) throw new MinikubeError("GUEST_IMAGE_REMOVE", `Failed to remove image: ${messageOf(failed[0]!.reason)}`, { cause: failed[0]!.reason });
  }
}

/** Lets all nodes download images. */
export async function pullImages(context: Context, config: ClusterConfig, names: readonly string[]): Promise<void> {
  for (const name of names) await onNodes(context, config, "GUEST_IMAGE_PULL", "Failed to pull images", ({ runtime }) => runtime.pullImage(name));
}

/** Uploads images from the cluster to their registries. */
export async function pushImages(context: Context, config: ClusterConfig, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const target = await nodeWithImage(context, config, name);
    await onNodes(context, config, "GUEST_IMAGE_PUSH", "Failed to push images", ({ runtime }) => runtime.pushImage(name), [target]);
  }
}

/** Gives an image another name, on every node that has it. */
export async function tagImage(context: Context, config: ClusterConfig, source: string, target: string): Promise<void> {
  const found = (await Promise.all((await context.runningNodes(config)).map(async (candidate) => ((await candidate.runtime.hasImages([source])) ? [candidate] : [])))).flat();
  if (found.length === 0) throw new MinikubeError("GUEST_IMAGE_TAG", `Failed to tag images: no node has the image ${source}`);
  await onNodes(context, config, "GUEST_IMAGE_TAG", "Failed to tag images", ({ runtime }) => runtime.tagImage(source, target), found);
}

/** What to build. */
export interface BuildImageOptions {
  /** Folder, archive or URL with the build context, or a stream with an archive or a Dockerfile. */
  source: string | Readable;
  /** Name of the new image. */
  tag?: string | undefined;
  /** Upload the image when it is ready, once. */
  push?: boolean | undefined;
  /** Path of the Dockerfile: below the build context, or from the current folder. */
  file?: string | undefined;
  /** Environment of the build program, as `NAME=value`. */
  environment?: readonly string[] | undefined;
  /** More options for the build program, without the leading dashes. */
  options?: readonly string[] | undefined;
  /** Node to build on. Default: all, so that a pod finds the image wherever it runs. */
  node?: string | undefined;
  /** Receives what the build prints. */
  onOutput?: ((chunk: Buffer) => void) | undefined;
}

/** Builds an image inside the cluster, so that no registry is needed. */
export async function buildImage(context: Context, config: ClusterConfig, options: BuildImageOptions): Promise<void> {
  if (options.push && !options.tag) throw new MinikubeError("MK_USAGE", "--push needs a --tag that says where to");
  const running = await context.runningNodes(config);
  const { node: wanted } = options;
  const targets = wanted === undefined ? running : running.filter(({ node, runner }) => node.Name === wanted || runner.name === wanted);
  if (targets.length === 0) throw new MinikubeError("GUEST_IMAGE_BUILD", `Failed to build image: ${wanted === undefined ? "no node is running" : `node ${wanted} does not exist or is not running`}`);
  if (typeof options.source !== "string") return withSpooledFile(options.source, (path) => buildOn(context, config, targets, { ...options, source: path }));
  const source = options.source.replace(/^file:\/\//, "");
  if (isRemote(source)) return withRemoteSource(context, source, (path) => buildOn(context, config, targets, { ...options, source: path }));
  return buildOn(context, config, targets, { ...options, source });
}

function isRemote(source: string): boolean {
  return /^(https?|git|ssh):\/\//.test(source) || /^git@[\w.-]+:/.test(source);
}

/** Fetches a build context from a Git repository, as `<URL>.git#<branch or tag>:<folder>`, or from any other URL. */
async function withRemoteSource<T>(context: Context, url: string, action: (path: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "minikube-build-"));
  try {
    const [address = "", fragment = ""] = url.split("#", 2);
    if (/^https?:/.test(address) && !address.endsWith(".git")) {
      const path = join(folder, "context");
      await download(url, path, { env: context.env, signal: context.signal });
      return await action(path);
    }
    if (!which("git", context.env)) throw new MinikubeError("GUEST_IMAGE_BUILD", "Building from a Git repository needs the program git, which was not found");
    const [ref = "", inside = ""] = fragment.split(":", 2);
    const checkout = join(folder, "repository");
    const clone = (...depth: string[]): Promise<unknown> => run("git", ["clone", "--quiet", ...depth, "--recurse-submodules", ...(ref ? ["--branch", ref] : []), "--", address, checkout], {
      env: { ...context.env, GIT_TERMINAL_PROMPT: "0" }, signal: context.signal, title: `git clone ${address}`,
    });
    try {
      await clone("--depth", "1").catch((error: unknown) => {
        // Plain web servers cannot leave out the history.
        if (error instanceof CommandError && error.stderr.includes("shallow")) return clone();
        throw error;
      });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      throw new MinikubeError("GUEST_IMAGE_BUILD", `Failed to build image: ${error.message}`, { cause: error });
    }
    await rm(join(checkout, ".git"), { recursive: true, force: true });
    const path = resolve(checkout, inside.replace(/^\/+/, ""));
    if (path !== checkout && !path.startsWith(checkout + sep)) throw new MinikubeError("MK_USAGE", `${inside} is outside of the repository`);
    return await action(path);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function buildOn(context: Context, config: ClusterConfig, targets: readonly Target[], options: BuildImageOptions & { source: string }): Promise<void> {
  const { source, tag, push, environment } = options;
  let last = "";
  const onOutput = options.onOutput ?? ((chunk: Buffer): void => { last = (last + chunk.toString()).slice(-4000); });
  const shared = { environment: environment ?? [], options: options.options ?? [], ...(tag && { tag: normalizeImage(tag) }), onOutput };
  const upload = await buildContext(source, options.file);
  const build = async (target: Target): Promise<void> => {
    const { runner, runtime } = target;
    const folder = `${BUILD_ROOT}/build.${randomBytes(6).toString("hex")}`;
    try {
      await runner.script(`mkdir -p ${shellQuote(folder)}`);
      await runner.unpack(upload.archive(), folder, upload.compression);
      if (upload.dockerfile) await runner.unpack(upload.dockerfile, folder);
      await runtime.buildImage({ ...shared, push: push === true && target === targets[0], context: folder, ...(upload.file && { file: upload.file }) }).catch((error: unknown) => {
        // Who does not follow the output gets the end of it with the error.
        if (!(error instanceof CommandError) || last.trim() === "") throw error;
        throw new CommandError(error.command, error.status, last, error.stderr, { cause: error, title: `build on ${runner.name}` });
      });
    } finally {
      await runner.script(`rm -rf ${shellQuote(folder)}`, { allowFailure: true }).catch(() => undefined);
    }
  };
  // One after the other, so that the output of the builds does not mix.
  for (const target of targets) await onNodes(context, config, "GUEST_IMAGE_BUILD", "Failed to build image", build, [target]);
}

interface BuildUpload {
  archive: () => Readable | Uint8Array;
  /** Option by which tar decompresses the archive. */
  compression?: string;
  /** Archive with a Dockerfile from outside of the build context. */
  dockerfile?: Uint8Array;
  /** Path of the Dockerfile below the build context. */
  file?: string;
}

const FOREIGN_DOCKERFILE = ".minikube.dockerfile";

/** Turns a folder, an archive or a lone Dockerfile into what a node needs for a build. */
async function buildContext(source: string, file: string | undefined): Promise<BuildUpload> {
  const found = await statIfExists(source);
  if (!found) throw new MinikubeError("HOST_PATH_MISSING", `Failed to build image: ${source} does not exist`);
  if (!found.isDirectory()) {
    const compression = await archiveCompression(source);
    if (compression !== undefined) return { archive: () => createReadStream(source), compression, ...(file && { file }) };
    const content = await readFile(source);
    return { archive: () => packTar([{ path: "Dockerfile", content }]) };
  }
  const root = resolve(source);
  let dockerfile: Uint8Array | undefined;
  let inside = file ?? "Dockerfile";
  if (file) {
    const candidates = [resolve(root, file), resolve(file)];
    let path: string | undefined;
    for (const candidate of candidates) if (path === undefined && (await statIfExists(candidate))?.isFile()) path = candidate;
    if (path === undefined) throw new MinikubeError("HOST_PATH_MISSING", `Failed to build image: the Dockerfile ${file} does not exist`);
    inside = relative(root, path).replaceAll("\\", "/");
    if (inside.startsWith("../") || resolve(root, inside) !== path) {
      dockerfile = packTar([{ path: FOREIGN_DOCKERFILE, content: await readFile(path) }]);
      inside = FOREIGN_DOCKERFILE;
    }
  } else if (!(await statIfExists(join(root, "Dockerfile"))) && (await statIfExists(join(root, "Containerfile")))) {
    inside = "Containerfile";
  }
  const ignore = (await readIfExists(join(root, `${inside}.dockerignore`))) ?? (await readIfExists(join(root, ".dockerignore"))) ?? "";
  const exclude = dockerIgnore(ignore, [inside, ".dockerignore"]);
  return { archive: () => Readable.from(packFolder(root, exclude)), ...(dockerfile && { dockerfile }), file: inside };
}

const COMPRESSIONS: Readonly<Record<string, readonly number[]>> = { "--gzip": [0x1f, 0x8b], "--bzip2": [0x42, 0x5a, 0x68], "--xz": [0xfd, 0x37, 0x7a], "--zstd": [0x28, 0xb5, 0x2f, 0xfd] };

/** Tells a tar archive from a Dockerfile. Gives the option by which tar decompresses it, which is empty for one that is not compressed. */
async function archiveCompression(path: string): Promise<string | undefined> {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(262);
    await file.read(head, 0, head.length, 0);
    if (head.toString("latin1", 257, 262) === "ustar") return "";
    return Object.entries(COMPRESSIONS).find(([, bytes]) => bytes.every((byte, index) => head[index] === byte))?.[0];
  } finally {
    await file.close();
  }
}
