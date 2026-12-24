/** How a shell sets and removes variables. */
interface ShellSyntax {
  prefix: string;
  delimiter: string;
  suffix: string;
  unsetPrefix: string;
  unsetDelimiter: string;
  unsetSuffix: string;
  hint: (reason: string, command: string) => string;
  /** Keeps a value a value, whatever it holds. */
  escape: (value: string) => string;
}

const quoted = (value: string): string => value.replace(/[\\"$`]/g, "\\$&");

/** Shells that `docker-env` and `podman-env` write for. */
export const SHELLS: Readonly<Record<string, ShellSyntax>> = {
  bash: { prefix: "export ", delimiter: '="', suffix: '"\n', unsetPrefix: "unset ", unsetDelimiter: "", unsetSuffix: ";\n", hint: (reason, command) => `\n# ${reason}\n# eval $(${command})\n`, escape: quoted },
  fish: { prefix: "set -gx ", delimiter: ' "', suffix: '";\n', unsetPrefix: "set -e ", unsetDelimiter: "", unsetSuffix: ";\n", hint: (reason, command) => `\n# ${reason}\n# ${command} | source\n`, escape: (value) => value.replace(/[\\"$]/g, "\\$&") },
  powershell: { prefix: "$Env:", delimiter: ' = "', suffix: '"\n', unsetPrefix: "Remove-Item Env:\\\\", unsetDelimiter: "", unsetSuffix: "\n", hint: (reason, command) => `# ${reason}\n# & ${command} --shell powershell | Invoke-Expression\n`, escape: (value) => value.replace(/["$`]/g, "`$&") },
  cmd: { prefix: "SET ", delimiter: "=", suffix: "\n", unsetPrefix: "SET ", unsetDelimiter: "=", unsetSuffix: "\n", hint: (reason, command) => `REM ${reason}\nREM @FOR /f "tokens=*" %i IN ('${command} --shell cmd') DO @%i\n`, escape: (value) => value },
  emacs: { prefix: '(setenv "', delimiter: '" "', suffix: '")\n', unsetPrefix: '(setenv "', unsetDelimiter: '" nil', unsetSuffix: ")\n", hint: (reason, command) => `;; ${reason}\n;; (with-temp-buffer (shell-command "${command}" (current-buffer)) (eval-buffer))\n`, escape: (value) => value.replace(/[\\"]/g, "\\$&") },
  tcsh: { prefix: "setenv ", delimiter: ' "', suffix: '";\n', unsetPrefix: "unsetenv ", unsetDelimiter: "", unsetSuffix: ";\n", hint: (reason, command) => `\n: "${reason}"\n: eval \`${command}\`\n`, escape: quoted },
  none: { prefix: "", delimiter: "=", suffix: "\n", unsetPrefix: "", unsetDelimiter: "", unsetSuffix: "\n", hint: () => "", escape: (value) => value },
};

/** Variables that hold what the user had before `docker-env`. */
export const EXISTING_PREFIX = "MINIKUBE_EXISTING_";

/** Finds out which shell the user has. */
export function detectShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const name = (env["SHELL"] ?? "").split(/[\\/]/).at(-1)!.replace(/\.exe$/, "");
  if (name) return Object.hasOwn(SHELLS, name) ? name : name === "csh" ? "tcsh" : "bash";
  if (platform !== "win32") return "bash";
  return env["PSModulePath"] ? "powershell" : "cmd";
}

function syntax(shell: string): ShellSyntax {
  return (Object.hasOwn(SHELLS, shell) ? SHELLS[shell] : undefined) ?? SHELLS["bash"]!;
}

/** The commands that set variables, with a hint how to use them. */
export function setScript(shell: string, variables: readonly (readonly [name: string, value: string])[], reason: string, command: string): string {
  const { prefix, delimiter, suffix, hint, escape } = syntax(shell);
  return `${variables.map(([name, value]) => `${prefix}${name}${delimiter}${escape(value)}${suffix}`).join("")}${hint(reason, command)}`;
}

/** The commands that remove variables, and bring back what they held before. */
export function unsetScript(shell: string, names: readonly string[], env: NodeJS.ProcessEnv): string {
  const { prefix, delimiter, suffix, unsetPrefix, unsetDelimiter, unsetSuffix, escape } = syntax(shell);
  const before = names.filter((name) => env[`${EXISTING_PREFIX}${name}`]);
  const gone = [...names.filter((name) => !before.includes(name)), ...before.map((name) => `${EXISTING_PREFIX}${name}`)];
  // The old values come last, since some shells drop them with the variables that kept them.
  return `${gone.map((name) => `${unsetPrefix}${name}${unsetDelimiter}${unsetSuffix}`).join("")}${before.map((name) => `${prefix}${name}${delimiter}${escape(env[`${EXISTING_PREFIX}${name}`]!)}${suffix}`).join("")}`;
}
