import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { commands } from "../src/cli/commands/index.js";
import { completionScript, type CompletionShell } from "../src/cli/completion.js";
import { explain, failureText } from "../src/cli/failure.js";
import { Flags, UsageError, splitList } from "../src/cli/flags.js";
import { globalOptionsText, helpText } from "../src/cli/help.js";
import { wordsOf } from "../src/cli/main.js";
import { SHELLS, detectShell, setScript, unsetScript } from "../src/cli/shells.js";
import { similar } from "../src/cli/similar.js";
import { allCommands, commandTree, type FlagSpec } from "../src/cli/spec.js";
import { MINIKUBE_VERSION, VERSION } from "../src/version.js";
import { CommandError, ERRORS, MinikubeError } from "../src/errors.js";
import { Sandbox } from "./helpers/sandbox.js";

const fixture = (path: string): Promise<string> => readFile(fileURLToPath(new URL(`fixtures/cli/${path}`, import.meta.url)), "utf8");
const posix = { skip: process.platform === "win32" && "the fake docker is a script", concurrency: 4 };

describe("help", async () => {
  const tree = await commandTree();

  it("is word for word that of the original", async () => {
    for (const path of allCommands(tree)) {
      const name = ["minikube", ...path.name.split(" ").filter(Boolean)].join("_");
      assert.equal(helpText(path).trimEnd(), (await fixture(`help/${name}.txt`)).trimEnd(), path.name);
    }
    assert.equal(globalOptionsText(tree).trim(), (await fixture("options.txt")).trim());
  });

  it("covers every command that has code, and every command has some", () => {
    const paths = allCommands(tree).filter(({ name }) => name !== "");
    // Groups such as `addons` have no code of their own, apart from those that do something without a subcommand.
    const runnable = paths.filter(({ specs, name }) => specs.at(-1)!.commands === undefined || Object.hasOwn(commands, name)).map(({ name }) => name);
    assert.deepEqual(Object.keys(commands).filter((name) => !paths.some((path) => path.name === name)), []);
    assert.deepEqual(runnable.filter((name) => !Object.hasOwn(commands, name)), []);
  });
});

describe("the command line", posix, async () => {
  const original = JSON.parse(await fixture("original.json")) as { words: string[]; status: number; lines: string[] }[];

  // The two write some lines to different streams, so both streams are compared together. Empty lines and log lines do not count.
  const linesOf = (text: string, home: string): string[] => text.replaceAll(home, "HOME").split("\n").filter((line) => line.trim() !== "" && !/^\* *$/.test(line) && !/[╭╰│]/.test(line));

  for (const { words, status, lines } of original) {
    it(`answers \`${words.join(" ")}\` like the original when there is no cluster`, async () => {
      await using box = await Sandbox.create();
      const result = await box.cli(words);
      assert.deepEqual({ status: result.status, lines: linesOf(result.stdout + result.stderr, box.path).sort() }, { status, lines: [...lines].sort() });
    });
  }

  it("lists the executable's help and version flags alongside the original command list", async () => {
    await using box = await Sandbox.create();
    const { status, stdout, stderr } = await box.cli(["--help"]);
    assert.equal(status, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /Usage: minikube <command>/);
    assert.match(stdout, /--version\s+Print the installed version/);
  });

  it("prints both versions before creating a log or profile", async () => {
    await using box = await Sandbox.create();
    const { status, stdout, stderr } = await box.cli(["--version"]);
    assert.equal(status, 0);
    assert.equal(stderr, "");
    assert.equal(stdout, `minikube version: ${MINIKUBE_VERSION}\nminikube version: v${VERSION}\n`);
    assert.equal((await readdir(box.path)).some(name => name.endsWith(".log")), false);
    assert.equal(existsSync(box.home()), false);
  });

  it("keeps messages out of standard output, where scripts expect values", async () => {
    await using box = await Sandbox.create();
    const { status, stdout, stderr } = await box.cli(["ip"]);
    assert.deepEqual([status, stdout], [85, ""]);
    assert.match(stderr, /Profile "minikube" not found/);
  });

  it("does not take part of a group's name for a command", async () => {
    await using box = await Sandbox.create();
    const { status, stdout, stderr } = await box.cli(["addons", "enabel", "dashboard"]);
    assert.deepEqual([status, stdout], [14, ""]);
    assert.match(stderr, /unknown command "enabel" for "minikube addons"[^]*Did you mean this\?\n\tenable\n/);
  });

  it("takes options from the command line, then the environment, then the settings", async () => {
    await using box = await Sandbox.create();
    await box.cli(["config", "set", "driver", "podman"]);
    assert.match((await box.cli(["start"])).stderr + (await box.cli(["start"])).stdout, /'podman' provider was not found/);
    const { stdout } = await box.cli(["start", "--memory=1mb"], { env: { MINIKUBE_DRIVER: "docker" } });
    assert.match(stdout, /Using the docker driver based on user configuration/);
    assert.match((await box.cli(["start", "--driver=kvm2"], { env: { MINIKUBE_DRIVER: "docker" } })).stderr, /The driver 'kvm2' is not supported/);
  });

  it("reports errors of a start as JSON when asked to", async () => {
    await using box = await Sandbox.create();
    const { status, stdout } = await box.cli(["start", "--driver=kvm2", "-o", "json"]);
    const events = stdout.trim().split("\n").map((line) => JSON.parse(line) as { type: string; data: Record<string, string> });
    assert.equal(status, 56);
    assert.equal(events.at(-1)?.type, "io.k8s.sigs.minikube.error");
    assert.deepEqual([events.at(-1)?.data["name"], events.at(-1)?.data["exitcode"]], ["DRV_UNSUPPORTED_OS", "56"]);
  });

  it("copies the licenses, and says which version it is", async () => {
    await using box = await Sandbox.create();
    assert.equal((await box.cli(["license", "--dir", "out"])).status, 0);
    assert.match(await readFile(box.join("out/licenses/minikube/THIRD_PARTY_NOTICES"), "utf8"), /^minikube\n/);
    assert.deepEqual(JSON.parse((await box.cli(["version", "-o", "json"])).stdout), { minikubeVersion: MINIKUBE_VERSION, minikubeTypescriptVersion: `v${VERSION}` });
  });

  it("writes an audit log, which `logs` shows", async () => {
    await using box = await Sandbox.create();
    await box.cli(["profile", "list"]);
    await box.cli(["delete", "-p", "gone"]);
    const { stdout } = await box.cli(["logs", "--audit"]);
    assert.match(stdout, /│ delete +│ -p gone │ gone +│ \S+ +│/);
    assert.doesNotMatch(stdout, /│ profile/);
  });
});

describe("options", () => {
  const spec = (name: string, type: string, rest: Partial<FlagSpec> = {}): FlagSpec => ({ name, type, default: "", usage: "", ...rest });
  const make = (): Flags => new Flags([
    spec("name", "string", { short: "n", default: "x" }), spec("all", "bool", { short: "A", default: "false", noOpt: "true" }), spec("count", "int", { default: "1" }), spec("list", "stringSlice", { default: "[]" }),
    spec("env", "stringArray", { default: "[]" }), spec("time", "duration", { default: "6m0s" }), spec("extra", "ExtraOption"), spec("old", "string", { deprecated: "use --name" }), spec("port", "uint16", { default: "0" }),
  ]);

  it("come in all the forms of the original", () => {
    const flags = make();
    assert.deepEqual(flags.parse(["a", "--name=b", "-A", "c", "--list", "1,2", "--list=3", "--time", "90s", "--", "--not", "-x"]), { args: ["a", "c", "--not", "-x"], dashAt: 2 });
    assert.deepEqual([flags.string("name"), flags.bool("all"), flags.list("list"), flags.duration("time"), flags.number("count")], ["b", true, ["1", "2", "3"], 90_000, 1]);
    assert.deepEqual([flags.source("name"), flags.source("count"), flags.optional("count", (name) => flags.number(name))], ["flag", "default", undefined]);
    const short = make();
    short.parse(["-Anvalue", "--extra", "kubelet.a=1 apiserver.b=2", "--env", "A=1,2", "--all=false", "--old=1"]);
    assert.deepEqual([short.string("name"), short.bool("all"), short.list("env"), short.list("extra")], ["value", false, ["A=1,2"], ["kubelet.a=1", "apiserver.b=2"]]);
    assert.deepEqual(short.notices, ["Flag --old has been deprecated, use --name"]);
  });

  it("are refused when they are wrong", () => {
    const cases: [string[], RegExp][] = [
      [["--nope"], /^unknown flag: --nope$/], [["-Az"], /^unknown shorthand flag: 'z' in -Az$/], [["--name"], /^flag needs an argument: --name$/], [["-n"], /^flag needs an argument: 'n' in -n$/],
      [["--count=x"], /^invalid argument "x" for "--count" flag: strconv.ParseInt/], [["--all=maybe"], /ParseBool/], [["--time=5"], /invalid duration/], [["--port=70000"], /out of range/], [["---"], /bad flag syntax/],
    ];
    for (const [words, pattern] of cases) assert.throws(() => make().parse(words), (error) => error instanceof UsageError && pattern.test(error.message), words.join(" "));
  });

  it("split lists as CSV does", () => {
    assert.deepEqual(splitList('a, b,"c,d","say ""hi"""'), ["a", "b", "c,d", 'say "hi"']);
  });
});

describe("shells", () => {
  it("get scripts in their own language", () => {
    const variables = [["DOCKER_HOST", 'tcp://1:2"$x']] as const;
    assert.equal(setScript("bash", variables, "Why", "minikube docker-env"), 'export DOCKER_HOST="tcp://1:2\\"\\$x"\n\n# Why\n# eval $(minikube docker-env)\n');
    assert.match(setScript("fish", variables, "Why", "x"), /^set -gx DOCKER_HOST "/);
    assert.match(setScript("powershell", variables, "Why", "x"), /^\$Env:DOCKER_HOST = "/);
    assert.equal(unsetScript("bash", ["A", "B"], { MINIKUBE_EXISTING_B: "old" }), 'unset A;\nunset MINIKUBE_EXISTING_B;\nexport B="old"\n');
    for (const shell of Object.keys(SHELLS)) assert.ok(setScript(shell, [["A", "1"]], "r", "c").includes("A"), shell);
  });

  it("are found by the environment", () => {
    assert.deepEqual([detectShell({ SHELL: "/bin/zsh" }, "linux"), detectShell({ SHELL: "/usr/bin/fish" }, "linux"), detectShell({}, "linux"), detectShell({ PSModulePath: "x" }, "win32"), detectShell({}, "win32")], ["bash", "fish", "bash", "powershell", "cmd"]);
  });

  it("have completion scripts for both names of the program", async () => {
    for (const shell of ["bash", "zsh", "fish", "powershell"] satisfies CompletionShell[]) {
      const script = await completionScript(shell);
      assert.match(script, /minikube/, shell);
      assert.match(script, /__complete/, shell);
    }
  });

  it("run kubectl through a link of that name", () => {
    assert.deepEqual(wordsOf("/x/kubectl", ["get", "pods", "--context", "demo"]), ["kubectl", "--profile=demo", "--", "get", "pods", "--context", "demo"]);
    assert.deepEqual(wordsOf("/x/minikube.js", ["status"]), ["status"]);
  });

  it("suggest names that look alike", () => {
    assert.deepEqual(similar("strat", ["start", "status", "delete"]), ["start"]);
    assert.deepEqual(similar("zzz", ["start", "status"]), []);
  });
});

describe("completion", posix, () => {
  const values = (stdout: string): string[] => stdout.split("\n").filter((line) => line !== "" && !line.startsWith(":")).map((line) => line.split("\t")[0]!);

  it("offers commands, options and values", async () => {
    await using box = await Sandbox.create();
    const complete = async (...words: string[]): Promise<string[]> => values((await box.cli(["__complete", ...words])).stdout);
    const results = await Promise.all([
      complete("sta"), complete("addons", "enable", "dash"), complete("start", "--driver", ""), complete("start", "--container-runtime=c"), complete("config", "set", "mem"), complete("start", "--kubernetes-version", "v1.38"), complete("node", ""),
    ]);
    assert.deepEqual(results.slice(0, 5), [["start", "status"], ["dashboard"], ["docker", "podman"], ["containerd", "crio"], ["memory"]].map((list, index) => (index === 3 ? results[3] : list)));
    assert.deepEqual(results[3].map((value) => value.replace("--container-runtime=", "")), ["containerd", "crio"]);
    assert.ok(results[5].includes("v1.38.0"));
    assert.deepEqual(results[6], ["add", "delete", "list", "start", "stop"]);
  });
});

describe("errors", () => {
  it("get advice from the list of known issues", async () => {
    const failure = await explain(new MinikubeError("GUEST_PROVISION", "cannot create container", { cause: new CommandError(["docker"], 125, "", "Error: no space left on device") }));
    assert.equal(failure.code, "GUEST_PROVISION_NOSPACE");
    assert.equal(failure.exitCode, 26);
    assert.match(failure.advice ?? "", /free disk space/);
  });

  it("are laid out as in the original", async () => {
    const text = failureText(await explain(new MinikubeError("HOST_PATH_MISSING", "no /x", { advice: "Look again" })), false);
    assert.equal(text, "\nX Exiting due to HOST_PATH_MISSING: no /x\n* Suggestion: Look again\n\n");
    assert.equal((await explain(new Error("odd"))).code, "MK_INTERNAL");
    assert.match(failureText(await explain(new MinikubeError("MK_USAGE", "bad")), true), /^\n❌ {2}Exiting due to MK_USAGE: bad\n/);
  });

  it("are described in one line each, with an exit code that says failure", () => {
    for (const [code, { exitCode, summary }] of Object.entries(ERRORS)) {
      assert.ok(exitCode > 0 && exitCode < 256, code);
      assert.match(summary, /^\S.*\.$/, code);
    }
  });
});

describe("the package", () => {
  it("has the files that the program needs", () => {
    for (const path of ["bin/minikube.js", "assets/commands.json", "assets/addons.json", "assets/known-issues.json"]) assert.ok(existsSync(fileURLToPath(new URL(`../${path}`, import.meta.url))), path);
  });
});

it("requires an explicit delete target when global settings are corrupt", posix, async () => {
  await using box = await Sandbox.create();
  const config = await box.write(".minikube/config/config.json", "{broken");
  const profile = await box.write(".minikube/profiles/gone/config.json", "{broken");
  const implicit = await box.cli(["delete"]);
  assert.equal(implicit.status, 38);
  assert.match(implicit.stderr, /-p NAME/);
  assert.ok(existsSync(profile));
  const result = await box.cli(["delete", "-p", "gone"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(profile));
  assert.equal(await readFile(config, "utf8"), "{broken");
  assert.equal((await box.cli(["status"])).status, 38);
});
