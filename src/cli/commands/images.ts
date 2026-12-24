import { stringify } from "yaml";
import { cacheImage, loadCachedImages } from "../../image/cache.js";
import { buildImage, exportImage, listImages, loadImages, pullImages, pushImages, removeImages, saveImage, tagImage } from "../../image/images.js";
import { requirePrimary } from "../../cluster/context.js";
import { chooseEngine } from "../../cluster/driver.js";
import { hasKubernetes, machineName } from "../../config/types.js";
import { MinikubeError } from "../../errors.js";
import type { NodeImage } from "../../runtime/runtime.js";
import { statIfExists } from "../../util/fs.js";
import { Template } from "../../util/gotemplate.js";
import { goJson } from "../../util/json.js";
import { renderTable } from "../../util/table.js";
import { formatDecimalSize } from "../../util/units.js";
import { print, printError, printLine, runningCluster, usage, type CommandTable, type Invocation } from "../invocation.js";

/** Prints the images of a cluster in one of four formats. */
async function list(run: Invocation): Promise<void> {
  const format = run.flags.string("format").toLowerCase();
  const config = await runningCluster(run);
  const images = await listImages(run.context, config);
  const byTag = (image: NodeImage): { image: NodeImage; tag: string }[] => image.repoTags.map((tag) => ({ image, tag }));
  switch (format) {
    case "short":
      for (const { tag } of images.flatMap(byTag).sort((left, right) => (left.tag < right.tag ? 1 : -1))) printLine(tag);
      return;
    case "table":
      print(renderTable(["IMAGE", "TAG", "IMAGE ID", "SIZE"], images.flatMap(byTag).sort((left, right) => (left.tag < right.tag ? 1 : -1)).map(({ image, tag }) => {
        const at = tag.lastIndexOf(":");
        return [tag.slice(0, at), tag.slice(at + 1), image.id.replace(/^sha256:/, "").slice(0, 13), formatDecimalSize(Number(image.size))];
      })));
      return;
    case "json":
      printLine(goJson(images.map(plain)));
      return;
    case "yaml":
      printLine(stringify(images.map(plain), { lineWidth: 0, indentSeq: false }).trimEnd());
      return;
    default:
      throw usage(`invalid output format: ${run.flags.string("format")}. Valid values: 'short', 'table', 'json', 'yaml'`);
  }
}

function plain({ id, repoDigests, repoTags, size }: NodeImage): object {
  return { id, repoDigests, repoTags, size };
}

async function load(run: Invocation): Promise<void> {
  const { args, flags, context } = run;
  if (args.length === 0) throw usage("Please provide an image in your local daemon to load into minikube via <minikube image load IMAGE_NAME>");
  const config = await runningCluster(run);
  await loadImages(context, config, args.map((source) => (source === "-" ? process.stdin : source)), {
    pull: flags.bool("pull"), daemon: flags.bool("daemon") || undefined, remote: flags.bool("remote") || undefined, overwrite: flags.bool("overwrite"),
  });
}

async function save(run: Invocation): Promise<void> {
  const { args, flags, context } = run;
  const [name, target] = args;
  if (!name) throw usage("Please provide an image in the container runtime to save from minikube via <minikube image save IMAGE_NAME>");
  if (args.length > 2) throw usage("Please provide one image, and at most one file to save it to");
  if (target === "-" && process.stdout.isTTY) throw usage("An archive is not for a terminal", "Name a file, or send the output to a program or file");
  const config = await runningCluster(run);
  if (target !== undefined) return saveImage(context, config, name, target === "-" ? process.stdout : target);
  await exportImage(context, config, name, { daemon: flags.bool("daemon") || undefined, remote: flags.bool("remote") || undefined });
}

async function build(run: Invocation): Promise<void> {
  const { args, flags, context } = run;
  if (args.length !== 1) throw usage("Please provide a path or url to build");
  const [source] = args as [string];
  if (source !== "-" && !/^(https?|git|ssh):\/\/|^git@|^github\.com\//.test(source) && !(await statIfExists(source))) {
    throw new MinikubeError("HOST_PATH_MISSING", `Cannot find directory ${source} to build`);
  }
  const config = await runningCluster(run);
  await buildImage(context, config, {
    source: source === "-" ? process.stdin : source, tag: flags.string("tag") || undefined, push: flags.bool("push"), file: flags.string("file") || undefined,
    environment: flags.list("build-env"), options: flags.list("build-opt"), node: flags.bool("all") ? undefined : flags.string("node") || machineName(config, requirePrimary(config)),
    onOutput: (chunk) => void process.stderr.write(chunk),
  });
}

/** Brings the images of the cache to all nodes of a running cluster. */
async function reload(run: Invocation, profile = run.profile): Promise<void> {
  const { context } = run;
  const config = await context.profiles.require(profile);
  if (!hasKubernetes(config) && config.Nodes.length === 0) return;
  const running = await context.runningNodes(config);
  for (const { node } of running) await loadCachedImages(context, config, node);
}

async function cacheAdd(run: Invocation): Promise<void> {
  const { args, flags, context } = run;
  const { settings, profiles, report } = context;
  if (args.length === 0) throw usage("Please provide an image to add to the cache");
  report.warning('"minikube cache" will be deprecated in upcoming versions, please switch to "minikube image load"');
  const config = await profiles.load(run.profile);
  const engine = config ? context.engine(config.Driver) : await chooseEngine(context, run.profile, undefined, undefined, true);
  for (const image of args) await cacheImage(context, engine, image, { daemon: true, remote: true, overwrite: true });
  await settings.setCachedImages([...(await settings.cachedImages()), ...args]);
  const names = flags.bool("all") ? (await profiles.list()).filter((other) => other.config).map(({ name }) => name) : config ? [run.profile] : [];
  for (const name of names) {
    const cluster = await profiles.require(name);
    const states = await Promise.all(cluster.Nodes.map((node) => context.engine(cluster.Driver).state(machineName(cluster, node))));
    // A cluster that is off gets the images at its next start.
    if (states.includes("running")) await reload(run, name);
  }
}

export const images: CommandTable = {
  "image ls": list,
  "image load": load,
  "image save": save,
  "image build": build,
  "image rm": async (run) => {
    if (run.args.length === 0) throw usage("Please provide an image to remove via <minikube image rm IMAGE_NAME>");
    await removeImages(run.context, await runningCluster(run), run.args);
  },
  "image pull": async (run) => {
    if (run.args.length === 0) throw usage("Please provide an image to pull via <minikube image pull IMAGE_NAME>");
    await pullImages(run.context, await runningCluster(run), run.args);
  },
  "image push": async (run) => {
    if (run.args.length === 0) throw usage("Please provide an image to push via <minikube image push IMAGE_NAME>");
    await pushImages(run.context, await runningCluster(run), run.args);
  },
  "image tag": async (run) => {
    if (run.args.length !== 2) throw usage("Please provide source and target image");
    const [source, target] = run.args as [string, string];
    await tagImage(run.context, await runningCluster(run), source, target);
  },
  "cache add": cacheAdd,
  "cache delete": async (run) => {
    const { settings } = run.context;
    if (run.args.length === 0) throw usage("Please provide an image to delete from the cache");
    const known = await settings.cachedImages();
    for (const image of run.args) if (!known.includes(image)) printError(`${image} is not in the cache\n`);
    await settings.setCachedImages(known.filter((image) => !run.args.includes(image)));
  },
  "cache list": async (run) => {
    const template = new Template(run.flags.string("format"));
    for (const image of await run.context.settings.cachedImages()) print(template.render({ CacheImage: image }));
  },
  "cache reload": (run) => reload(run),
};
