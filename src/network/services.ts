import { connect, isIPv6 } from "node:net";
import type { Context } from "../cluster/context.js";
import { requirePrimary } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError } from "../errors.js";
import { hasCondition, isNotFound, type KubeClient, type KubeObject, type KubeService, type Pod } from "../kube/client.js";
import { sleep } from "../util/async.js";
import { Template } from "../util/gotemplate.js";
import type { NodeRunner } from "../node/runner.js";
import { PortForward } from "./forward.js";

/** A port of a service and how to reach it. */
export interface ServicePort {
  /** Name and port, such as `http/80`, or only the port. */
  name: string;
  port: number;
  protocol: string;
  /** Port on every node, for services of type NodePort and LoadBalancer. */
  nodePort: number | undefined;
  /** URL by which this computer reaches the port, when there is a node port that it can reach. */
  url: string | undefined;
}

/** A service of the cluster. */
export interface ServiceInfo {
  namespace: string;
  name: string;
  type: string;
  clusterIp: string;
  ports: ServicePort[];
}

/** How URLs are made. */
export interface ServiceUrlOptions {
  /** Go template for URLs, with `.IP`, `.Port` and `.Name`. Default `http://{{.IP}}:{{.Port}}`. */
  format?: string | undefined;
  /** Use `https` in place of `http`. */
  https?: boolean | undefined;
}

/** Template that URLs are made with unless another is given. */
export const DEFAULT_URL_FORMAT = "http://{{.IP}}:{{.Port}}";

/** Fills in the template of a URL. */
export function formatUrl(ip: string, port: number, name: string, options: ServiceUrlOptions): string {
  return serviceFormatter(ip, options)(port, name);
}

function serviceFormatter(ip: string, options: ServiceUrlOptions): (port: number, name: string) => string {
  if (options.format === undefined || options.format === DEFAULT_URL_FORMAT) {
    const host = isIPv6(ip) ? `[${ip}]` : ip;
    const prefix = `${options.https ? "https" : "http"}://${host}:`;
    return (port) => `${prefix}${port}`;
  }
  const source = options.format;
  let template: Template | undefined;
  return (port, name) => {
    template ??= new Template(source);
    const url = template.render({ IP: ip, Port: port, Name: name });
    return options.https ? url.replace(/^http:/, "https:") : url;
  };
}

function describeService(service: KubeService, format: ReturnType<typeof serviceFormatter> | undefined): ServiceInfo {
  return {
    namespace: service.metadata.namespace ?? "default", name: service.metadata.name, type: service.spec.type ?? "ClusterIP", clusterIp: service.spec.clusterIP ?? "",
    ports: (service.spec.ports ?? []).map(({ name, port, nodePort, protocol = "TCP" }) => {
      const title = name ? `${name}/${port}` : String(port);
      return { name: title, port, protocol, nodePort, url: nodePort ? format?.(nodePort, title) : undefined };
    }),
  };
}

/** Convert a Kubernetes ServiceList into the same summaries as cluster.services.list(). */
export function describeServices(
  list: { readonly items: readonly KubeService[] | null },
  options: ServiceUrlOptions & { nodeIp?: string | undefined } = {},
): ServiceInfo[] {
  const format = options.nodeIp ? serviceFormatter(options.nodeIp, options) : undefined;
  return (list.items ?? []).map((service) => describeService(service, format));
}

/** Address of the nodes for this computer, or `undefined` when only forwarded ports reach them. */
async function reachableIp(context: Context, config: ClusterConfig): Promise<string | undefined> {
  return (await context.engine(config.Driver).needsPortForward()) ? undefined : requirePrimary(config).IP;
}

/** Lists the services of one namespace, or of all. */
export async function listServices(context: Context, config: ClusterConfig, options: ServiceUrlOptions & { namespace?: string | undefined } = {}): Promise<ServiceInfo[]> {
  const ip = await reachableIp(context, config);
  const client = await context.client(config);
  try {
    const services = await client.list<KubeService>(options.namespace ? `/api/v1/namespaces/${encodeURIComponent(options.namespace)}/services` : "/api/v1/services");
    return describeServices({ items: services }, { ...options, nodeIp: ip });
  } finally {
    client.close();
  }
}

/** Finds a service, and waits a while for it and for a pod that is ready. */
export async function findService(context: Context, config: ClusterConfig, name: string, options: ServiceUrlOptions & { namespace?: string | undefined; wait?: number | undefined } = {}): Promise<ServiceInfo> {
  const namespace = options.namespace ?? "default";
  const ip = await reachableIp(context, config);
  const client = await context.client(config);
  try {
    const deadline = Date.now() + (options.wait ?? 2000);
    for (;;) {
      try {
        const service = await client.get<KubeService>(`/api/v1/namespaces/${encodeURIComponent(namespace)}/services/${encodeURIComponent(name)}`);
        const late = Date.now() >= deadline;
        if (service.spec.ports?.length && (await hasPod(client, service, late ? "running" : "ready"))) {
          const found = describeService(service, ip ? serviceFormatter(ip, options) : undefined);
          if (ip) await untilOpen(ip, found.ports.flatMap(({ nodePort, protocol }) => (nodePort && protocol === "TCP" ? [nodePort] : [])), context.signal);
          return found;
        }
        if (late && service.spec.ports?.length) throw new MinikubeError("SVC_UNREACHABLE", `service not available: no running pod for service ${name} found`);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      if (Date.now() >= deadline) {
        throw new MinikubeError("SVC_NOT_FOUND", `Service '${name}' was not found in '${namespace}' namespace.\nYou may select another namespace by using 'minikube service ${name} -n <namespace>'. Or list out all the services using 'minikube service list'`);
      }
      await sleep(500, context.signal);
    }
  } finally {
    client.close();
  }
}

/** Reports whether a pod is there to answer for a service. Services that choose no pods answer in ways of their own. */
async function hasPod(client: KubeClient, service: KubeService, state: "running" | "ready"): Promise<boolean> {
  const selector = Object.entries(service.spec.selector ?? {}).map(([key, value]) => `${key}=${value}`).join(",");
  if (!selector) return true;
  const pods = await client.list<Pod>(`/api/v1/namespaces/${encodeURIComponent(service.metadata.namespace ?? "default")}/pods`, selector);
  return pods.some((pod) => (state === "running" ? pod.status.phase === "Running" : hasCondition(pod.status.conditions, "Ready")));
}

/** Ports of a service that this computer reaches through forwarded ports. */
export interface ForwardedService extends AsyncDisposable {
  readonly service: ServiceInfo;
  /** One URL for each TCP port. */
  readonly urls: string[];
  readonly forwards: readonly PortForward[];
  close(): Promise<void>;
}

/** Longest time to wait until the network of the nodes has learned about a pod that is ready, in milliseconds. */
const LEARNING = 5000;

/** Waits until ports take connections from this computer. One that does not is no error: the program behind it may be the reason. */
async function untilOpen(host: string, ports: readonly number[], signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + LEARNING;
  const opens = (port: number): Promise<boolean> => new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1000 });
    const end = (open: boolean) => (): void => { socket.destroy(); resolve(open); };
    socket.once("connect", end(true)).once("timeout", end(false)).once("error", end(false));
  });
  await Promise.all(ports.map(async (port) => {
    while (!(await opens(port)) && Date.now() < deadline) await sleep(100, signal);
  }));
}

/**
 * The same for addresses that only the nodes reach. Until kube-proxy has made its rules for such an address, connections leave the
 * node and get lost, or get to a stranger, so these rules are waited for first.
 */
async function untilAnswered(runner: NodeRunner, ip: string, ports: readonly number[]): Promise<void> {
  const probes = [
    `until { iptables-save -t nat; ip6tables-save -t nat; nft list ruleset; ip addr show kube-ipvs0; } 2>/dev/null | grep -qwF -- '${ip}'; do sleep 0.1; done`,
    ...ports.map((port) => `{ until (exec 3<>/dev/tcp/${ip}/${port}) 2>/dev/null; do sleep 0.1; done; } &`),
  ];
  // A port that nobody listens on is not an error of the forwarding.
  await runner.exec(["timeout", String(LEARNING / 1000), "bash", "-c", `${probes.join("\n")}\nwait`], { allowFailure: true });
}

/** Makes all TCP ports of a service available on free ports of this computer. */
export async function forwardService(context: Context, config: ClusterConfig, service: ServiceInfo, options: ServiceUrlOptions & { listenHost?: string | undefined } = {}): Promise<ForwardedService> {
  if (!service.clusterIp || service.clusterIp === "None") {
    throw new MinikubeError("SVC_UNREACHABLE", `service ${service.namespace}/${service.name} has no address of its own (it is headless), so it cannot be forwarded`);
  }
  const { runner } = await context.healthyControlPlane(config);
  const forwards: PortForward[] = [];
  const close = async (): Promise<void> => {
    await Promise.all(forwards.splice(0).map((forward) => forward.close()));
  };
  try {
    const urls: string[] = [];
    const ports = service.ports.filter(({ protocol }) => protocol === "TCP");
    await untilAnswered(runner, service.clusterIp, ports.map(({ port }) => port));
    for (const { port, name } of ports) {
      const forward = await PortForward.open({ runner, host: service.clusterIp, port, listenHost: options.listenHost });
      forwards.push(forward);
      urls.push(formatUrl(forward.host, forward.port, name, options));
    }
    if (forwards.length === 0) throw new MinikubeError("SVC_UNREACHABLE", `service ${service.namespace}/${service.name} has no TCP port, and other ports cannot be forwarded`);
    return { service, urls, forwards: [...forwards], close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Puts an address into the status of a service of type LoadBalancer, or takes it out. */
export async function setIngressIp(client: KubeClient, service: KubeService, ip: string | undefined): Promise<boolean> {
  const ingress = service.status?.loadBalancer?.ingress ?? [];
  if (ip === undefined ? ingress.length === 0 : ingress.length === 1 && ingress[0]!.ip === ip) return false;
  const path = `/api/v1/namespaces/${encodeURIComponent(service.metadata.namespace ?? "default")}/services/${encodeURIComponent(service.metadata.name)}/status`;
  try {
    await client.merge(path, { status: { loadBalancer: { ingress: ip === undefined ? null : [{ ip }] } } });
    return true;
  } catch (error) {
    // It was deleted in the meantime.
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Lists services of type LoadBalancer. */
export async function loadBalancers(client: KubeClient): Promise<KubeService[]> {
  return (await client.list<KubeService>("/api/v1/services")).filter((service) => service.spec.type === "LoadBalancer");
}

/** Reports whether the cluster has any Ingress. */
export async function hasIngress(client: KubeClient): Promise<boolean> {
  try {
    return (await client.list<KubeObject>("/apis/networking.k8s.io/v1/ingresses")).length > 0;
  } catch (error) {
    if (isMinikubeError(error, "MK_K8S_API")) return false;
    throw error;
  }
}
