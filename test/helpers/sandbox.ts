import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** What the fake `docker` knows. */
export interface FakeDockerState {
  info: Record<string, unknown>;
  containers: Record<string, { status: string; labels: Record<string, string>; ip: string; ports: Record<string, number>; image?: string; options?: Record<string, string[]> }>;
  networks: Record<string, { subnet?: string; labels?: Record<string, string> }>;
  volumes: Record<string, { labels?: Record<string, string> }>;
  images: string[];
  /** Subnets that the engine refuses. */
  busySubnets: string[];
  /** Answers for calls that match a pattern. */
  rules: { match: string; stdout?: string; stderr?: string; status?: number }[];
}

/** What a run of the command line printed. */
export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));

/** The built program, which starts quickly. Coverage counts lines of the source, so it needs the source to run. */
const PROGRAM = process.env["NODE_V8_COVERAGE"] ? ["--import", import.meta.resolve("tsx"), join(REPOSITORY, "src/cli/run.ts")] : [join(REPOSITORY, "bin/minikube-ts.js")];

/** The labels that minikube gives to what belongs to a profile. */
export function profileLabels(profile: string): Record<string, string> {
  return { "created_by.minikube.sigs.k8s.io": "true", "name.minikube.sigs.k8s.io": profile };
}

/** A home folder of its own, with a fake `docker` on the PATH, that goes away at the end of the test. */
export class Sandbox implements AsyncDisposable {
  private constructor(
    /** Folder of the sandbox. */
    readonly path: string,
    /** The environment for programs in it. */
    readonly env: NodeJS.ProcessEnv,
  ) {}

  /** Makes a sandbox. */
  static async create(state: Partial<FakeDockerState> = {}): Promise<Sandbox> {
    const path = await mkdtemp(join(tmpdir(), "minikube-ts-test-"));
    const bin = join(path, "bin");
    await mkdir(bin);
    await symlink(join(REPOSITORY, "test/helpers/fake-docker.mjs"), join(bin, "docker"));
    // Node.js itself has to stay on the PATH, but no real container engine.
    await symlink(process.execPath, join(bin, "node"));
    const env = {
      PATH: `${bin}:/usr/bin-none`, HOME: path, USER: "tester", MINIKUBE_HOME: path, KUBECONFIG: join(path, "kubeconfig"), TMPDIR: path, SHELL: "/bin/bash",
      FAKE_DOCKER_STATE: join(path, "docker.json"), MINIKUBE_IN_STYLE: "false", ...(process.env["NODE_V8_COVERAGE"] && { NODE_V8_COVERAGE: process.env["NODE_V8_COVERAGE"] }),
    };
    const sandbox = new Sandbox(path, env);
    await sandbox.setDocker(state);
    return sandbox;
  }

  /** Path of something in the sandbox. */
  join(...parts: string[]): string {
    return join(this.path, ...parts);
  }

  /** Path of something in the folder `.minikube`. */
  home(...parts: string[]): string {
    return join(this.path, ".minikube", ...parts);
  }

  /** Writes a file and makes the folders for it. */
  async write(path: string, content: string): Promise<string> {
    const full = this.join(path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    return full;
  }

  /** Replaces what the fake `docker` knows. */
  async setDocker(state: Partial<FakeDockerState>): Promise<void> {
    await writeFile(this.join("docker.json"), JSON.stringify({ containers: {}, networks: {}, volumes: {}, images: [], rules: [], ...state }));
  }

  /** What the fake `docker` knows now. */
  async docker(): Promise<FakeDockerState> {
    return JSON.parse(await readFile(this.join("docker.json"), "utf8")) as FakeDockerState;
  }

  /** All calls of the fake `docker` so far. */
  async dockerCalls(): Promise<string[][]> {
    const text = await readFile(this.join("docker.json.calls"), "utf8").catch(() => "");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  }

  /** Runs the command line of this package. */
  cli(words: readonly string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<CliResult> {
    const child = spawn(process.execPath, [...PROGRAM, ...words], {
      cwd: this.path, env: { ...this.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(options.input ?? "");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status) => { resolve({ status, stdout, stderr }); });
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await rm(this.path, { recursive: true, force: true });
  }
}
