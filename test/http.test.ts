import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { MinikubeHome } from "../src/config/home.js";
import { Downloader } from "../src/download/artifacts.js";
import { CallbackReporter } from "../src/output/reporter.js";
import { silentLogger } from "../src/util/log.js";
import { download, exists, fetchText, matchesNoProxy, proxyFor } from "../src/download/http.js";
import { isMinikubeError } from "../src/errors.js";
import { createCertificate } from "../src/pki/x509.js";
import { sleep } from "../src/util/async.js";

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

describe("proxy settings", () => {
  const env = { HTTPS_PROXY: "http://proxy:3128", http_proxy: "plain:8080", NO_PROXY: "internal, .corp.example,10.0.0.0/8,api.example:6443" };

  it("chooses the proxy by scheme", () => {
    assert.equal(proxyFor(new URL("https://dl.k8s.io/x"), env)?.href, "http://proxy:3128/");
    assert.equal(proxyFor(new URL("http://dl.k8s.io/x"), env)?.href, "http://plain:8080/");
    assert.equal(proxyFor(new URL("https://dl.k8s.io/x"), {}), undefined);
  });

  it("never sends local addresses to a proxy", () => {
    for (const url of ["https://localhost:1/", "https://127.0.0.1/", "https://[::1]/"]) assert.equal(proxyFor(new URL(url), env), undefined);
  });

  it("follows NO_PROXY", () => {
    for (const host of ["internal", "a.internal", "x.corp.example", "10.1.2.3"]) assert.ok(matchesNoProxy(host, "", env.NO_PROXY), host);
    for (const host of ["notinternal", "11.1.2.3", "corp.example.org"]) assert.ok(!matchesNoProxy(host, "", env.NO_PROXY), host);
    assert.ok(matchesNoProxy("api.example", "6443", env.NO_PROXY));
    assert.ok(!matchesNoProxy("api.example", "443", env.NO_PROXY));
    assert.ok(matchesNoProxy("anything", "", "*"));
  });
});

describe("downloads", () => {
  const body = Buffer.from("kubelet ".repeat(50_000));
  const sha256 = createHash("sha256").update(body).digest("hex");
  const open = new Set<Socket>();
  let folder: string;
  let secure: Server;
  let plain: Server;
  let proxy: Server;
  let env: NodeJS.ProcessEnv;
  let base: string;
  let failures = 0;
  let missingRequests = 0;
  let resetNext = false;
  const tunnels: string[] = [];

  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.url === "/file") response.writeHead(200, { "content-length": body.length }).end(request.method === "HEAD" ? undefined : body);
    else if (request.url === "/moved") response.writeHead(302, { location: "/file" }).end();
    else if (request.url === "/unsafe") response.writeHead(302, { location: `${base}/file` }).end();
    else if (request.url === "/flaky" && failures++ < 2) response.writeHead(503).end();
    else if (request.url === "/flaky") response.end("at last");
    else if (request.url === "/short") {
      response.writeHead(200, { "content-length": body.length });
      response.write(body.subarray(0, 100), () => response.destroy());
    } else {
      missingRequests++;
      response.writeHead(404).end();
    }
  };

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "minikube-http-"));
    const pair = await createCertificate({ commonName: "files.test", hosts: ["files.test"], lifetime: 3_600_000, authority: true });
    await writeFile(join(folder, "ca.pem"), pair.cert);
    secure = createHttpsServer(pair, answer);
    plain = createHttpServer(answer);
    base = `http://127.0.0.1:${await listen(plain)}`;
    const port = await listen(secure);
    proxy = createHttpServer((_request, response) => response.writeHead(400).end());
    proxy.on("connect", (request, socket: Socket) => {
      tunnels.push(request.url!);
      if (request.headers["proxy-authorization"] !== `Basic ${Buffer.from("user:pa ss").toString("base64")}`) {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        return;
      }
      if (resetNext) {
        resetNext = false;
        socket.resetAndDestroy();
        return;
      }
      const upstream = connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        socket.pipe(upstream).pipe(socket, { end: false });
      });
      open.add(socket);
      upstream.on("error", () => undefined);
      socket.on("error", () => undefined);
      // An upstream close can precede delivery to the client. The test resets the tunnel after reading the response.
      socket.once("close", () => {
        open.delete(socket);
        upstream.destroy();
      });
    });
    env = { HTTPS_PROXY: `http://user:pa%20ss@127.0.0.1:${await listen(proxy)}`, SSL_CERT_FILE: join(folder, "ca.pem") };
  });

  after(async () => {
    for (const server of [secure, plain, proxy]) {
      server.close();
      server.closeAllConnections();
    }
    for (const socket of open) socket.destroy();
    await rm(folder, { recursive: true });
  });

  it("checks pinned archives offline before reusing them", async () => {
    const downloader = new Downloader({ home: new MinikubeHome(folder), http: { env: {} }, report: new CallbackReporter(undefined), logger: silentLogger });
    const args = ["v1.37.0", "containerd", "amd64"] as const;
    const path = downloader.preloadPath(...args);
    await mkdir(dirname(path), { recursive: true });
    for (const content of ["", "partial archive"]) {
      await writeFile(path, content);
      await assert.rejects(downloader.preload(...args), { code: "INET_CHECKSUM", message: /Cached archive/, advice: /fresh copy/ });
      assert.equal(await readFile(path, "utf8"), content);
    }
  });

  it("stores a file with the right checksum and mode", async () => {
    const path = join(folder, "deep", "kubelet");
    const progress: number[] = [];
    await download(`${base}/moved`, path, { env: {} }, { sha256, mode: 0o755, onProgress: (received) => progress.push(received) });
    assert.deepEqual(await readFile(path), body);
    assert.equal(progress.at(-1), body.length);
    assert.deepEqual(await readdir(join(folder, "deep")), ["kubelet"]);
  });

  it("refuses a file with another checksum and leaves nothing behind", async () => {
    const path = join(folder, "wrong", "kubelet");
    await assert.rejects(download(`${base}/file`, path, { env: {} }, { sha256: "0".repeat(64) }), (error) => isMinikubeError(error, "INET_CHECKSUM"));
    assert.deepEqual(await readdir(join(folder, "wrong")), []);
  });

  it("goes through a proxy, also one that resets connections", async () => {
    resetNext = true;
    assert.deepEqual(Buffer.from(await fetchText("https://files.test/file", { env })), body);
    assert.ok(tunnels.length >= 2, "the first tunnel reset, so the client had to reconnect");
    assert.equal(await exists("https://files.test/file", { env }), true);
    assert.equal(await exists("https://files.test/none", { env }), false);
    // A reset that comes late must not end the process.
    for (const socket of open) socket.resetAndDestroy();
    await sleep(100);
    assert.deepEqual(new Set(tunnels), new Set(["files.test:443"]));
  });

  it("tells about a proxy that refuses", async () => {
    await assert.rejects(fetchText("https://files.test/file", { env: { ...env, HTTPS_PROXY: env["HTTPS_PROXY"]!.replace("user", "nobody") } }), /asked for files\.test:443, answered with status 407/);
  });

  it("does not trust other authorities", async () => {
    const strange = { env: { HTTPS_PROXY: env["HTTPS_PROXY"] } };
    await assert.rejects(download("https://files.test/file", join(folder, "x"), strange), (error) => isMinikubeError(error, "INET_DOWNLOAD") && error.message.includes("self-signed") && error.advice?.includes("SSL_CERT_FILE") === true);
  });

  it("never leaves encryption on a redirect", async () => {
    await assert.rejects(exists("https://files.test/unsafe", { env }), /redirects to an address without encryption/);
  });

  it("tries again when the server has trouble", async () => {
    assert.equal(await fetchText(`${base}/flaky`, { env: {} }), "at last");
  });

  it("gives up on a missing file at once", async () => {
    const before = missingRequests;
    await assert.rejects(fetchText(`${base}/none`, { env: {} }), (error) => isMinikubeError(error, "INET_DOWNLOAD") && error.message.includes("status 404"));
    assert.equal(missingRequests - before, 1);
  });

  it("stops when it is told to", async () => {
    await assert.rejects(download(`${base}/short`, join(folder, "x"), { env: {}, signal: AbortSignal.timeout(700) }), (error) => isMinikubeError(error, "MK_INTERRUPTED"));
    assert.ok(!(await readdir(folder)).some((name) => name.includes("download")));
  });
});
