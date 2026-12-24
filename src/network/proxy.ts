import { createServer, request as plainRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Agent, request } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { MinikubeError, messageOf } from "../errors.js";
import { sleep } from "../util/async.js";

/** Host names a browser may use. Others could be web pages that try to reach the cluster through this computer. */
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Paths that run programs in pods, which this proxy keeps closed like `kubectl proxy` does. */
const CLOSED_PATH = /^\/api\/.*\/pods\/.*\/(exec|attach)/;

/** Headers that belong to one connection and are not passed on. */
const OWN_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

/** Serves the Kubernetes API on a port of this computer with the rights of the administrator, as `kubectl proxy` does. */
export class ApiProxy implements AsyncDisposable {
  private readonly sockets = new Set<Duplex>();

  private constructor(private readonly server: Server, private readonly agent: Agent, readonly port: number) {
    server.on("connection", (socket) => this.track(socket));
  }

  /** Starts to listen on 127.0.0.1. */
  static async open(context: Context, config: ClusterConfig, options: { port?: number | undefined } = {}): Promise<ApiProxy> {
    const client = await context.client(config);
    const { host, port, ca, cert, key } = client.endpoint;
    client.close();
    const agent = new Agent({ keepAlive: true, noDelay: true, ca, ...(cert && { cert }), ...(key && { key }) });
    const target = (incoming: IncomingMessage) => ({ host, port, agent, method: incoming.method, path: incoming.url, headers: forwardedHeaders(incoming, `${host}:${port}`) });
    const server = createServer({ noDelay: true }, (incoming, outgoing) => {
      if (refused(incoming)) return reject(outgoing);
      const call = request(target(incoming), (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers);
        answer.on("error", () => outgoing.destroy());
        answer.pipe(outgoing);
      });
      call.on("error", (error) => {
        if (outgoing.headersSent) {
          outgoing.destroy();
          return;
        }
        outgoing.writeHead(502, { "content-type": "text/plain" });
        outgoing.end(`the API server does not answer: ${messageOf(error)}\n`);
      });
      outgoing.on("close", () => call.destroy());
      incoming.on("error", () => call.destroy());
      incoming.pipe(call);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => reject(new MinikubeError("HOST_KUBECTL_PROXY", `cannot listen on 127.0.0.1:${options.port ?? 0}: ${messageOf(error)}`, { cause: error, advice: "Choose another port with --port, or 0 for a free one" })));
      server.listen(options.port ?? 0, "127.0.0.1", resolve);
    });
    const proxy = new ApiProxy(server, agent, (server.address() as AddressInfo).port);
    server.on("upgrade", (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on("error", () => socket.destroy());
      if (refused(incoming)) return void socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      const settings = target(incoming);
      const call = request({ ...settings, agent: false, ca, cert, key, headers: { ...settings.headers, connection: "upgrade", upgrade: incoming.headers.upgrade ?? "" } });
      call.on("error", () => socket.destroy());
      call.on("response", (answer) => {
        socket.end(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
        answer.resume();
      });
      call.on("upgrade", (answer: IncomingMessage, upstream: Socket, first: Buffer) => {
        proxy.track(upstream);
        const lines = answer.rawHeaders.flatMap((name, index, all) => (index % 2 === 0 ? [`${name}: ${all[index + 1]}`] : []));
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
        if (first.length > 0) socket.write(first);
        if (head.length > 0) upstream.write(head);
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
        socket.on("close", () => upstream.destroy());
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      socket.on("close", () => call.destroy());
      call.end();
    });
    return proxy;
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  /** Waits until a page behind this proxy answers with a success. */
  async waitFor(url: string, deadline: number): Promise<void> {
    for (;;) {
      let last: string;
      try {
        const status = await new Promise<number>((resolve, reject) => {
          const call = plainRequest(url, { timeout: 10_000, agent: false }, (answer) => {
            answer.resume();
            resolve(answer.statusCode ?? 0);
          });
          call.on("timeout", () => call.destroy(new Error("timed out")));
          call.on("error", reject);
          call.end();
        });
        if (status === 200) return;
        last = `unexpected response code: ${status}`;
      } catch (error) {
        last = messageOf(error);
      }
      if (Date.now() > deadline) throw new MinikubeError("SVC_URL_TIMEOUT", `${url} is not accessible: ${last}`);
      await sleep(500);
    }
  }

  /** Stops listening and ends all connections. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    this.agent.destroy();
    await closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

function refused(incoming: IncomingMessage): boolean {
  let path = incoming.url ?? "/";
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  return !LOCAL_HOST.test(incoming.headers.host ?? "") || CLOSED_PATH.test(path);
}

function reject(outgoing: ServerResponse): void {
  outgoing.writeHead(403, { "content-type": "text/plain" });
  outgoing.end("Forbidden\n");
}

function forwardedHeaders(incoming: IncomingMessage, host: string): Record<string, string | string[]> {
  const headers = Object.entries(incoming.headers).filter((entry): entry is [string, string | string[]] => entry[1] !== undefined && !OWN_HEADERS.has(entry[0]));
  return { ...Object.fromEntries(headers), host };
}
