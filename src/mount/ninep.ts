import { constants, type BigIntStats } from "node:fs";
import { link, lstat, lutimes, mkdir, open, readdir, readlink, rename, rm, rmdir, stat, statfs, symlink, truncate, chmod, unlink, type FileHandle } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { MinikubeError, messageOf } from "../errors.js";
import { errnoOf } from "../util/fs.js";

/** Protocol that the server speaks. */
export const PROTOCOL = "9P2000.L";
/** Largest message, in bytes, that the server agrees to. */
export const MAX_MESSAGE = 1024 * 1024;

const HEADER = 7;
const MIN_MESSAGE = 4096;
/** Requests that one connection may have open before the server stops to read more. */
const MAX_PENDING = 256;
const MAX_FIDS = 65_536;

/** Requests by number. The answer to a request has the next number. */
const REQUEST = {
  statfs: 8, lopen: 12, lcreate: 14, symlink: 16, mknod: 18, rename: 20, readlink: 22, getattr: 24, setattr: 26,
  xattrwalk: 30, xattrcreate: 32, readdir: 40, fsync: 50, lock: 52, getlock: 54, link: 70, mkdir: 72, renameat: 74, unlinkat: 76,
  version: 100, auth: 102, attach: 104, flush: 108, walk: 110, read: 116, write: 118, clunk: 120, remove: 122,
} as const;
const ERROR_REPLY = 7;

/** Numbers of errors on Linux. The protocol uses them whatever this computer runs. */
const ERRNO: Readonly<Record<string, number>> = {
  EPERM: 1, ENOENT: 2, EIO: 5, ENXIO: 6, EBADF: 9, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENODEV: 19, ENOTDIR: 20, EISDIR: 21, EINVAL: 22,
  ENFILE: 23, EMFILE: 24, ETXTBSY: 26, EFBIG: 27, ENOSPC: 28, ESPIPE: 29, EROFS: 30, EMLINK: 31, ENAMETOOLONG: 36, ENOTEMPTY: 39, ELOOP: 40, EOPNOTSUPP: 95, ENOTSUP: 95, EDQUOT: 122,
};

/** An error that goes to the client under its Linux name. */
class ProtocolError extends Error {
  constructor(readonly code: keyof typeof ERRNO) {
    super(code);
  }
}

/** Reads the fields of a request. */
class Fields {
  private at = 0;

  constructor(private readonly data: Buffer) {}

  private take(length: number): number {
    const start = this.at;
    if (start + length > this.data.length) throw new RangeError("the message is too short");
    this.at += length;
    return start;
  }

  u16(): number { return this.data.readUInt16LE(this.take(2)); }
  u32(): number { return this.data.readUInt32LE(this.take(4)); }
  u64(): bigint { return this.data.readBigUInt64LE(this.take(8)); }
  skip(length: number): void { this.take(length); }
  bytes(length: number): Buffer { const start = this.take(length); return this.data.subarray(start, start + length); }
  /** A text, with every byte as one character so that names in any encoding survive. */
  text(): string { return this.bytes(this.u16()).toString("latin1"); }
}

/** Builds the fields of an answer. */
class Answer {
  private readonly parts: Buffer[] = [];

  private number(length: number, write: (buffer: Buffer) => void): this {
    const buffer = Buffer.allocUnsafe(length);
    write(buffer);
    this.parts.push(buffer);
    return this;
  }

  u8(value: number): this { return this.number(1, (buffer) => buffer.writeUInt8(value)); }
  u16(value: number): this { return this.number(2, (buffer) => buffer.writeUInt16LE(value)); }
  u32(value: number): this { return this.number(4, (buffer) => buffer.writeUInt32LE(value >>> 0)); }
  u64(value: bigint | number): this { return this.number(8, (buffer) => buffer.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)))); }
  text(value: string): this { const data = Buffer.from(value, "latin1"); return this.u16(data.length).bytes(data); }
  bytes(value: Buffer): this { this.parts.push(value); return this; }
  qid(info: BigIntStats): this { return this.u8(info.isDirectory() ? 0x80 : info.isSymbolicLink() ? 0x02 : 0).u32(Number((info.mtimeNs ^ (info.size << 8n)) & 0xffffffffn)).u64(info.ino); }
  toBuffer(): Buffer { return Buffer.concat(this.parts); }
}

/** A file or folder that a client works with. */
interface Fid {
  /** Path below the exported folder, one character per byte, without a slash at the start. Empty for the folder itself. */
  path: string;
  handle?: FileHandle;
  /** The file or folder was removed. Its path may lead to something else by now, so only an open handle still works. */
  gone?: boolean;
  /** Names in the folder, kept from the first read on so that later reads continue where the last one ended. */
  names?: string[];
}

function pathOf(fid: Fid): string {
  if (fid.gone) throw new ProtocolError("ENOENT");
  return fid.path;
}

/** What a server exports and to whom. */
export interface NinePOptions {
  /** Folder to export. */
  root: string;
  /** Address to listen on. */
  host: string;
  /** Port to listen on. Default: a free one. */
  port?: number | undefined;
  /** Owner that clients see on all files. Requests to change the owner are accepted and have no effect. */
  uid: number;
  gid: number;
  /** Secret that clients have to give as the name of the tree. Without it anybody who reaches the port may use the files. */
  secret?: string | undefined;
  /** Largest message in bytes. */
  messageSize?: number | undefined;
  /** Refuse all changes. */
  readOnly?: boolean | undefined;
  /** Receives problems with connections. */
  onProblem?: ((message: string) => void) | undefined;
}

/**
 * Lets requests that only look up paths run side by side, and those that take names away alone.
 * Otherwise a client could swap a folder for a link while another of its requests is on the way through it.
 */
class Gate {
  private readers = 0;
  private last: Promise<void> = Promise.resolve();
  private idle: (() => void) | undefined;

  async shared<T>(action: () => Promise<T>): Promise<T> {
    let seen: Promise<void>;
    do await (seen = this.last); while (seen !== this.last);
    this.readers++;
    try {
      return await action();
    } finally {
      if (--this.readers === 0) this.idle?.();
    }
  }

  async exclusive<T>(action: () => Promise<T>): Promise<T> {
    const before = this.last;
    let done!: () => void;
    this.last = new Promise((resolve) => { done = resolve; });
    try {
      await before;
      if (this.readers > 0) await new Promise<void>((resolve) => { this.idle = resolve; });
      this.idle = undefined;
      return await action();
    } finally {
      done();
    }
  }
}

/** A file server for the 9P2000.L protocol, which Linux mounts without further programs. */
export class NinePServer implements AsyncDisposable {
  private readonly connections = new Set<Connection>();
  private readonly gate = new Gate();

  private constructor(private readonly server: Server, private readonly options: NinePOptions, /** Port the server listens on. */ readonly port: number) {
    server.on("connection", (socket) => {
      const connection = new Connection(socket, options, this.connections, this.gate);
      this.connections.add(connection);
      socket.once("close", () => {
        this.connections.delete(connection);
        void connection.release();
      });
    });
  }

  /** Starts to export a folder. */
  static async open(options: NinePOptions): Promise<NinePServer> {
    if (!(await stat(options.root)).isDirectory()) throw new MinikubeError("MK_USAGE", `${options.root} is not a directory`);
    const server = createServer({ noDelay: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => reject(new MinikubeError("GUEST_MOUNT", `the file server cannot listen on ${options.host}:${options.port ?? 0}: ${messageOf(error)}`, { cause: error })));
      server.listen(options.port ?? 0, options.host, resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new MinikubeError("GUEST_MOUNT", "the file server has no port");
    return new NinePServer(server, options, address.port);
  }

  /** Number of clients that are connected. */
  get clients(): number {
    return this.connections.size;
  }

  /** Ends all connections and stops listening. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const connection of this.connections) connection.end();
    await closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

class Connection {
  readonly fids = new Map<number, Fid>();
  private readonly pending = new Map<number, Promise<void>>();
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private messageSize = 8192;
  private attached = false;
  private paused = false;

  constructor(private readonly socket: Socket, private readonly options: NinePOptions, private readonly all: ReadonlySet<Connection>, private readonly gate: Gate) {
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("drain", () => this.flow());
    socket.on("error", (error) => options.onProblem?.(messageOf(error)));
  }

  end(): void {
    this.socket.destroy();
  }

  /** Closes all files that the client left open. */
  async release(): Promise<void> {
    await Promise.allSettled(this.pending.values());
    const handles = [...this.fids.values()].flatMap(({ handle }) => (handle ? [handle] : []));
    this.fids.clear();
    await Promise.allSettled(handles.map((handle) => handle.close()));
  }

  // --- messages ---------------------------------------------------------------------------

  private receive(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    while (this.buffered >= 4) {
      if (this.chunks[0]!.length < 4) this.chunks.splice(0, this.chunks.length, Buffer.concat(this.chunks));
      const size = this.chunks[0]!.readUInt32LE(0);
      if (size < HEADER || size > this.messageSize) return this.fail(`a message of ${size} bytes`);
      if (this.buffered < size) break;
      const data = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      this.chunks.length = 0;
      if (data.length > size) this.chunks.push(data.subarray(size));
      this.buffered = data.length - size;
      this.accept(data.readUInt8(4), data.readUInt16LE(5), data.subarray(HEADER, size));
      if (this.socket.destroyed) return;
    }
    this.flow();
  }

  /** Stops reading while there is too much to do or the client does not take its answers. */
  private flow(): void {
    const busy = this.pending.size >= MAX_PENDING || this.socket.writableLength > 8 * MAX_MESSAGE;
    if (busy === this.paused) return;
    this.paused = busy;
    if (busy) this.socket.pause();
    else this.socket.resume();
  }

  private fail(reason: string): void {
    this.options.onProblem?.(`closed the connection from ${this.socket.remoteAddress}: ${reason}`);
    this.socket.destroy();
  }

  private accept(type: number, tag: number, body: Buffer): void {
    if (this.pending.has(tag)) return this.fail("a tag that is in use");
    const work = this.answer(type, tag, new Fields(body)).finally(() => {
      this.pending.delete(tag);
      this.flow();
    });
    this.pending.set(tag, work);
  }

  private async answer(type: number, tag: number, fields: Fields): Promise<void> {
    let reply: Buffer;
    let replyType = type + 1;
    try {
      reply = (await this.dispatch(type, tag, fields)).toBuffer();
    } catch (error) {
      if (error instanceof RangeError) return this.fail(error.message);
      const code = error instanceof ProtocolError ? error.code : errnoOf(error) ?? "EIO";
      replyType = ERROR_REPLY;
      reply = new Answer().u32(ERRNO[code] ?? ERRNO.EIO!).toBuffer();
    }
    if (this.socket.destroyed) return;
    const header = Buffer.allocUnsafe(HEADER);
    header.writeUInt32LE(HEADER + reply.length, 0);
    header.writeUInt8(replyType, 4);
    header.writeUInt16LE(tag, 5);
    this.socket.cork();
    this.socket.write(header);
    if (reply.length > 0) this.socket.write(reply);
    this.socket.uncork();
  }

  private async dispatch(type: number, tag: number, fields: Fields): Promise<Answer> {
    if (type === REQUEST.version) return this.version(tag, fields);
    if (type === REQUEST.flush) {
      // The answer to the old request has to come first; it cannot be stopped half way.
      await this.pending.get(fields.u16());
      return new Answer();
    }
    if (type === REQUEST.auth) throw new ProtocolError("EOPNOTSUPP");
    if (type === REQUEST.attach) return this.attach(fields);
    if (!this.attached) throw new ProtocolError("EPERM");
    // These work on open files, whatever their names are.
    switch (type) {
      case REQUEST.read: return this.read(fields);
      case REQUEST.write: return this.write(fields);
      case REQUEST.clunk: return this.clunk(fields.u32());
      case REQUEST.fsync: { const { handle } = this.fid(fields.u32()); await handle?.sync(); return new Answer(); }
      case REQUEST.rename: case REQUEST.renameat: case REQUEST.unlinkat: case REQUEST.remove: return this.gate.exclusive(() => this.change(type, fields));
      default: return this.gate.shared(() => this.look(type, fields));
    }
  }

  private async look(type: number, fields: Fields): Promise<Answer> {
    switch (type) {
      case REQUEST.walk: return this.walk(fields);
      case REQUEST.getattr: return this.getattr(fields);
      case REQUEST.lopen: return this.lopen(fields);
      case REQUEST.readdir: return this.readdir(fields);
      case REQUEST.readlink: return new Answer().text(((await readlink(this.real(this.path(fields.u32())), { encoding: "buffer" })) as Buffer).toString("latin1"));
      case REQUEST.statfs: return this.statfs(fields);
      case REQUEST.lock: return this.lock(fields);
      case REQUEST.getlock: return this.getlock(fields);
      case REQUEST.xattrwalk: case REQUEST.xattrcreate: throw new ProtocolError("EOPNOTSUPP");
      default: return this.change(type, fields);
    }
  }

  /** Requests that change something. */
  private async change(type: number, fields: Fields): Promise<Answer> {
    if (this.options.readOnly) throw new ProtocolError("EROFS");
    switch (type) {
      case REQUEST.lcreate: return this.lcreate(fields);
      case REQUEST.setattr: return this.setattr(fields);
      case REQUEST.mkdir: return this.mkdir(fields);
      case REQUEST.symlink: return this.symlink(fields);
      case REQUEST.mknod: return this.mknod(fields);
      case REQUEST.link: return this.link(fields);
      case REQUEST.rename: {
        const from = this.path(fields.u32());
        return this.move(from, this.child(this.path(fields.u32()), fields.text()));
      }
      case REQUEST.renameat: {
        const from = this.child(this.path(fields.u32()), fields.text());
        return this.move(from, this.child(this.path(fields.u32()), fields.text()));
      }
      case REQUEST.unlinkat: {
        const path = this.child(this.path(fields.u32()), fields.text());
        await this.unlink(path, (fields.u32() & 0x200) !== 0);
        return new Answer();
      }
      case REQUEST.remove: {
        const number = fields.u32();
        const { path, gone } = this.fid(number);
        // The fid is gone even when the file cannot be removed.
        await this.clunk(number);
        if (gone) throw new ProtocolError("ENOENT");
        await this.unlink(path, (await this.info(path)).isDirectory());
        return new Answer();
      }
      default: throw new ProtocolError("EOPNOTSUPP");
    }
  }

  // --- files ------------------------------------------------------------------------------

  private fid(number: number): Fid {
    const fid = this.fids.get(number);
    if (!fid) throw new ProtocolError("EBADF");
    return fid;
  }

  private path(number: number): string {
    return pathOf(this.fid(number));
  }

  private addFid(number: number, fid: Fid): void {
    if (this.fids.has(number)) throw new ProtocolError("EBADF");
    if (this.fids.size >= MAX_FIDS) throw new ProtocolError("ENFILE");
    this.fids.set(number, fid);
  }

  /** Path on this computer. */
  private real(path: string): Buffer {
    const root = Buffer.from(this.options.root);
    return path === "" ? root : Buffer.concat([root, Buffer.from(`/${path}`, "latin1")]);
  }

  /** Path of an entry of a folder. A name is never more than a name, so that a client cannot leave the exported folder. */
  private child(folder: string, name: string): string {
    if (name === "" || name === "." || name === ".." || /[/\0]/.test(name) || (process.platform === "win32" && /[\\:]/.test(name))) throw new ProtocolError("EINVAL");
    if (name.length > 255) throw new ProtocolError("ENAMETOOLONG");
    return folder === "" ? name : `${folder}/${name}`;
  }

  private info(path: string): Promise<BigIntStats> {
    return lstat(this.real(path), { bigint: true });
  }

  /** State of a file, also of one that was removed while it is open. */
  private infoOf(fid: Fid): Promise<BigIntStats> {
    return fid.handle ? fid.handle.stat({ bigint: true }) : this.info(pathOf(fid));
  }

  private async version(tag: number, fields: Fields): Promise<Answer> {
    const size = fields.u32();
    const wanted = fields.text();
    if (size < MIN_MESSAGE) throw new RangeError(`the client offers messages of ${size} bytes`);
    // This starts a new session, so nothing of the old one may remain.
    await Promise.allSettled([...this.pending].filter(([other]) => other !== tag).map(([, work]) => work));
    const open = [...this.fids.values()];
    this.fids.clear();
    this.attached = false;
    await Promise.allSettled(open.map(async (fid) => fid.handle?.close()));
    this.messageSize = Math.min(size, this.options.messageSize ?? MAX_MESSAGE, MAX_MESSAGE);
    return new Answer().u32(this.messageSize).text(wanted === PROTOCOL ? PROTOCOL : "unknown");
  }

  private async attach(fields: Fields): Promise<Answer> {
    const number = fields.u32();
    fields.u32();
    fields.text();
    const tree = Buffer.from(fields.text(), "latin1");
    const secret = Buffer.from(this.options.secret ?? "");
    if (secret.length > 0 && (tree.length !== secret.length || !timingSafeEqual(tree, secret))) {
      this.options.onProblem?.(`refused a client from ${this.socket.remoteAddress} that does not know the secret`);
      throw new ProtocolError("EACCES");
    }
    // The folder itself may be a link; everything below is taken as it is.
    const info = await stat(this.real(""), { bigint: true });
    this.addFid(number, { path: "" });
    this.attached = true;
    return new Answer().qid(info);
  }

  private async walk(fields: Fields): Promise<Answer> {
    const from = this.fid(fields.u32());
    const target = fields.u32();
    const count = fields.u16();
    if (count > 16) throw new ProtocolError("EINVAL");
    const names = Array.from({ length: count }, () => fields.text());
    let path = pathOf(from);
    const found: BigIntStats[] = [];
    for (const name of names) {
      try {
        if (name === "..") {
          path = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          found.push(await stat(this.real(path), { bigint: true }));
          continue;
        }
        // Links are followed by the client, never here: they could lead out of the exported folder.
        const above = found.at(-1) ?? (path === "" ? undefined : await this.info(path));
        if (above && !above.isDirectory()) throw new ProtocolError("ENOTDIR");
        const next = this.child(path, name);
        found.push(await this.info(next));
        path = next;
      } catch (error) {
        if (found.length === 0) throw error;
        break;
      }
    }
    if (found.length === names.length) {
      if (target === this.numberOf(from)) from.path = path;
      else this.addFid(target, { path });
    }
    const answer = new Answer().u16(found.length);
    for (const info of found) answer.qid(info);
    return answer;
  }

  private numberOf(fid: Fid): number | undefined {
    for (const [number, candidate] of this.fids) if (candidate === fid) return number;
    return undefined;
  }

  private async clunk(number: number): Promise<Answer> {
    const { handle } = this.fid(number);
    this.fids.delete(number);
    await handle?.close();
    return new Answer();
  }

  private async getattr(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const info = fid.path === "" ? await stat(this.real(""), { bigint: true }) : await this.infoOf(fid);
    const time = (value: bigint): [bigint, bigint] => {
      const seconds = (value < 0n ? value - 999_999_999n : value) / 1_000_000_000n;
      return [seconds, value - seconds * 1_000_000_000n];
    };
    // Windows leaves some of these out, whatever the types say.
    /* eslint-disable @typescript-eslint/no-unnecessary-condition */
    const answer = new Answer().u64(0x7ffn).qid(info).u32(Number(info.mode)).u32(this.options.uid).u32(this.options.gid)
      .u64(info.nlink).u64(info.rdev).u64(info.size).u64(info.blksize ?? 4096n).u64(info.blocks ?? (info.size + 511n) / 512n);
    /* eslint-enable @typescript-eslint/no-unnecessary-condition */
    for (const value of [info.atimeNs, info.mtimeNs, info.ctimeNs, info.birthtimeNs]) {
      const [seconds, rest] = time(value);
      answer.u64(seconds).u64(rest);
    }
    return answer.u64(0).u64(0);
  }

  private async setattr(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const valid = fields.u32();
    const mode = fields.u32();
    fields.skip(8);
    const size = Number(fields.u64());
    const times = [fields.u64(), fields.u64(), fields.u64(), fields.u64()].map(Number) as [number, number, number, number];
    const has = (bit: number): boolean => (valid & bit) !== 0;
    if (has(0x1 | 0x8) && fid.path !== "" && !fid.handle && (await this.infoOf(fid)).isSymbolicLink()) throw new ProtocolError("EOPNOTSUPP");
    if (has(0x8)) {
      if (!Number.isSafeInteger(size)) throw new ProtocolError("EFBIG");
      const writable = await fid.handle?.truncate(size).then(() => true, () => false);
      if (!writable) await truncate(this.real(pathOf(fid)), size);
    }
    if (has(0x1)) await (fid.handle ? fid.handle.chmod(mode & 0o7777) : chmod(this.real(pathOf(fid)), mode & 0o7777));
    if (has(0x10 | 0x20)) {
      const before = await this.infoOf(fid);
      const now = Date.now() / 1000;
      const pick = (bit: number, given: number, seconds: number, rest: number, old: bigint): number => (!has(bit) ? Number(old) / 1e9 : has(given) ? seconds + rest / 1e9 : now);
      const atime = pick(0x10, 0x80, times[0], times[1], before.atimeNs);
      const mtime = pick(0x20, 0x100, times[2], times[3], before.mtimeNs);
      await (fid.handle ? fid.handle.utimes(atime, mtime) : lutimes(this.real(pathOf(fid)), atime, mtime));
    }
    return new Answer();
  }

  /** Turns the open flags of Linux into those of this computer. */
  private flags(value: number): number {
    const access = [constants.O_RDONLY, constants.O_WRONLY, constants.O_RDWR][value & 3];
    if (access === undefined) throw new ProtocolError("EINVAL");
    if (this.options.readOnly && (access !== constants.O_RDONLY || value & 0o1100)) throw new ProtocolError("EROFS");
    return access | (value & 0o200 ? constants.O_EXCL : 0) | (value & 0o1000 ? constants.O_TRUNC : 0) | (value & 0o2000 ? constants.O_APPEND : 0)
      // Not every system has these.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      | (value & 0o4000000 ? (constants.O_SYNC ?? 0) : value & 0o10000 ? (constants.O_DSYNC ?? 0) : 0) | (constants.O_NOFOLLOW ?? 0);
  }

  private async lopen(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const flags = this.flags(fields.u32());
    const info = fid.path === "" ? await stat(this.real(""), { bigint: true }) : await this.info(pathOf(fid));
    if (info.isDirectory()) {
      delete fid.names;
    } else {
      // Pipes, sockets and devices belong to the client's own kernel.
      if (!info.isFile()) throw new ProtocolError("ENXIO");
      const handle = await open(this.real(fid.path), flags & ~constants.O_EXCL);
      await this.adopt(fid, handle);
    }
    return new Answer().qid(info).u32(0);
  }

  private async adopt(fid: Fid, handle: FileHandle): Promise<void> {
    const before = fid.handle;
    fid.handle = handle;
    await before?.close();
  }

  private async lcreate(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const path = this.child(pathOf(fid), fields.text());
    const flags = this.flags(fields.u32());
    const mode = fields.u32() & 0o7777;
    const handle = await open(this.real(path), flags | constants.O_CREAT, mode);
    try {
      const info = await handle.stat({ bigint: true });
      if (info.isDirectory()) throw new ProtocolError("EISDIR");
      // The client has applied its umask, so that of this process must not take away more.
      if (info.size === 0n && (Number(info.mode) & 0o7777) !== mode && (flags & constants.O_EXCL || info.birthtimeNs === info.mtimeNs)) await handle.chmod(mode);
      fid.path = path;
      await this.adopt(fid, handle);
      return new Answer().qid(info).u32(0);
    } catch (error) {
      if (fid.handle !== handle) await handle.close();
      throw error;
    }
  }

  private async read(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const offset = fields.u64();
    const count = Math.min(fields.u32(), this.messageSize - HEADER - 4);
    if (!fid.handle) throw new ProtocolError(fid.names ? "EISDIR" : "EBADF");
    const buffer = Buffer.allocUnsafe(count);
    const { bytesRead } = await fid.handle.read(buffer, 0, count, Number(offset));
    return new Answer().u32(bytesRead).bytes(buffer.subarray(0, bytesRead));
  }

  private async write(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const offset = Number(fields.u64());
    const data = fields.bytes(fields.u32());
    if (this.options.readOnly) throw new ProtocolError("EROFS");
    if (!fid.handle) throw new ProtocolError("EBADF");
    let written = 0;
    while (written < data.length) written += (await fid.handle.write(data, written, data.length - written, offset + written)).bytesWritten;
    return new Answer().u32(written);
  }

  private async readdir(fields: Fields): Promise<Answer> {
    const fid = this.fid(fields.u32());
    const offset = Number(fields.u64());
    const count = Math.min(fields.u32(), this.messageSize - HEADER - 4);
    pathOf(fid);
    if (offset === 0 || !fid.names) fid.names = [".", "..", ...(await readdir(this.real(fid.path), { encoding: "buffer" })).map((name) => name.toString("latin1"))];
    const chosen: string[] = [];
    let size = 0;
    for (const name of fid.names.slice(offset)) {
      size += 13 + 8 + 1 + 2 + name.length;
      if (size > count) break;
      chosen.push(name);
    }
    if (chosen.length === 0 && offset < fid.names.length) throw new ProtocolError("EINVAL");
    const above = fid.path.includes("/") ? fid.path.slice(0, fid.path.lastIndexOf("/")) : "";
    const infos = await Promise.all(chosen.map((name) => (name === "." ? stat(this.real(fid.path), { bigint: true }) : name === ".." ? stat(this.real(above), { bigint: true }) : this.info(fid.path === "" ? name : `${fid.path}/${name}`)).catch(() => undefined)));
    const entries = new Answer();
    chosen.forEach((name, index) => {
      const info = infos[index];
      // It was removed since the folder was read.
      if (!info) return;
      entries.qid(info).u64(offset + index + 1).u8((Number(info.mode) >> 12) & 0xf).text(name);
    });
    const data = entries.toBuffer();
    // An empty answer means the end, so go on when everything in this part was removed.
    if (data.length === 0 && chosen.length > 0) return this.readdirFrom(fid, offset + chosen.length, count);
    return new Answer().u32(data.length).bytes(data);
  }

  private readdirFrom(fid: Fid, offset: number, count: number): Promise<Answer> {
    const number = this.numberOf(fid);
    if (number === undefined) throw new ProtocolError("EBADF");
    return this.readdir(new Fields(new Answer().u32(number).u64(offset).u32(count).toBuffer()));
  }

  private async mkdir(fields: Fields): Promise<Answer> {
    const path = this.child(this.path(fields.u32()), fields.text());
    const mode = fields.u32() & 0o7777;
    await mkdir(this.real(path), { mode });
    const info = await this.info(path);
    if ((Number(info.mode) & 0o7777) !== mode) await chmod(this.real(path), mode);
    return new Answer().qid(info);
  }

  private async symlink(fields: Fields): Promise<Answer> {
    const path = this.child(this.path(fields.u32()), fields.text());
    await symlink(Buffer.from(fields.text(), "latin1"), this.real(path));
    return new Answer().qid(await this.info(path));
  }

  private async mknod(fields: Fields): Promise<Answer> {
    const path = this.child(this.path(fields.u32()), fields.text());
    const mode = fields.u32();
    if ((mode & 0o170000) !== 0o100000) throw new ProtocolError("EPERM");
    const handle = await open(this.real(path), "wx", mode & 0o7777);
    try {
      await handle.chmod(mode & 0o7777);
      return new Answer().qid(await handle.stat({ bigint: true }));
    } finally {
      await handle.close();
    }
  }

  private async link(fields: Fields): Promise<Answer> {
    const folder = this.path(fields.u32());
    const source = this.path(fields.u32());
    await link(this.real(source), this.real(this.child(folder, fields.text())));
    return new Answer();
  }

  private async move(from: string, to: string): Promise<Answer> {
    if (from === "") throw new ProtocolError("EBUSY");
    await rename(this.real(from), this.real(to));
    if (from === to) return new Answer();
    this.forget(to);
    // Whoever works with the file or something below it goes on under the new name.
    for (const connection of this.all) {
      for (const fid of connection.fids.values()) {
        if (fid.gone) continue;
        if (fid.path === from) fid.path = to;
        else if (fid.path.startsWith(`${from}/`)) fid.path = to + fid.path.slice(from.length);
      }
    }
    return new Answer();
  }

  private async unlink(path: string, folder: boolean): Promise<void> {
    if (path === "") throw new ProtocolError("EBUSY");
    const real = this.real(path);
    if (folder) {
      await rmdir(real);
    } else {
      if ((await this.info(path)).isDirectory()) throw new ProtocolError("EISDIR");
      // Windows refuses to remove files that are read-only, which `force` copes with.
      await (process.platform === "win32" ? rm(real, { force: true }) : unlink(real));
    }
    this.forget(path);
  }

  /** Something is not there any more. */
  private forget(path: string): void {
    for (const connection of this.all) for (const fid of connection.fids.values()) if (fid.path === path || fid.path.startsWith(`${path}/`)) fid.gone = true;
  }

  private async statfs(fields: Fields): Promise<Answer> {
    const info = await statfs(this.real(this.path(fields.u32())), { bigint: true });
    return new Answer().u32(0x01021997).u32(Number(info.bsize)).u64(info.blocks).u64(info.bfree).u64(info.bavail).u64(info.files).u64(info.ffree).u64(0).u32(255);
  }

  /** The client looks after locks between its own processes, and there is no other client. */
  private lock(fields: Fields): Answer {
    this.fid(fields.u32());
    return new Answer().u8(0);
  }

  private getlock(fields: Fields): Answer {
    this.fid(fields.u32());
    fields.skip(1);
    const [start, length, process, client] = [fields.u64(), fields.u64(), fields.u32(), fields.text()];
    return new Answer().u8(2).u64(start).u64(length).u32(process).text(client);
  }
}
