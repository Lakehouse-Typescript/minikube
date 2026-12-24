import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../../assets/", import.meta.url);
const cache = new Map<string, Promise<unknown>>();

/** Absolute path of a file that ships with the package. */
export function assetPath(name: string): string {
  return fileURLToPath(new URL(name, root));
}

/** Reads a bundled text file. */
export function readAsset(name: string): Promise<string> {
  return readFile(assetPath(name), "utf8");
}

/** Reads a bundled JSON file once. */
export function readJsonAsset<T>(name: string): Promise<T> {
  let value = cache.get(name);
  if (!value) {
    value = readAsset(name).then((text) => JSON.parse(text) as unknown);
    cache.set(name, value);
  }
  return value as Promise<T>;
}
