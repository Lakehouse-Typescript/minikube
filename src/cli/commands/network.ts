import { AddonManager, addonCatalog, isEnabled } from "../../addons/index.js";
import type { ClusterConfig } from "../../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../../errors.js";
import { Mount, endMounts, parseMount } from "../../mount/mount.js";
import { findService, forwardService, listServices, type ForwardedService, type ServiceInfo, type ServiceUrlOptions } from "../../network/services.js";
import { Tunnel, cleanUpTunnels, type TunnelStatus } from "../../network/tunnel.js";
import { ApiProxy } from "../../network/proxy.js";
import { sleep } from "../../util/async.js";
import { goJson } from "../../util/json.js";
import { renderTable } from "../../util/table.js";
import { openBrowser } from "../../util/terminal.js";
import { healthyCluster, print, printError, printLine, styledLine, usage, type CommandTable, type Invocation } from "../invocation.js";

const HEADER = ["NAMESPACE", "NAME", "TARGET PORT", "URL"];
const PLATFORMS: Readonly<Record<string, string>> = { win32: "windows" };

/** Waits until Ctrl-C. */
function untilStopped(run: Invocation): Promise<void> {
  if (run.signal.aborted) return Promise.resolve();
  return new Promise((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }));
}

function serviceRow(service: ServiceInfo, urls: readonly string[] = service.ports.flatMap(({ url }) => (url ? [url] : []))): string[] {
  if (urls.length === 0) return [service.namespace, service.name, "No node port", ""];
  return [service.namespace, service.name, service.ports.map(({ name }) => name).join("\n"), urls.join("\n")];
}

/** Shows how to reach services, or opens them in the browser. Forwards ports when the nodes are out of reach. */
export async function showService(run: Invocation, config: ClusterConfig, services: readonly ServiceInfo[], options: ServiceUrlOptions): Promise<void> {
  const { context, flags } = run;
  const { report } = context;
  const urlOnly = flags.bool("url");
  const say = (text: string): void => printError(text);
  const open = async (service: ServiceInfo, urls: readonly string[]): Promise<void> => {
    for (const url of urls) {
      report.info("celebrate", `Opening service ${service.namespace}/${service.name} in default browser...`);
      await openBrowser(url);
    }
  };
  const direct = !(await context.engine(config.Driver).needsPortForward());
  if (!direct || services.some(({ ports }) => ports.every(({ url }) => !url))) {
    const internal = services.filter(({ ports }) => ports.every(({ nodePort }) => !nodePort));
    if (internal.length > 0) {
      report.warning(`Services [${internal.map(({ namespace, name }) => `${namespace}/${name}`).join(" ")}] have type "ClusterIP" not meant to be exposed, however for local development minikube allows you to access this !`);
    }
  }
  const forwarded: ForwardedService[] = [];
  try {
    const rows: { service: ServiceInfo; urls: string[] }[] = [];
    for (const service of services) {
      let urls = service.ports.flatMap(({ url }) => (url ? [url] : []));
      if (urls.length === 0) {
        const forward = await forwardService(context, config, service, options);
        forwarded.push(forward);
        ({ urls } = forward);
      }
      rows.push({ service, urls });
    }
    if (urlOnly) for (const { urls } of rows) print(urls.map((url) => `${url}\n`).join(""));
    else print(renderTable(HEADER, rows.map(({ service, urls }) => serviceRow(service, urls))));
    if (!urlOnly) for (const { service, urls } of rows) await open(service, urls);
    if (forwarded.length === 0) return;
    say(styledLine(run, "warning", direct
      ? "These services are only reachable while this command runs, so the terminal needs to stay open."
      : `Because you are using a Docker driver on ${PLATFORMS[process.platform] ?? process.platform}, the terminal needs to be open to run it.`));
    await untilStopped(run);
  } finally {
    await Promise.all(forwarded.map((forward) => forward.close()));
  }
}

async function service(run: Invocation): Promise<void> {
  const { args, context, flags } = run;
  const all = flags.bool("all");
  if ((args.length === 0) !== all) throw usage("You must specify service name(s) or --all");
  const options = { format: flags.string("format"), https: flags.bool("https") };
  const namespace = flags.string("namespace");
  const config = await healthyCluster(run);
  let found: ServiceInfo[];
  if (all) {
    found = await listServices(context, config, { ...options, namespace });
    if (found.length === 0) throw new MinikubeError("SVC_NOT_FOUND", `No services were found in the '${namespace}' namespace.\nYou may select another namespace by using 'minikube service --all -n <namespace>'`);
  } else {
    found = [];
    for (const name of new Set(args)) found.push(await findService(context, config, name, { ...options, namespace, wait: flags.number("wait") * 1000 }));
  }
  await showService(run, config, found, options);
}

async function serviceList(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const output = flags.string("output").toLowerCase();
  if (output !== "table" && output !== "json") throw usage(`invalid output format: ${output}. Valid values: 'table', 'json'`);
  const config = await healthyCluster(run);
  const services = await listServices(context, config, { namespace: flags.string("namespace") || undefined, format: flags.string("format") });
  if (output === "table") return print(renderTable(HEADER, services.map((item) => serviceRow(item))));
  print(goJson(services.map((item) => {
    const urls = item.ports.flatMap(({ url }) => (url ? [url] : []));
    return { Namespace: item.namespace, Name: item.name, URLs: urls, PortNames: urls.length > 0 ? item.ports.map(({ name }) => name) : ["No node port"] };
  })));
}

/** The status of a tunnel in the layout of the original. */
function tunnelText(run: Invocation, { route, services, errors }: TunnelStatus): string {
  return [
    "Status:\t", `\tmachine: ${run.profile}`, `\tpid: ${process.pid}`, `\troute: ${route ?? ""}`, `\tminikube: ${errors.cluster ? "Unknown" : "Running"}`, `\tservices: [${services.join(", ")}]`,
    "    errors: ", `\t\tminikube: ${errors.cluster ?? "no errors"}`, `\t\trouter: ${errors.route ?? "no errors"}`, `\t\tloadbalancer emulator: ${errors.services ?? "no errors"}`, "",
  ].join("\n");
}

async function tunnel(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const { report } = context;
  if (run.args.length > 0) throw usage("usage: minikube tunnel");
  if (flags.bool("cleanup")) await cleanUpTunnels(context);
  const config = await healthyCluster(run);
  let greeted = false;
  await using open = await Tunnel.open(context, config, {
    bindAddress: flags.string("bind-address") || undefined, cleanup: flags.bool("cleanup"),
    onChange: (status) => {
      if (status.mode === "route") return print(tunnelText(run, status));
      if (!greeted) {
        report.info("success", "Tunnel successfully started");
        report.info("notice", "NOTE: Please do not close this terminal as this process must stay alive for the tunnel to be accessible ...");
        greeted = true;
      }
      if (status.services.length > 0) report.info("running", `Listening for services: ${status.services.join(", ")}`);
      for (const error of Object.values(status.errors)) report.warning(error);
    },
  });
  await Promise.race([untilStopped(run), open.closed()]);
}

async function mount(run: Invocation): Promise<number> {
  const { args, context, flags } = run;
  const { report } = context;
  if (flags.bool("kill")) {
    await endMounts(context, run.profile);
    return 0;
  }
  if (args.length !== 1) throw usage('Please specify the directory to be mounted:\n\tminikube mount <source directory>:<target directory>   (example: "/host-home:/vm-home")');
  const { source, target } = parseMount(args[0]!);
  const type = flags.string("type");
  if (type !== "9p") throw usage(`${type} is not a supported filesystem. Use --type=9p`);
  const config = await healthyCluster(run);
  const messageSize = flags.number("msize");
  const options = flags.list("options");
  report.info("mounting", `Mounting host path ${source} into VM as ${target} ...`);
  await using open = await Mount.open(context, config, {
    source, target, ip: flags.string("ip") || undefined, port: flags.number("port") || undefined, uid: flags.string("uid"), gid: flags.string("gid"), messageSize, options,
  });
  for (const line of [
    "Mount type:   9p", `User ID:      ${flags.string("uid")}`, `Group ID:     ${flags.string("gid")}`, `Version:      ${flags.string("9p-version")}`, `Message Size: ${messageSize}`,
    `Options:      map[${options.map((option) => option.replace("=", ":")).join(" ")}]`, `Bind Address: ${open.address.host}:${open.address.port}`,
  ]) report.info("option", line);
  report.info("fileserver", "Userspace file server is running");
  report.info("success", `Successfully mounted ${source} to ${target}`);
  printLine();
  report.info("notice", "NOTE: This process must stay alive for the mount to be accessible ...");
  await Promise.race([untilStopped(run), open.closed()]);
  if (!run.signal.aborted) return 0;
  report.info("unmount", `Unmounting ${target} ...`);
  await open.close();
  throw run.signal.reason;
}

async function dashboard(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const port = flags.number("port");
  if (port < 0 || port > 65535) throw new MinikubeError("HOST_KUBECTL_PROXY", "Invalid port");
  const config = await healthyCluster(run);
  const say = (style: Parameters<typeof styledLine>[1], text: string): void => printError(styledLine(run, style, text));
  const addon = (await addonCatalog())["dashboard"]!;
  if (!isEnabled(config, "dashboard", addon)) {
    say("enabling", "Enabling dashboard ...");
    await new AddonManager(context, config).enable("dashboard", {});
  }
  const namespace = "kubernetes-dashboard";
  say("verifying", "Verifying dashboard health ...");
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      await findService(context, config, namespace, { namespace });
      break;
    } catch (error) {
      if (!isMinikubeError(error, "SVC_NOT_FOUND", "SVC_UNREACHABLE")) throw error;
      if (Date.now() > deadline) throw new MinikubeError("SVC_URL_TIMEOUT", `dashboard service is not running: ${messageOf(error)}`, { cause: error });
      await sleep(1000, run.signal);
    }
  }
  say("launch", "Launching proxy ...");
  await using proxy = await ApiProxy.open(context, config, { port });
  const url = `http://127.0.0.1:${proxy.port}/api/v1/namespaces/${namespace}/services/http:${namespace}:/proxy/`;
  say("verifying", "Verifying proxy health ...");
  await proxy.waitFor(url, deadline);
  if (flags.bool("url") || process.getuid?.() === 0) {
    printLine(url);
  } else {
    context.report.info("celebrate", `Opening ${url} in your default browser...`);
    await openBrowser(url);
  }
  await untilStopped(run);
}

export const network: CommandTable = { service, "service list": serviceList, tunnel, mount, dashboard };

