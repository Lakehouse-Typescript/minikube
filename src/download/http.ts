import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as tls from "node:tls";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { retry, throwIfAborted } from "../util/async.js";
import { errnoOf } from "../util/fs.js";
import { contains, parseNetwork } from "../util/net.js";
import { VERSION } from "../version.js";

/** Where and how to reach the internet. */
export interface HttpContext {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
}

const IDLE_TIMEOUT = 30_000;
const MAX_REDIRECTS = 10;

/** Server answered, but not with the file. */
class HttpStatusError extends Error {
  constructor(readonly status: number, url: string) {
    super(`${url} answered with status ${status}`);
  }
}

/** Server leads away from an encrypted connection. */
class UnsafeRedirectError extends Error {}

/** Finds the proxy for a URL in `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. */
export function proxyFor(url: URL, env: NodeJS.ProcessEnv): URL | undefined {
  const read = (name: string): string | undefined => env[name.toLowerCase()] || env[name];
  const value = url.protocol === "https:" ? read("HTTPS_PROXY") : read("HTTP_PROXY");
  if (!value) return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.startsWith("127.") || host === "[::1]") return undefined;
  if (matchesNoProxy(host, url.port, read("NO_PROXY") ?? "")) return undefined;
  return new URL(value.includes("://") ? value : `http://${value}`);
}

/** Reports whether `NO_PROXY` covers a host: by name, by domain, by address or by network. */
export function matchesNoProxy(host: string, port: string, noProxy: string): boolean {
  return noProxy.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).some((entry) => {
    if (entry === "*") return true;
    if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(entry)) return /^\d+\.\d+\.\d+\.\d+$/.test(host) && contains(parseNetwork(entry), host);
    const [name, wantedPort] = entry.split(":") as [string, string?];
    if (wantedPort && wantedPort !== port) return false;
    const domain = name.replace(/^\*?\./, "");
    return host === domain || host.endsWith(`.${domain}`);
  });
}

const authorities = new Map<string, string[]>();

/** Authorities that Node.js ships, plus those of the system, so that company proxies work. */
export function trustedAuthorities(env: NodeJS.ProcessEnv): string[] {
  const key = `${env["SSL_CERT_FILE"] ?? ""}\n${env["NODE_EXTRA_CA_CERTS"] ?? ""}`;
  const known = authorities.get(key);
  if (known) return known;
  const list = new Set<string>(tls.rootCertificates);
  const getAuthorities = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  if (getAuthorities) for (const type of ["system", "extra"]) for (const pem of getAuthorities(type)) list.add(pem);
  const files = [env["SSL_CERT_FILE"], env["NODE_EXTRA_CA_CERTS"], ...(getAuthorities ? [] : ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"])];
  for (const file of files) {
    if (file && existsSync(file)) list.add(readFileSync(file, "utf8"));
  }
  const all = [...list];
  authorities.set(key, all);
  return all;
}

/** Opens a tunnel through an HTTP proxy. */
function connect(proxy: URL, target: URL, signal: AbortSignal | undefined): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${target.port || 443}`;
    const headers: Record<string, string> = { host: authority };
    if (proxy.username) headers["proxy-authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
    const send = proxy.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send({
      host: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || (proxy.protocol === "https:" ? 443 : 80), method: "CONNECT", path: authority, headers, timeout: IDLE_TIMEOUT,
      ...(signal && { signal }),
    });
    request.once("connect", (response, socket) => {
      // When TLS has ended, a late reset of the connection has no other listener, and it would end the process.
      socket.on("error", () => undefined);
      if (response.statusCode === 200) resolve(socket);
      else {
        socket.destroy();
        reject(new HttpStatusError(response.statusCode ?? 0, `The proxy ${proxy.host}, asked for ${authority},`));
      }
    });
    request.once("timeout", () => request.destroy(new Error(`the proxy ${proxy.host} does not answer`)));
    request.on("error", reject);
    request.end();
  });
}

async function send(url: URL, context: HttpContext, headers: Record<string, string>, method: string): Promise<IncomingMessage> {
  const proxy = proxyFor(url, context.env);
  const secure = url.protocol === "https:";
  const socket = proxy && secure ? await connect(proxy, url, context.signal) : undefined;
  return new Promise((resolve, reject) => {
    const base = { method, headers: { "user-agent": `minikube-typescript/${VERSION}`, ...headers }, timeout: IDLE_TIMEOUT, ...(context.signal && { signal: context.signal }) };
    const request = secure
      ? httpsRequest(url, {
        ...base,
        ca: trustedAuthorities(context.env),
        // Node.js only calls createConnection when there is no agent, not even the one that `false` makes.
        ...(!socket && { agent: false }),
        ...(socket && { createConnection: () => tls.connect({ socket, servername: url.hostname, ca: trustedAuthorities(context.env) }).once("close", () => socket.destroy()) }),
      })
      : proxy
        ? httpRequest({ ...base, agent: false, host: proxy.hostname, port: proxy.port || 80, path: url.href, headers: { ...base.headers, host: url.host } })
        : httpRequest(url, { ...base, agent: false });
    request.once("response", resolve);
    request.once("timeout", () => request.destroy(new Error(`${url.host} does not answer`)));
    request.on("error", reject);
    request.end();
  });
}

/** Sends a request and follows redirects. Any status but 200 is an error. */
async function open(address: string, context: HttpContext, headers: Record<string, string> = {}, method = "GET"): Promise<IncomingMessage> {
  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await send(url, context, headers, method);
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.resume();
      const next = new URL(response.headers.location, url);
      if (url.protocol === "https:" && next.protocol !== "https:") throw new UnsafeRedirectError(`${url.href} redirects to an address without encryption`);
      url = next;
      continue;
    }
    if (status === 200) return response;
    response.resume();
    throw new HttpStatusError(status, url.origin + url.pathname);
  }
  throw new Error(`${address} redirects too often`);
}

const UNTRUSTED = /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_|CERT_|ERR_TLS_CERT)/;
const isUntrusted = (error: unknown): boolean => UNTRUSTED.test(errnoOf(error) ?? "");
const worthRetrying = (error: unknown): boolean =>
  error instanceof HttpStatusError
    ? error.status === 429 || error.status >= 500
    : !isMinikubeError(error) && !(error instanceof UnsafeRedirectError) && !isUntrusted(error) && errnoOf(error) !== "ENOTFOUND";

function failedDownload(message: string, cause: unknown): MinikubeError {
  return new MinikubeError("INET_DOWNLOAD", `${message}: ${messageOf(cause)}`, {
    cause, ...(isUntrusted(cause) && { advice: "If a proxy of your company opens encrypted connections, name a file with its certificate in SSL_CERT_FILE" }),
  });
}

/** Reports whether a file exists at a URL. */
export async function exists(url: string, context: HttpContext): Promise<boolean> {
  try {
    const response = await retry(() => open(url, context, {}, "HEAD"), { timeout: 10_000, signal: context.signal, retryable: worthRetrying });
    response.resume();
    return true;
  } catch (error) {
    throwIfAborted(context.signal);
    if (error instanceof HttpStatusError) return false;
    throw failedDownload(`cannot reach ${new URL(url).host}`, error);
  }
}

/** Fetches a small text. */
export async function fetchText(url: string, context: HttpContext, headers: Record<string, string> = {}): Promise<string> {
  try {
    return await retry(async () => {
      const response = await open(url, context, headers);
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString();
    }, { timeout: 15_000, signal: context.signal, retryable: worthRetrying });
  } catch (error) {
    throwIfAborted(context.signal);
    throw failedDownload(`cannot download ${url}`, error);
  }
}

/** Options for {@link download}. */
export interface DownloadOptions {
  /** Expected SHA-256 in hexadecimal. */
  sha256?: string | undefined;
  mode?: number;
  onProgress?: (received: number, total: number | undefined) => void;
}

/** Downloads a file. It only appears at `path` when it is complete and has the right checksum. */
export async function download(url: string, path: string, context: HttpContext, options: DownloadOptions = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.download`;
  try {
    await retry(async () => {
      const response = await open(url, context);
      const total = Number(response.headers["content-length"]) || undefined;
      const hash = createHash("sha256");
      let received = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          received += chunk.length;
          options.onProgress?.(received, total);
          callback(null, chunk);
        },
      });
      response.setTimeout(IDLE_TIMEOUT, () => response.destroy(new Error(`${new URL(url).host} stopped sending`)));
      await pipeline(response, meter, createWriteStream(temporary, { mode: options.mode ?? 0o644 }));
      if (total !== undefined && received !== total) throw new Error(`got ${received} of ${total} bytes`);
      const digest = hash.digest("hex");
      if (options.sha256 && digest !== options.sha256.toLowerCase()) {
        throw new MinikubeError("INET_CHECKSUM", `${url} has the checksum ${digest}, but ${options.sha256} was expected`, { advice: "Try again. If it stays wrong, something between you and the server changes downloads." });
      }
    }, { timeout: 60_000, interval: 500, signal: context.signal, retryable: worthRetrying });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throwIfAborted(context.signal);
    if (isMinikubeError(error)) throw error;
    if (errnoOf(error) === "ENOSPC") throw new MinikubeError("RSRC_DOCKER_STORAGE", `no space left for ${path}`, { cause: error, advice: "Free up space on this computer" });
    throw failedDownload(`cannot download ${url}`, error);
  }
}
