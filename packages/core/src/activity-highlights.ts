/**
 * What a run of tool calls must not hide behind its fold: the links its output printed (a package
 * page, a pull request, a deploy, a sign-in to approve) and the one line that says how it ended
 * ("+ pkg@1.2.0", "12 passed, 1 failed"). Shown under the collapsed row, always.
 */

const URL = /\bhttps?:\/\/[^\s<>"'`()[\]{}]+/g;
/** Addresses that mean nothing on the phone: the PC itself, registries' APIs, schema ids. */
const NOISE =
  /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|registry\.npmjs\.org|registry\.yarnpkg\.com|json-schema\.org|www\.w3\.org|schemas\.)/i;
/** Links that ask the person to do something now: they go first. */
const ACTION = /\/(auth|login|device|activate|verify|oauth|authorize|approve|sso)\b|[?&](code|user_code)=/i;

/** A link that asks the person to do something now (sign in, approve a device). */
export const isActionLink = (url: string): boolean => ACTION.test(url);

const MAX_LINKS = 3;
const MAX_RESULT = 140;

/** Links printed in tool output, sign-ins first, at most three, without duplicates. */
export function outputLinks(outputs: readonly string[]): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const output of outputs) {
    for (const match of output.matchAll(URL)) {
      const url = match[0].replace(/[.,;:!?…*]+$/, '');
      if (NOISE.test(url) || seen.has(url)) continue;
      seen.add(url);
      found.push(url);
    }
  }
  const action = found.filter((u) => ACTION.test(u));
  return [...action, ...found.filter((u) => !ACTION.test(u))].slice(0, MAX_LINKS);
}

/** Result lines worth a glance, most telling first. */
const RESULTS: { test: RegExp; line: (m: RegExpMatchArray) => string }[] = [
  // npm/pnpm publish: "+ @scope/name@1.2.3"
  { test: /^\+ (@?[\w.-]+(?:\/[\w.-]+)?@\d[\w.+-]*)\s*$/m, line: (m) => `Published ${m[1]}` },
  // Test runners (vitest, jest, playwright, pytest): the summary line.
  { test: /^\s*(Tests?:?\s+.*\b\d+ (?:passed|failed).*)$/m, line: (m) => m[1]! },
  { test: /^\s*(\d+ (?:passed|failed)(?:[, ]+\d+ (?:passed|failed|skipped|flaky))*.*)$/m, line: (m) => m[1]! },
  { test: /^[=\s]*(\d+ (?:passed|failed)[^=\n]*?)\s*=*\s*$/m, line: (m) => m[1]! },
  // Deploys and pushes.
  { test: /^\s*((?:Deployed|Deploy complete|Published|Released)\b.*)$/im, line: (m) => m[1]! },
  { test: /^\s*([0-9a-f]{7,}\.\.[0-9a-f]{7,}\s+\S+\s+->\s+\S+)\s*$/m, line: (m) => `Pushed ${m[1]}` },
];

/** The line that says how the run ended, from its last command backwards. */
export function outputResult(outputs: readonly string[]): string | undefined {
  for (let i = outputs.length - 1; i >= 0; i--) {
    const output = outputs[i]!;
    for (const { test, line } of RESULTS) {
      const m = output.match(test);
      if (m) {
        const text = line(m).replace(/\s+/g, ' ').trim();
        if (text) return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT - 1)}…` : text;
      }
    }
  }
  return undefined;
}
