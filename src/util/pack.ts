import { createReadStream } from "node:fs";
import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { TAR_END, tarMember, tarPadding } from "./tar.js";

/** Decides if a path is left out. Paths use forward slashes and start below the folder. */
export type Exclude = (path: string, isFolder: boolean) => boolean;

/** Packs a folder into a tar archive, piece by piece. Permissions and symbolic links are kept. */
export async function* packFolder(folder: string, exclude: Exclude = () => false): AsyncGenerator<Buffer> {
  yield* packEntries(folder, "", exclude);
  yield TAR_END;
}

async function* packEntries(folder: string, prefix: string, exclude: Exclude): AsyncGenerator<Buffer> {
  for (const entry of (await readdir(folder, { withFileTypes: true })).sort((left, right) => (left.name < right.name ? -1 : 1))) {
    const path = join(folder, entry.name);
    const name = prefix + entry.name;
    const isFolder = entry.isDirectory();
    if (exclude(name, isFolder)) {
      // A later rule may bring back something from inside of an excluded folder.
      if (isFolder) yield* packEntries(path, `${name}/`, exclude);
      continue;
    }
    if (isFolder) {
      yield tarMember(`${name}/`, 0, (await stat(path)).mode & 0o7777, "5");
      yield* packEntries(path, `${name}/`, exclude);
    } else if (entry.isSymbolicLink()) {
      yield tarMember(name, 0, 0o777, "2", {}, await readlink(path));
    } else if (entry.isFile()) {
      const { size, mode } = await lstat(path);
      yield tarMember(name, size, mode & 0o7777);
      yield* contentOf(path, size);
      yield tarPadding(size);
    }
  }
}

/** Reads exactly as many bytes as the header announced, also when the file changes meanwhile. */
async function* contentOf(path: string, size: number): AsyncGenerator<Buffer> {
  if (size === 0) return;
  let left = size;
  for await (const chunk of createReadStream(path, { end: size - 1 })) {
    left -= (chunk as Buffer).length;
    yield chunk as Buffer;
  }
  if (left > 0) yield Buffer.alloc(left);
}

/** Makes an {@link Exclude} from the text of a `.dockerignore` file. */
export function dockerIgnore(text: string, always: readonly string[]): Exclude {
  const rules = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")).map((line) => {
    const keep = line.startsWith("!");
    const pattern = (keep ? line.slice(1).trim() : line).replace(/^\/+/, "").replace(/^\.\//, "").replace(/\/+$/, "");
    return { keep, expression: new RegExp(`^${globExpression(pattern)}(?:/.*)?$`) };
  });
  return (path) => {
    if (always.includes(path)) return false;
    let excluded = false;
    for (const { keep, expression } of rules) if (expression.test(path)) excluded = !keep;
    return excluded;
  };
}

function globExpression(pattern: string): string {
  let expression = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      index++;
      if (pattern[index + 1] === "/") {
        index++;
        expression += "(?:.*/)?";
      } else expression += ".*";
    } else if (char === "*") expression += "[^/]*";
    else if (char === "?") expression += "[^/]";
    else if (char === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end === -1) expression += "\\[";
      else {
        expression += `[${pattern.slice(index + 1, end).replace(/^[!^]/, "^").replaceAll("\\", "\\\\")}]`;
        index = end;
      }
    } else if (char === "\\" && index + 1 < pattern.length) expression += pattern[++index]!.replace(/[^\w]/g, "\\$&");
    else expression += char.replace(/[^\w/-]/g, "\\$&");
  }
  return expression;
}
