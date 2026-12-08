import type { IntegrationPreview } from '@pocket-agent/protocol';

/**
 * Integration previews (email To / Subject / start of the body) may appear only on the open
 * approval (owner decision 2026-12-06): never in logs, crash reports or analytics.
 */

/** Pino redaction paths: any `preview` or approval `requestPayload` in a logged object. */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.body',
  'res.body',
  'client_secret',
  'refreshToken',
  'accessToken',
  '*.refreshToken',
  '*.accessToken',
  'preview',
  '*.preview',
  '*.*.preview',
  '*.*.*.preview',
  'requestPayload',
  '*.requestPayload',
  '*.*.requestPayload',
];

/**
 * An error safe to log after handling a frame that carried a preview: its text and stack with
 * every preview value replaced (a database error can quote the data it was writing). Keeps the
 * name and the error code, so the log still says what failed.
 */
export function scrubPreview(err: unknown, preview: IntegrationPreview | undefined): unknown {
  if (!preview || !(err instanceof Error)) return err;
  const values = [preview.message ?? '', ...preview.fields.map((f) => f.value)]
    .map((v) => v.trim())
    .filter((v) => v.length >= 3)
    // Longest first, so a value inside another is not left half-replaced.
    .sort((a, b) => b.length - a.length);
  const scrub = (text: string | undefined) => {
    let out = text ?? '';
    for (const v of values) out = out.split(v).join('[redacted]');
    // Whatever a library printed of the preview object itself.
    return out.replace(/"?preview"?\s*:\s*\{[\s\S]*?\}\s*\]\s*\}/g, 'preview: [redacted]');
  };
  const safe = new Error(scrub(err.message));
  safe.name = err.name;
  safe.stack = scrub(err.stack);
  const code = (err as { code?: unknown }).code;
  if (code !== undefined) (safe as Error & { code?: unknown }).code = code;
  return safe;
}

/**
 * Request logs without query strings: Google's callback carries the one-time authorization code
 * and state there (single use and useless without the PC's verifier, but never worth logging),
 * and no other query parameter needs to be in a log either.
 */
export const LOG_SERIALIZERS = {
  req(req: { method?: string; url?: string; hostname?: string; ip?: string }) {
    return {
      method: req.method,
      url: (req.url ?? '').split('?')[0],
      hostname: req.hostname,
      remoteAddress: req.ip,
    };
  },
};
