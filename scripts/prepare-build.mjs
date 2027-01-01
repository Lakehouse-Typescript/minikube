import { rmSync, writeFileSync } from "node:fs";
import metadata from "../package.json" with { type: "json" };

rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
writeFileSync(new URL("../src/package-version.ts", import.meta.url),
  `// Generated from package.json by scripts/prepare-build.mjs.\nexport const VERSION = ${JSON.stringify(metadata.version)};\n`);
