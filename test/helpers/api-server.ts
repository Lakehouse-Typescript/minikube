import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MinikubeHome } from "../../src/config/home.js";
import { ProfileStore } from "../../src/config/profiles.js";
import type { ClusterConfig } from "../../src/config/types.js";
import { Kubeconfig } from "../../src/kube/kubeconfig.js";
import { createCertificate } from "../../src/pki/x509.js";
import { clusterFixture, nodeFixture } from "./cluster.js";
import { profileLabels, type Sandbox } from "./sandbox.js";

/** Answers of the API server by `METHOD /path`: a text, or something that goes out as JSON. */
export type Routes = Record<string, unknown>;

/** A cluster that looks real from outside: a profile, containers in the fake `docker`, and an API server on this computer. */
export class FakeCluster implements AsyncDisposable {
  private constructor(
    readonly config: ClusterConfig,
    /** Answers, which a test may change. */
    readonly routes: Routes,
    /** Requests that the API server got, as `METHOD /path?query`. */
    readonly requests: { line: string; body: string }[],
    readonly server: Server,
    readonly port: number,
  ) {}

  static async create(box: Sandbox, options: { name?: string; nodes?: number; routes?: Routes; changes?: Parameters<typeof clusterFixture>[0] } = {}): Promise<FakeCluster> {
    const name = options.name ?? "demo";
    const authority = await createCertificate({ commonName: "minikubeCA", lifetime: 3_600_000, authority: true });
    const [server, client] = await Promise.all([
      createCertificate({ commonName: "minikube", lifetime: 3_600_000, issuer: authority, hosts: ["127.0.0.1"] }),
      createCertificate({ commonName: "minikube-user", organization: "system:masters", lifetime: 3_600_000, issuer: authority }),
    ]);
    const routes: Routes = { "GET /healthz": "ok", "GET /readyz": "ok", "GET /livez": "ok", ...options.routes };
    const requests: { line: string; body: string }[] = [];
    const listener = createServer({ cert: server.cert, key: server.key, ca: authority.cert, requestCert: true, rejectUnauthorized: true }, (incoming: IncomingMessage, outgoing: ServerResponse) => {
      let body = "";
      incoming.setEncoding("utf8").on("data", (text: string) => { body += text; }).on("end", () => {
        const line = `${incoming.method} ${incoming.url}`;
        requests.push({ line, body });
        const answer = routes[line] ?? routes[line.split("?")[0]!];
        if (answer === undefined) outgoing.writeHead(404, { "content-type": "application/json" }).end('{"kind":"Status","reason":"NotFound","message":"not found"}');
        else if (typeof answer === "string") outgoing.end(answer);
        else outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    const nodes = Array.from({ length: options.nodes ?? 1 }, (_, index) => nodeFixture({ Name: index === 0 ? "" : `m0${index + 1}`, IP: "127.0.0.1", Port: port, ControlPlane: index === 0 }));
    const config = clusterFixture({ Name: name, Driver: "docker", APIServerPort: port, Nodes: nodes, ...options.changes });
    const home = new MinikubeHome(box.path);
    await new ProfileStore(home).save(config);
    const profile = home.profile(name);
    await mkdir(profile, { recursive: true });
    const files = { ca: home.caCertificate, cert: join(profile, "client.crt"), key: join(profile, "client.key") };
    await Promise.all([writeFile(files.ca, authority.cert), writeFile(files.cert, client.cert), writeFile(files.key, client.key)]);
    await new Kubeconfig(box.join("kubeconfig")).set({ name, server: `https://127.0.0.1:${port}`, files });
    const labels = profileLabels(name);
    const machines = nodes.map(({ Name }) => (Name ? `${name}-${Name}` : name));
    await box.setDocker({
      containers: Object.fromEntries(machines.map((machine) => [machine, { status: "running", labels, ip: "127.0.0.1", ports: { [port]: port } }])),
      volumes: Object.fromEntries(machines.map((machine) => [machine, { labels }])),
      networks: { [name]: { subnet: "192.168.49.0/24", labels } },
      rules: [
        { match: "exec .* systemctl is-active kubelet$", stdout: "active" },
        { match: "exec .*pgrep -xnf", stdout: "0" },
        { match: "exec .*df --output=pcent", stdout: "7" },
      ],
    });
    return new FakeCluster(config, routes, requests, listener, port);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }
}
