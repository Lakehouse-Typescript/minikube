/** The process that `scheduleStop` leaves behind. It waits, then stops one cluster. */
import { MinikubeHome } from "../config/home.js";
import { messageOf } from "../errors.js";
import { CallbackReporter } from "../output/reporter.js";
import { silentLogger } from "../util/log.js";
import { Context } from "./context.js";
import { stopCluster } from "./stop.js";

const [home, name, milliseconds, keepContext, rootless] = process.argv.slice(2) as [string, string, string, string, string];
const LONGEST_TIMER = 2 ** 31 - 1;

for (let left = Number(milliseconds); left > 0; left -= LONGEST_TIMER) {
  await new Promise((resolve) => setTimeout(resolve, Math.min(left, LONGEST_TIMER)));
}
try {
  const context = new Context({ home: new MinikubeHome(home), env: process.env, rootless: rootless === "true", report: new CallbackReporter(undefined), logger: silentLogger });
  await stopCluster(context, name, { keepContext: keepContext === "true", scheduled: true });
} catch (error) {
  console.error(`${new Date().toISOString()} scheduled stop of ${name}: ${messageOf(error)}`);
  process.exitCode = 1;
}
