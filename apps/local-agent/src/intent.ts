import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * What the user chose for this PC, recorded where every recovery mechanism reads it first.
 * Recovery (the supervisor, the Guardian) repairs what broke by accident, never what the user
 * turned off: `autostart disable` removes the supervisor task on purpose, and nothing may put it
 * back; `guardian off` the same for the Guardian. Missing values: no choice recorded yet.
 */
export interface Intent {
  /** Start at sign-in and restart when stopped (the supervisor task). */
  supervision?: 'on' | 'off';
  /** The Guardian (independent recovery). */
  guardian?: 'on' | 'off';
  /**
   * Remote actions through the Guardian (G2: restart, start, stop, status, diagnostics, repair
   * supervision from the app). Off unless the PC's owner turned them on here
   * (`pocket-agent guardian actions on`): an account session alone can't act on this PC.
   */
  guardianActions?: 'on' | 'off';
  updatedAt?: string;
}

export const intentFile = (home: string) => path.join(home, 'intent.json');

export function readIntent(home: string): Intent {
  try {
    const raw = JSON.parse(readFileSync(intentFile(home), 'utf8')) as Intent;
    const ok = (v: unknown) => (v === 'on' || v === 'off' ? v : undefined);
    const supervision = ok(raw.supervision);
    const guardian = ok(raw.guardian);
    const guardianActions = ok(raw.guardianActions);
    return {
      ...(supervision ? { supervision } : {}),
      ...(guardian ? { guardian } : {}),
      ...(guardianActions ? { guardianActions } : {}),
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

export function setIntent(home: string, patch: Omit<Intent, 'updatedAt'>): Intent {
  const next: Intent = { ...readIntent(home), ...patch, updatedAt: new Date().toISOString() };
  mkdirSync(home, { recursive: true });
  const file = intentFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
  return next;
}
