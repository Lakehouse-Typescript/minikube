import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { describe, it } from "node:test";
import { missingNetworkImage } from "../src/cni/index.js";
import { NodeRunner } from "../src/node/runner.js";
import { Engine } from "../src/oci/engine.js";
import { PortForward } from "../src/network/forward.js";
import { formatUrl } from "../src/network/services.js";
import { matchRoute } from "../src/network/tunnel.js";
import { Minikube } from "../src/index.js";
import { silentLogger } from "../src/util/log.js";
import { FakeCluster } from "./helpers/api-server.js";
import { clusterFixture } from "./helpers/cluster.js";
import { Sandbox, profileLabels } from "./helpers/sandbox.js";

const posix = { skip: process.platform === "win32" && "the fake docker is a script" };

describe("URLs of services", () => {
  it("follow a template", () => {
    assert.equal(formatUrl("1.2.3.4", 80, "web", {}), "http://1.2.3.4:80");
    assert.equal(formatUrl("1.2.3.4", 80, "web", { https: true }), "https://1.2.3.4:80");
    assert.equal(formatUrl("1.2.3.4", 80, "web", { format: "{{.Name}} at {{.IP}}:{{.Port}}" }), "web at 1.2.3.4:80");
  });
});

describe("routes", () => {
  it("are found in the output of ip", () => {
    const table = "default via 10.0.0.1 dev eth0\n10.96.0.0/12 via 192.168.49.2 dev br-1\n10.244.0.0/16 dev cni0 scope link\n192.168.49.0/24 dev br-1 proto kernel\n";
    assert.equal(matchRoute(table, "10.96.0.0/12").gateway, "192.168.49.2");
    assert.equal(matchRoute(table, "10.244.0.0/16").gateway, "0.0.0.0");
    assert.equal(matchRoute(table, "10.96.0.0/16").gateway, undefined);
    assert.equal(matchRoute("", "10.96.0.0/12").gateway, undefined);
  });
});

describe("the pod network", posix, () => {
  it("needs an image only where none is there", async () => {
    await using box = await Sandbox.create();
    const node = new NodeRunner("demo", new Engine("docker", box.env, silentLogger, undefined));
    const several = clusterFixture({ MultiNodeRequested: true, KubernetesConfig: { ContainerRuntime: "docker" } });
    await box.setDocker({ containers: { demo: { status: "running", labels: {}, ip: "", ports: {} } }, rules: [{ match: "crictl .*images", stdout: "" }] });
    assert.match(await missingNetworkImage(several, node) ?? "", /^docker\.io\/kindest\/kindnetd:v\d/);
    assert.equal(await missingNetworkImage(clusterFixture({ KubernetesConfig: { ContainerRuntime: "docker" } }), node), undefined, "one node uses the bridge");
    await box.setDocker({ containers: { demo: { status: "running", labels: {}, ip: "", ports: {} } }, rules: [{ match: "crictl .*images", stdout: "docker.io/kindest/kindnetd:v20250512-df8de77b\n" }] });
    assert.equal(await missingNetworkImage(several, node), undefined, "an older one does as well");
  });
});

describe("a forwarded port", posix, () => {
  /** A server that sends back what it gets, and says goodbye once the client has finished. */
  const echo = async (): Promise<{ port: number; sockets: Set<Socket>; close: () => void }> => {
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket.on("error", () => undefined).on("close", () => sockets.delete(socket)));
      socket.on("data", (chunk) => socket.write(chunk)).on("end", () => socket.end("bye"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, sockets, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
  };
  const box = (): Promise<Sandbox> => Sandbox.create({ containers: { demo: { status: "running", labels: profileLabels("demo"), ip: "", ports: {} } } });
  const runner = (sandbox: Sandbox): NodeRunner => new NodeRunner("demo", new Engine("docker", sandbox.env, silentLogger, undefined));

  const talk = (port: number, data: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    connect({ port, host: "127.0.0.1" }).on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => { resolve(Buffer.concat(chunks)); }).on("error", reject).end(data);
  });

  it("carries data both ways, also after one side has finished", async () => {
    await using sandbox = await box();
    const target = await echo();
    await using forward = await PortForward.open({ runner: runner(sandbox), host: "10.96.0.1", port: target.port });
    const data = Buffer.alloc(300_000, "0123456789");
    const answers = await Promise.all(Array.from({ length: 5 }, () => talk(forward.port, data)));
    for (const answer of answers) assert.equal(answer.toString(), `${data.toString()}bye`);
    assert.deepEqual((await sandbox.dockerCalls())[0], ["exec", "-i", "demo", "socat", "-t", "300", "-", `TCP:10.96.0.1:${target.port},nodelay,connect-timeout=10`]);
    target.close();
  });

  it("ends its connections when it is closed", async () => {
    await using sandbox = await box();
    const target = await echo();
    const forward = await PortForward.open({ runner: runner(sandbox), host: "x", port: target.port });
    const socket = connect({ port: forward.port, host: "127.0.0.1" });
    socket.write("hello");
    await new Promise((resolve) => { socket.once("data", resolve); });
    const closed = new Promise((resolve) => { socket.once("close", resolve); });
    await forward.close();
    await closed;
    await assert.rejects(talk(forward.port, Buffer.from("x")), { code: "ECONNREFUSED" });
    target.close();
  });

  it("closes a connection that leads nowhere, and says when a port is taken", async () => {
    await using sandbox = await box();
    await using forward = await PortForward.open({ runner: runner(sandbox), host: "x", port: 1 });
    assert.equal((await talk(forward.port, Buffer.from("x")).catch(() => Buffer.alloc(0))).length, 0);
    await assert.rejects(PortForward.open({ runner: runner(sandbox), host: "x", port: 1, listenPort: forward.port }), { code: "DRV_PORT_FORWARD", advice: /uses port/ });
  });
});

describe("the proxy for the API", posix, () => {
  const ask = (port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers }, (answer) => {
      let body = "";
      answer.setEncoding("utf8").on("data", (text: string) => { body += text; }).on("end", () => { resolve({ status: answer.statusCode ?? 0, body }); });
    }).on("error", reject).end();
  });

  it("passes requests on with the rights of the administrator", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { routes: { "GET /version": { gitVersion: "v1.37.0" } } });
    const cluster = await new Minikube({ home: box.path, env: box.env }).cluster("demo");
    await using proxy = await cluster.proxy();
    assert.deepEqual(await ask(proxy.port, "/version?x=1"), { status: 200, body: '{"gitVersion":"v1.37.0"}' });
    assert.equal(fake.requests.at(-1)?.line, "GET /version?x=1");
    assert.equal((await ask(proxy.port, "/nothing")).status, 404);
  });

  it("is closed for web pages and for running programs in pods", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box, { routes: { "GET /version": "ok" } });
    const cluster = await new Minikube({ home: box.path, env: box.env }).cluster("demo");
    await using proxy = await cluster.proxy();
    assert.equal((await ask(proxy.port, "/version", { host: "evil.example" })).status, 403);
    assert.equal((await ask(proxy.port, "/api/v1/namespaces/default/pods/x/exec?command=sh", {}, "POST")).status, 403);
    assert.equal((await ask(proxy.port, "/version", { host: `localhost:${proxy.port}` })).status, 200);
    assert.equal(fake.requests.length, 1);
  });

  it("carries connections that change their protocol", async () => {
    await using box = await Sandbox.create();
    await using fake = await FakeCluster.create(box);
    fake.server.on("upgrade", (_: IncomingMessage, socket: Duplex) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\nfirst ");
      socket.on("error", () => undefined).on("data", (chunk) => socket.write(chunk));
    });
    const cluster = await new Minikube({ home: box.path, env: box.env }).cluster("demo");
    await using proxy = await cluster.proxy();
    const text = await new Promise<string>((resolve, reject) => {
      request({ host: "127.0.0.1", port: proxy.port, path: "/api/v1/namespaces/default/pods/x/portforward", headers: { connection: "upgrade", upgrade: "websocket" } })
        .on("upgrade", (_, socket, head) => {
          let received = head.toString();
          socket.on("data", (chunk: Buffer) => { received += chunk.toString(); if (received.endsWith("ping")) { socket.destroy(); resolve(received); } });
          socket.write("ping");
        })
        .on("error", reject).end();
    });
    assert.equal(text, "first ping");
  });

  it("answers when the cluster does not", async () => {
    await using box = await Sandbox.create();
    const fake = await FakeCluster.create(box);
    const cluster = await new Minikube({ home: box.path, env: box.env }).cluster("demo");
    await using proxy = await cluster.proxy();
    await fake[Symbol.asyncDispose]();
    const { status, body } = await ask(proxy.port, "/version");
    assert.equal(status, 502);
    assert.match(body, /API server does not answer/);
  });
});
