/** A program's output, as a terminal would show it. */

/** What a terminal shows of `line`: what a carriage return left of it, without its escapes. */
export const shownOf = (line: string): string => {
  const ended = line.endsWith("\r") ? line.slice(0, -1) : line;
  return Bun.stripANSI(ended.slice(ended.lastIndexOf("\r") + 1)).trimEnd();
};
