// Creates the API's Guardian action key (G2) without the private key ever being shown, logged or
// written to disk: it is generated here, sent straight to the API service's environment on Render
// (with the Render CLI's own login on this PC), and forgotten. Only the public key is kept: it is
// written into src/guardian/action-keys.ts, where the Guardian pins it.
//
//   node scripts/provision-guardian-action-key.mjs --service <srv-id> --key-id <id>            (dry run)
//   node scripts/provision-guardian-action-key.mjs --service <srv-id> --key-id <id> --apply    (does it)
//
// It never turns remote actions on (GUARDIAN_ACTIONS_ENABLED is a separate, approved step).
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (n) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const service = arg('--service');
const keyId = arg('--key-id');
const apply = process.argv.includes('--apply');
if (!service || !/^srv-[a-z0-9]+$/.test(service)) throw new Error('--service srv-… is required');
if (!keyId || !/^[A-Za-z0-9_-]{4,64}$/.test(keyId))
  throw new Error('--key-id is required ([A-Za-z0-9_-]{4,64})');

// The Render CLI's API key (its login on this PC), read here and only sent to api.render.com.
const cli = readFileSync(path.join(os.homedir(), '.render', 'cli.yaml'), 'utf8');
const token = /^\s*key:\s*(\S+)\s*$/m.exec(cli)?.[1];
if (!token) throw new Error('No Render login on this PC (render login).');
const api = async (method, url, body) => {
  const res = await fetch(`https://api.render.com/v1${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Render ${method} ${url}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
};

const svc = await api('GET', `/services/${service}`);
console.log(`service: ${svc.name} (${svc.id})`);
const vars = await api('GET', `/services/${service}/env-vars?limit=100`);
const names = vars.map((v) => v.envVar?.key ?? v.key);
console.log(
  `has GUARDIAN_ACTION_SIGNING_KEY: ${names.includes('GUARDIAN_ACTION_SIGNING_KEY')}; GUARDIAN_ACTIONS_ENABLED: ${names.includes('GUARDIAN_ACTIONS_ENABLED') ? 'set' : 'not set'}`,
);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
if (!apply) {
  console.log('dry run: nothing changed (add --apply)');
  process.exit(0);
}
await api('PUT', `/services/${service}/env-vars/GUARDIAN_ACTION_SIGNING_KEY`, {
  value: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
});
await api('PUT', `/services/${service}/env-vars/GUARDIAN_ACTION_KEY_ID`, { value: keyId });
console.log(
  `set GUARDIAN_ACTION_SIGNING_KEY and GUARDIAN_ACTION_KEY_ID=${keyId} on ${svc.name} (the private key was not shown or kept)`,
);

const keysFile = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'guardian',
  'action-keys.ts',
);
const src = readFileSync(keysFile, 'utf8');
const next = src.replace(
  /export const PINNED_ACTION_KEYS: Readonly<Record<string, string>> = Object\.freeze\(\{[^}]*\}\);/,
  `export const PINNED_ACTION_KEYS: Readonly<Record<string, string>> = Object.freeze({\n  ${JSON.stringify(keyId)}: ${JSON.stringify(pub)},\n});`,
);
if (next === src) throw new Error('could not find PINNED_ACTION_KEYS to update');
writeFileSync(keysFile, next);
console.log(`pinned ${keyId} in src/guardian/action-keys.ts (public key ${pub.slice(0, 24)}…)`);
