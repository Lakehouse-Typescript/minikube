/**
 * Every error this package throws on purpose is a {@link MinikubeError} with a stable `code`.
 * The codes and exit codes are the ones the original minikube uses, so scripts that look at
 * them keep working.
 */

/** What is known about one error code. */
export interface ErrorKind {
  /** Exit code of the CLI. */
  readonly exitCode: number;
  /** What the code means, in one line. */
  readonly summary: string;
  /** What to do about it. */
  readonly advice?: string;
  /** Where to read more. */
  readonly url?: string;
}

const catalog = {
  MK_USAGE: { exitCode: 14, summary: "An option or argument is not valid." },
  MK_USAGE_NO_PROFILE: { exitCode: 14, summary: "The command needs a cluster that exists." },
  MK_PATCH_NOT_FOUND: { exitCode: 14, summary: "No patch release is known for that Kubernetes minor version." },
  MK_INTERRUPTED: { exitCode: 11, summary: "The operation was cancelled." },
  MK_INTERNAL: { exitCode: 10, summary: "A bug in minikube." },
  MK_TEMPLATE: { exitCode: 10, summary: "A Go template is not valid." },
  MK_COMMAND: { exitCode: 1, summary: "A command failed." },
  MK_ADDON_ENABLE: { exitCode: 10, summary: "An addon could not be enabled." },
  MK_ADDON_ENABLE_PAUSED: { exitCode: 11, summary: "An addon cannot be enabled while the cluster is paused.", advice: "Unpause the cluster first: minikube unpause" },
  MK_ADDON_DISABLE: { exitCode: 10, summary: "An addon could not be disabled." },
  MK_ADDON_DISABLE_PAUSED: { exitCode: 11, summary: "An addon cannot be disabled while the cluster is paused.", advice: "Unpause the cluster first: minikube unpause" },
  MK_CONFIG_SET: { exitCode: 10, summary: "A setting could not be saved." },
  MK_CONFIG_UNSET: { exitCode: 10, summary: "A setting could not be removed." },
  MK_K8S_CLIENT: { exitCode: 109, summary: "The Kubernetes API server could not be used." },
  MK_K8S_API: { exitCode: 109, summary: "The Kubernetes API server refused a request." },
  MK_DAEMONIZE: { exitCode: 10, summary: "A background process could not be started." },
  MK_LOCK_TIMEOUT: { exitCode: 32, summary: "Another process kept a file locked for too long." },
  MK_CREDENTIALS_NOT_FOUND: { exitCode: 15, summary: "No Google Cloud credentials were found.", advice: "Run `gcloud auth application-default login`, or set GOOGLE_APPLICATION_CREDENTIALS to a credentials file." },
  RSRC_INSUFFICIENT_CORES: { exitCode: 29, summary: "There are not enough CPUs." },
  RSRC_INSUFFICIENT_REQ_MEMORY: { exitCode: 23, summary: "Too little memory was asked for." },
  RSRC_INSUFFICIENT_CONTAINER_MEMORY: { exitCode: 23, summary: "The container engine has too little memory." },
  RSRC_OVER_ALLOC_MEM: { exitCode: 1, summary: "More memory was asked for than there is." },
  RSRC_DOCKER_STORAGE: {
    exitCode: 26,
    summary: "The container engine is out of disk space.",
    advice: "Free up space, for example with: docker system prune",
    url: "https://github.com/kubernetes/minikube/issues/9024",
  },
  HOST_CONFIG_LOAD: { exitCode: 38, summary: "A profile could not be read." },
  HOST_HOME_PERMISSION: { exitCode: 37, summary: "The minikube folder is not writable.", advice: "Give yourself access: sudo chown -R $USER $HOME/.minikube; chmod -R u+wrx $HOME/.minikube" },
  HOST_KUBECONFIG_UPDATE: { exitCode: 38, summary: "The kubeconfig could not be changed." },
  HOST_PATH_MISSING: { exitCode: 35, summary: "A path on this computer does not exist." },
  HOST_PURGE: { exitCode: 30, summary: "The minikube folder could not be removed." },
  HOST_BROWSER: { exitCode: 30, summary: "The browser could not be opened." },
  HOST_KUBECTL_PROXY: { exitCode: 30, summary: "The proxy to the cluster could not be started." },
  PROVIDER_NOT_FOUND: { exitCode: 65, summary: "The container engine is not installed." },
  PROVIDER_UNAVAILABLE: { exitCode: 69, summary: "The container engine does not work." },
  PROVIDER_NOT_RUNNING: { exitCode: 63, summary: "The container engine is not running." },
  DRV_UNSUPPORTED_OS: { exitCode: 56, summary: "The driver is not supported on this computer." },
  DRV_NOT_DETECTED: { exitCode: 55, summary: "No usable driver was found." },
  DRV_DOCKER_NOT_RUNNING: { exitCode: 55, summary: "Docker is installed but not running." },
  DRV_NOT_HEALTHY: { exitCode: 55, summary: "A driver was found, but it does not work." },
  DRV_AS_ROOT: { exitCode: 57, summary: "The driver should not be used as root.", advice: "To do it anyway, pass --force (force: true)." },
  DRV_PORT_FORWARD: { exitCode: 50, summary: "A published port of the node could not be found." },
  GUEST_CERT: { exitCode: 80, summary: "Certificates could not be set up." },
  GUEST_CP_CONFIG: { exitCode: 88, summary: "The profile has no control-plane node." },
  GUEST_DELETION: { exitCode: 80, summary: "The cluster could not be deleted." },
  GUEST_DRIVER_MISMATCH: { exitCode: 81, summary: "The cluster was made with another driver." },
  GUEST_IMAGE_LOAD: { exitCode: 80, summary: "An image could not be loaded." },
  GUEST_IMAGE_REMOVE: { exitCode: 80, summary: "An image could not be removed." },
  GUEST_IMAGE_PULL: { exitCode: 80, summary: "An image could not be pulled." },
  GUEST_IMAGE_BUILD: { exitCode: 80, summary: "An image could not be built." },
  GUEST_IMAGE_SAVE: { exitCode: 80, summary: "An image could not be saved." },
  GUEST_IMAGE_PUSH: { exitCode: 80, summary: "An image could not be pushed." },
  GUEST_IMAGE_TAG: { exitCode: 80, summary: "An image could not be tagged." },
  GUEST_MOUNT: { exitCode: 80, summary: "A folder could not be mounted." },
  GUEST_MOUNT_CONFLICT: { exitCode: 81, summary: "The mounts of a node cannot change after it was made." },
  GUEST_NODE_ADD: { exitCode: 80, summary: "A node could not be added." },
  GUEST_NODE_DELETE: { exitCode: 80, summary: "A node could not be deleted." },
  GUEST_NODE_RETRIEVE: { exitCode: 85, summary: "There is no such node." },
  GUEST_NODE_START: { exitCode: 80, summary: "A node could not be started." },
  GUEST_NOT_RUNNING: { exitCode: 83, summary: "The node is not running." },
  GUEST_PAUSE: { exitCode: 80, summary: "The cluster could not be paused." },
  GUEST_PROVISION: { exitCode: 80, summary: "The node could not be set up." },
  GUEST_PROVISION_CONTAINER_EXITED: { exitCode: 80, summary: "The node container stopped right after it was made." },
  GUEST_START: { exitCode: 80, summary: "Kubernetes did not start." },
  GUEST_STOP_TIMEOUT: { exitCode: 82, summary: "The node did not stop in time." },
  IF_DEDICATED_NETWORK: { exitCode: 70, summary: "The network of the cluster could not be made." },
  IF_HOST_IP: { exitCode: 70, summary: "The address of this computer could not be found." },
  INET_CACHE_BINARIES: { exitCode: 40, summary: "The Kubernetes binaries could not be downloaded." },
  INET_CACHE_KUBECTL: { exitCode: 40, summary: "kubectl could not be downloaded." },
  INET_DOWNLOAD: { exitCode: 40, summary: "A download failed." },
  INET_CHECKSUM: { exitCode: 40, summary: "A download does not have the expected checksum." },
  INET_BASE_IMAGE: { exitCode: 40, summary: "The node image could not be pulled." },
  INET_VERSION_UNAVAILABLE: { exitCode: 49, summary: "The list of releases could not be read." },
  RUNTIME_ENABLE: { exitCode: 90, summary: "The container runtime did not start." },
  SSH_AGENT_START: { exitCode: 90, summary: "ssh-agent could not be started." },
  SVC_NOT_FOUND: { exitCode: 115, summary: "There is no such service." },
  SVC_URL_TIMEOUT: { exitCode: 112, summary: "The service did not get a URL in time." },
  SVC_UNREACHABLE: { exitCode: 115, summary: "The service has no running pod." },
  SVC_TUNNEL_START: { exitCode: 110, summary: "The tunnel could not be started." },
  TUNNEL_ALREADY_RUNNING: { exitCode: 111, summary: "Another tunnel is already running for this cluster." },
  SVC_ADDON_UNSUPPORTED: { exitCode: 116, summary: "The addon does not work with this cluster." },
  SVC_ADDON_NOT_ENABLED: { exitCode: 11, summary: "The addon is not enabled." },
  ENV_MULTINODE_CONFLICT: { exitCode: 81, summary: "The command does not work with more than one node." },
  K8S_OLD_UNSUPPORTED: { exitCode: 106, summary: "That Kubernetes version is too old.", advice: "To use it anyway, pass --force (force: true)." },
  K8S_NEW_UNSUPPORTED: { exitCode: 106, summary: "That Kubernetes version is not known.", advice: "To use it anyway, pass --force (force: true)." },
  K8S_DOWNGRADE_UNSUPPORTED: { exitCode: 106, summary: "A cluster cannot go back to an older Kubernetes version.", advice: "Delete the cluster and make it again, or make a second cluster under another name." },
  K8S_APISERVER_TIMEOUT: { exitCode: 102, summary: "The API server did not become healthy in time." },
  K8S_COMPONENT_TIMEOUT: { exitCode: 102, summary: "A part of Kubernetes did not become ready in time." },
} as const satisfies Record<string, ErrorKind>;

/** The stable identifier of an error. */
export type ErrorCode = keyof typeof catalog;

/** All error codes with their exit code, meaning and advice. */
export const ERRORS: Readonly<Record<ErrorCode, ErrorKind>> = catalog;

/** Extra facts for a {@link MinikubeError}. */
export interface MinikubeErrorOptions {
  /** The error that caused this one. */
  cause?: unknown;
  /** Advice that fits better than the one in the catalog. */
  advice?: string;
  /** A page that fits better than the one in the catalog. */
  url?: string;
  /** Exit code that fits better than the one in the catalog. */
  exitCode?: number;
}

/**
 * The error type of this package. Look at {@link MinikubeError.code} to tell errors apart.
 *
 * @example
 * ```ts
 * try {
 *   await minikube.start({ profile: "ci" });
 * } catch (error) {
 *   if (isMinikubeError(error, "DRV_DOCKER_NOT_RUNNING")) console.error("Start Docker first");
 *   else throw error;
 * }
 * ```
 */
export class MinikubeError extends Error {
  override readonly name: string = "MinikubeError";
  /** Exit code the CLI ends with. */
  readonly exitCode: number;
  /** What to do about it, if there is something to say. */
  readonly advice: string | undefined;
  /** Where to read more. */
  readonly url: string | undefined;

  constructor(
    /** The stable identifier of the error. */
    readonly code: ErrorCode,
    message: string,
    options: MinikubeErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    const kind = ERRORS[code];
    this.exitCode = options.exitCode ?? kind.exitCode;
    this.advice = options.advice ?? kind.advice;
    this.url = options.url ?? kind.url;
  }
}

/** A command that ended with an error, with everything it printed. */
export class CommandError extends MinikubeError {
  override readonly name = "CommandError";

  constructor(
    /** The program and its arguments. */
    readonly command: readonly string[],
    /** Exit status of the command, or `undefined` if a signal ended it or it never ran. */
    readonly status: number | undefined,
    /** What it wrote to standard output. */
    readonly stdout: string,
    /** What it wrote to standard error. */
    readonly stderr: string,
    options: MinikubeErrorOptions & { reason?: string; /** What the message calls the command. Default: the command itself. */ title?: string | undefined } = {},
  ) {
    const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-12).join("\n");
    const how = options.reason ?? (status === undefined ? "did not run" : `exit status ${status}`);
    super("MK_COMMAND", `${options.title ?? shorten(command.join(" "))}: ${how}${detail ? `\n${detail}` : ""}`, options);
  }
}

function shorten(text: string): string {
  const line = text.replace(/\s*\n\s*/g, "; ");
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

/** Reports whether a value is a {@link MinikubeError}, with one of the given codes if any are given. */
export function isMinikubeError<Code extends ErrorCode>(
  value: unknown, code: Code, ...others: Code[]
): value is MinikubeError & { readonly code: Code };
export function isMinikubeError(value: unknown, ...codes: ErrorCode[]): value is MinikubeError;
export function isMinikubeError(value: unknown, ...codes: ErrorCode[]): value is MinikubeError {
  return value instanceof MinikubeError && (codes.length === 0 || codes.includes(value.code));
}

/** The message of anything that was thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
