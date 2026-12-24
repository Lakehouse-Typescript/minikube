import { finish } from "./finish.js";
import { main, wordsOf } from "./main.js";

const [, program = "", ...words] = process.argv;
await finish(main(wordsOf(program, words)));
