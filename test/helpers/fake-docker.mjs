#!/usr/bin/env node
// Stands in for the program `docker` in tests. It keeps containers, networks and volumes in the JSON file that
// FAKE_DOCKER_STATE names, and appends every call to the file next to it that ends in `.calls`.
import { connect } from "node:net";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";

const path = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
appendFileSync(`${path}.calls`, `${JSON.stringify(args)}\n`);

/** Changes the state while no other call does. */
function change(action) {
  for (;;) {
    try {
      mkdirSync(`${path}.lock`);
      break;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const state = read();
    const result = action(state);
    // Others read without the lock, so they must never see half a file.
    writeFileSync(`${path}.new`, JSON.stringify(state, null, 2));
    renameSync(`${path}.new`, path);
    return result;
  } finally {
    rmdirSync(`${path}.lock`);
  }
}

function read() {
  return { info: {}, containers: {}, networks: {}, volumes: {}, images: [], rules: [], ...JSON.parse(readFileSync(path, "utf8")) };
}

function done(stdout = "", status = 0, stderr = "") {
  if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  if (stderr) process.stderr.write(`${stderr}\n`);
  process.exitCode = status;
}

/** Splits options with a value from the rest. */
function parse(words, plain = []) {
  const options = {};
  const rest = [];
  for (let at = 0; at < words.length; at++) {
    const word = words[at];
    if (!word.startsWith("-") || rest.length > 0 && words[0] !== "inspect") { rest.push(word); continue; }
    const [name, inline] = word.split(/=(.*)/s);
    const value = inline ?? (plain.includes(name) ? "" : words[++at]);
    (options[name] ??= []).push(value);
  }
  return { options, rest };
}

const labelsOf = (options) => Object.fromEntries((options["--label"] ?? []).map((label) => label.split(/=(.*)/s).slice(0, 2)));
const matches = (labels, filter) => { const [key, value] = filter.replace(/^label=/, "").split("="); return value === undefined ? key in labels : labels[key] === value; };

function container(action, words) {
  const { options, rest } = parse(["inspect", ...words]);
  const name = rest[1];
  const found = read().containers[name];
  if (!found) return done("", 1, `Error response from daemon: No such container: ${name}`);
  const format = (options["--format"] ?? options["-f"] ?? [""])[0];
  if (format === "{{.State.Status}}\n{{json .Config.Labels}}") return done(found.status + "\n" + JSON.stringify(found.labels));
  if (format === "{{.State.Status}}") return done(found.status);
  if (format === "{{json .Config.Labels}}") return done(JSON.stringify(found.labels));
  if (format.includes("IPAddress")) return done(`${found.ip} `);
  if (format.includes(".Ports")) return done(String(found.ports[/"(\d+)\/tcp"/.exec(format)[1]] ?? ""));
  return done("", 1, `fake docker: unknown format ${format}`);
}

function main() {
  const [command, sub] = args;
  const line = args.join(" ");
  const rule = read().rules.find(({ match }) => new RegExp(match, "s").test(line));
  if (rule) return done(rule.stdout, rule.status, rule.stderr);
  const info = { NCPU: 8, MemTotal: 16 * 1024 ** 3, CgroupVersion: "2", Driver: "overlay2", OperatingSystem: "Test OS", ServerVersion: "29.0.0", OSType: "linux", CgroupDriver: "systemd", SecurityOptions: [], MemoryLimit: true, SwapLimit: true, CpuCfsPeriod: true, CpuCfsQuota: true, Architecture: "x86_64", Name: "test", Containers: 0, ...read().info };
  switch (command) {
    case "info":
      return done(JSON.stringify(info));
    case "system":
      return done(JSON.stringify(info));
    case "version":
      return done("linux-29.0.0:Docker Engine - Community");
    case "container":
      return container(sub, args.slice(2));
    case "inspect":
      return container(command, args.slice(1));
    case "image":
      return read().images.includes(args.at(-1)) || args.some((word) => read().images.includes(word)) ? done("sha256:1234") : done("", 1, "Error: No such image");
    case "images":
      return done(read().images.join("\n"));
    case "ps": {
      const { options } = parse(args.slice(1), ["-a"]);
      return done(Object.entries(read().containers).filter(([, { labels }]) => (options["--filter"] ?? []).every((filter) => matches(labels, filter))).map(([name]) => name).join("\n"));
    }
    case "network":
    case "volume": {
      const kind = `${command}s`;
      if (sub === "ls") {
        const { options } = parse(args.slice(2), ["--quiet", "-q"]);
        return done(Object.entries(read()[kind]).filter(([, { labels = {} }]) => (options["--filter"] ?? []).every((filter) => matches(labels, filter))).map(([name]) => name).join("\n"));
      }
      if (sub === "inspect") {
        const found = args.slice(2).filter((name) => read()[kind][name]).map((name) => ({ Name: name, Labels: read()[kind][name].labels, IPAM: { Config: [{ Subnet: read()[kind][name].subnet }] } }));
        return found.length > 0 ? done(JSON.stringify(found)) : done("[]", 1, `Error response from daemon: ${command} ${args[2]} not found`);
      }
      if (sub === "create") {
        const name = args.at(-1);
        const { options } = parse(args.slice(2, -1));
        return change((state) => {
          if (state.busySubnets?.includes(options["--subnet"]?.[0])) return done("", 1, "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space");
          if (command === "volume" && state.volumes[name]) return done(name);
          state[kind][name] = { labels: labelsOf(options), ...(options["--subnet"] && { subnet: options["--subnet"][0] }) };
          return done(name);
        });
      }
      return change((state) => {
        const name = args.at(-1);
        if (!state[kind][name]) return done("", 1, `Error response from daemon: ${command} ${name} not found`);
        delete state[kind][name];
        return done(name);
      });
    }
    case "run": {
      const { options, rest } = parse(args.slice(1), ["-d", "-t", "--privileged"]);
      return change((state) => {
        const name = options["--name"][0];
        if (state.containers[name]) return done("", 125, `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use`);
        const ports = Object.fromEntries((options["--publish"] ?? []).map((text, index) => [text.split(":").at(-1), 32768 + index]));
        state.containers[name] = { status: "running", labels: labelsOf(options), ip: options["--ip"]?.[0] ?? "", ports, image: rest[0], options };
        return done("0123456789abcdef");
      });
    }
    case "exec": {
      const name = args.slice(1).find((word) => !word.startsWith("-"));
      const found = read().containers[name];
      if (found?.status !== "running") return done("", 1, `Error response from daemon: container ${name} is not running`);
      if (args.includes("socat")) {
        // Forwarded connections end at a port of this computer, whatever node they were meant for.
        const socket = connect({ host: "127.0.0.1", port: Number(/^TCP:.*:(\d+),/.exec(args.at(-1))[1]), allowHalfOpen: true });
        socket.on("error", () => process.exit(1));
        process.stdin.pipe(socket).pipe(process.stdout);
        return undefined;
      }
      if (line.includes("is-system-running")) return done("running");
      if (line.includes("init 0")) return change((state) => { state.containers[name].status = "exited"; });
      return done();
    }
    case "start":
    case "stop":
    case "pause":
    case "unpause":
      return change((state) => {
        const name = args.at(-1);
        if (!state.containers[name]) return done("", 1, `Error response from daemon: No such container: ${name}`);
        state.containers[name].status = { start: "running", stop: "exited", pause: "paused", unpause: "running" }[command];
        return done(name);
      });
    case "rm":
      return change((state) => {
        const name = args.at(-1);
        if (!state.containers[name]) return done("", 1, `Error response from daemon: No such container: ${name}`);
        delete state.containers[name];
        return done(name);
      });
    default:
      return done("", 1, `fake docker: unknown command ${line}`);
  }
}

main();
