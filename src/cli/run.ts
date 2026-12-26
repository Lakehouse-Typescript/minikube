import { finish } from "./finish.js";
import { main, wordsOf } from "./main.js";

const [, program = "", ...words] = process.argv;
const args = wordsOf(program, words);
await finish(main(args.length === 1 && args[0] === "--version" ? ["version"] : args));
