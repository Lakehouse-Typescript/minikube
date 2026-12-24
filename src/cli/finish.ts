/** Ends the process with the code of a command, once everything it printed is on its way. */
export async function finish(command: Promise<number>): Promise<never> {
  // `minikube logs | head` closes the pipe early, which is not a mistake.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE") process.exit(0);
    });
  }
  const code = await command;
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => { stream.write("", () => resolve()); })));
  process.exit(code);
}
