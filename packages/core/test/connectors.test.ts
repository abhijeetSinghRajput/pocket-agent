import { describe, expect, it } from 'vitest';
import {
  authFailureFrom,
  authFailureMessage,
  checkCredentialFormat,
  credentialGuideFor,
  deviceVerificationAllowed,
  formatUserCode,
  parseBearerChallenge,
  resolveCredentialGuide,
  serverProvidedLink,
  sharedSignInFor,
} from '../src/connection-guide.js';
import {
  checkIconBytes,
  chooseServerIcons,
  connectorIcon,
  iconSourceKind,
  sniffImage,
  type IconRef,
} from '../src/connector-icons.js';
import { brandPathsFor, CONNECTORS, connectorFor, mcpHost } from '../src/connectors.js';

describe('connector registry', () => {
  it('has the approved connectors, each with recorded asset provenance when it has a mark', () => {
    const ids = CONNECTORS.map((c) => c.id);
    for (const id of ['github', 'gmail', 'slack', 'notion', 'linear', 'deepwiki', 'google-drive', 'discord'])
      expect(ids).toContain(id);
    for (const c of CONNECTORS) {
      if (c.icon) {
        expect(c.asset?.source).toMatch(/^https:\/\//);
        expect(c.asset?.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(c.icon.paths.length).toBeGreaterThan(0);
        for (const p of c.icon.paths) {
          expect(p.fill).toMatch(/^#[0-9A-F]{6}$/i);
          expect(p.d.length).toBeGreaterThan(20);
        }
      }
      for (const h of c.hosts) expect(h).toBe(h.toLowerCase());
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('matches by catalog template or exact verified host only', () => {
    expect(connectorFor({ template: 'github' })?.id).toBe('github');
    expect(connectorFor({ template: 'remote', url: 'https://api.githubcopilot.com/mcp/' })?.id).toBe(
      'github',
    );
    expect(connectorFor({ url: 'https://mcp.notion.com/mcp' })?.id).toBe('notion');
    expect(connectorFor({ url: 'https://MCP.Linear.app/mcp' })?.id).toBe('linear');
  });

  it('never matches lookalikes, subdomains, other ports, http or credentials (no brand spoofing)', () => {
    for (const url of [
      'https://api.githubcopilot.com.evil.example/mcp',
      'https://evil-api.githubcopilot.com/mcp',
      'https://x.api.githubcopilot.com/mcp',
      'https://githubcopilot.com/mcp',
      'http://api.githubcopilot.com/mcp',
      'https://api.githubcopilot.com:8443/mcp',
      'https://user:pw@api.githubcopilot.com/mcp',
      'https://example.com/github',
      'not a url',
    ]) {
      expect(connectorFor({ template: 'remote', url }), url).toBeNull();
    }
    expect(mcpHost('https://api.githubcopilot.com./mcp')).toBe('api.githubcopilot.com');
  });

  it('keeps dark marks readable on dark backgrounds', () => {
    const gh = connectorFor({ template: 'github' })!.icon!;
    expect(brandPathsFor(gh, 'light')[0]!.fill).toBe('#181717');
    expect(brandPathsFor(gh, 'dark')[0]!.fill).toBe('#FFFFFF');
  });

  it('draws Google’s full-colour Gmail and Drive logos unchanged in both themes', () => {
    for (const t of ['gmail', 'google-drive']) {
      const mark = CONNECTORS.find((c) => c.id === t)!.icon!;
      const fills = new Set(mark.paths.map((p) => p.fill.toUpperCase()));
      expect(fills.size).toBeGreaterThanOrEqual(4);
      expect(brandPathsFor(mark, 'dark')).toEqual(mark.paths);
      expect(brandPathsFor(mark, 'light')).toEqual(mark.paths);
    }
    expect(connectorFor({ template: 'gmail' })!.icon!.paths.map((p) => p.fill)).toEqual([
      '#4285F4',
      '#34A853',
      '#FBBC04',
      '#EA4335',
      '#C5221F',
    ]);
  });
});

describe('connection guides', () => {
  it('GitHub: a curated token guide with an official link, permissions and reasons', () => {
    const g = credentialGuideFor('github')!;
    expect(g.source).toBe('registry');
    expect(g.where.url).toBe('https://github.com/settings/personal-access-tokens/new');
    expect(g.permissions.find((p) => p.name === 'Metadata')?.required).toBe(true);
    for (const p of g.permissions) expect(p.why.length).toBeGreaterThan(10);
    expect(g.header).toEqual({ name: 'Authorization', prefix: 'Bearer ' });
  });

  it('GitHub sign-in: shared device flow, repo scope said plainly, revoke page, limited alternative', () => {
    const s = sharedSignInFor('github')!;
    expect(s).toMatchObject({ flow: 'device', clientId: 'Ov23liGmlD0bNsXESjNp', scopes: ['repo'] });
    expect(s.scopeNote).toMatch(/all your repositories/);
    expect(s.revokeUrl).toBe('https://github.com/settings/applications');
    expect(s.limitedAlternative).toBeTruthy();
  });

  it('unknown servers: their docs only as "Provided by <host>", never official; else generic', () => {
    const g = resolveCredentialGuide({
      template: 'remote',
      url: 'https://mcp.example.com/mcp',
      serverDocs: 'https://docs.example.com/keys',
    });
    expect(g).toMatchObject({ source: 'server', providedBy: 'docs.example.com' });
    expect(g.where.label).toBe('Provided by docs.example.com');
    const generic = resolveCredentialGuide({
      template: 'remote',
      url: 'https://mcp.example.com/mcp',
      serverDocs: 'http://docs.example.com',
    });
    expect(generic.source).toBe('generic');
    expect(generic.what).toMatch(/didn’t describe/);
    expect(serverProvidedLink('javascript:alert(1)')).toBeNull();
    expect(serverProvidedLink('https://user:pw@docs.example.com/')).toBeNull();
  });

  it('format check: the mistakes seen in testing are caught before sending, the value is never echoed', () => {
    const g = credentialGuideFor('github')!;
    const good = 'github_pat_' + 'A'.repeat(60);
    expect(checkCredentialFormat(g, `  ${good}\n`)).toEqual({ ok: true, value: good });
    expect(checkCredentialFormat(g, 'ghp_' + 'b'.repeat(36))).toMatchObject({ ok: true });
    const cases: [string, string][] = [
      ['', 'empty'],
      ['abcde', 'too_short'],
      [`Bearer ${good}`, 'has_prefix'],
      ['github_pat_ab cd' + 'x'.repeat(40), 'whitespace'],
      ['x'.repeat(60), 'unexpected_prefix'],
      ['github_pat_' + 'x'.repeat(300), 'too_long'],
    ];
    for (const [value, problem] of cases) {
      const r = checkCredentialFormat(g, value);
      expect(r, value).toMatchObject({ ok: false, problem });
      if (!r.ok && value.length > 5) expect(r.message).not.toContain(value.trim());
    }
  });
});

describe('authentication failures (as GitHub answered in phase 0)', () => {
  it('parses Bearer challenges', () => {
    expect(
      parseBearerChallenge(
        'Bearer error="insufficient_scope", scope="repo", resource_metadata="https://x/y", error_description="Additional scopes required: repo"',
      ),
    ).toMatchObject({ error: 'insufficient_scope', scope: 'repo', resource_metadata: 'https://x/y' });
    expect(parseBearerChallenge('Basic realm="x"')).toBeNull();
  });

  it('maps every observed signal', () => {
    expect(
      authFailureFrom({
        status: 403,
        wwwAuthenticate: 'Bearer error="insufficient_scope", scope="repo"',
        body: 'Forbidden: insufficient scopes',
      }),
    ).toEqual({ failure: 'insufficient_scope', scopes: ['repo'] });
    expect(
      authFailureFrom({
        status: 400,
        wwwAuthenticate: 'Bearer error="invalid_token"',
        body: 'bad request: Authorization header is badly formatted',
      }),
    ).toEqual({ failure: 'bad_format', scopes: [] });
    expect(
      authFailureFrom({
        status: 401,
        wwwAuthenticate: 'Bearer error="invalid_token"',
        body: 'unauthorized: token authentication failed',
      }),
    ).toEqual({ failure: 'rejected', scopes: [] });
    expect(authFailureFrom({ status: 401, body: 'token expired' })?.failure).toBe('expired');
    expect(authFailureFrom({ status: 403, body: 'nope' })?.failure).toBe('forbidden');
    expect(authFailureFrom({ status: 500 })).toBeNull();
  });

  it('says what happened and the one action that fixes it', () => {
    expect(authFailureMessage('insufficient_scope', 'GitHub', { signIn: true, scopes: ['repo'] })).toEqual({
      title: 'GitHub needs more access: repo.',
      action: 'sign_in',
    });
    expect(authFailureMessage('bad_format', 'GitHub').action).toBe('replace');
    expect(authFailureMessage('rejected', 'GitHub').title).toMatch(/didn’t accept/);
    expect(authFailureMessage('signin_lost', 'Notion').action).toBe('sign_in');
  });
});

describe('device flow safety', () => {
  it('opens only the verified verification host', () => {
    expect(deviceVerificationAllowed('github', 'https://github.com/login/device')).toBe(true);
    for (const uri of [
      'https://github.com.evil.example/login/device',
      'https://gist.github.com/login/device',
      'http://github.com/login/device',
      'https://evil.example/login/device',
      'javascript:alert(1)',
    ])
      expect(deviceVerificationAllowed('github', uri), uri).toBe(false);
    expect(deviceVerificationAllowed('notion', 'https://github.com/login/device')).toBe(false);
  });
  it('formats the user code', () => {
    expect(formatUserCode('ed4e7310')).toBe('ED4E-7310');
    expect(formatUserCode('F46E-A31F')).toBe('F46E-A31F');
  });
});

// Minimal real image headers.
const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};
const jpeg = (w: number, h: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0,
    4,
    0,
    0,
    0xff,
    0xc0,
    0,
    11,
    8,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    3,
    0,
    0,
    0,
  ]);
const webpL = (w: number, h: number) => {
  const b = new Uint8Array(30);
  b.set(
    [...'RIFF'].map((c) => c.charCodeAt(0)),
    0,
  );
  b.set(
    [...'WEBP'].map((c) => c.charCodeAt(0)),
    8,
  );
  b.set(
    [...'VP8L'].map((c) => c.charCodeAt(0)),
    12,
  );
  const bits = (w - 1) | ((h - 1) << 14);
  b.set([bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255], 21);
  return b;
};

describe('icons', () => {
  it('accepts https and raster data: URIs only', () => {
    expect(iconSourceKind('https://example.com/i.png')).toBe('https');
    expect(iconSourceKind('data:image/png;base64,iVBORw0KGgo=')).toBe('data');
    expect(iconSourceKind('data:image/webp;base64,UklGRg==')).toBe('data');
    for (const src of [
      'http://example.com/i.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:text/html;base64,PGh0bWw+',
      'javascript:alert(1)',
      'file:///C:/x.png',
      '/icon.png',
      'https://user:pw@example.com/i.png',
    ])
      expect(iconSourceKind(src), src).toBeNull();
  });

  it('chooses one icon per theme, raster only, preferring a big enough PNG', () => {
    const chosen = chooseServerIcons([
      { src: 'data:image/png;base64,AAAA', mimeType: 'image/png', theme: 'light' },
      { src: 'https://e.com/d.jpg', mimeType: 'image/jpeg', sizes: ['128x128'], theme: 'dark' },
      { src: 'https://e.com/d.png', mimeType: 'image/png', sizes: ['128x128'], theme: 'dark' },
      { src: 'https://e.com/s.svg', mimeType: 'image/svg+xml', theme: 'dark' },
      { src: 'http://e.com/x.png', mimeType: 'image/png' },
    ]);
    expect(chosen.map((i) => i.src)).toEqual(['data:image/png;base64,AAAA', 'https://e.com/d.png']);
  });

  it('reads real image types and sizes; refuses fakes, oversize and type mismatches', () => {
    expect(sniffImage(png(24, 24))).toEqual({ mimeType: 'image/png', width: 24, height: 24 });
    expect(sniffImage(jpeg(48, 32))).toEqual({ mimeType: 'image/jpeg', width: 48, height: 32 });
    expect(sniffImage(webpL(64, 64))).toEqual({ mimeType: 'image/webp', width: 64, height: 64 });
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(checkIconBytes(png(24, 24), 'image/png')).toMatchObject({ ok: true });
    expect(checkIconBytes(png(24, 24), 'image/jpeg')).toEqual({ ok: false, reason: 'type_mismatch' });
    expect(checkIconBytes(png(4096, 24))).toEqual({ ok: false, reason: 'dimensions' });
    expect(checkIconBytes(new Uint8Array(200 * 1024))).toEqual({ ok: false, reason: 'size' });
    expect(checkIconBytes(new TextEncoder().encode('<html>'))).toEqual({ ok: false, reason: 'not_an_image' });
  });

  it('brand for verified connectors, else the server icon for the theme, else generic', () => {
    const icons: IconRef[] = [
      { sha256: 'a'.repeat(64), mimeType: 'image/png', theme: 'light', size: 100 },
      { sha256: 'b'.repeat(64), mimeType: 'image/png', theme: 'dark', size: 100 },
    ];
    expect(connectorIcon({ template: 'github', icons }, 'dark')).toMatchObject({
      kind: 'brand',
      connectorId: 'github',
    });
    // A custom server claiming to be GitHub (its own icon is used, never the GitHub mark).
    expect(
      connectorIcon({ template: 'remote', url: 'https://github-mcp.evil.example/mcp', icons }, 'dark'),
    ).toEqual({
      kind: 'server',
      sha256: 'b'.repeat(64),
      mimeType: 'image/png',
      onTile: false,
    });
    expect(
      connectorIcon({ template: 'remote', url: 'https://x.example/mcp', icons: [icons[0]!] }, 'dark'),
    ).toMatchObject({
      kind: 'server',
      onTile: true,
    });
    // DeepWiki is in the registry without a mark: its own icon, else generic.
    expect(connectorIcon({ template: 'remote', url: 'https://mcp.deepwiki.com/mcp' }, 'light')).toEqual({
      kind: 'generic',
    });
    expect(connectorIcon({ template: 'remote', url: 'https://x.example/mcp', icons: [] }, 'light')).toEqual({
      kind: 'generic',
    });
  });
});
