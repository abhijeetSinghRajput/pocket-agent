// Live check of the secret fix (2026-12-15): a temporary vault, the PC's own probe + registration, then a token
// request with a made-up code. "Required parameter: client_secret" (or invalid_client) = secret not accepted;
// an invalid code/grant answer = the client authenticated. Not part of the build.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { probeServer } from '../../src/integrations/auth-probe.js';
import { CodeSignIns } from '../../src/integrations/oauth-flows.js';
import { Vault } from '../../src/integrations/vault.js';
import { testProtector } from '../../test/fixtures/test-protector.js';

const CB = 'https://pocket-agent-api.onrender.com/integrations/oauth/callback';
for (const url of process.argv.slice(2)) {
  const vault = Vault.inHome(mkdtempSync(path.join(os.tmpdir(), 'pa-audit-')), testProtector);
  try {
    const p = await probeServer(url, fetch);
    if (p.kind !== 'oauth' || p.oauth.method !== 'code') {
      console.log(url, 'probe:', p.kind);
      continue;
    }
    const codes = new CodeSignIns(vault, fetch);
    const pid = randomUUID();
    const state = 'S'.repeat(43);
    await codes.start('x', p.oauth, { state, pendingRequestId: pid, redirectUri: CB });
    const reg = await vault.getRegistration(p.oauth.issuer);
    let answer = '';
    try {
      await codes.finish('x', p.oauth, { state, pendingRequestId: pid, code: 'made-up-code' });
    } catch (err) {
      answer = (err as Error).message;
    }
    console.log(
      `${url}\n  registered: secret=${!!reg?.clientSecret} auth=${reg?.tokenAuth ?? 'none'}\n  token answer: ${answer.slice(0, 140)}`,
    );
  } catch (err) {
    console.log(url, 'error:', (err as Error).message);
  }
}
