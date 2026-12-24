import { CommandError, MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { STYLES, type Style } from "../output/styles.js";
import { readJsonAsset } from "../util/assets.js";

/** A problem that others had before, found by a pattern in the text of an error. */
interface KnownIssue {
  id: string;
  exitCode: number;
  pattern: string;
  advice?: string;
  url?: string;
  /** Numbers of issues of the original minikube. */
  issues?: number[];
  os?: string[];
}

/** What the CLI tells about an error. */
export interface Failure {
  code: string;
  exitCode: number;
  message: string;
  advice: string | undefined;
  url: string | undefined;
  issues: string[];
}

/** Codes whose text is already as clear as it gets. */
const PLAIN = new Set(["MK_USAGE", "MK_USAGE_NO_PROFILE", "MK_INTERRUPTED", "GUEST_NOT_RUNNING"]);

/** Turns an error into what is shown, with help from the list of known issues. */
export async function explain(error: unknown): Promise<Failure> {
  const known = isMinikubeError(error) ? error : new MinikubeError("MK_INTERNAL", messageOf(error), { cause: error });
  const failure: Failure = { code: known.code, exitCode: known.exitCode, message: known.message, advice: known.advice, url: known.url, issues: [] };
  if (PLAIN.has(known.code) || (known.advice && known.url)) return failure;
  const texts = [known.message];
  for (let cause: unknown = known; cause instanceof Error; cause = cause.cause) texts.push(cause.message, ...(cause instanceof CommandError ? [cause.stderr] : []));
  const text = texts.join("\n");
  for (const issue of await readJsonAsset<KnownIssue[]>("known-issues.json").catch(() => [])) {
    if (issue.os && !issue.os.includes(process.platform === "win32" ? "windows" : process.platform)) continue;
    if (!new RegExp(issue.pattern).test(text)) continue;
    return {
      ...failure, code: issue.id, exitCode: issue.exitCode || failure.exitCode,
      advice: failure.advice ?? issue.advice, url: failure.url ?? issue.url,
      issues: (issue.issues ?? []).map((number) => `https://github.com/kubernetes/minikube/issues/${number}`),
    };
  }
  return failure;
}

/** How the first line of an error begins, where it is not a red cross. */
const LEADS: Readonly<Record<string, Style>> = {
  MK_INTERRUPTED: "conflict", MK_USAGE_NO_PROFILE: "caching", MK_CREDENTIALS_NOT_FOUND: "shrug", PROVIDER_UNAVAILABLE: "shrug", GUEST_DRIVER_MISMATCH: "conflict", TUNNEL_ALREADY_RUNNING: "usage",
  RSRC_INSUFFICIENT_CORES: "unmetRequirement", RSRC_INSUFFICIENT_REQ_MEMORY: "unmetRequirement", RSRC_INSUFFICIENT_CONTAINER_MEMORY: "unmetRequirement",
};

/** The text for an error, as the original lays it out. */
export function failureText(failure: Failure, emoji: boolean): string {
  const line = (style: Style, text: string): string => `${STYLES[style][emoji ? 0 : 1]}${text}\n`;
  if (failure.code === "MK_USAGE_NO_PROFILE" && failure.exitCode === 85 || failure.code === "GUEST_NOT_RUNNING") return line("shrug", failure.message) + (failure.advice ? line("workaround", failure.advice) : "");
  const advice = failure.advice?.includes("\n") ? `\n\n${failure.advice.split("\n").map((text) => `    ${text.trim()}`).join("\n")}` : ` ${failure.advice}`;
  return [
    "\n",
    line(LEADS[failure.code] ?? "failure", `Exiting due to ${failure.code}: ${failure.message}`),
    failure.advice ? line("tip", `Suggestion:${advice}`) : "",
    failure.url ? line("documentation", `Documentation: ${failure.url}`) : "",
    failure.issues.length === 1 ? line("issues", `Related issue: ${failure.issues[0]}`) : "",
    failure.issues.length > 1 ? line("issues", "Related issues:") + failure.issues.map((url) => line("subStep", url)).join("") : "",
    "\n",
  ].join("");
}
