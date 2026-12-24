import { MinikubeError } from "../errors.js";

/** A file to put into a tar archive. */
export interface TarFile {
  /** Path in the archive, without a leading slash. */
  path: string;
  /** Content. */
  content: Uint8Array;
  /** Permission bits. */
  mode?: number;
  /** Owner. */
  uid?: number;
  /** Group. */
  gid?: number;
}

const BLOCK = 512;

/** Makes the header block of one archive member. */
export function tarHeader(path: string, size: number, mode: number, type: "0" | "2" | "5" | "x" = "0", owner: { uid?: number; gid?: number } = {}, target = ""): Buffer {
  const header = Buffer.alloc(BLOCK);
  const octal = (value: number, length: number): string => `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(path, 0, 100, "utf8");
  header.write(octal(mode, 8), 100, "ascii");
  header.write(octal(owner.uid ?? 0, 8), 108, "ascii");
  header.write(octal(owner.gid ?? 0, 8), 116, "ascii");
  header.write(octal(size, 12), 124, "ascii");
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(type, 156, "ascii");
  header.write(target, 157, 100, "utf8");
  header.write("ustar\x0000", 257, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

/** Zero bytes that fill the last block of a member of this size. */
export function tarPadding(size: number): Buffer {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

/** The two empty blocks that end an archive. */
export const TAR_END: Buffer = Buffer.alloc(BLOCK * 2);

/** Header blocks of a member, with an extended header first when the path is long or not ASCII. */
export function tarMember(path: string, size: number, mode: number, type: "0" | "2" | "5" = "0", owner: { uid?: number; gid?: number } = {}, target = ""): Buffer {
  if (path.includes("\0")) throw new MinikubeError("MK_USAGE", `invalid file name ${JSON.stringify(path)}`);
  const plain = Buffer.byteLength(path) <= 100 && Buffer.byteLength(target) <= 100 && /^[\x20-\x7e]*$/.test(path + target) && size < 0o77777777777;
  if (plain) return tarHeader(path, size, mode, type, owner, target);
  const records = Buffer.from(paxRecord("path", path) + (target ? paxRecord("linkpath", target) : "") + (size >= 0o77777777777 ? paxRecord("size", String(size)) : ""));
  return Buffer.concat([
    tarHeader("PaxHeader", records.length, 0o644, "x"),
    records,
    tarPadding(records.length),
    tarHeader(path.slice(-90), size >= 0o77777777777 ? 0 : size, mode, type, owner, target.slice(0, 90)),
  ]);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body);
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

/** Packs files into a tar archive in memory. */
export function packTar(files: readonly TarFile[]): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    parts.push(tarMember(file.path, file.content.length, file.mode ?? 0o644, "0", file), Buffer.from(file.content), tarPadding(file.content.length));
  }
  return Buffer.concat([...parts, TAR_END]);
}
