import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, extname, join } from "node:path";
import type { MinikubeHome } from "../config/home.js";
import { controlPlanes, isHighlyAvailable, machineName, type ClusterConfig, type NodeConfig } from "../config/types.js";
import type { NodeFile } from "../node/runner.js";
import type { Reporter } from "../output/reporter.js";
import { ifExists, readIfExists, withFileLock, writeFileAtomic } from "../util/fs.js";
import { addressAt, parseNetwork } from "../util/net.js";
import { fromNanoseconds } from "../util/units.js";
import { createCertificate, holdsCertificate, isSignedBy, remainingLifetime, type CertificateOptions, type KeyPair } from "./x509.js";

/** Folder of the certificates on a node. */
export const NODE_CERTS = "/var/lib/minikube/certs";
/** Name every node uses for the API server. */
export const CONTROL_PLANE_ALIAS = "control-plane.minikube.internal";
const TEN_YEARS = 10 * 365 * 86_400_000;

/** Makes and stores the certificates of clusters, in the places where the original minikube has them. */
export class CertificateStore {
  constructor(private readonly home: MinikubeHome, private readonly report: Reporter) {}

  /** Reads a pair that is still good, or makes a new one. */
  private async ensure(certPath: string, keyPath: string, options: CertificateOptions): Promise<KeyPair & { created: boolean }> {
    const [cert, key] = await Promise.all([readIfExists(certPath), readIfExists(keyPath)]);
    if (cert !== undefined && key !== undefined) {
      const remaining = remainingLifetime({ cert, key });
      const trusted = !options.issuer || isSignedBy(cert, options.issuer.cert);
      if (remaining !== undefined && remaining > 0 && trusted) return { cert, key, created: false };
      if (remaining !== undefined && remaining <= 0) this.report.warning(`Certificate ${basename(certPath)} has expired. Generating a new one...`);
    }
    const pair = await createCertificate(options);
    await writeFileAtomic(keyPath, pair.key, 0o600);
    await writeFileAtomic(certPath, pair.cert, 0o644);
    return { ...pair, created: true };
  }

  /** The two authorities that all clusters share. */
  async sharedAuthorities(): Promise<{ ca: KeyPair; proxyCa: KeyPair }> {
    return withFileLock(this.home.join("ca-certs"), async () => {
      const make = (file: string, commonName: string): Promise<KeyPair> =>
        this.ensure(this.home.join(`${file}.crt`), this.home.join(`${file}.key`), { commonName, lifetime: TEN_YEARS, authority: true });
      const [ca, proxyCa] = await Promise.all([make("ca", "minikubeCA"), make("proxy-client-ca", "proxyClientCA")]);
      return { ca, proxyCa };
    });
  }

  /** The certificate that kubectl on this computer uses. */
  async clientCertificate(config: ClusterConfig): Promise<{ certPath: string; keyPath: string } & KeyPair> {
    const { ca } = await this.sharedAuthorities();
    const certPath = join(this.home.profile(config.Name), "client.crt");
    const keyPath = join(this.home.profile(config.Name), "client.key");
    const pair = await this.ensure(certPath, keyPath, {
      commonName: "minikube-user", organization: "system:masters", lifetime: fromNanoseconds(config.CertExpiration), issuer: ca,
    });
    return { certPath, keyPath, cert: pair.cert, key: pair.key };
  }

  /** The files a node needs, without those that kubeadm makes itself. */
  async nodeFiles(config: ClusterConfig, node: NodeConfig, daemonHost: string): Promise<NodeFile[]> {
    const { ca, proxyCa } = await this.sharedAuthorities();
    const files: NodeFile[] = [
      { path: `${NODE_CERTS}/ca.crt`, content: ca.cert, mode: 0o644 },
      { path: `${NODE_CERTS}/ca.key`, content: ca.key, mode: 0o600 },
      { path: `${NODE_CERTS}/proxy-client-ca.crt`, content: proxyCa.cert, mode: 0o644 },
      { path: `${NODE_CERTS}/proxy-client-ca.key`, content: proxyCa.key, mode: 0o600 },
    ];
    if (!node.ControlPlane) return files;
    const profile = this.home.profile(config.Name);
    const lifetime = fromNanoseconds(config.CertExpiration);
    const hosts = apiServerHosts(config, node, daemonHost);
    // The hash of the names is part of the file name, so a change of names gives a new certificate.
    const hash = createHash("sha1").update([...hosts].sort().join("/")).digest("hex").slice(0, 8);
    const [apiServer, proxyClient] = await Promise.all([
      this.ensure(join(profile, `apiserver.crt.${hash}`), join(profile, `apiserver.key.${hash}`), { commonName: "minikube", organization: "system:masters", lifetime, hosts, issuer: ca }),
      this.ensure(join(profile, "proxy-client.crt"), join(profile, "proxy-client.key"), { commonName: "aggregator", organization: "system:masters", lifetime, issuer: proxyCa }),
    ]);
    await writeFileAtomic(join(profile, "apiserver.crt"), apiServer.cert, 0o644);
    await writeFileAtomic(join(profile, "apiserver.key"), apiServer.key, 0o600);
    files.push(
      { path: `${NODE_CERTS}/apiserver.crt`, content: apiServer.cert, mode: 0o644 },
      { path: `${NODE_CERTS}/apiserver.key`, content: apiServer.key, mode: 0o600 },
      { path: `${NODE_CERTS}/proxy-client.crt`, content: proxyClient.cert, mode: 0o644 },
      { path: `${NODE_CERTS}/proxy-client.key`, content: proxyClient.key, mode: 0o600 },
    );
    return files;
  }

  /** Authorities the user put into `certs` and `files/etc/ssl/certs`, for the trust store of the nodes. */
  async extraAuthorities(): Promise<NodeFile[]> {
    const files: NodeFile[] = [{ path: "/usr/share/ca-certificates/minikubeCA.pem", content: await readFile(this.home.caCertificate) }];
    for (const folder of [this.home.join("certs"), this.home.join("files", "etc", "ssl", "certs")]) {
      const entries = (await ifExists(readdir(folder, { recursive: true, withFileTypes: true }))) ?? [];
      for (const entry of entries) {
        const extension = extname(entry.name).toLowerCase();
        if (!entry.isFile() || (extension !== ".crt" && extension !== ".pem")) continue;
        if (entry.parentPath === folder && (entry.name === "ca.pem" || entry.name === "cert.pem")) continue;
        const content = await readFile(join(entry.parentPath, entry.name), "utf8");
        if (holdsCertificate(content)) files.push({ path: `/usr/share/ca-certificates/${basename(entry.name, extname(entry.name))}.pem`, content });
      }
    }
    return files;
  }

  /** The authority and client certificate for the Docker daemons in the nodes. */
  async dockerClient(): Promise<{ ca: KeyPair; client: KeyPair }> {
    return withFileLock(this.home.join("machine_client"), async () => {
      const certs = (name: string): string => this.home.join("certs", name);
      const user = userInfo().username;
      const ca = await this.ensure(certs("ca.pem"), certs("ca-key.pem"), { organization: user, lifetime: TEN_YEARS, authority: true });
      const client = await this.ensure(certs("cert.pem"), certs("key.pem"), { organization: `${user}.<bootstrap>`, lifetime: TEN_YEARS, issuer: ca });
      await writeFileAtomic(this.home.join("ca.pem"), ca.cert, 0o644);
      await writeFileAtomic(this.home.join("cert.pem"), client.cert, 0o644);
      await writeFileAtomic(this.home.join("key.pem"), client.key, 0o600);
      return { ca, client };
    });
  }

  /** The certificate of the Docker daemon in one node. */
  async dockerServer(machine: string, hosts: readonly string[]): Promise<NodeFile[]> {
    const { ca } = await this.dockerClient();
    const certPath = this.home.join("machines", "server.pem");
    const pair = await createCertificate({
      organization: `${userInfo().username}.${machine}`, lifetime: TEN_YEARS, hosts: [...new Set([...hosts, "localhost", "127.0.0.1", "minikube", machine])], issuer: ca,
    });
    await writeFileAtomic(certPath, pair.cert, 0o644);
    await writeFileAtomic(this.home.join("machines", "server-key.pem"), pair.key, 0o600);
    return [
      { path: "/etc/docker/ca.pem", content: ca.cert, mode: 0o640 },
      { path: "/etc/docker/server.pem", content: pair.cert, mode: 0o640 },
      { path: "/etc/docker/server-key.pem", content: pair.key, mode: 0o640 },
    ];
  }
}

/** Every name and address the API server is reached by. */
export function apiServerHosts(config: ClusterConfig, node: NodeConfig, daemonHost: string): string[] {
  const kubernetes = config.KubernetesConfig;
  const domain = kubernetes.DNSDomain || "cluster.local";
  const serviceIp = addressAt(parseNetwork(kubernetes.ServiceCIDR || "10.96.0.0/12"), 1);
  const names = [
    ...(kubernetes.APIServerNames ?? []), kubernetes.APIServerName, CONTROL_PLANE_ALIAS, machineName(config, node),
    `kubernetes.default.svc.${domain}`, "kubernetes.default.svc", "kubernetes.default", "kubernetes", "localhost",
  ];
  const addresses = [
    ...(kubernetes.APIServerIPs ?? []), serviceIp, "127.0.0.1", "10.0.0.1", ...controlPlanes(config).map((plane) => plane.IP),
    ...(isHighlyAvailable(config) ? [kubernetes.APIServerHAVIP] : []),
  ];
  return [...new Set([...names, ...addresses, ...(daemonHost === "127.0.0.1" ? [] : [daemonHost])].filter(Boolean))];
}
