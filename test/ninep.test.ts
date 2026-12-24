import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { NinePServer, PROTOCOL, type NinePOptions } from "../src/mount/ninep.js";

const ERROR_REPLY = 7;
const NO_FID = 0xffffffff;
const errno = { EPERM: 1, ENOENT: 2, EBADF: 9, EACCES: 13, EEXIST: 17, EINVAL: 22, EROFS: 30, ENOTEMPTY: 39 };

const u8 = (value: number): Buffer => Buffer.from([value]);
const u16 = (value: number): Buffer => { const data = Buffer.alloc(2); data.writeUInt16LE(value); return data; };
const u32 = (value: number): Buffer => { const data = Buffer.alloc(4); data.writeUInt32LE(value >>> 0); return data; };
const u64 = (value: number): Buffer => { const data = Buffer.alloc(8); data.writeBigUInt64LE(BigInt(value)); return data; };
const text = (value: string): Buffer => { const data = Buffer.from(value); return Buffer.concat([u16(data.length), data]); };

/** Speaks the protocol by hand, so that a test can also send what no kernel would. */
class Client {
  private received = Buffer.alloc(0);
  private readonly waiting = new Map<number, (reply: { type: number; body: Buffer }) => void>();
  private tag = 0;
  readonly closed: Promise<void>;

  constructor(private readonly socket: Socket) {
    this.closed = new Promise((resolve) => { socket.once("close", () => { resolve(); }); });
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
      while (this.received.length >= 4 && this.received.length >= this.received.readUInt32LE(0)) {
        const size = this.received.readUInt32LE(0);
        const message = this.received.subarray(0, size);
        this.received = this.received.subarray(size);
        const tag = message.readUInt16LE(5);
        this.waiting.get(tag)?.({ type: message.readUInt8(4), body: message.subarray(7) });
        this.waiting.delete(tag);
      }
    });
  }

  static async open(port: number): Promise<Client> {
    const socket = connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve).once("error", reject); });
    return new Client(socket);
  }

  raw(data: Buffer): void {
    this.socket.write(data);
  }

  /** Sends a request and gives back the body of the answer. Rejects with the number of the error. */
  async call(type: number, ...fields: Buffer[]): Promise<Buffer> {
    const tag = this.tag = (this.tag + 1) % 60_000;
    const body = Buffer.concat(fields);
    const reply = new Promise<{ type: number; body: Buffer }>((resolve) => this.waiting.set(tag, resolve));
    this.raw(Buffer.concat([u32(7 + body.length), u8(type), u16(tag), body]));
    const answer = await Promise.race([reply, this.closed.then(() => { throw new Error("the server closed the connection"); })]);
    if (answer.type === ERROR_REPLY) throw Object.assign(new Error(`error ${answer.body.readUInt32LE(0)}`), { errno: answer.body.readUInt32LE(0) });
    assert.equal(answer.type, type + 1);
    return answer.body;
  }

  version = (size = 65_536, name = PROTOCOL): Promise<Buffer> => this.call(100, u32(size), text(name));
  attach = (fid: number, tree = ""): Promise<Buffer> => this.call(104, u32(fid), u32(NO_FID), text("root"), text(tree), u32(0));
  walk = (fid: number, target: number, ...names: string[]): Promise<Buffer> => this.call(110, u32(fid), u32(target), u16(names.length), ...names.map(text));
  open = (fid: number, flags = 0): Promise<Buffer> => this.call(12, u32(fid), u32(flags));
  create = (fid: number, name: string, flags = 0o102, mode = 0o644): Promise<Buffer> => this.call(14, u32(fid), text(name), u32(flags), u32(mode), u32(0));
  clunk = (fid: number): Promise<Buffer> => this.call(120, u32(fid));
  mkdir = (fid: number, name: string): Promise<Buffer> => this.call(72, u32(fid), text(name), u32(0o755), u32(0));
  unlink = (fid: number, name: string, folder = false): Promise<Buffer> => this.call(76, u32(fid), text(name), u32(folder ? 0x200 : 0));
  rename = (from: number, name: string, to: number, newName: string): Promise<Buffer> => this.call(74, u32(from), text(name), u32(to), text(newName));
  symlink = (fid: number, name: string, target: string): Promise<Buffer> => this.call(16, u32(fid), text(name), text(target), u32(0));

  async read(fid: number, offset: number, count: number): Promise<Buffer> {
    const body = await this.call(116, u32(fid), u64(offset), u32(count));
    return body.subarray(4, 4 + body.readUInt32LE(0));
  }

  async write(fid: number, offset: number, data: Buffer): Promise<number> {
    return (await this.call(118, u32(fid), u64(offset), u32(data.length), data)).readUInt32LE(0);
  }

  /** All names in a folder, read in small steps. */
  async list(fid: number, count = 100): Promise<string[]> {
    const names: string[] = [];
    for (let offset = 0n; ;) {
      const body = await this.call(40, u32(fid), (() => { const data = Buffer.alloc(8); data.writeBigUInt64LE(offset); return data; })(), u32(count));
      const length = body.readUInt32LE(0);
      if (length === 0) return names;
      for (let at = 4; at < 4 + length;) {
        offset = body.readBigUInt64LE(at + 13);
        const size = body.readUInt16LE(at + 22);
        names.push(body.subarray(at + 24, at + 24 + size).toString());
        at += 24 + size;
      }
    }
  }

  end(): void {
    this.socket.destroy();
  }
}

const failsWith = (code: number) => (error: unknown): boolean => { assert.equal((error as { errno?: number }).errno, code); return true; };

describe("the file server", { skip: process.platform === "win32" }, () => {
  let folder: string;
  let root: string;
  before(async () => { folder = await mkdtemp(join(tmpdir(), "minikube-ts-9p-")); });
  after(() => rm(folder, { recursive: true, force: true }));
  beforeEach(async () => {
    await rm(folder, { recursive: true, force: true });
    root = join(folder, "root");
    await mkdir(join(root, "a/b"), { recursive: true });
    await writeFile(join(root, "a/file"), "content");
    await writeFile(join(folder, "outside"), "secret");
    await symlink("../outside", join(root, "escape"));
  });

  const serve = (options: Partial<NinePOptions> = {}): Promise<NinePServer> => NinePServer.open({ root, host: "127.0.0.1", uid: 1000, gid: 1000, ...options });
  const attached = async (server: NinePServer): Promise<Client> => {
    const client = await Client.open(server.port);
    await client.version();
    await client.attach(0);
    return client;
  };

  it("agrees on the version and the size of messages", async () => {
    await using server = await serve({ messageSize: 16_384 });
    const client = await Client.open(server.port);
    const answer = await client.version(1_000_000);
    assert.equal(answer.readUInt32LE(0), 16_384);
    assert.equal(answer.subarray(6).toString(), PROTOCOL);
    assert.equal((await client.version(8192, "9P2000")).subarray(6).toString(), "unknown");
    await assert.rejects(client.walk(0, 1), failsWith(errno.EPERM), "before attaching");
    client.end();
  });

  it("reads, writes and lists", async () => {
    await using server = await serve();
    const client = await attached(server);
    await client.walk(0, 1, "a", "file");
    await client.open(1);
    assert.equal((await client.read(1, 3, 100)).toString(), "tent");
    assert.equal((await client.read(1, 100, 100)).length, 0);

    await client.walk(0, 2, "a");
    await client.create(2, "größe");
    const data = Buffer.from("x".repeat(30_000));
    assert.equal(await client.write(2, 0, data), data.length);
    await client.clunk(2);
    assert.equal(await readFile(join(root, "a/größe"), "utf8"), data.toString());
    await assert.rejects(client.read(2, 0, 1), failsWith(errno.EBADF));

    for (let index = 0; index < 40; index++) await writeFile(join(root, "a/b", `entry-${index}`), "");
    await client.walk(0, 3, "a", "b");
    await client.open(3);
    const names = await client.list(3);
    assert.deepEqual(names.filter((name) => !/^\.\.?$/.test(name)).sort(), (await readdir(join(root, "a/b"))).sort());
    client.end();
  });

  it("makes, renames and removes", async () => {
    await using server = await serve();
    const client = await attached(server);
    await client.mkdir(0, "new");
    await assert.rejects(client.mkdir(0, "new"), failsWith(errno.EEXIST));
    await client.walk(0, 1, "a");
    await client.walk(0, 2, "new");
    await client.rename(1, "file", 2, "moved");
    assert.equal(await readFile(join(root, "new/moved"), "utf8"), "content");
    await assert.rejects(client.unlink(0, "new", true), failsWith(errno.ENOTEMPTY));
    await client.unlink(2, "moved");
    await client.unlink(0, "new", true);
    await assert.rejects(stat(join(root, "new")), { code: "ENOENT" });
    client.end();
  });

  it("keeps an open file usable after it was removed", async () => {
    await using server = await serve();
    const client = await attached(server);
    await client.walk(0, 1, "a", "file");
    await client.open(1);
    await client.walk(0, 2, "a");
    await client.unlink(2, "file");
    assert.equal((await client.read(1, 0, 100)).toString(), "content");
    client.end();
  });

  it("does not let a client out of the folder", async () => {
    await using server = await serve();
    const client = await attached(server);
    // ".." at the top stays at the top, as on Linux.
    await client.walk(0, 1, "..", "..", "a", "file");
    for (const name of ["../outside", "a/../../outside", "/etc/passwd", "a\0b", "", "."]) await assert.rejects(client.walk(0, 2, name), failsWith(errno.EINVAL), JSON.stringify(name));
    await assert.rejects(client.rename(0, "a", 0, "../a"), failsWith(errno.EINVAL));
    await assert.rejects(client.create(0, "../made"), failsWith(errno.EINVAL));

    // A link is only a text for the server. The client follows it on its own side.
    await client.walk(0, 3, "escape");
    await assert.rejects(client.open(3), (error: { errno?: number }) => error.errno !== undefined);
    assert.equal((await client.call(22, u32(3))).subarray(2).toString(), "../outside");
    await client.symlink(0, "up", "..");
    assert.equal((await client.walk(0, 4, "up", "outside")).readUInt16LE(0), 1, "the walk ends at the link");
    await assert.rejects(client.open(4), failsWith(errno.EBADF));
    assert.equal(await readFile(join(folder, "outside"), "utf8"), "secret");
    client.end();
  });

  it("refuses who does not know the secret", async () => {
    const problems: string[] = [];
    await using server = await serve({ secret: "s3cret", onProblem: (message) => problems.push(message) });
    const client = await Client.open(server.port);
    await client.version();
    await assert.rejects(client.attach(0), failsWith(errno.EACCES));
    await assert.rejects(client.attach(0, "s3creT"), failsWith(errno.EACCES));
    await assert.rejects(client.walk(0, 1, "a"), failsWith(errno.EPERM));
    await client.attach(0, "s3cret");
    await client.walk(0, 1, "a");
    assert.equal(problems.length, 2);
    assert.ok(!problems.join().includes("s3cret"));
    client.end();
  });

  it("changes nothing when it is read-only", async () => {
    await using server = await serve({ readOnly: true });
    const client = await attached(server);
    await assert.rejects(client.mkdir(0, "x"), failsWith(errno.EROFS));
    await assert.rejects(client.unlink(0, "escape"), failsWith(errno.EROFS));
    await client.walk(0, 1, "a", "file");
    await assert.rejects(client.open(1, 1), failsWith(errno.EROFS));
    await assert.rejects(client.open(1, 0o1000), failsWith(errno.EROFS), "opening to truncate");
    await client.open(1);
    assert.equal((await client.read(1, 0, 10)).toString(), "content");
    client.end();
  });

  it("survives nonsense, and goes on for others", async () => {
    await using server = await serve();
    const good = await attached(server);
    const messages = [Buffer.from("GET / HTTP/1.1\r\n\r\n"), Buffer.concat([u32(3), u8(0)]), Buffer.concat([u32(0xffffffff), u8(100), u16(0)]), Buffer.concat([u32(9), u8(100), u16(1), u16(9)]), Buffer.concat([u32(7), u8(116), u16(1)])];
    for (const message of messages) {
      const bad = await Client.open(server.port);
      bad.raw(message);
      if (message[4] === 116) await good.walk(0, 50, "a").then(() => good.clunk(50));
      else await bad.closed;
      bad.end();
    }
    await good.walk(0, 1, "a", "file");
    good.end();
  });

  it("answers many requests at once, in small and in joined pieces", async () => {
    await using server = await serve();
    const client = await attached(server);
    await client.walk(0, 1, "a", "file");
    await client.open(1);
    const answers = await Promise.all(Array.from({ length: 1000 }, () => client.read(1, 0, 7)));
    assert.ok(answers.every((answer) => answer.toString() === "content"));

    const slow = await Client.open(server.port);
    const greeting = Buffer.concat([u32(7 + 4 + 2 + PROTOCOL.length), u8(100), u16(9), u32(8192), text(PROTOCOL)]);
    for (const byte of greeting) { slow.raw(u8(byte)); await new Promise((resolve) => { setImmediate(resolve); }); }
    await slow.attach(0);
    assert.equal(server.clients, 2);
    slow.end();
    client.end();
  });

  it("needs a folder", async () => {
    await assert.rejects(serve({ root: join(folder, "outside") }), { code: "MK_USAGE" });
  });
});
