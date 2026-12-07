/** Live shells (long commands on the PC): how their output and timers read in the apps. */

/** Terminal text made readable: colour codes removed, carriage-return redraws collapsed. */
export function cleanTerminal(text: string): string {
  /* eslint-disable no-control-regex -- matching terminal escape codes is the point here */
  const plain = text
    // OSC (titles, links) and CSI (colours, cursor) sequences, then any stray escape.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n');
  /* eslint-enable no-control-regex */
  if (!plain.includes('\r')) return plain;
  // A line redrawn with \r (progress bars) shows its last state.
  return plain
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts.filter((p) => p !== '').at(-1) ?? '';
    })
    .join('\n');
}

/** "0:42", "12:03", "1:32:10". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
