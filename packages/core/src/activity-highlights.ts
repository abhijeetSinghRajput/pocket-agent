/**
 * What a run of tool calls must not hide behind its fold: the links its output printed (a package
 * page, a pull request, a deploy, a sign-in to approve) and the one line that says how it ended
 * ("+ pkg@1.2.0", "12 passed, 1 failed"). Shown under the collapsed row, always.
 */

const URL = /\bhttps?:\/\/[^\s<>"'`()[\]{}]+/g;
/**
 * A line that asks the reader to open what follows ("Login at:", "Open this URL to authenticate",
 * "Visit … and enter the code"). Only such a link is something to act on now; a URL merely
 * containing /login (a list of sign-in pages a script checked) is not.
 */
const ASKS =
  /\b(open|visit|go to|navigate to|authenticat\w*|log ?in at|sign ?in at|login at|approve|authori[sz]e|verify|enter the code|press enter)\b/i;
/** What a person looks for after a run: the package, the pull request, the release, the deploy. */
const RESULT =
  /^https?:\/\/(www\.)?(npmjs\.com\/package\/|github\.com\/[^/\s]+\/[^/\s]+\/(pull|issues|releases)\/|[^/\s]+\.(vercel\.app|netlify\.app|web\.app|firebaseapp\.com|onrender\.com|pages\.dev|fly\.dev|railway\.app)\b)/i;

/** More distinct links than this in a run: it printed a list, and no single one stands out. */
const LISTING = 4;
const MAX_LINKS = 2;
const MAX_RESULT = 140;

const clean = (url: string) => url.replace(/[.,;:!?…*]+$/, '');

/**
 * The links a folded run must not hide: at most one it asks the person to open (a sign-in, a
 * device code), and up to two results (package page, pull request, deploy). Quiet otherwise.
 */
export function outputLinks(outputs: readonly string[]): { action?: string; links: string[] } {
  const actions = new Set<string>();
  const results = new Set<string>();
  const all = new Set<string>();
  for (const output of outputs) {
    const lines = output.split(/\r?\n/);
    lines.forEach((line, i) => {
      const urls = [...line.matchAll(URL)].map((m) => clean(m[0]));
      for (const url of urls) all.add(url);
      if (!urls.length) return;
      const asked = urls.length === 1 && line.length < 300 && (ASKS.test(line) || ASKS.test(lines[i - 1] ?? ''));
      for (const url of urls) {
        if (asked) actions.add(url);
        else if (RESULT.test(url)) results.add(url);
      }
    });
  }
  if (all.size > LISTING && actions.size + results.size > MAX_LINKS) return { links: [] };
  return {
    ...(actions.size === 1 ? { action: [...actions][0]! } : {}),
    links: [...results].filter((u) => !actions.has(u)).slice(0, MAX_LINKS),
  };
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
