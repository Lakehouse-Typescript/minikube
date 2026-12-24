/** Counts the letters to change, add or remove to turn one word into another. */
function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let at = 1; at <= left.length; at++) {
    const next = [at];
    for (let to = 1; to <= right.length; to++) next.push(Math.min(row[to]! + 1, next[to - 1]! + 1, row[to - 1]! + (left[at - 1] === right[to - 1] ? 0 : 1)));
    row = next;
  }
  return row.at(-1)!;
}

/** Finds the words that somebody may have meant. */
export function similar(word: string, candidates: readonly string[]): string[] {
  const lower = word.toLowerCase();
  return candidates.filter((candidate) => distance(lower, candidate) <= 2 || candidate.startsWith(lower));
}
