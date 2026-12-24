import type { CommandTable } from "../invocation.js";
import { addons } from "./addons.js";
import { configuration } from "./config.js";
import { environment } from "./environment.js";
import { images } from "./images.js";
import { information } from "./information.js";
import { lifecycle } from "./lifecycle.js";
import { network } from "./network.js";
import { nodes } from "./nodes.js";
import { start } from "./start.js";

/** The code behind every command, by the name of the command. */
export const commands: CommandTable = { ...start, ...lifecycle, ...nodes, ...addons, ...configuration, ...environment, ...images, ...information, ...network };
