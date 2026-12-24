import { goArch, goOs } from "../config/home.js";
import { DRIVERS, type ClusterConfig, type DriverName } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { Engine } from "../oci/engine.js";
import { profileFlag, type Context } from "./context.js";

/** Drivers of the original minikube that make virtual machines or use other computers. */
const OTHER_DRIVERS = ["hyperkit", "hyperv", "kvm", "kvm2", "none", "parallels", "qemu", "qemu2", "krunkit", "vfkit", "ssh", "virtualbox", "vmware", "vmwarefusion", "native"];

/** What is known about a container engine on this computer. */
export interface DriverHealth {
  driver: DriverName;
  installed: boolean;
  healthy: boolean;
  /** Why it cannot be used. */
  error?: MinikubeError;
}

/** Checks a name of a driver. */
export function assertDriver(name: string): DriverName {
  if ((DRIVERS as readonly string[]).includes(name)) return name as DriverName;
  if (OTHER_DRIVERS.includes(name)) {
    throw new MinikubeError("DRV_UNSUPPORTED_OS", `The driver '${name}' is not supported: minikube-typescript runs nodes in containers`, { advice: "Use --driver=docker or --driver=podman" });
  }
  throw new MinikubeError("DRV_UNSUPPORTED_OS", `The driver '${name}' is not supported on ${goOs()}/${goArch()}`, { advice: "Use --driver=docker or --driver=podman" });
}

/** Looks at all container engines. */
export function driverHealth(context: Context): Promise<DriverHealth[]> {
  return Promise.all(DRIVERS.map(async (driver): Promise<DriverHealth> => {
    const engine = context.engine(driver);
    const installed = engine.isInstalled();
    if (!installed) return { driver, installed, healthy: false };
    try {
      await engine.info();
      return { driver, installed, healthy: true };
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED") || !(error instanceof MinikubeError)) throw error;
      return { driver, installed, healthy: false, error };
    }
  }));
}

/** Decides which engine a start uses, and says so. */
export async function chooseEngine(context: Context, name: string, wanted: string | undefined, existing: ClusterConfig | undefined, force: boolean): Promise<Engine> {
  const { report } = context;
  if (existing) {
    const engine = context.engine(existing.Driver);
    if (wanted && wanted !== existing.Driver) {
      const flag = profileFlag(name);
      throw new MinikubeError("GUEST_DRIVER_MISMATCH", `The existing "${name}" cluster was created using the "${existing.Driver}" driver, which is incompatible with requested "${wanted}" driver.`, {
        advice: `Delete the existing '${name}' cluster using: 'minikube delete${flag}', or start the existing '${name}' cluster using: 'minikube start${flag} --driver=${existing.Driver}'`,
      });
    }
    report.reach("Selecting Driver", "sparkle", `Using the ${existing.Driver} driver based on existing profile`);
    await engine.info();
    checkRoot(context, engine, force);
    return engine;
  }
  if (wanted) {
    const engine = context.engine(assertDriver(wanted));
    report.reach("Selecting Driver", "sparkle", `Using the ${wanted} driver based on user configuration`);
    await engine.info();
    checkRoot(context, engine, force);
    return engine;
  }
  const health = await driverHealth(context);
  const usable = health.filter((entry) => entry.healthy);
  const choice = usable[0];
  if (!choice) {
    const broken = health.filter((entry) => entry.error);
    if (broken.length === 0) throw new MinikubeError("DRV_NOT_DETECTED", "No possible driver was detected. Try specifying --driver, or see https://minikube.sigs.k8s.io/docs/start/", { advice: "Install Docker or Podman" });
    for (const { driver, error } of broken) report.info("unmetRequirement", `${driver}: ${messageOf(error)}${error?.advice ? ` - ${error.advice}` : ""}`);
    throw new MinikubeError(broken[0]!.error!.code === "DRV_DOCKER_NOT_RUNNING" ? "DRV_DOCKER_NOT_RUNNING" : "DRV_NOT_HEALTHY", `Found driver(s) but none were healthy: ${broken.map(({ driver, error }) => `${driver}: ${messageOf(error)}`).join("; ")}`, {
      ...(broken[0]!.error!.advice !== undefined && { advice: broken[0]!.error!.advice }),
    });
  }
  const others = usable.slice(1).map((entry) => entry.driver).join(", ");
  report.reach("Selecting Driver", "sparkle", `Automatically selected the ${choice.driver} driver${others ? `. Other choices: ${others}` : ""}`);
  const engine = context.engine(choice.driver);
  checkRoot(context, engine, force);
  return engine;
}

/** Docker is meant to be used without root. Mixing both leaves files behind that the user cannot change. */
function checkRoot(context: Context, engine: Engine, force: boolean): void {
  if (engine.driver !== "docker" || process.platform !== "linux" || process.getuid?.() !== 0) return;
  const message = `The "docker" driver should not be used with root privileges. If you wish to continue as root, use --force.`;
  if (!force) throw new MinikubeError("DRV_AS_ROOT", message, { advice: "Run minikube as another user that may use Docker, or pass --force" });
  context.report.problem("notice", message);
}
