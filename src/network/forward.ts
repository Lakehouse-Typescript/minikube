import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { MinikubeError, messageOf } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import { errnoOf } from "../util/fs.js";

/** Where a forwarded port leads and where it listens. */
export interface ForwardTarget {
  /** Node that opens the connections. */
  runner: NodeRunner;
  /** Address as the node sees it. */
  host: string;
  port: number;
  /** Address to listen on. Default `127.0.0.1`. An empty text or `*` means all. */
  listenHost?: string | undefined;
  /** Port to listen on. Default: a free one. */
  listenPort?: number | undefined;
}

/** A port of this computer that leads into the cluster until it is closed. */
export class PortForward implements AsyncDisposable {
  private readonly connections = new Map<Socket, ChildProcess>();

  private constructor(
    private readonly server: Server,
    private readonly target: ForwardTarget,
    /** Address this computer listens on. */
    readonly host: string,
    /** Port this computer listens on. */
    readonly port: number,
  ) {
    server.on("connection", (socket) => this.connect(socket));
  }

  /** Starts to listen. */
  static async open(target: ForwardTarget): Promise<PortForward> {
    const wanted = target.listenHost ?? "127.0.0.1";
    const host = wanted === "" || wanted === "*" ? undefined : wanted;
    const server = createServer({ allowHalfOpen: true, noDelay: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => {
        const code = errnoOf(error);
        const port = target.listenPort ?? 0;
        const advice = code === "EACCES" ? `Port ${port} is only open to the administrator: run the command with sudo` : code === "EADDRINUSE" ? `Stop the program that uses port ${port}` : undefined;
        reject(new MinikubeError("DRV_PORT_FORWARD", `cannot listen on ${host ?? "*"}:${port}: ${messageOf(error)}`, { cause: error, ...(advice && { advice }) }));
      });
      server.listen({ port: target.listenPort ?? 0, ...(host && { host }) }, resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new MinikubeError("DRV_PORT_FORWARD", "the forwarded port has no number");
    return new PortForward(server, target, host ?? "127.0.0.1", address.port);
  }

  /** Every connection gets its own process in the node, which ends with it. */
  private connect(socket: Socket): void {
    const { runner, host, port } = this.target;
    const [program, ...prefix] = runner.engine.command;
    const address = host.includes(":") ? `[${host}]` : host;
    // socat waits this long for the other direction once one side has finished sending.
    const child = spawn(program, [...prefix, "exec", "-i", runner.name, "socat", "-t", "300", "-", `TCP:${address}:${port},nodelay,connect-timeout=10`], {
      stdio: ["pipe", "pipe", "ignore"], env: runner.engine.env, windowsHide: true,
    });
    this.connections.set(socket, child);
    const end = (): void => {
      if (!this.connections.delete(socket)) return;
      socket.destroy();
      child.kill();
    };
    child.stdin.on("error", () => undefined);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    socket.once("error", end);
    socket.once("close", end);
    child.once("error", end);
    child.once("exit", () => {
      if (!this.connections.delete(socket)) return;
      // What was read before the end may still be on its way to the client.
      child.stdout.once("end", () => socket.end());
      if (child.stdout.readableEnded) socket.end();
    });
  }

  /** Stops listening and ends all connections. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const [socket, child] of this.connections) {
      this.connections.delete(socket);
      socket.destroy();
      child.kill();
    }
    await closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
