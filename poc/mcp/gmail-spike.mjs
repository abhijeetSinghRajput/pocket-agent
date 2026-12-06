// Milestone 1 spike: Google's official Gmail MCP server with the owner's personal-mode OAuth client.
// Secrets live only in %APPDATA%\PocketAgent\spike\*.dpapi (Windows DPAPI, current user), never in the repo.
// Usage:
//   node gmail-spike.mjs store-client            (client JSON on stdin)
//   node gmail-spike.mjs auth-url                (prints the consent URL; keeps the PKCE verifier)
//   node gmail-spike.mjs exchange "<redirect URL>"
//   node gmail-spike.mjs list
//   node gmail-spike.mjs call <tool> '<json args>'
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DIR = path.join(process.env.APPDATA, 'PocketAgent', 'spike');
mkdirSync(DIR, { recursive: true });
const MCP_URL = 'https://gmailmcp.googleapis.com/mcp/v1';
const REDIRECT = 'http://localhost:8765/oauth/callback';
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.modify',
];

function ps(script, stdin) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, maxBuffer: 1 << 20 },
      (err, out, errOut) => (err ? reject(new Error(errOut || err.message)) : resolve(out.trim())),
    );
    child.stdin.end(stdin);
  });
}
const ENT = "[Text.Encoding]::UTF8.GetBytes('pocket-agent-mcp-spike')";
const protect = (s) =>
  ps(`Add-Type -AssemblyName System.Security; $d=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($d, ${ENT}, 'CurrentUser'))`, s);
const unprotect = (s) =>
  ps(`Add-Type -AssemblyName System.Security; $d=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($d, ${ENT}, 'CurrentUser'))`, s);
const save = async (name, obj) => writeFileSync(path.join(DIR, `${name}.dpapi`), await protect(JSON.stringify(obj)));
const load = async (name) => JSON.parse(await unprotect(readFileSync(path.join(DIR, `${name}.dpapi`), 'utf8')));
const b64url = (b) => b.toString('base64url');

async function accessToken() {
  const client = await load('client');
  const tok = await load('tokens');
  if (!process.env.FORCE_REFRESH && tok.expires_at - 60_000 > Date.now()) return tok.access_token;
  // The PC refreshes directly with Google: no Pocket Agent server involved.
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`refresh failed: ${j.error} ${j.error_description ?? ''}`);
  await save('tokens', { ...tok, access_token: j.access_token, expires_at: Date.now() + j.expires_in * 1000 });
  console.error('(access token refreshed directly with Google)');
  return j.access_token;
}

/** One JSON-RPC request over MCP Streamable HTTP; parses JSON or SSE responses. */
let sessionId;
let nextId = 1;
async function mcp(method, params, { auth = true } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': (process.env.MCPV ?? '2025-06-18'),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    // 2026-07-28 mirrors the method (and the tool) in headers, checked against the body.
    ...(process.env.MCPV === '2026-07-28'
      ? { 'mcp-method': method, ...(params?.name ? { 'mcp-name': params.name } : {}) }
      : {}),
    ...(auth ? { authorization: `Bearer ${await accessToken()}` } : {}),
  };
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
  const isNotification = method.startsWith('notifications/');
  if (!isNotification) body.id = nextId++;
  const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  sessionId = res.headers.get('mcp-session-id') ?? sessionId;
  const text = await res.text();
  if (isNotification) return { status: res.status };
  if (!res.ok) return { httpStatus: res.status, wwwAuthenticate: res.headers.get('www-authenticate'), body: text.slice(0, 2000) };
  const msgs = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(text)];
  return msgs;
}

async function session(auth) {
  const init = await mcp(
    'initialize',
    {
      protocolVersion: (process.env.MCPV ?? '2025-06-18'),
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'pocket-agent-spike', version: '0' },
    },
    { auth },
  );
  await mcp('notifications/initialized', undefined, { auth });
  return init;
}

/**
 * MCP 2026-07-28, stateless: no initialize; protocol version and client capabilities ride in each
 * request's _meta. A call needing the user's approval returns resultType "input_required"; it is
 * retried with the same arguments plus requestState and inputResponses.
 */
const V2026 = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': V2026,
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};
async function call2026(name, args, extra = {}) {
  process.env.MCPV = V2026;
  const r = await mcp('tools/call', { name, arguments: args, ...extra, _meta: META });
  return Array.isArray(r) ? r.find((m) => m.result || m.error) : r;
}
const PENDING = path.join(DIR, 'pending.json');
/** Prints a result with personal fields reduced to their length (this is a test log, not a mail reader). */
const redact = (o, k) =>
  typeof o === 'string'
    ? ['snippet', 'subject', 'plaintextBody', 'body', 'text', 'sender', 'displayName', 'emailAddress', 'toRecipients', 'ccRecipients'].includes(k)
      ? `<${o.length} chars>`
      : o.slice(0, 300)
    : Array.isArray(o)
      ? o.map((x) => redact(x, k))
      : o && typeof o === 'object'
        ? Object.fromEntries(Object.entries(o).map(([a, b]) => [a, redact(b, a)]))
        : o;

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'call2') {
  // call2 <tool> <json>: prints the (redacted) result, or the approval question it asks.
  const args = JSON.parse(rest[1] ?? '{}');
  const m = await call2026(rest[0], args);
  if (m?.result?.resultType === 'input_required') {
    writeFileSync(PENDING, JSON.stringify({ name: rest[0], args, requestState: m.result.requestState }));
    for (const [key, req] of Object.entries(m.result.inputRequests ?? {}))
      console.log('APPROVAL NEEDED', key, JSON.stringify({ message: req.params?.message, choices: req.params?.requestedSchema?.properties?.[key] }, null, 1));
  } else console.log(JSON.stringify(rest[2] === 'raw' ? m : redact(m), null, 1).slice(0, 5000));
} else if (cmd === 'answer') {
  // answer <ALLOW_ONCE|DENY_ONCE|decline>: retries the pending call with the user's choice.
  const p = JSON.parse(readFileSync(PENDING, 'utf8'));
  const choice = rest[0];
  const m = await call2026(p.name, p.args, {
    requestState: p.requestState,
    inputResponses: {
      approval_choice: choice === 'decline' ? { action: 'decline' } : { action: 'accept', content: { approval_choice: choice } },
    },
  });
  console.log(JSON.stringify(rest[1] === 'raw' ? m : redact(m), null, 1).slice(0, 5000));
} else if (cmd === 'store-client') {
  const raw = JSON.parse(readFileSync(0, 'utf8'));
  const c = raw.web ?? raw.installed ?? raw;
  await save('client', { client_id: c.client_id, client_secret: c.client_secret });
  console.log('client stored (DPAPI)', c.client_id.slice(0, 12) + '…');
} else if (cmd === 'auth-url') {
  const client = await load('client');
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  await save('pkce', { verifier, state });
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  }).toString();
  console.log(u.toString());
} else if (cmd === 'exchange') {
  const back = new URL(rest[0]);
  const { verifier, state } = await load('pkce');
  if (back.searchParams.get('state') !== state) throw new Error('state mismatch');
  if (back.searchParams.get('error')) throw new Error(`Google returned error=${back.searchParams.get('error')}`);
  const client = await load('client');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code'),
      redirect_uri: REDIRECT,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: verifier,
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`exchange failed: ${j.error} ${j.error_description ?? ''}`);
  await save('tokens', {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: Date.now() + j.expires_in * 1000,
    scope: j.scope,
    obtained_at: new Date().toISOString(),
  });
  console.log('tokens stored (DPAPI). refresh token present:', Boolean(j.refresh_token), 'scopes:', j.scope);
} else if (cmd === 'token') {
  // For piping into another local test process only (never printed to a terminal by the spike).
  process.stdout.write(await accessToken());
} else if (cmd === 'list') {
  const authed = rest[0] !== 'noauth';
  console.log(JSON.stringify(await session(authed), null, 1).slice(0, 1500));
  const r = await mcp('tools/list', {}, { auth: authed });
  const tools = Array.isArray(r) ? r.find((m) => m.result)?.result?.tools : null;
  console.log(tools ? tools.map((t) => `${t.name}${t.annotations?.readOnlyHint ? ' (read-only)' : ''}${t.annotations?.destructiveHint ? ' (destructive)' : ''}`).join('\n') : JSON.stringify(r, null, 1));
} else if (cmd === 'schema') {
  await session(true);
  const r = await mcp('tools/list', {});
  const t = r.find((m) => m.result).result.tools.find((x) => x.name === rest[0]);
  console.log(JSON.stringify(t, null, 1));
} else if (cmd === 'call') {
  await session(true);
  const r = await mcp('tools/call', { name: rest[0], arguments: JSON.parse(rest[1] ?? '{}') });
  console.log(JSON.stringify(r, null, 1).slice(0, 6000));
} else {
  console.log('commands: store-client | auth-url | exchange <url> | list [noauth] | schema <tool> | call <tool> <json>');
}
