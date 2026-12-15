// Sign-in audit of every Browse connector (2026-12-15): the PC's own probe and discovery, read-only (no client is
// registered anywhere, no sign-in started). Not part of the build.
//
//   npx tsx spike/mcp-audit/run.ts [out.json]
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { discoverAuthorizationServer, probeServer } from '../../src/integrations/auth-probe.js';

type Entry = { id: string; title: string; url: string; signIn: string };
const dir = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '../../../api/assets/connector-directory.json'), 'utf8'),
) as { connectors: Entry[] };

async function audit(e: Entry) {
  const row: Record<string, unknown> = { id: e.id, title: e.title, url: e.url, listed: e.signIn };
  try {
    const p = await probeServer(e.url, fetch);
    row['probe'] = p.kind;
    if (p.kind === 'unknown') row['reason'] = (p as { reason?: string }).reason;
    if (p.kind === 'oauth') {
      const o = p.oauth;
      row['method'] = o.method;
      row['issuer'] = o.issuer;
      row['dcr'] = !!o.registrationEndpoint;
      if (o.method === 'code') {
        const meta = await discoverAuthorizationServer(fetch, o.issuer).catch(() => null);
        const methods = meta?.['token_endpoint_auth_methods_supported'];
        row['authMethods'] = Array.isArray(methods) ? methods : null;
        row['cimd'] = meta?.['client_id_metadata_document_supported'] === true;
      }
    }
  } catch (err) {
    row['probe'] = 'error';
    row['reason'] = String((err as Error).message).slice(0, 120);
  }
  return row;
}

const out: Record<string, unknown>[] = [];
const queue = [...dir.connectors];
await Promise.all(
  Array.from({ length: 24 }, async () => {
    for (let e = queue.shift(); e; e = queue.shift()) out.push(await audit(e));
  }),
);
out.sort((a, b) => String(a['id']).localeCompare(String(b['id'])));
writeFileSync(process.argv[2] ?? 'audit.json', JSON.stringify(out, null, 1));
console.log(`audited ${out.length}`);
