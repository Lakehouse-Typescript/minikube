import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { ifExists } from "./fs.js";

/** A file below a folder. */
export interface FoundFile {
  /** Path on this computer. */
  path: string;
  /** Path below the folder, with forward slashes. */
  relative: string;
  read(): Promise<Buffer>;
}

/** Lists all files below a folder, following symbolic links to files. A missing folder has none. */
export async function listFiles(folder: string, prefix = ""): Promise<FoundFile[]> {
  const entries = (await ifExists(readdir(folder, { withFileTypes: true }))) ?? [];
  const found = await Promise.all(entries.sort((a, b) => (a.name < b.name ? -1 : 1)).map(async (entry): Promise<FoundFile[]> => {
    const path = join(folder, entry.name);
    const relative = prefix + entry.name;
    if (entry.isDirectory()) return listFiles(path, `${relative}/`);
    if (entry.isSymbolicLink() && !(await ifExists(stat(path)))?.isFile()) return [];
    if (!entry.isFile() && !entry.isSymbolicLink()) return [];
    return [{ path, relative, read: () => readFile(path) }];
  }));
  return found.flat();
}
