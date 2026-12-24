/** How a cell is lined up in its column. */
export type Alignment = "left" | "center";

/** Removes terminal colors. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Number of terminal columns a text takes up. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of stripAnsi(text)) {
    const code = char.codePointAt(0)!;
    if (code === 0xfe0f || code === 0x200d) continue;
    const wide = (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60) || (code >= 0x1f300 && code <= 0x1faff) || code === 0x2705 || code === 0x2b50;
    width += wide ? 2 : 1;
  }
  return width;
}

/** Draws a table with box characters. Cells may hold several lines. */
export function renderTable(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const cells = rows.map((row) => header.map((_, column) => (row[column] ?? "").split("\n")));
  const widths = header.map((title, column) => Math.max(displayWidth(title), ...cells.flatMap((row) => row[column]!.map(displayWidth))));
  const pad = (text: string, width: number, alignment: Alignment): string => {
    const free = width - displayWidth(text);
    const left = alignment === "center" ? Math.floor(free / 2) : 0;
    return ` ${" ".repeat(left)}${text}${" ".repeat(free - left)} `;
  };
  const rule = (left: string, middle: string, right: string): string => left + widths.map((width) => "─".repeat(width + 2)).join(middle) + right;
  const line = (texts: readonly string[], alignment: Alignment): string => `│${texts.map((text, column) => pad(text, widths[column]!, alignment)).join("│")}│`;
  const body = cells.flatMap((row) => {
    const height = Math.max(...row.map((cell) => cell.length));
    return Array.from({ length: height }, (_, index) => line(row.map((cell) => cell[index] ?? ""), "left"));
  });
  return `${[rule("┌", "┬", "┐"), line(header, "center"), ...(rows.length > 0 ? [rule("├", "┼", "┤")] : []), ...body, rule("└", "┴", "┘")].join("\n")}\n`;
}
