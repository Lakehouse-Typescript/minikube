import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ERRORS } from "../src/errors.js";
import { VERSION } from "../src/version.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const pages = ["README.md", ...readdirSync(join(root, "docs")).map((name) => join("docs", name))].map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));

/** The anchor that GitHub gives to a heading. */
const anchor = (heading: string): string => heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s/g, "-");

describe("the documentation", () => {
  it("has examples that compile", () => {
    const examples = new Map(pages.flatMap(({ path, text }) => [...text.matchAll(/^```ts\n([^]*?)^```$/gm)].map(([, code = ""], index): [string, string] => [join(root, "test", `${path.replace(/\W/g, "-")}-${index + 1}.ts`).replaceAll("\\", "/"), code])));
    assert.ok(examples.size > 10);
    const { config } = ts.readConfigFile(join(root, "tsconfig.json"), (path) => readFileSync(path, "utf8")) as { config: { compilerOptions: object } };
    const { options } = ts.convertCompilerOptionsFromJson({ ...config.compilerOptions, rootDir: undefined, outDir: undefined, noEmit: true, declaration: false, skipLibCheck: true, paths: { "minikube-typescript": ["./src/index.ts"] } }, root);
    const disk = ts.createCompilerHost(options);
    const host: ts.CompilerHost = {
      ...disk,
      fileExists: (path) => examples.has(path) || disk.fileExists(path),
      readFile: (path) => examples.get(path) ?? disk.readFile(path),
      getSourceFile: (path, language, ...rest) => {
        const code = examples.get(path);
        return code === undefined ? disk.getSourceFile(path, language, ...rest) : ts.createSourceFile(path, code, language, true);
      },
    };
    const problems = ts.getPreEmitDiagnostics(ts.createProgram([...examples.keys()], options, host))
      .map(({ file, start, messageText }) => `${file ? `${relative(root, file.fileName)}:${file.getLineAndCharacterOfPosition(start ?? 0).line + 1} ` : ""}${ts.flattenDiagnosticMessageText(messageText, "\n")}`);
    assert.deepEqual(problems, []);
  });

  it("has links that lead somewhere", () => {
    for (const { path, text } of pages) {
      for (const [, target = ""] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^https?:/.test(target)) continue;
        const [file, fragment] = target.split("#");
        const full = file ? join(root, dirname(path), file) : join(root, path);
        assert.ok(existsSync(full), `${path}: ${target}`);
        if (fragment) assert.ok([...readFileSync(full, "utf8").matchAll(/^#+ (.+)$/gm)].some(([, heading = ""]) => anchor(heading) === fragment), `${path}: ${target}`);
      }
    }
  });

  it("names error codes and versions that exist", () => {
    for (const { path, text } of pages) for (const [code] of text.matchAll(/\b(MK|GUEST|HOST|DRV|PROVIDER|RSRC|K8S|SVC|IF|INET)_[A-Z_]+[A-Z]\b/g)) assert.ok(Object.hasOwn(ERRORS, code), `${path}: ${code}`);
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    assert.equal(version, VERSION);
    assert.ok(readFileSync(join(root, "CHANGELOG.md"), "utf8").includes(`\n## ${VERSION}\n`));
  });
});
