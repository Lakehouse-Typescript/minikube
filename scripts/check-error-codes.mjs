// Checks that the code uses every error code which src/errors.ts describes. The compiler finds the opposite mistake.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts") && file !== "errors.ts");
const source = (await Promise.all(files.map((file) => readFile(join(root, file), "utf8")))).join("\n");
const table = await readFile(join(root, "errors.ts"), "utf8");
const codes = [...table.matchAll(/^ {2}([A-Z][A-Z0-9_]+): \{/gm)].map((match) => match[1]);
const unused = codes.filter((code) => !source.includes(`"${code}"`) && !table.includes(`"${code}"`));

if (codes.length === 0) console.error("src/errors.ts: found no error codes");
for (const code of unused) console.error(`src/errors.ts: nothing uses ${code}`);
if (codes.length === 0 || unused.length > 0) process.exitCode = 1;
