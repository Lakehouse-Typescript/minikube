import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { CommandError, MinikubeError } from "../src/errors.js";
import { poll, retry, sleep } from "../src/util/async.js";
import { run, shellQuote, which } from "../src/util/exec.js";
import { withFileLock, writeFileAtomic } from "../src/util/fs.js";
import { goJson } from "../src/util/json.js";
import { addressAt, contains, isPrivateIp, overlaps, parseNetwork } from "../src/util/net.js";
import { dockerIgnore, packFolder } from "../src/util/pack.js";
import { atLeast, compareVersions, tryParseVersion } from "../src/util/semver.js";
import { displayWidth, renderTable } from "../src/util/table.js";
import { packTar, tarMember, TAR_END } from "../src/util/tar.js";
import { formatDecimalSize, formatDuration, parseDuration, parseMegabytes } from "../src/util/units.js";

let folder: string;
before(async () => { folder = await mkdtemp(join(tmpdir(), "minikube-util-")); });
after(() => rm(folder, { recursive: true, force: true }));

const usage = { code: "MK_USAGE" };

describe("units", () => {
  it("reads durations as Go does", () => {
    const cases: [string, number][] = [["0", 0], ["90s", 90_000], ["1h30m", 5_400_000], ["1.5h", 5_400_000], ["250ms", 250], ["-5m", -300_000], [".5s", 500], ["2us", 0.002], ["1h1m1s1ms", 3_661_001]];
    for (const [text, milliseconds] of cases) assert.equal(parseDuration(text), milliseconds, text);
    for (const text of ["", "5", "5x", "m", "h1"]) assert.throws(() => parseDuration(text), usage, text);
  });

  it("writes durations as Go does", () => {
    const cases: [number, string][] = [[0, "0s"], [90_000, "1m30s"], [360_000, "6m0s"], [3_600_000, "1h0m0s"], [250, "250ms"], [94_608_000_000, "26280h0m0s"], [1500, "1.5s"], [-5000, "-5s"], [0.002, "2µs"]];
    for (const [milliseconds, text] of cases) assert.equal(formatDuration(milliseconds), text);
  });

  it("reads sizes in megabytes", () => {
    const cases: [string, number][] = [["4096", 4096], ["4g", 4096], ["2048mb", 2048], ["2GiB", 2048], ["1.5g", 1536], ["1048576k", 1024], ["1t", 1_048_576]];
    for (const [text, megabytes] of cases) assert.equal(parseMegabytes(text), megabytes, text);
    for (const text of ["", "x", "2x", "-1", "1..5g"]) assert.throws(() => parseMegabytes(text), usage, text);
  });

  it("writes sizes as docker does", () => {
    for (const [bytes, text] of [[0, "0B"], [999, "999B"], [3540, "3.54kB"], [23_800_000, "23.8MB"], [1_234_567_890, "1.23GB"]] as const) assert.equal(formatDecimalSize(bytes), text);
  });
});

describe("versions", () => {
  it("orders them by the rules of Semantic Versioning", () => {
    const ordered = ["v1.0.0-alpha", "v1.0.0-alpha.1", "v1.0.0-alpha.beta", "v1.0.0-beta", "v1.0.0-beta.2", "v1.0.0-beta.11", "v1.0.0-rc.1", "v1.0.0", "v1.2.0", "v1.10.0"];
    assert.deepEqual([...ordered].reverse().sort(compareVersions), ordered);
    assert.equal(compareVersions("1.2.3", "v1.2.3+build"), 0);
    assert.equal(atLeast("v1.31.0-rc.0", "v1.31.0"), false);
    assert.equal(tryParseVersion("1.2"), undefined);
    assert.throws(() => compareVersions("x", "v1.0.0"), usage);
  });
});

describe("networks", () => {
  it("parses, compares and counts", () => {
    assert.deepEqual(parseNetwork("192.168.49.77/24"), { address: "192.168.49.0", prefix: 24, cidr: "192.168.49.0/24", gateway: "192.168.49.1" });
    assert.equal(parseNetwork("10.0.0.0").prefix, 24);
    assert.equal(overlaps(parseNetwork("10.0.0.0/8"), parseNetwork("10.244.0.0/16")), true);
    assert.equal(overlaps(parseNetwork("192.168.49.0/24"), parseNetwork("192.168.50.0/24")), false);
    assert.equal(contains(parseNetwork("192.168.49.0/24"), "192.168.49.255"), true);
    assert.equal(addressAt(parseNetwork("192.168.255.0/24"), 256), "192.169.0.0");
    assert.deepEqual(["10.1.1.1", "172.31.0.1", "172.32.0.1", "192.168.1.1", "8.8.8.8", "::1"].map(isPrivateIp), [true, true, false, true, false, false]);
    for (const text of ["1.2.3", "1.2.3.4/33", "x/24", "1.2.3.4/x", "1.2.3.4/", "1.2.3.4/2/4", "1.2.3.4/2e1", "1.2.3.4/+4"]) assert.throws(() => parseNetwork(text), usage, text);
  });
});

describe("tables and JSON", () => {
  it("draws boxes around cells of any width", () => {
    assert.equal(renderTable(["NAME", "B"], [["x", "wide 🌟"], ["a\nb"]]), [
      "┌──────┬─────────┐", "│ NAME │    B    │", "├──────┼─────────┤", "│ x    │ wide 🌟 │", "│ a    │         │", "│ b    │         │", "└──────┴─────────┘", "",
    ].join("\n"));
    assert.equal(renderTable(["A"], []), "┌───┐\n│ A │\n└───┘\n");
    assert.equal(displayWidth("\u001b[31mred\u001b[0m"), 3);
  });

  it("escapes what Go escapes", () => {
    assert.equal(goJson({ a: "<b>&\u2028" }), '{"a":"\\u003cb\\u003e\\u0026\\u2028"}');
  });
});

describe("waiting", () => {
  it("tries again until it works, and stops when it makes no sense", async () => {
    const attempts: number[] = [];
    assert.equal(await retry((attempt) => { attempts.push(attempt); return attempt < 3 ? Promise.reject(new Error("no")) : Promise.resolve("yes"); }, { timeout: 5000, interval: 1 }), "yes");
    assert.deepEqual(attempts, [1, 2, 3]);
    await assert.rejects(retry(() => Promise.reject(new Error("no")), { timeout: 5000, interval: 1, retryable: () => false }), /^Error: no$/);
    await assert.rejects(retry(() => Promise.reject(new Error("still no")), { timeout: 10, interval: 4 }), /still no/);
  });

  it("gives the last error to the one who explains the timeout", async () => {
    await assert.rejects(poll(() => Promise.reject(new Error("why")), { timeout: 5, interval: 1, onTimeout: (last) => new Error(`too late: ${last}`) }), /too late: why/);
  });

  it("keeps the deadline when the interval is longer than the timeout", async () => {
    let calls = 0;
    await assert.rejects(poll(() => Promise.resolve(++calls > 1 ? true : undefined), {
      timeout: 10, interval: 1000, onTimeout: () => new Error("deadline"),
    }), /deadline/);
    assert.equal(calls, 1);
  });

  it("observes cancellation during a successful readiness check", async () => {
    const stop = new AbortController();
    await assert.rejects(poll(() => {
      stop.abort();
      return Promise.resolve(true);
    }, { timeout: 1000, signal: stop.signal, onTimeout: () => new Error("deadline") }), { code: "MK_INTERRUPTED" });
  });

  it("stops when the signal aborts", async () => {
    const stop = new AbortController();
    const waiting = sleep(60_000, stop.signal);
    stop.abort();
    await assert.rejects(waiting, { code: "MK_INTERRUPTED" });
    await assert.rejects(poll(() => Promise.resolve(undefined), { timeout: 60_000, signal: stop.signal, onTimeout: () => new Error("timeout") }), { code: "MK_INTERRUPTED" });
  });
});

describe("files", () => {
  it("writes a file in one step and with the right permissions", async () => {
    const path = join(folder, "atomic/a/file");
    await writeFileAtomic(path, "one", 0o640);
    await writeFileAtomic(path, "two", 0o640);
    assert.equal(await readFile(path, "utf8"), "two");
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o640);
    assert.deepEqual(await readdir(join(folder, "atomic/a")), ["file"]);
  });

  it("lets one at a time hold a lock", async () => {
    const path = join(folder, "locked");
    let inside = 0;
    let most = 0;
    let total = 0;
    await Promise.all(Array.from({ length: 12 }, () => withFileLock(path, async () => {
      most = Math.max(most, ++inside);
      const before = total;
      await sleep(2);
      total = before + 1;
      inside--;
    })));
    assert.deepEqual([most, total], [1, 12]);
  });

  it("takes over a lock whose process is gone, but only then", async () => {
    const path = join(folder, "stale");
    const child = execFileSync(process.execPath, ["-p", "process.pid"]).toString().trim();
    await writeFile(`${path}.lock`, child);
    assert.equal(await withFileLock(path, () => Promise.resolve("mine")), "mine");
    await writeFile(`${path}.lock`, String(process.pid));
    await assert.rejects(withFileLock(path, () => Promise.resolve(), { timeout: 60 }), { code: "MK_LOCK_TIMEOUT" });
    assert.equal(await readFile(`${path}.lock`, "utf8"), String(process.pid));
    await writeFile(`${path}.lock`, "");
    await assert.rejects(withFileLock(path, () => Promise.resolve(), { timeout: 60 }), { code: "MK_LOCK_TIMEOUT" });
    assert.equal(await withFileLock(path, () => Promise.resolve("old"), { staleAfter: -1 }), "old");
  });
});

describe("archives", () => {
  const skip = process.platform === "win32";
  const listing = (archive: Buffer): string[] => execFileSync("tar", ["-tf", "-"], { input: archive }).toString().trim().split("\n");

  it("can be read by tar, with long and foreign names", { skip }, async () => {
    const long = `${"deep/".repeat(30)}file`;
    const archive = packTar([{ path: "a", content: Buffer.from("A") }, { path: long, content: Buffer.alloc(513, "x"), mode: 0o755 }, { path: "größe 🌟", content: Buffer.alloc(0) }]);
    const out = join(folder, "unpacked");
    await mkdir(out);
    execFileSync("tar", ["-xf", "-", "-C", out], { input: archive });
    // The tar of macOS takes accents apart.
    assert.deepEqual((await readdir(out)).map((name) => name.normalize()).sort(), ["a", "deep", "größe 🌟"]);
    assert.equal((await readFile(join(out, long))).length, 513);
    assert.equal((await stat(join(out, long))).mode & 0o777, 0o755);
    assert.throws(() => tarMember("a\0b", 0, 0o644), usage);
  });

  it("keep permissions and links, and leave out what .dockerignore names", { skip }, async () => {
    const source = join(folder, "context");
    for (const path of ["src/a.ts", "src/a.test.ts", "node_modules/x/index.js", "keep/node_modules/y.js", "docs/secret.md", "docs/open.md", "run.sh", ".git/HEAD"]) {
      await mkdir(join(source, path, ".."), { recursive: true });
      await writeFile(join(source, path), path);
    }
    await chmod(join(source, "run.sh"), 0o755);
    await symlink("run.sh", join(source, "link"));
    const exclude = dockerIgnore("# comment\n/node_modules/\n**/*.test.ts\n.git\ndocs/*\n!docs/open.md\n", []);
    const chunks: Buffer[] = [];
    for await (const chunk of packFolder(source, exclude)) chunks.push(chunk);
    const archive = Buffer.concat(chunks);
    assert.deepEqual(listing(archive), ["docs/", "docs/open.md", "keep/", "keep/node_modules/", "keep/node_modules/y.js", "link", "run.sh", "src/", "src/a.ts"]);
    const lines = execFileSync("tar", ["-tvf", "-"], { input: archive }).toString();
    assert.match(lines, /^lrwxrwxrwx .* link -> run\.sh$/m);
    assert.match(lines, /^-rwxr-xr-x .* run\.sh$/m);
    assert.equal(archive.subarray(-1024).equals(TAR_END), true);
  });

  it("follow the patterns of .dockerignore", () => {
    const cases: [string, string, boolean][] = [
      ["*.log", "a.log", true], ["*.log", "x/a.log", false], ["**/*.log", "x/y/a.log", true], ["**/*.log", "a.log", true], ["build", "build/x/y", true], ["build", "rebuild", false],
      ["a?c", "abc", true], ["a?c", "a/c", false], ["[ab].txt", "b.txt", true], ["[!ab].txt", "b.txt", false], ["./x", "x", true], ["a.b", "axb", false], ["*\n!keep", "keep", false], ["a\\*b", "a*b", true],
    ];
    for (const [text, path, excluded] of cases) assert.equal(dockerIgnore(text, [])(path, false), excluded, `${text} and ${path}`);
    assert.equal(dockerIgnore("*", ["Dockerfile"])("Dockerfile", false), false);
  });
});

describe("programs", () => {
  const node = (script: string, options: Parameters<typeof run>[2] = {}): ReturnType<typeof run> => run(process.execPath, ["-e", script], options);

  it("collects output and takes text or a stream as input", async () => {
    assert.deepEqual(await node("process.stdin.pipe(process.stdout); console.error('note')", { input: "héllo" }), { status: 0, stdout: "héllo", stderr: "note\n" });
    assert.equal((await node("process.stdin.pipe(process.stdout)", { input: Readable.from([Buffer.from("a"), Buffer.from("b")]) })).stdout, "ab");
    const chunks: Buffer[] = [];
    assert.equal((await node("process.stdout.write('x'.repeat(300000))", { onStdout: (chunk) => { chunks.push(chunk); } })).stdout, "");
    assert.equal(Buffer.concat(chunks).length, 300_000);
  });

  it("explains failures", async () => {
    await assert.rejects(node("console.error('reason'); process.exit(3)"), (error) => error instanceof CommandError && error.status === 3 && error.code === "MK_COMMAND" && error.stderr === "reason\n" && error.message.endsWith("exit status 3\nreason"));
    await assert.rejects(node("process.exit(3)", { title: "the step" }), { message: "the step: exit status 3" });
    assert.equal((await node("process.exit(3)", { allowFailure: true })).status, 3);
    await assert.rejects(run("no-such-program", []), (error) => error instanceof CommandError && error.status === undefined && error.message.includes("command not found"));
    await assert.rejects(node("setInterval(() => {}, 1000)", { timeout: 100 }), /timed out/);
    await assert.rejects(node("process.stdin.resume()", { input: new Readable({ read() { this.destroy(new Error("broken source")); } }) }), /broken source|ended by/);
  });

  it("ends when the signal aborts", async () => {
    const stop = new AbortController();
    setTimeout(() => { stop.abort(new MinikubeError("MK_INTERRUPTED", "enough")); }, 50);
    await assert.rejects(node("setInterval(() => {}, 1000)", { signal: stop.signal }), { code: "MK_INTERRUPTED", message: "enough" });
  });

  it("quotes words for the shell", { skip: process.platform === "win32" }, () => {
    for (const word of ["plain", "", "with space", "it's", "$HOME `x` \"y\" \\ !", "a\nb", "--flag=1", "*"]) assert.equal(execFileSync("/bin/sh", ["-c", `printf %s ${shellQuote(word)}`]).toString(), word);
  });

  it("finds programs on the PATH", { skip: process.platform === "win32" }, () => {
    assert.equal(which("sh", { PATH: "/nowhere:/bin" }), "/bin/sh");
    assert.equal(which("no-such-program"), undefined);
  });
});
