import path from 'node:path';
import { brainFixture, versionFixture } from './brain.js';
import {
  revocationFixture,
  selectRuntimeFixture,
  signingFixture,
  signingTimeFixture,
  verifyActionFixture,
  verifyManifestFixture,
} from './crypto.js';
import {
  checkTaskActionFixture,
  desiredStateFixture,
  fingerprintFixture,
  intentFixture,
  journalFixture,
  keepChatsPackageFixture,
  lockNameFixture,
  taskNameFixture,
} from './files.js';
import { redactFixture } from './text.js';
import type { Fixture } from './util.js';

export const FIXTURES: Fixture[] = [
  brainFixture,
  versionFixture,
  signingFixture,
  signingTimeFixture,
  verifyActionFixture,
  verifyManifestFixture,
  selectRuntimeFixture,
  revocationFixture,
  lockNameFixture,
  taskNameFixture,
  fingerprintFixture,
  checkTaskActionFixture,
  desiredStateFixture,
  intentFixture,
  keepChatsPackageFixture,
  journalFixture,
  redactFixture,
];

export const FIXTURES_DIR = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'guardian-contract',
  'fixtures',
);

export interface FixtureFile {
  fixture: string;
  format: 1;
  describe: string;
  windowsOnly: boolean;
  notes: string[];
  context: unknown;
  cases: Array<{ name: string; input: unknown; expect: unknown }>;
}

/** Builds one fixture file: inputs from the generator, outputs from the TypeScript Guardian. */
export async function build(f: Fixture): Promise<FixtureFile> {
  const context = f.context ? JSON.parse(JSON.stringify(f.context())) : null;
  const cases = [];
  for (const { name, input } of f.inputs()) {
    const i = JSON.parse(JSON.stringify(input ?? null));
    cases.push({
      name,
      input: i,
      expect: JSON.parse(JSON.stringify((await f.evaluate(i, context)) ?? null)),
    });
  }
  const names = new Set<string>();
  for (const c of cases) {
    if (names.has(c.name)) throw new Error(`${f.name}: duplicate case name "${c.name}"`);
    names.add(c.name);
  }
  return {
    fixture: f.name,
    format: 1,
    describe: f.describe,
    windowsOnly: !!f.windowsOnly,
    notes: f.notes ?? [],
    context,
    cases,
  };
}

/** The file's text: the header pretty-printed, then one case per line (readable diffs, small files). */
export function serialize(f: FixtureFile): string {
  const { cases, ...head } = f;
  const top = JSON.stringify(head, null, 2).replace(/\n}$/, '');
  const body = cases.map((c) => `    ${JSON.stringify(c)}`).join(',\n');
  return `${top},\n  "cases": [\n${body}\n  ]\n}\n`;
}
