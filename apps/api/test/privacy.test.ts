import Fastify from 'fastify';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LOG_REDACT_PATHS, scrubPreview } from '../src/lib/privacy.js';

const preview = {
  integration: 'gmail',
  integrationName: 'Gmail',
  tool: 'send_message',
  action: 'send an email',
  sensitive: true,
  kind: 'tool' as const,
  message: 'Confirm sending to the board',
  fields: [
    { label: 'To', value: 'boss@example.com' },
    { label: 'Subject', value: 'Quarterly numbers' },
    { label: 'Body', value: 'Private body text about salaries' },
  ],
};
const SECRETS = [
  'boss@example.com',
  'Quarterly numbers',
  'Private body text about salaries',
  'Confirm sending to the board',
];

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  // The same logger the server uses (Fastify's pino), with the server's redaction list.
  const app = Fastify({ logger: { level: 'info', redact: LOG_REDACT_PATHS, stream } });
  return { log: app.log, lines };
}

describe('email previews never reach logs', () => {
  it('the API logger redacts any preview or requestPayload in a logged object', () => {
    const { log, lines } = capture();
    log.warn({ preview }, 'a');
    log.warn({ msg: { payload: { preview } } }, 'b');
    log.warn({ approval: { requestPayload: { preview, input: '{}' } } }, 'c');
    log.warn({ payload: { preview } }, 'd');
    const out = lines.join('\n');
    for (const s of SECRETS) expect(out).not.toContain(s);
    expect(out).toContain('[Redacted]');
  });

  it('an error that quotes the preview (as a database error can) is scrubbed before logging', () => {
    const err = Object.assign(
      new Error(
        `Invalid \`prisma.approval.create()\` invocation: data: { preview: { fields: [{ value: "boss@example.com" }, { value: "Private body text about salaries" }] } }`,
      ),
      { code: 'P2000' },
    );
    const safe = scrubPreview(err, preview) as Error & { code?: string };
    for (const s of SECRETS) {
      expect(safe.message).not.toContain(s);
      expect(safe.stack ?? '').not.toContain(s);
    }
    expect(safe.code).toBe('P2000');
    expect(safe.message).toContain('prisma.approval.create');
    // Nothing to scrub: the same error.
    expect(scrubPreview(err, undefined)).toBe(err);
  });
});

describe('request logs drop query strings (OAuth code and state)', () => {
  it("Google's callback is logged without its code or state", async () => {
    const { LOG_SERIALIZERS } = await import('../src/lib/privacy.js');
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const app = Fastify({
      logger: { level: 'info', redact: LOG_REDACT_PATHS, serializers: LOG_SERIALIZERS, stream },
    });
    app.get('/integrations/google/callback', async () => 'ok');
    await app.inject({
      method: 'GET',
      url: '/integrations/google/callback?state=STATE_SECRET_123&code=4%2FCODE_SECRET&iss=https%3A%2F%2Faccounts.google.com',
    });
    await app.close();
    const out = lines.join('\n');
    expect(out).toContain('/integrations/google/callback');
    expect(out).not.toMatch(/STATE_SECRET_123|CODE_SECRET/);
  });
});
