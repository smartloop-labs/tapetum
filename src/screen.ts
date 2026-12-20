/**
 * What to write to go from the rows on screen to `next`: only the rows that
 * changed, each at its own row (the header stays put while the logs and
 * models move), or everything after a resize. Inside a synchronized update,
 * so a terminal that knows it shows the frame at once. Each row is cleared
 * before it's drawn, not after: with autowrap off the cursor stays on the
 * last column once a full-width row is drawn, and an erase there would take
 * the box's right border with it.
 */
export function frameDiff(prev: string[], next: string[], full: boolean): string {
  let s = full ? "\x1b[2J" : "";
  next.forEach((l, i) => { if (full || prev[i] !== l) s += `\x1b[${i + 1};1H\x1b[2K` + l; });
  if (!full) for (let i = next.length; i < prev.length; i++) s += `\x1b[${i + 1};1H\x1b[2K`;
  return s ? "\x1b[?2026h" + s + "\x1b[?2026l" : "";
}
