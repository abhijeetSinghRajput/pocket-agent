// Signatures: what the Guardian signs (heartbeats, polls, results) and what it verifies (G2
// actions, G3 repairs, the release manifest, revocation statements). Ed25519 is deterministic, so
// signatures must match byte for byte.
import { createHash, createPrivateKey } from 'node:crypto';
import { vi } from 'vitest';
import { verifyAction } from '../../src/guardian/actions.js';
import { verifyRevocation, signPayload } from '../../src/guardian/identity.js';
import { nodeRuntimeUrl, selectRuntime, verifyManifest } from '../../src/guardian/repairs.js';
import { keyMap, plain, publicKeys, signText, testKey, type Fixture } from './util.js';

const DEVICE = '0190c1a0-0000-7000-8000-00000000abcd';
const OTHER_DEVICE = '0190c1a0-0000-7000-8000-00000000ffff';
const OWNER = '0190c1a0-0000-7000-8000-0000000000aa';
const A1 = testKey('ga-test-1');
const A2 = testKey('ga-test-2');
const ROGUE = testKey('ga-test-1-rogue'); // signs with A1's id but another key
const R1 = testKey('gr-test-1');
const G = testKey('guardian-device-key');

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const SEC = 1000;
const MIN = 60 * SEC;

// ── signing ──

interface SignInput {
  payload: object;
}
export const signingFixture: Fixture<SignInput, { key: { seed: string; spki: string } }> = {
  name: 'signing',
  describe:
    'signPayload(key, payload): text = JSON.stringify(payload) (no spaces, key order as given, JS escaping), signature = base64(Ed25519(utf8(text))). ' +
    'The key is context.key (seed = 32-byte Ed25519 seed, hex).',
  notes: [
    'JS JSON.stringify does not escape < > & or U+2028/U+2029; Go must use an Encoder with SetEscapeHTML(false). Non-ASCII stays raw UTF-8.',
    'Object key order is insertion order: build payloads with ordered fields (a struct in this order), never a map.',
  ],
  context: () => ({ key: { seed: G.seed, spki: G.spki } }),
  inputs: () => {
    const health = {
      v: 1,
      guardianVersion: '1.2.1',
      condition: 'ok',
      note: 'the installed 3.16.2 predates the Guardian (3.17.0) & <more>',
      agent: { state: 'held', pid: 1234, version: '3.18.2' },
      checkedAt: '2026-12-27T10:00:00.000Z',
    };
    return [
      {
        name: 'heartbeat',
        input: {
          payload: {
            deviceId: DEVICE,
            ts: '2026-12-27T10:00:00.000Z',
            nonce: 'AAAAAAAAAAAAAAAAAAAAAAAA',
            health,
          },
        },
      },
      {
        name: 'poll',
        input: {
          payload: {
            deviceId: DEVICE,
            ts: '2026-12-27T10:00:00.001Z',
            nonce: 'abcDEF0123456789-_abcdef',
            kind: 'poll',
          },
        },
      },
      {
        name: 'result with unicode and line separators',
        input: {
          payload: {
            deviceId: DEVICE,
            ts: '2026-12-27T10:00:00.002Z',
            nonce: 'zzzzzzzzzzzzzzzzzzzzzzzz',
            kind: 'result',
            actionId: OWNER,
            outcome: 'failed',
            detail: 'naïve “quotes”     tab\t nl\n quote" backslash\\ emoji 😀 ctrl\u0001 del\u007f',
          },
        },
      },
      {
        name: 'numbers',
        input: { payload: { a: 0, b: -1, c: 1.5, d: 1e21, e: 123456789012345, f: true, g: null, h: [] } },
      },
    ];
  },
  evaluate: ({ payload }, ctx) => {
    const key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(ctx.key.seed, 'hex'),
      ]),
      format: 'der',
      type: 'pkcs8',
    });
    return signPayload(key, payload);
  },
};

export const signingTimeFixture: Fixture<{ nowMs: number[] }> = {
  name: 'signing-time',
  describe:
    'signingTime(now) for a fresh process, called once per nowMs in order: max(now, previous + 1 ms), as toISOString() (always 3 fraction digits and Z).',
  inputs: () => [
    { name: 'increasing', input: { nowMs: [NOW, NOW + 5, NOW + 1000] } },
    { name: 'same millisecond twice', input: { nowMs: [NOW, NOW, NOW, NOW + 1] } },
    { name: 'clock goes back', input: { nowMs: [NOW, NOW - 60_000, NOW + 1] } },
    { name: 'whole seconds keep .000', input: { nowMs: [Date.parse('2030-01-01T00:00:00Z')] } },
  ],
  evaluate: async ({ nowMs }) => {
    vi.resetModules();
    const { signingTime } = await import('../../src/guardian/identity.js');
    return nowMs.map((ms) => signingTime(new Date(ms)));
  },
};

// ── G2 actions and G3 repairs ──

interface ActionInput {
  signed: unknown;
  now: number;
}
interface ActionCtx {
  deviceId: string;
  actionKeys: Record<string, string>;
}

function envelope(over: Record<string, unknown> = {}, drop: string[] = []): Record<string, unknown> {
  const e: Record<string, unknown> = {
    v: 1,
    actionId: '0190c1a0-0000-7000-8000-000000000001',
    deviceId: DEVICE,
    type: 'restart',
    params: {},
    requestedBy: OWNER,
    issuedAt: iso(NOW - 10 * SEC),
    expiresAt: iso(NOW - 10 * SEC + 2 * MIN),
    keyId: A1.id,
    ...over,
  };
  for (const d of drop) delete e[d];
  return e;
}
const signedBy = (k: typeof A1, e: Record<string, unknown> | string) => {
  const text = typeof e === 'string' ? e : JSON.stringify(e);
  return { action: text, signature: signText(k, text) };
};

export const verifyActionFixture: Fixture<ActionInput, ActionCtx> = {
  name: 'verify-action',
  describe:
    'verifyAction(signed, context.deviceId, keys(context.actionKeys), now). The signature covers the exact action text. ' +
    'Output: {ok:true, action} (normalised envelope) or {ok:false, trusted, reason, actionId?, forThisDevice?}.',
  notes: [
    'Order of checks matters (the reason is the first failing one): shape, key, signature, actionId, deviceId, v, type, params, requestedBy, times, expiry, future skew (5 min), lifetime (2 min + 5 s), repair fields.',
    'deviceId compares case-insensitively; actionId and requestedBy must be UUIDs (any case).',
    'issuedAt/expiresAt/stepUpAt are parsed like JS Date.parse; these fixtures use ISO 8601 forms (with or without milliseconds, Z or an offset).',
    'A key pinned for releases (gr-*) is not in the action key set: an action it signs is "unknown key".',
  ],
  context: () => ({ deviceId: DEVICE, actionKeys: publicKeys(A1, A2) }),
  inputs: () => {
    const c: Array<{ name: string; input: ActionInput }> = [];
    const add = (name: string, signed: unknown, now = NOW) => c.push({ name, input: { signed, now } });
    for (const type of [
      'status',
      'restart',
      'start',
      'stop',
      'stop-all',
      'repair-supervision',
      'diagnostics',
    ])
      add(`ok: ${type}`, signedBy(A1, envelope({ type })));
    add('ok: second pinned key', signedBy(A2, envelope({ keyId: A2.id })));
    add('ok: device id in upper case', signedBy(A1, envelope({ deviceId: DEVICE.toUpperCase() })));
    add('ok: params with values', signedBy(A1, envelope({ type: 'stop', params: { keepChats: true } })));
    add('ok: params missing', signedBy(A1, envelope({}, ['params'])));
    add(
      'ok: times without milliseconds',
      signedBy(A1, envelope({ issuedAt: '2026-12-27T09:59:50Z', expiresAt: '2026-12-27T10:01:50Z' })),
    );
    add(
      'ok: times with an offset',
      signedBy(
        A1,
        envelope({ issuedAt: '2026-12-27T15:29:50+05:30', expiresAt: '2026-12-27T15:31:50+05:30' }),
      ),
    );
    add(
      'ok: extra unknown fields are ignored',
      signedBy(A1, envelope({ extra: 'x', stepUpAt: iso(NOW - MIN) })),
    );
    add('malformed: null', null);
    add('malformed: no signature', { action: JSON.stringify(envelope()) });
    add('malformed: signature too short', { action: JSON.stringify(envelope()), signature: 'AAAA' });
    add('malformed: signature with base64url chars', {
      action: JSON.stringify(envelope()),
      signature: `${'A'.repeat(60)}-_`,
    });
    add('malformed: action over 4096 chars', signedBy(A1, envelope({ params: { pad: 'x'.repeat(4100) } })));
    // Node decodes base64 leniently (Buffer.from(s, 'base64')): no padding is fine, and decoding
    // stops at the first '='.
    {
      const s = signedBy(A1, envelope());
      add('ok: signature without = padding', { ...s, signature: s.signature.replace(/=+$/, '') });
      add('signature with = in the middle', {
        ...s,
        signature: `${s.signature.slice(0, 40)}=${s.signature.slice(40)}`,
      });
      add('signature with extra trailing ===', { ...s, signature: `${s.signature.replace(/=+$/, '')}====` });
    }
    // Length limits count UTF-16 code units (JS string length), not bytes or code points.
    add(
      'ok: 4096 limit counts UTF-16 units, not UTF-8 bytes',
      signedBy(A1, envelope({ params: { pad: 'é'.repeat(1800) } })),
    );
    add(
      'malformed: astral characters count twice',
      signedBy(A1, envelope({ params: { pad: '😀'.repeat(1950) } })),
    );
    add('malformed: not JSON', signedBy(A1, '{"v":1,'));
    add('malformed: JSON array', signedBy(A1, '[1,2]'));
    add('malformed: JSON null', signedBy(A1, 'null'));
    add('unknown key id', signedBy(A1, envelope({ keyId: 'ga-nope' })));
    add('no key id', signedBy(A1, envelope({}, ['keyId'])));
    add('key id with bad characters', signedBy(A1, envelope({ keyId: 'ga test' })));
    add('release key cannot sign actions', signedBy(R1, envelope({ keyId: R1.id })));
    add('bad signature: other key under a pinned id', signedBy(ROGUE, envelope()));
    {
      const s = signedBy(A1, envelope());
      add('bad signature: text changed after signing', {
        ...s,
        action: s.action.replace('restart', 'stop-all'),
      });
    }
    add('trusted but no actionId', signedBy(A1, envelope({}, ['actionId'])));
    add('trusted but actionId not a UUID', signedBy(A1, envelope({ actionId: 'not-a-uuid' })));
    add('for another PC', signedBy(A1, envelope({ deviceId: OTHER_DEVICE })));
    add('deviceId missing', signedBy(A1, envelope({}, ['deviceId'])));
    add('unsupported version 2', signedBy(A1, envelope({ v: 2 })));
    add('version as string', signedBy(A1, envelope({ v: '1' })));
    add('unknown action type', signedBy(A1, envelope({ type: 'format-c-drive' })));
    add('long unknown type is cut at 40', signedBy(A1, envelope({ type: 'x'.repeat(100) })));
    add('type not a string', signedBy(A1, envelope({ type: 7 })));
    add('params is an array', signedBy(A1, envelope({ params: [] })));
    add('params is null', signedBy(A1, envelope({ params: null })));
    add('requestedBy missing', signedBy(A1, envelope({}, ['requestedBy'])));
    add('issuedAt not a date', signedBy(A1, envelope({ issuedAt: 'yesterday' })));
    add('expiresAt missing', signedBy(A1, envelope({}, ['expiresAt'])));
    add('expired', signedBy(A1, envelope()), NOW + 3 * MIN);
    add('expires exactly now', signedBy(A1, envelope()), NOW - 10 * SEC + 2 * MIN);
    add(
      'issued in the future beyond skew',
      signedBy(A1, envelope({ issuedAt: iso(NOW + 6 * MIN), expiresAt: iso(NOW + 7 * MIN) })),
    );
    add(
      'issued in the future within skew',
      signedBy(A1, envelope({ issuedAt: iso(NOW + 4 * MIN), expiresAt: iso(NOW + 5 * MIN) })),
    );
    add('lifetime too long', signedBy(A1, envelope({ expiresAt: iso(NOW - 10 * SEC + 2 * MIN + 6 * SEC) })));
    add(
      'lifetime at the limit',
      signedBy(A1, envelope({ expiresAt: iso(NOW - 10 * SEC + 2 * MIN + 5 * SEC) })),
    );
    add(
      'expires before issued',
      signedBy(A1, envelope({ issuedAt: iso(NOW + 2 * MIN), expiresAt: iso(NOW + MIN) })),
    );
    // Repairs (G3).
    const rep = (over: Record<string, unknown>, drop: string[] = []) =>
      envelope(
        { actionId: '0190c1a0-0000-7000-8000-000000000002', stepUpAt: iso(NOW - 2 * MIN), ...over },
        drop,
      );
    add('repair ok: rollback', signedBy(A1, rep({ type: 'rollback' })));
    add('repair ok: reinstall', signedBy(A1, rep({ type: 'reinstall', params: { version: '3.18.2' } })));
    add(
      'repair ok: update to a pre-release',
      signedBy(A1, rep({ type: 'update', params: { version: '3.18.0-beta.1' } })),
    );
    add(
      'repair ok: reset-state-file',
      signedBy(A1, rep({ type: 'reset-state-file', params: { file: 'desired-state.json' } })),
    );
    add('repair ok: fix-api-url', signedBy(A1, rep({ type: 'fix-api-url' })));
    add('repair: no stepUpAt', signedBy(A1, rep({ type: 'rollback' }, ['stepUpAt'])));
    add('repair: stepUpAt not a date', signedBy(A1, rep({ type: 'rollback', stepUpAt: 'now' })));
    add(
      'repair: stepUpAt too old',
      signedBy(A1, rep({ type: 'rollback', stepUpAt: iso(NOW - 10 * SEC - 16 * MIN) })),
    );
    add(
      'repair: stepUpAt at the window',
      signedBy(A1, rep({ type: 'rollback', stepUpAt: iso(NOW - 10 * SEC - 15 * MIN) })),
    );
    add(
      'repair: stepUpAt after issue beyond a minute',
      signedBy(A1, rep({ type: 'rollback', stepUpAt: iso(NOW + 51 * SEC) })),
    );
    add(
      'repair: stepUpAt after issue within a minute',
      signedBy(A1, rep({ type: 'rollback', stepUpAt: iso(NOW + 49 * SEC) })),
    );
    add('repair: reinstall without version', signedBy(A1, rep({ type: 'reinstall' })));
    add(
      'repair: update with a bad version',
      signedBy(A1, rep({ type: 'update', params: { version: 'latest' } })),
    );
    add(
      'repair: update with a v prefix',
      signedBy(A1, rep({ type: 'update', params: { version: 'v3.18.2' } })),
    );
    add(
      'repair: reset credentials refused',
      signedBy(A1, rep({ type: 'reset-state-file', params: { file: 'credentials.dpapi' } })),
    );
    add(
      'repair: reset guardian memory refused',
      signedBy(A1, rep({ type: 'reset-state-file', params: { file: 'guardian/state/memory.json' } })),
    );
    add(
      'repair: reset with a long name is cut at 60',
      signedBy(A1, rep({ type: 'reset-state-file', params: { file: `${'a'.repeat(80)}.json` } })),
    );
    add('repair: reset with no file', signedBy(A1, rep({ type: 'reset-state-file' })));
    // provision-runtime: a pinned Node version (params.node), nothing else is read.
    add(
      'repair ok: provision-runtime',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: '24.12.0' } })),
    );
    add(
      'repair ok: provision-runtime extra params kept, unread',
      signedBy(
        A1,
        rep({ type: 'provision-runtime', params: { node: '24.12.0', url: 'https://evil.example/n.zip' } }),
      ),
    );
    add('repair: provision-runtime without node', signedBy(A1, rep({ type: 'provision-runtime' })));
    add(
      'repair: provision-runtime with a v prefix',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: 'v24.12.0' } })),
    );
    add(
      'repair: provision-runtime with a pre-release',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: '24.12.0-rc.1' } })),
    );
    add(
      'repair: provision-runtime with a number',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: 24 } })),
    );
    add(
      'repair: provision-runtime with 4 digits',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: '1000.0.0' } })),
    );
    add(
      'repair: provision-runtime without stepUpAt',
      signedBy(A1, rep({ type: 'provision-runtime', params: { node: '24.12.0' } }, ['stepUpAt'])),
    );
    return c;
  },
  evaluate: ({ signed, now }, ctx) => plain(verifyAction(signed, ctx.deviceId, keyMap(ctx.actionKeys), now)),
};

// ── the release manifest ──

interface ManifestInput {
  signed: unknown;
}
const releases = [
  {
    version: '3.18.2',
    integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
    publishedAt: '2026-12-26T12:00:00.000Z',
  },
  {
    version: '3.18.1',
    integrity: `sha512-${Buffer.alloc(64, 2).toString('base64')}`,
    publishedAt: '2026-12-25T12:00:00.000Z',
    minFrom: '3.17.0',
    withdrawn: true,
  },
];
const runtime = (over: Record<string, unknown> = {}) => {
  const r = { node: '24.12.0', platform: 'win32', arch: 'x64', ...over } as Record<string, unknown>;
  return {
    ...r,
    url: nodeRuntimeUrl(r['node'] as string, r['platform'] as 'win32', r['arch'] as 'x64'),
    sha256: createHash('sha256')
      .update(`runtime:${JSON.stringify(r)}`)
      .digest('hex'),
    size: 31_234_567,
    publishedAt: '2026-12-20T00:00:00.000Z',
    withdrawn: false,
    ...over,
  };
};
/** Every system, two versions (the newer 24.13.0 withdrawn on win32-x64), as the API lists them. */
const runtimes = [
  runtime({ node: '24.13.0', withdrawn: true }),
  runtime({ node: '24.13.0', arch: 'arm64' }),
  runtime(),
  runtime({ arch: 'arm64' }),
  runtime({ node: '22.20.0' }),
  runtime({ platform: 'linux' }),
  runtime({ platform: 'linux', arch: 'arm64' }),
  runtime({ platform: 'darwin' }),
  runtime({ platform: 'darwin', arch: 'arm64' }),
];
const manifest = (over: Record<string, unknown> = {}) => ({
  v: 1,
  kind: 'release-manifest',
  package: '@mrcodium/pocket-agent',
  issuedAt: '2026-12-27T10:00:00.000Z',
  releases,
  ...over,
});
const signedManifest = (k: typeof R1, m: unknown, keyId = k.id) => {
  const text = typeof m === 'string' ? m : JSON.stringify(m);
  return { manifest: text, signature: signText(k, text), keyId };
};

export const verifyManifestFixture: Fixture<ManifestInput, { releaseKeys: Record<string, string> }> = {
  name: 'verify-manifest',
  describe:
    'verifyManifest(signed, keys(context.releaseKeys)): {ok:true, manifest, keyId} with the parsed manifest, or {ok:false, reason}.',
  notes: ['Action keys (ga-*) are not release keys: a manifest they sign is "unknown key".'],
  context: () => ({ releaseKeys: publicKeys(R1) }),
  inputs: () => {
    const c: Array<{ name: string; input: ManifestInput }> = [];
    const add = (name: string, signed: unknown) => c.push({ name, input: { signed } });
    add('ok', signedManifest(R1, manifest()));
    add('ok: empty releases', signedManifest(R1, manifest({ releases: [] })));
    add('ok: unknown fields kept', signedManifest(R1, manifest({ note: 'hi' })));
    add('malformed: null', null);
    add('malformed: no keyId', {
      manifest: JSON.stringify(manifest()),
      signature: signText(R1, JSON.stringify(manifest())),
    });
    add('malformed: bad keyId chars', signedManifest(R1, manifest(), 'gr test'));
    add('malformed: over 64 KiB', signedManifest(R1, manifest({ pad: 'x'.repeat(65_600) })));
    add('unknown key', signedManifest(R1, manifest(), 'gr-other'));
    add('action key cannot sign a manifest', signedManifest(A1, manifest()));
    add('bad signature', { ...signedManifest(R1, manifest()), signature: signText(R1, 'something else') });
    add('not JSON', signedManifest(R1, '{"v":1'));
    add('JSON but not a manifest kind', signedManifest(R1, manifest({ kind: 'action' })));
    add('a signed action text is not a manifest', signedManifest(R1, envelope()));
    add('JSON null', signedManifest(R1, 'null'));
    add('wrong version', signedManifest(R1, manifest({ v: 2 })));
    add('wrong package', signedManifest(R1, manifest({ package: 'evil-package' })));
    add('releases not an array', signedManifest(R1, manifest({ releases: {} })));
    add(
      'too many releases',
      signedManifest(R1, manifest({ releases: Array.from({ length: 201 }, () => releases[0]) })),
    );
    add(
      '200 releases is fine',
      signedManifest(R1, manifest({ releases: Array.from({ length: 200 }, () => releases[0]) })),
    );
    add(
      'bad version in a release',
      signedManifest(R1, manifest({ releases: [{ ...releases[0], version: '3.18' }] })),
    );
    add(
      'sha256 integrity refused',
      signedManifest(
        R1,
        manifest({
          releases: [{ ...releases[0], integrity: `sha256-${Buffer.alloc(32).toString('base64')}` }],
        }),
      ),
    );
    add('bad minFrom', signedManifest(R1, manifest({ releases: [{ ...releases[0], minFrom: 'any' }] })));
    add(
      'withdrawn not boolean',
      signedManifest(R1, manifest({ releases: [{ ...releases[0], withdrawn: 'yes' }] })),
    );
    add('release null', signedManifest(R1, manifest({ releases: [null] })));
    // `runtimes` (provision-runtime): verifyManifest never looks at it, so every Guardian released
    // so far accepts a manifest that lists runtimes, valid or not. They are checked on use
    // (manifestRuntimes / selectRuntime: fixture select-runtime).
    add('ok: with runtimes', signedManifest(R1, manifest({ runtimes })));
    add(
      'ok: the API order (runtimes after releases)',
      signedManifest(R1, {
        kind: 'release-manifest',
        v: 1,
        package: '@mrcodium/pocket-agent',
        issuedAt: '2026-12-27T10:00:00.000Z',
        releases,
        runtimes,
      }),
    );
    add('ok: empty runtimes', signedManifest(R1, manifest({ runtimes: [] })));
    add('ok: runtimes not a list is not checked here', signedManifest(R1, manifest({ runtimes: {} })));
    add(
      'ok: a bad runtime entry is not checked here',
      signedManifest(R1, manifest({ runtimes: [runtime({ url: 'https://evil.example/node.zip' })] })),
    );
    return c;
  },
  evaluate: ({ signed }, ctx) => plain(verifyManifest(signed, keyMap(ctx.releaseKeys))),
};

// ── choosing a pinned Node runtime (provision-runtime) ──

interface SelectInput {
  signed: unknown;
  platform: string;
  arch: string;
  node?: string;
}
export const selectRuntimeFixture: Fixture<SelectInput, { releaseKeys: Record<string, string> }> = {
  name: 'select-runtime',
  describe:
    'verifyManifest(signed, keys(context.releaseKeys)) then, when ok, selectRuntime(manifest, {platform, arch, node?}): ' +
    '{ok:true, entry, layout:{dir, archiveRoot, nodePath, npmCli}, skipped:[{index, reason}]} (paths relative to the Guardian home, "/" separated) or {ok:false, reason}. ' +
    'node given: the repair from the app (exact version); node absent: the Guardian on its own (newest listed, not withdrawn).',
  notes: [
    'Each runtimes entry is checked on its own (verifyRuntimeEntry: node, platform, arch, url, sha256, size, publishedAt, withdrawn, in that order); a bad one, or one whose node/platform/arch appears twice, is skipped, never the manifest.',
    'runtimes absent = none; not a list or more than 48 = refused as a whole.',
    'url must equal https://nodejs.org/dist/v<node>/node-v<node>-<win|linux|darwin>-<arch>.<zip|tar.gz> exactly.',
    'Newest = highest version by olderThan (numeric x.y.z).',
    'publishedAt: YYYY-MM-DDTHH:MM:SS[.fff]Z only, and a real date (JS Date.parse not NaN).',
  ],
  context: () => ({ releaseKeys: publicKeys(R1) }),
  inputs: () => {
    const c: Array<{ name: string; input: SelectInput }> = [];
    const add = (name: string, rts: unknown, want: Omit<SelectInput, 'signed'>) =>
      c.push({
        name,
        input: {
          signed: signedManifest(R1, rts === undefined ? manifest() : manifest({ runtimes: rts })),
          ...want,
        },
      });
    const win = { platform: 'win32', arch: 'x64' };
    add('named: win32-x64', runtimes, { ...win, node: '24.12.0' });
    add('named: older but listed', runtimes, { ...win, node: '22.20.0' });
    add('named: withdrawn refused', runtimes, { ...win, node: '24.13.0' });
    add('named: withdrawn on x64 only, arm64 fine', runtimes, {
      platform: 'win32',
      arch: 'arm64',
      node: '24.13.0',
    });
    add('named: not listed', runtimes, { ...win, node: '25.0.0' });
    add('named: not listed for this arch', runtimes, { platform: 'linux', arch: 'x64', node: '22.20.0' });
    add('named: bad version', runtimes, { ...win, node: 'v24.12.0' });
    add('auto: newest not withdrawn (win32-x64)', runtimes, win);
    add('auto: newest (win32-arm64)', runtimes, { platform: 'win32', arch: 'arm64' });
    add('auto: linux-x64', runtimes, { platform: 'linux', arch: 'x64' });
    add('auto: darwin-arm64', runtimes, { platform: 'darwin', arch: 'arm64' });
    add('auto: no runtimes field', undefined, win);
    add('auto: empty runtimes', [], win);
    add('auto: all withdrawn', [runtime({ withdrawn: true })], win);
    add('unsupported platform', runtimes, { platform: 'freebsd', arch: 'x64' });
    add('unsupported arch', runtimes, { platform: 'win32', arch: 'ia32' });
    add('runtimes not a list', {}, win);
    add(
      '49 runtimes refused',
      Array.from({ length: 49 }, (_, i) => runtime({ node: `24.${i}.0` })),
      win,
    );
    add(
      '48 runtimes fine',
      Array.from({ length: 48 }, (_, i) => runtime({ node: `24.${i}.0` })),
      win,
    );
    add('version order is numeric', [runtime({ node: '24.9.0' }), runtime({ node: '24.10.0' })], win);
    // Bad entries are skipped (the next best is chosen), never trusted.
    const good = runtime({ node: '24.1.0' });
    const skip = (name: string, bad: Record<string, unknown>) => add(`skipped: ${name}`, [good, bad], win);
    skip(
      'another host',
      runtime({ node: '24.20.0', url: 'https://evil.example/dist/v24.20.0/node-v24.20.0-win-x64.zip' }),
    );
    skip(
      'http',
      runtime({ node: '24.20.0', url: 'http://nodejs.org/dist/v24.20.0/node-v24.20.0-win-x64.zip' }),
    );
    skip(
      'url of another arch',
      runtime({ node: '24.20.0', url: nodeRuntimeUrl('24.20.0', 'win32', 'arm64') }),
    );
    skip(
      'url of another version',
      runtime({ node: '24.20.0', url: nodeRuntimeUrl('24.1.0', 'win32', 'x64') }),
    );
    skip(
      'tar.xz',
      runtime({ node: '24.20.0', url: 'https://nodejs.org/dist/v24.20.0/node-v24.20.0-win-x64.tar.xz' }),
    );
    skip('no url', { ...runtime({ node: '24.20.0' }), url: undefined });
    skip('uppercase sha256', runtime({ node: '24.20.0', sha256: 'A'.repeat(64) }));
    skip('short sha256', runtime({ node: '24.20.0', sha256: 'a'.repeat(63) }));
    skip(
      'sha512 integrity instead',
      runtime({ node: '24.20.0', sha256: `sha512-${Buffer.alloc(64).toString('base64')}` }),
    );
    skip('size 0', runtime({ node: '24.20.0', size: 0 }));
    skip('size over 200 MiB', runtime({ node: '24.20.0', size: 200 * 1024 * 1024 + 1 }));
    skip('size not an integer', runtime({ node: '24.20.0', size: 1.5 }));
    skip('size as text', runtime({ node: '24.20.0', size: '31234567' }));
    skip('pre-release node', runtime({ node: '24.20.0-rc.1' }));
    skip('v prefix', runtime({ node: 'v24.20.0' }));
    skip('platform windows', runtime({ node: '24.20.0', platform: 'windows' }));
    skip('bad publishedAt', runtime({ node: '24.20.0', publishedAt: 'yesterday' }));
    skip('publishedAt without a zone', runtime({ node: '24.20.0', publishedAt: '2026-12-20T00:00:00' }));
    skip('publishedAt a date only', runtime({ node: '24.20.0', publishedAt: '2026-12-20' }));
    skip('withdrawn as text', runtime({ node: '24.20.0', withdrawn: 'no' }));
    add('skipped: null entry', [good, null], win);
    add(
      'skipped: listed twice (both)',
      [good, runtime({ node: '24.20.0' }), runtime({ node: '24.20.0', size: 1 })],
      win,
    );
    add(
      'withdrawn absent means not withdrawn',
      [{ ...runtime({ node: '24.20.0' }), withdrawn: undefined }],
      win,
    );
    add(
      'unknown entry fields dropped',
      [{ ...runtime({ node: '24.20.0' }), mirror: 'https://evil.example' }],
      win,
    );
    return c;
  },
  evaluate: ({ signed, platform, arch, node }, ctx) => {
    const m = verifyManifest(signed, keyMap(ctx.releaseKeys));
    if (!m.ok) return plain(m);
    return plain(selectRuntime(m.manifest, { platform, arch, ...(node !== undefined ? { node } : {}) }));
  },
};

// ── revocation statements ──

interface RevocationInput {
  revocation: unknown;
  reason: string;
  deviceId: string;
  nonce: string;
}
const NONCE = 'nonceNONCEnonce012345-_x';
const statement = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: 'revocation',
    deviceId: DEVICE,
    reason: 'device_revoked',
    nonce: NONCE,
    ts: '2026-12-27T10:00:00.000Z',
    ...over,
  });
const rev = (k: typeof A1, text: string, keyId = k.id) => ({
  statement: text,
  signature: signText(k, text),
  keyId,
});

export const revocationFixture: Fixture<RevocationInput, { actionKeys: Record<string, string> }> = {
  name: 'revocation',
  describe:
    'verifyRevocation(revocation, reason, {deviceId, nonce, keys(context.actionKeys)}): true only for a statement signed by an action key, about this device (any case), this reason and this nonce.',
  context: () => ({ actionKeys: publicKeys(A1, A2) }),
  inputs: () => {
    const c: Array<{ name: string; input: RevocationInput }> = [];
    const add = (name: string, revocation: unknown, over: Partial<RevocationInput> = {}) =>
      c.push({
        name,
        input: { revocation, reason: 'device_revoked', deviceId: DEVICE, nonce: NONCE, ...over },
      });
    add('ok: device revoked', rev(A1, statement()));
    add('ok: guardian revoked', rev(A2, statement({ reason: 'guardian_revoked' })), {
      reason: 'guardian_revoked',
    });
    add('ok: device id case differs', rev(A1, statement({ deviceId: DEVICE.toUpperCase() })));
    add('other reason than the answer', rev(A1, statement({ reason: 'guardian_revoked' })));
    add('other device', rev(A1, statement({ deviceId: OTHER_DEVICE })));
    add('other nonce (a replay)', rev(A1, statement({ nonce: 'x'.repeat(24) })));
    add(
      'kind missing',
      rev(A1, JSON.stringify({ deviceId: DEVICE, reason: 'device_revoked', nonce: NONCE })),
    );
    add('release key', rev(R1, statement()));
    add('unknown key id', rev(A1, statement(), 'ga-unknown'));
    add('rogue key under a pinned id', rev(ROGUE, statement(), A1.id));
    add('statement over 1024 chars', rev(A1, statement({ pad: 'x'.repeat(1100) })));
    add('signature not base64', { ...rev(A1, statement()), signature: '!'.repeat(88) });
    add('not JSON', rev(A1, 'revoked'));
    add('null', null);
    add('unsigned', { statement: statement(), keyId: A1.id });
    return c;
  },
  evaluate: (i, ctx) =>
    verifyRevocation(i.revocation, i.reason, {
      deviceId: i.deviceId,
      nonce: i.nonce,
      keys: keyMap(ctx.actionKeys),
    }),
};
