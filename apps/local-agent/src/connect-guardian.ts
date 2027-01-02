/**
 * What `pocket-agent connect` does about automatic recovery (the Guardian), Windows only for now.
 *
 * Recommended on, always the Node Guardian (the Go one is opt-in: `guardian on --impl go`), and
 * never a surprise:
 * - already on: kept on (connect never turns it off; `--no-guardian` doesn't either);
 * - `--no-guardian`: not turned on, and the choice is recorded (off);
 * - asked when someone can answer (default Yes); Skip records off;
 * - without a person (`--yes`, scripts): on for a PC that never chose, kept off for one that did.
 * Updates never come here, so an upgraded PC keeps whatever it had.
 */
export type GuardianChoice = 'turn-on' | 'skip' | 'keep-on' | 'keep-off' | 'unsupported';

export const GUARDIAN_QUESTION =
  'Turn on automatic recovery? The Guardian brings Pocket Agent back if it stops or an update breaks it (recommended)';

export async function decideGuardian(opts: {
  platform: NodeJS.Platform;
  /** intent.json's guardian: undefined when this PC never chose. */
  current: 'on' | 'off' | undefined;
  /** false with --no-guardian. */
  allowed: boolean;
  interactive: boolean;
  ask: (question: string, def: boolean) => Promise<boolean>;
}): Promise<GuardianChoice> {
  if (opts.platform !== 'win32') return 'unsupported';
  if (opts.current === 'on') return 'keep-on';
  if (!opts.allowed) return 'skip';
  if (opts.interactive) return (await opts.ask(GUARDIAN_QUESTION, true)) ? 'turn-on' : 'skip';
  return opts.current === 'off' ? 'keep-off' : 'turn-on';
}
