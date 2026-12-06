# Pocket Agent — Milestones 4 & 5: MCP Integrations UI (plan)

Status (2026-12-06): revision 2 approved. **Milestone 4 released and verified live on production** (server, PC
agent 3.1.0 on npm, both PCs updated; results in §18). **Milestone 5 implemented and verified on the owner's phone,
not released** — app **2.7.0 (new APK with `expo-crypto`)**; plan, decisions and results in
[`mcp-integrations-m5-plan.md`](mcp-integrations-m5-plan.md). Revision 2 added the owner's six
security requirements (§9) and four product decisions (§13). Builds on [`mcp-integrations.md`](mcp-integrations.md)
(Milestones 1–3, released as PC agent 3.0.0).

Milestone 4 (server + PC agent) and Milestone 5 (mobile UI) are separate releases with separate approvals.

## Summary

The PC stays the source of truth for its integrations. It reports a **non-secret mirror** of them to the
server; the phone shows that mirror and sends changes **live to the PC** through the existing device connection,
where the PC checks and applies them. Secrets typed on the phone are **encrypted to that PC's own verified public
key** before they leave the phone. Google sign-in from the phone relays only the one-time authorization code to
the PC; token exchange, refresh and storage stay on the PC under Windows DPAPI. Credentials never reach the
server.

## 1. Reuse (no duplicate systems)

| Need | Existing piece |
|---|---|
| Phone → PC live request and answer | `askPc()` + Redis reply (`apps/api/src/devices/ask-pc.ts`, used for folders and sub-agents) |
| PC → server state | the `device.settings` pattern → new `integrations.snapshot` event |
| Live screen refresh | `/ws/client` "what changed" events + `useLiveRefresh` |
| Authentication and guards | existing session, `requireTrustedOrigin`, device-ownership checks, rate limits |
| In-app notices | existing notifications list (in-app category, no push) |
| Audit | `audit()` with new action names |
| Approvals on the phone | Milestone 3 approval path, unchanged |
| Offline | `pcOnline()`: offline fails immediately, nothing is queued |

Why not the existing `Command` table: it stores payloads in Postgres (that would include sealed secrets) and has
no answer channel. Integration changes need an immediate answer ("done" / "refused because…"); `askPc` stores
nothing, and the audit log records what happened.

## 2. Architecture and data flow

```text
Phone ──HTTPS──► API ──existing WSS──► PC (gateway = source of truth)
  ▲              │  askPc(integration.request) ──► PC checks, applies, answers
  │              │◄── integration.result + integrations.snapshot (no secrets)
  └── live refresh (integrations.changed)   Device.integrations (mirror, display only)
```

- **Offline:** the page shows the last mirror with "PC offline · updated 5 min ago"; every control is disabled. No
  change is queued.
- **Ordering:** the PC applies changes one at a time and increments `revision` (persisted with
  `integrations.json`). The server keeps only the snapshot with the highest revision; an older snapshot that
  arrives late is ignored (§9.6).
- **Conflicts:** remove, secret set and sign-out carry `ifRevision`; a mismatch is answered `stale` with no side
  effect, and the app refreshes. Toggles are last-write-wins, always reflecting the PC's final state.
- **Duplicates and replays:** every request carries a client `idempotencyKey` (UUID) that is also its `requestId`;
  the PC records each id with its answer for 24 hours and replays that answer instead of acting again (§9.6).

## 3. UI screen structure (Milestone 5, mobile first)

Entry points: on **Devices**, each PC card gets an **"Integrations ›"** row; **Profile** gets a shortcut (one PC →
straight in; several → PC picker). No new bottom tab.

1. **Integrations (per PC)** — cards: name, status dot (Connected / Needs sign-in / Needs token / Error / Off), tool
   count, agents ("All agents" / "3 agents"), "Untrusted" chip for remote servers added from the phone, "Tools
   changed" chip (§9.4). **+ Add integration**. Empty state. PC below 3.1.0: "Update Pocket Agent on this PC to
   manage integrations". PC key not verified: banner "Verify this PC" (§9.1).
2. **Add integration** — catalog:
   - **Gmail** (requires the Google client set up once on the PC by CLI; otherwise says so)
   - **GitHub** (token required)
   - **Filesystem** — "Set up on your PC" with the CLI command; not addable from the phone
   - **Custom Remote MCP** — `https://` URL, name, optional token header; a full-screen **untrusted-server warning**
     before it is added: the domain in large type, "This server is not checked by Pocket Agent. Every tool will ask
     you before it runs. Only add servers you trust."
3. **Integration detail** — status, **Test connection**, last error, **Enable** switch; Google: account email,
   Sign in / Sign out; GitHub / remote: Set / Replace token; **Agents**: six switches (Codex labelled "Pending
   verification"); **Tools** in three groups — **Allowed / Ask first / Off** — each with Allow / Ask / Off; for
   sensitive tools Allow is disabled with "Always asks you"; changed tools marked "Changed — reset to Ask";
   **Remove** with confirmation. Integrations added by CLI show "Managed on the PC" and their connection settings
   are read-only.
4. **Confirmation sheets** — Remove, Sign out, Replace token, giving an agent access to a sensitive integration,
   adding a remote server, verifying or re-verifying a PC key.
5. **Verify this PC** — shows the PC's key fingerprint next to the instruction "Run `pocket-agent mcp key` on this PC
   and check that the codes match"; buttons "They match" / "They don't match".

## 4. API endpoints and payloads (web-compatible; cookie or app auth)

```text
GET    /devices/:id/integrations                      mirror + catalog + PC key (+ verification state)
POST   /devices/:id/integrations                      add (catalog | remote)
PATCH  /devices/:id/integrations/:iid                 enabled / agents / tools
DELETE /devices/:id/integrations/:iid?ifRevision=n    remove
POST   /devices/:id/integrations/:iid/test
POST   /devices/:id/integrations/:iid/google/start    → { authUrl, expiresAt }
POST   /devices/:id/integrations/:iid/google/signout
PUT    /devices/:id/integrations/:iid/secrets/:name   sealed secret (§10)
POST   /devices/:id/integration-key/verify            { keyId, fingerprint } confirms a key (§9.1)
GET    /integrations/google/callback?code&state&iss    public browser callback (§9.3)
```

```json
PATCH /devices/7f…/integrations/gmail
{ "idempotencyKey": "…", "agents": ["claude-code", "cursor"],
  "tools": { "create_draft": "allow", "send_message": "ask" } }

200 { "revision": 42, "integration": { "id": "gmail", "status": { "state": "ready" } } }
422 { "error": "policy_refused", "message": "send_message is sensitive: ask or off only" }
```

```json
POST /devices/7f…/integrations
{ "idempotencyKey": "…", "template": "remote", "name": "Linear",
  "url": "https://mcp.linear.app/mcp", "agents": "all", "acknowledgedUntrusted": true }
```

```json
PUT /devices/7f…/integrations/github/secrets/Authorization
{ "idempotencyKey": "4b1c…", "ifRevision": 42, "sealed": { "v": 1, "alg": "…", "keyId": "…", "epk": "…",
  "nonce": "…", "ct": "…" } }
```

Errors: `409 device_offline` · `409 agent_outdated` · `504 pc_timeout` (refresh and look) · `403 cli_only` ·
`409 key_unverified` · `409 key_changed` · `422 policy_refused` · `409 stale` · `409 replayed` · `400` validation ·
`404` (also for another user's PC).

Protocol additions (`packages/protocol/src/integrations.ts`, `events.ts`):

- PC → server: `integrations.snapshot`, `integration.result`, later `integration.activity`
- server → PC: `integration.request` (discriminated by `action`), `integration.oauth.code`
- server → browser: `integrations.changed`
- Compatibility: a new PC sends `integrations.snapshot` **only after the server announces support**; otherwise an
  older or rolled-back server would count the frames as invalid and close the connection after 10.

## 5. Database changes (one additive migration)

- `Device`: `integrations Json?`, `integrationsRevision Int @default(0)`, `integrationsUpdatedAt DateTime?`
- `Device`: `integrationKey Json?` (`{ keyId, publicKey, fingerprint, firstSeenAt }`),
  `integrationKeyVerifiedAt DateTime?`, `integrationKeyVerifiedBy String? @db.Uuid`
- Google sign-in `state`: Redis only (10 minutes, single use) — no table
- Audit actions: `integration.added | changed | removed | secret_set | google_started | google_completed |
  signed_out | key_verified | key_rejected | key_changed` — names and switches only, never values
- In-app notices: new notification category `integration_changed` (no push)
- Later: `integration_activity` table (agent, integration, tool, decision, timestamp), 30-day retention

## 6. PC agent changes (→ 3.1.0, `INTEGRATIONS_AGENT_VERSION`)

- `integrations/remote.ts` — handles `integration.request`; enforces phone rules (no commands, executable paths,
  scripts or folders; no edits to CLI-managed connection settings); idempotency log (§9.6); answers.
- `integrations/snapshot.ts` — builds the mirror (no secrets; URLs as origin + path only; errors redacted and
  truncated); revision-stamped; sent on connect and after changes (debounced 1 s).
- `integrations/sealed.ts` — PC key pair and opening sealed secrets (§10); private key in the DPAPI vault.
- `integrations/net-guard.ts` — SSRF protection (§9.2).
- `integrations/tool-fingerprint.ts` — tool definition fingerprints and reset to Ask (§9.4).
- `google-oauth.ts` — phone sign-in (§9.3); scopes add `openid email`; the email comes from the ID token returned
  by Google's token endpoint over TLS.
- `policy.ts` — remote servers added from the phone start **untrusted**: every tool asks until changed; sensitive
  tools never allow.
- `store.ts` — `origin: cli | phone`, `trust`, per-tool fingerprints, `revision`.
- `cli.ts` — `pocket-agent mcp key` (fingerprint), `mcp key rotate`, `mcp phone-changes enable|disable`; `mcp google
  client` prints the callback URL to add once in Google Console.
- `service.ts`, `ingest-server.ts` — wiring.

## 7. File-by-file outline

Server (`apps/api`):

- `prisma/schema.prisma` + migration — Device columns
- `src/routes/integrations.ts` — endpoints
- `src/integrations/service.ts` — mirror storage (highest revision wins), askPc calls, audit, in-app notices
- `src/integrations/oauth.ts` — Google start / callback, Redis `state`, code relay
- `src/integrations/key-trust.ts` — key verification state, `key_changed` handling
- `src/gateway/agent-gateway.ts` — snapshot / result handling, support announcement
- `src/realtime` — `integrations.changed`

Shared (`packages`):

- `protocol/src/integrations.ts`, `protocol/src/events.ts`, `protocol/src/versions.ts` constants
- `core/src/sealed-secret.ts` — the one sealing implementation, used by the app and the PC (§10)
- `core/test-vectors/sealed-secret-v1.json` — fixed vectors (§10.5)

PC agent (`apps/local-agent`): files in §6.

Mobile (`apps/mobile`, Milestone 5):

```text
src/app/(app)/device/[id]/integrations/index.tsx | add.tsx | [iid].tsx | verify.tsx
src/features/integrations/use-integrations.ts        data + live refresh
src/features/integrations/integrations-screen.tsx
src/features/integrations/add-integration-screen.tsx
src/features/integrations/untrusted-warning.tsx
src/features/integrations/integration-detail-screen.tsx
src/features/integrations/agent-access.tsx
src/features/integrations/tool-permissions.tsx
src/features/integrations/google-sign-in.tsx          expo-web-browser auth session → pocketagent://
src/features/integrations/secret-sheet.tsx            seals with core/sealed-secret.ts
src/features/integrations/verify-pc.tsx               fingerprint comparison, pinning
src/features/integrations/status-badge.tsx
src/features/devices/devices-screen.tsx              + Integrations row
src/features/profile/profile-screen.tsx              + shortcut
src/features/profile/health-check.tsx                + on-device crypto self-test (§10.5)
```

Web: no UI in this release; the API is shared and cookie-authenticated, so the same pages can follow.

## 8. Threat analysis

| Threat | Defence |
|---|---|
| **Compromised phone account** | Cannot add commands or folders; cannot Allow sensitive tools; cannot read secrets (never returned); every change audited and shown as an in-app notice; trusted-origin guard and rate limits; optional PC switch `pocket-agent mcp phone-changes disable` |
| Malicious remote MCP server | Untrusted warning; every tool starts at Ask; SSRF guard (§9.2); tool-definition fingerprints reset changed tools to Ask (§9.4); tool descriptions truncated; its token is sent only to its own origin |
| Server database or log leak | No tokens or plaintext secrets on the server; secrets sealed to the PC key; previews already redacted (Milestone 3) |
| Actively compromised server swapping the PC key | Key fingerprint verified by the user against the PC's own screen, pinned on the phone; a changed key is never trusted silently (§9.1) |
| Google sign-in CSRF, mix-up or code theft | State bound to user, PC, integration and pending request; single use; expiry; PKCE; `iss` check (§9.3) |
| Replay / duplicate / stale requests | Idempotency log, revision checks, sealed-secret request binding (§9.6, §10) |

Credential rules (unchanged): credentials stay on the PC under DPAPI; the server never receives plaintext
credentials, Google tokens or client secrets; phone-to-PC secrets use authenticated encryption; secrets never appear
in logs, API responses or analytics.

## 9. Security requirements (owner, revision 2)

### 9.1 PC public-key trust

- **Key:** each PC generates one X25519 key pair for integration secrets (on first start of 3.1.0, or at pairing for
  new PCs). The private key lives in the DPAPI vault.
- **Key id and fingerprint:** `keyId = hex(SHA-256("pa-integration-key-v1" ‖ publicKey))[0..32]`;
  fingerprint = the first 20 bytes of `SHA-256(publicKey)` in Crockford base32, shown as 8 groups of 4 characters
  (`7KQ2-M9XP-…`).
- **Initial verification:**
  - New PCs: the fingerprint is part of pairing. `pocket-agent connect` prints it on the PC, and the app's pairing
    confirmation shows it; the user taps "They match" before the pairing completes.
  - PCs already paired (upgrading to 3.1.0): the Integrations page shows "Verify this PC" until the user compares
    the app's fingerprint with `pocket-agent mcp key` on the PC and confirms.
  - Until verified: secret entry (GitHub token, remote header) is disabled; everything else works (sign-in with
    Google needs no phone-side encryption).
- **Pinning:** on confirmation the phone stores `{deviceId, keyId, fingerprint}` in SecureStore and the server
  records `integrationKeyVerifiedAt/By`. Before every seal the app recomputes the fingerprint of the key the server
  sent and compares it with its pin; any difference blocks sealing.
- **Rotation:** only by `pocket-agent mcp key rotate` on the PC (or a lost vault). The PC reports the new key; the
  server marks it unverified (`key_changed`), writes an in-app notice, and refuses sealed secrets for it
  (`409 key_unverified`). The app shows "This PC's key changed — verify again" and blocks sealing until the user
  re-verifies against the PC's screen. The PC rejects sealed secrets addressed to a retired `keyId`.
- **Never silent:** no code path accepts a key change without an explicit user confirmation; tests cover it.

### 9.2 SSRF protection for remote MCP servers

Applies to every connection the PC makes to a remote MCP server added from the phone (CLI-added servers can opt
out explicitly with `--allow-private`).

- **URL rules:** `https:` only; no userinfo; port 443 only from the phone; host parsed with the WHATWG URL parser
  (normalises decimal, octal and hex IPv4 forms); IP-literal hosts are checked like resolved addresses.
- **Resolution:** resolve with `dns.lookup(host, { all: true, verbatim: true })`; **every** A and AAAA record must
  be public. If any record is blocked, the connection is refused (no "pick a good one").
- **Blocked ranges (IPv4):** `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`,
  `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`,
  `255.255.255.255/32`.
- **Blocked ranges (IPv6):** `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, `2001:db8::/32`,
  `100::/64`; **embedded IPv4** is extracted and checked against the IPv4 list for `::ffff:0:0/96`
  (IPv4-mapped), `::/96` (IPv4-compatible), `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64), `2002::/16` (6to4) and
  `2001::/32` (Teredo, client address).
- **Connect to the validated address:** the HTTP client uses a custom `lookup` that returns only the validated
  address set, so the socket connects to exactly what was checked; TLS still verifies the certificate for the
  original hostname (SNI and hostname check unchanged). This closes DNS rebinding between check and connect.
- **Revalidate:** every new TCP connection (including reconnects and keep-alive replacements) resolves and checks
  again; nothing is cached beyond one connection.
- **Redirects:** requests use `redirect: 'manual'`; a redirect to another origin (scheme, host or port differs) is
  refused and reported; a same-origin redirect is followed only after the same checks.
- **Proxies:** `HTTP(S)_PROXY` environment variables are ignored for these connections.
- **Limits:** response body cap, connect and request timeouts (existing), no cookies kept.

### 9.3 Google OAuth from the phone

- **Start:** the app calls `POST …/google/start` with an `idempotencyKey`. The server creates
  `state = base64url(32 random bytes)` and a `pendingRequestId` and stores, in Redis under `state` with a 10-minute
  TTL: `{ userId, deviceId, integrationId, pendingRequestId, createdAt, expiresAt }`. It asks the PC to start; the
  PC creates the PKCE verifier (S256), keeps `{ state, verifier, pendingRequestId, integrationId, expiresAt }` in
  memory, and returns the consent URL (it contains `state` and the S256 challenge, never the verifier).
- **Callback** (`GET /integrations/google/callback`): the server atomically takes the record (`GETDEL`: a second use
  finds nothing → refused); checks expiry; checks `iss=https://accounts.google.com` (mix-up defence); checks that
  the device is still owned by that user and not revoked; then relays `{ code, state, pendingRequestId }` to that PC
  only. The page shows "Signed in — return to the app" and redirects to `pocketagent://…`.
- **PC completion:** the PC accepts the code only if `state` and `pendingRequestId` match one of its own pending
  sign-ins for that integration and it has not expired; it removes the entry (single use), exchanges the code with
  its verifier (Google verifies PKCE), stores the tokens in the vault, reads the email from the ID token, and reports
  the new status in its snapshot.
- **Bounds:** at most one pending sign-in per integration (a new start replaces the old one); starts are rate
  limited; the redirect URI is an exact, pre-registered match.

### 9.4 Tool-definition fingerprints

- **Fingerprint** per tool: `SHA-256` of the RFC 8785 canonical JSON of
  `{ name, title, description, inputSchema, outputSchema, annotations }` (absent fields as `null`).
- Recorded when a tool is first seen and whenever a policy is set for it.
- **Any change** of a known tool's fingerprint resets that tool to **Ask** (Allow becomes Ask; Off stays Off — a reset never widens
  access), marks it "Changed", writes an in-app notice and an audit entry, and is reported in the
  snapshot. New tools start at the integration's default (untrusted servers: Ask). Removed tools are dropped.
- Applies to catalog and remote integrations alike, and to the list fetched at every connect.

### 9.5 Encryption details

See §10.

### 9.6 Concurrency, staleness and replay

- **Idempotency log on the PC:** `requestId → answer` for 24 hours (persisted, bounded to 2,000 entries); a repeated
  id returns the stored answer and performs nothing.
- **Revisions:** every applied change increments `revision`; `ifRevision` mismatches answer `stale` with no side
  effect; the server ignores snapshots older than the one it has.
- **Sealed secrets:** the AAD binds the request id (§10); the PC refuses a sealed blob whose request id was already
  used, even with a new envelope.
- **OAuth:** single-use state on the server and on the PC; the code is exchanged at most once.
- **Side effects counted in tests:** secret writes, Google exchanges, test connections, removals and additions are
  counted; a replay or a stale request must leave the count unchanged.

## 10. Encryption specification (sealed secrets v1)

### 10.1 Algorithms and sizes

| Item | Value |
|---|---|
| Key agreement | X25519 (RFC 7748); 32-byte keys; the all-zero shared secret is rejected |
| KDF | HKDF-SHA256 (RFC 5869) |
| AEAD | XChaCha20-Poly1305; 32-byte key, 24-byte random nonce, 16-byte tag |
| Library | `@noble/curves` (x25519), `@noble/hashes` (hkdf, sha256), `@noble/ciphers` (xchacha20poly1305) — the same code on the phone and the PC, in `packages/core/src/sealed-secret.ts` |
| Randomness | `crypto.getRandomValues` (verified on the installed app by the Milestone 4 spike) |

### 10.2 Key derivation

```text
shared = X25519(ephemeralPrivate, pcPublic)
key    = HKDF-SHA256(IKM = shared,
                     salt = ephemeralPublic ‖ pcPublic            (64 bytes),
                     info = "pocket-agent/sealed-secret/v1",
                     L    = 32)
```

### 10.3 Associated data

UTF-8 bytes of the lines below joined with `\n` (no trailing newline):

```text
pocket-agent/sealed-secret/v1
<deviceId>
<integrationId>
<secretName>
<requestId>
<keyId>
```

### 10.4 Wire format

```json
{
  "v": 1,
  "alg": "X25519-HKDF-SHA256-XChaCha20Poly1305",
  "keyId": "32 hex characters",
  "epk": "base64url, 32 bytes",
  "nonce": "base64url, 24 bytes",
  "ct": "base64url, ciphertext ‖ 16-byte tag"
}
```

Plaintext: UTF-8, 1–8,192 bytes. The server validates only the shape and sizes; it cannot open the blob and never
stores or logs it. The PC refuses: unknown `v` or `alg`, a retired or unknown `keyId`, wrong sizes, a failed tag, a
request id already used.

### 10.5 Test vectors

- `packages/core/test-vectors/sealed-secret-v1.json`: fixed PC key pair, ephemeral key pair, nonce, ids,
  plaintexts (ASCII, non-ASCII, 8 KB), expected `keyId`, fingerprint, derived key, AAD bytes and ciphertext; plus
  negative cases (flipped tag bit, wrong AAD field, all-zero point, wrong key id).
- Run on the PC side by Vitest (Node) and on the phone's real runtime (Hermes) through a self-test in the app's
  health check (development builds run it at start); the release checklist requires both to pass.

## 11. Phase-wise tasks

**Milestone 4 — server and PC agent (3.1.0)**

1. Spike: confirm `crypto.getRandomValues` and the `@noble/*` libraries on the installed app without a native change.
2. Protocol schemas and events, support announcement, version gate.
3. Shared sealing module and test vectors (§10).
4. Migration, mirror storage (highest revision wins), `GET`.
5. Key trust: key pair, fingerprint, verification endpoint, pairing integration, rotation handling (§9.1).
6. Live requests: add / patch / remove / test with PC-side rules, idempotency log, revisions (§9.6).
7. Sealed secrets: `PUT secrets`, PC opening and storage.
8. Google sign-in from the phone with `openid email` (§9.3).
9. Remote-server protections: SSRF guard (§9.2), untrusted start, tool fingerprints (§9.4).
10. Audit, in-app notices, live refresh.

**Milestone 5 — mobile app (app 2.7.0, new APK with `expo-crypto` — see §16.1; separate release)**

Navigation, list / add / detail / verify screens, untrusted warning, agent switches, tool groups, Google sign-in/out
with account email, GitHub token, statuses and errors, offline state, confirmation sheets, on-device crypto
self-test.

**Future** — integration activity, web dashboard UI, Codex end-to-end verification.

## 12. Test plans

Server:

- every endpoint: validation, ownership (another user's PC → 404), offline / outdated / timeout
- OAuth state: bound to user, PC, integration and pending request; expiry; second callback refused; wrong `iss`
  refused; revoked device refused
- key trust: unverified key → sealed secrets refused; key change → `key_changed`, notice, re-verification required;
  verification by another user refused
- sealed blobs never stored or logged; mirror never contains secrets; older snapshot ignored
- audit entries, in-app notices (no push), migration, support announcement with old PCs

PC agent:

- every request action allowed and refused (command / path / folder / sensitive Allow / CLI-managed edits)
- **concurrency:** replayed request id → same answer, zero extra side effects; stale `ifRevision` → no change;
  two concurrent changes → strictly increasing revisions, both reflected; replayed sealed blob → refused;
  duplicate OAuth code → one exchange
- sealed secrets: all test vectors; wrong key, tampered tag, wrong AAD field, retired key id → refused
- SSRF: each blocked range incl. IPv4-mapped / compatible / NAT64 / 6to4 / Teredo forms, decimal / octal / hex
  IPv4 literals, a hostname with one public and one private record, DNS rebinding between two connections
  (second refused), cross-origin redirect refused, proxy variables ignored, non-443 port refused from the phone
- tool fingerprints: description-only change, schema change, annotation change → reset to Ask; Off stays Off;
  unchanged tools keep their policy
- Google: start → callback → tokens stored under DPAPI; email read from the ID token; expired or foreign state refused

Mobile:

- screens against real API answers (offline, outdated, errors, unverified / changed key)
- Allow disabled for sensitive tools; untrusted warning; confirmations
- fingerprint pinning: a server-sent key that differs from the pin blocks sealing
- test vectors on Hermes (self-test)
- live test on the temporary test PC: verification, Gmail sign-in from the phone showing the account email,
  GitHub token, a remote server (warning, all tools Ask), toggles
- worst-case data: long names, many tools

## 13. Product decisions (owner, revision 2)

- Remote MCP servers **can** be added from the phone, with a clear untrusted-server warning; every tool starts at
  Ask.
- Integration changes produce **in-app notices only**, no push notifications, at first.
- Google sign-in requests **`openid email`** so the connected account is shown. (Existing Gmail sign-ins need one
  new consent to add the email.)
- **Codex** remains pending until its authentication works.
- Architecture unchanged: the PC is the source of truth, the server keeps only a non-secret mirror, credentials stay
  on the PC.

## 14. Deployment and rollback

Milestone 4 order: **server** (additive migration; endpoints answer only for 3.1.0 PCs) → **PC 3.1.0** (npm).
Milestone 5: **app 2.7.0 as a new APK** with `expo-crypto` (decided after the spike, §16.1; not an OTA-only
workaround).

Rollback: server — previous commit (new columns ignored); PC — `npm i -g @mrcodium/pocket-agent@3.0.0` (its files
stay compatible; the integration key stays in the vault unused); app — `npm run ota:rollback`.

## 15. Remaining risks

1. ~~Secure randomness on the installed app~~ — settled: the spike failed (§16.1), so Milestone 5 is app 2.7.0
   (new APK with `expo-crypto`); users must install that APK.
2. **Key verification needs the PC's screen** once per PC (and after a rotation); until then, secrets can't be set
   from the phone.
3. ~~Google callback URL~~ — added to the Google client on 2026-12-06 and verified live (§18.4).
4. **Re-consent for `openid email`** on the existing Gmail sign-ins (main and test PC); a new phone sign-in already
   includes it (§18.4).
5. **Remote servers on ports other than 443** are CLI-only.

## 16. Implementation progress

### 16.1 Secure-randomness spike (2026-12-06) — result

Checked against the **installed** app: the released APK `mobile-preview/pocket-agent.apk` (2.6.0, versionCode 13,
MD5 `0dfc8315ee4542820bfe33c582537800`, the one `latest.json` points to) plus its current OTA bundle sources.

| Check | Result |
|---|---|
| `crypto.getRandomValues` in the Hermes VM (`libhermesvm.so`, `libhermestooling.so`, arm64-v8a) | **absent** (no `getRandomValues` or `crypto` symbol) |
| Polyfill from React Native 0.88 (`Libraries`, `ReactCommon`) | **absent** |
| Polyfill from the Expo SDK 58 runtime (`expo/src/winter`: URL, TextDecoderStream, structuredClone, fetch…) | **absent** |
| `expo-crypto` (native getRandomValues) | **not installed** in the app |
| Native secure source that *is* in the APK | `expo-modules-core` `uuidv4` → `java.util.UUID.randomUUID()` (backed by `SecureRandom`; present in `classes2.dex`); 122 random bits per call |

**Conclusion:** the installed app has **no standard secure random-number API**. Sealing secrets on the phone
(ephemeral X25519 key, 24-byte nonce) therefore needs either:

- **(recommended) a new APK** — app **2.7.0** adding `expo-crypto` (Android `SecureRandom` behind the standard
  `crypto.getRandomValues`), installed through the in-app updater; Milestone 5 then ships as an APK, not an OTA; or
- an OTA-only path deriving random bytes from several native `uuidv4()` values (each 122 bits from `SecureRandom`)
  through HKDF-SHA256 — sound in principle but non-standard, so not recommended under the "do not weaken
  encryption" rule.

Milestone 4 is unaffected (the PC uses Node's `crypto`). The shared sealing module takes its random source as a
parameter, so either choice works; the decision is needed before Milestone 5.

### 16.2 Milestone 4 — built (2026-12-06; released the same day, §18)

**Shared:** `packages/core/src/sealed-secret.ts` (sealing v1, §10) + `test-vectors/sealed-secret-v1.json`;
`packages/protocol/src/integrations.ts` (mirror, requests, results, sealed envelope, REST payloads) and the events
`integrations.snapshot`, `integration.result`, `server.features`, `integration.request`, `integrations.changed`;
notification category `integration_changed` (in-app only, never pushed).

**PC agent 3.1.0** (`apps/local-agent/src/integrations/`): `remote.ts` (request handler, phone rules, 24 h request
log, revisions), `snapshot.ts` (mirror), `pc-key.ts` (X25519 key in the DPAPI vault, rotation retires key ids),
`net-guard.ts` (SSRF guard on undici with DNS pinning), `tool-fingerprint.ts` (RFC 8785 fingerprints, reset to Ask),
`google-oauth.ts` (phone sign-in: server state, PKCE kept on the PC, single use, 10 min, `openid email`), config /
store / policy / gateway / upstream changes, CLI `mcp key`, `mcp key rotate`, `mcp phone-changes`, `--allow-private`,
fingerprint printed at pairing. Version 3.1.0.

**Server:** migration `20261206133349_device_integrations` (additive: nullable columns + one default);
`src/integrations/service.ts`, `src/routes/integrations.ts`, gateway handling, `PUBLIC_API_URL` (optional), audit
actions `integration.*`.

Two defects found by the tests and fixed: (1) the gateway decided a call's policy on the config read *before*
listing tools, so a tool changed in that same listing could run once under its old Allow — it now re-reads the
config after every listing; (2) an Allow survived a tool disappearing and coming back with a new definition — it is
now dropped when the tool disappears.

### 16.3 Test results (Milestone 4)

| Suite | Result |
|---|---|
| `packages/core` (sealing: RFC 7748 / RFC 5869 / XChaCha draft vectors, fixed v1 vectors, refusals) | 15 / 15 |
| `packages/protocol` | 32 / 32 |
| PC agent, all (incl. new `mcp-remote`, `mcp-net-guard`) | 425 passed, 1 skipped |
| Server unit | 44 / 44 |
| Server integration, Postgres 17 + Redis (incl. new `integrations.int.test.ts`, 17) | 163 / 163 |
| Web | 82 / 82 |
| Typecheck and lint, whole repo; mobile typecheck | clean |

Acceptance criteria covered by those tests:

- **§9.1 key trust:** fingerprint at pairing; unverified until confirmed; "no match" keeps it unverified; a changed
  key resets verification, is audited and noticed; sealed secrets refused while unverified or for another key id;
  retired key ids refused on the PC.
- **§9.2 SSRF:** 39 blocked and 12 allowed addresses incl. IPv4-mapped / compatible / NAT64 / 6to4 / Teredo and
  decimal / octal / hex IPv4; one private record among public ones refuses; DNS rebinding between check and connect
  refused; every connection re-resolves; cross-origin redirects refused; only same-origin 307/308 followed; >16 MB
  responses refused; every remote integration goes through the guard unless the CLI allowed private addresses.
- **§9.3 OAuth:** 256-bit state bound to user, PC, integration and pending request; single use (server and PC);
  expiry; wrong issuer refused; revoked PC refused without contacting it; a new start invalidates the old state;
  PKCE verifier only on the PC; callback page `no-store`, `no-referrer`, strict CSP, code never echoed.
- **§9.4 tool fingerprints:** name, title, description, input/output schema and annotations each change the
  fingerprint; a change resets to Ask (Off stays Off) and is marked; live test with a server changing a tool.
- **§10 encryption:** the wire format, HKDF parameters, AAD and sizes as specified; fixed vectors reproduced byte for
  byte; tampering, wrong context fields, low-order points, wrong sizes refused.
- **§9.6 concurrency / replay:** replayed request id → same answer, side effects counted once (also after a PC
  restart); stale `ifRevision` changes nothing; a replayed remove cannot delete an integration added again later;
  concurrent changes get strictly increasing revisions; the same sealed envelope under a new request id is refused;
  an answer from another PC never satisfies a request.

**Live end-to-end on this PC (2026-12-06):** real PC agent 3.1.0 ⇄ local server (Docker Postgres 17 / Redis) ⇄ the
app's HTTP calls ⇄ a real public MCP server (DeepWiki): **20 / 20** — pairing fingerprint equals the app's; key
starts unverified; remote server added untrusted; `https://localhost` refused by the PC's guard (real DNS); test
connection ready over MCP 2026-07-28; every tool at Ask; Allow + agent limits applied; secret refused before
verification; sealed token set after verification and opened only on the PC; replay answered without acting;
envelope reuse refused; stale remove refused; remove applied and mirrored; the token never appeared in the PC log.

Not yet verified live at that point: Google sign-in from the phone — since verified on production (§18.4); the
in-app notices on the phone (Milestone 5).

Note for Milestone 5: the app must keep the revision returned by each change (the mirror trails the PC by about a
second, because snapshots are debounced).

## 17. Milestone 4 release evidence (2026-12-06, before release approval)

### 17.1 Idempotency retention and revision checks (as implemented)

| Rule | Implementation (`apps/local-agent/src/integrations/remote.ts`, `store.ts`) | Test |
|---|---|---|
| Request id = the app's `idempotencyKey` | server relays it unchanged as `requestId` | server: "relays a change with the app idempotency key" |
| Every answer (also refusals) kept 24 h | `RequestLog`, `LOG_TTL_MS = 24 h`, file `integration-requests.json` | "a repeat within 24 hours…; after 24 hours it is forgotten" |
| At most 2,000 entries, oldest dropped, persisted across restarts | `LOG_MAX = 2000` | "keeps at most 2,000 entries…", "the request log survives a restart" |
| Repeat → stored answer, no side effect | checked before anything runs | "a replayed request gets the same answer and does nothing again" (spy: 1 call) |
| `ifRevision` required: remove, secret_set, google_signout | `NEEDS_REVISION`; mismatch → `stale`, nothing changed | "remove needs the current revision", "sign-out needs the current revision", "stale revision changes nothing" |
| Revision +1 per applied change, one at a time | `store.transact` queue | "concurrent changes … strictly increasing revisions" |
| After 24 h a replay still can't act on newer state | revision check refuses it | "after 24 hours a replayed change still cannot act on newer state" |
| Server keeps only the newest snapshot | conditional update `integrationsRevision <= revision` | server: "stores the snapshot (newest revision only)" |

A refused request keeps its refusal for 24 h under that id: the app must use a new `idempotencyKey` to try again.

### 17.2 Security test summary

| Requirement | Tests (all passing) |
|---|---|
| §9.1 key trust | server key-trust tests (unverified start, "no match", changed key reset + audit + notice, secrets refused when unverified / for another key); PC: retired key id refused; live: pairing fingerprint = app's |
| §9.2 SSRF | `mcp-net-guard.test.ts` (39 blocked / 12 allowed addresses incl. mapped / NAT64 / 6to4 / Teredo, numeric IPv4 forms, mixed records, rebinding, per-connection resolve, cross-origin redirects, size cap, guard on every remote integration); live: `https://localhost` refused via real DNS |
| §9.3 OAuth | server: state binding, single use, expiry, issuer, revoked PC, replaced pending start, page headers; PC: own pending only, once, expiry, PKCE, ID-token checks |
| §9.4 tool fingerprints | canonical JSON, each field counts, reset to Ask (Off stays Off), live server change; **regression tests below** |
| §10 encryption | RFC 7748 / RFC 5869 / XChaCha vectors; fixed v1 vectors byte for byte; tamper / context / low-order / size refusals; envelope bound to request id |
| §9.6 replay / concurrency | §17.1 plus: an answer from another PC never satisfies a request; same envelope under a new id refused |

**Permission regressions (found by tests during Milestone 4, fixed, and guarded):**

1. *A tool changed in the same listing could run once under its old Allow* — the gateway read the integration's
   policy before listing tools. Fix: decide on the config as it is after every listing (`gateway.ts`).
   Regression test: `mcp-remote.test.ts` › "bug 1 — a call that triggers a fresh tool listing is decided on the
   policy after the reset, never the old Allow". **Verified to fail with the bug re-introduced** (expected the
   gateway's Ask, got none) and to pass with the fix.
2. *An Allow survived a tool disappearing and coming back changed.* Fix: a tool that disappears loses its Allow
   (`tool-fingerprint.ts`). Regression test: "bug 2 — an Allow does not survive a tool disappearing and coming back
   changed". **Verified to fail with the bug re-introduced** and to pass with the fix.

### 17.3 Secrets in logs and audit records

| Where | Holds | Never holds | Test |
|---|---|---|---|
| PC agent log | integration id, tool, agent, outcome / refusal code | arguments, results, tokens, secret values, OAuth code / state / verifier / challenge, sealed data, account email, query strings | "PC logs hold no secrets" (every request type) and Milestone 3 log tests |
| Server request logs | method, path, host | query strings (`LOG_SERIALIZERS`) — so no OAuth code or state | "Google's callback is logged without its code or state" |
| Server object logs | — | any `preview` / `requestPayload` (`LOG_REDACT_PATHS`) | privacy tests (Milestone 3) |
| Audit records | action, integration id, template, origin of a remote URL, switches, tool names + policies, key ids | secret values, sealed envelopes, OAuth code / state / pending id, tokens | "audit records and notices of a full sign-in hold no code, state or tokens", "sealed … in no table" |
| In-app notices | fixed sentences | any value | same tests |
| Snapshot mirror | §5 fields only | secrets, tokens, commands, full URLs | PC "the mirror holds no secrets", server "never stores fields outside the contract" |

Fixed while preparing this evidence: (1) the server's request logs included query strings (Google's callback code and
state) — now stripped; (2) **a compatibility bug**: the new notification category would have broken the settings
screen of the installed app 2.6.0 and of the deployed web (their schema lists the categories exhaustively) — the
settings now list only the five user-switchable categories (in-app-only ones are always on), with a test that the
answer still parses with the old schema.

### 17.4 Results after these changes

protocol 34/34 · core 15/15 · PC agent 431 passed, 1 skipped · server unit 45/45 · server integration (Postgres 17 +
Redis) 165/165 · web 82/82 · typecheck + lint clean (repo, web, mobile) · live end-to-end 20/20 (before these
changes; none of them touch that path).

### 17.5 Commit scope (as planned before release; actual commits in §18.1)

Excluded: `.agents/`, `.claude/`, `skills-lock.json`, `poc/mcp/results/`, build output (`dist/`, `npm/`).

1. **`Local Agent 3.1.0: manage MCP integrations from the app`** — `packages/core/**` (sealing, vectors, test
   setup), `packages/protocol/src/{integrations,events,index,notifications}.ts`, `packages/protocol/test/notifications-categories.test.ts`,
   `apps/local-agent/**` (13 files + 2 new tests), `pnpm-lock.yaml`.
2. **`Server: integrations mirror, live requests to the PC, Google sign-in callback, key verification`** —
   `apps/api/**` incl. migration `20261206133349_device_integrations`, `render.yaml` (`PUBLIC_API_URL`), and the two
   notification-settings screens (`apps/web/…/notification-settings.tsx`, `apps/mobile/…/notification-settings.tsx`).
3. **`Docs: Milestones 4 & 5 plan and Milestone 4 evidence`** — `docs/mcp-integrations-ui-plan.md`.
4. After npm publish: **`Latest Local Agent is 3.1.0`** — `packages/protocol/src/api.ts`.

### 17.6 Deployment order

1. Render dashboard: set `PUBLIC_API_URL=https://pocket-agent-api.onrender.com` on `pocket-agent-api`.
2. `git push origin main` — Render builds and starts with `pnpm --filter @pocket-agent/api db:deploy` (=
   `prisma migrate deploy`), applying `20261206133349_device_integrations` (adds nullable `devices` columns and
   `integrationsRevision INTEGER NOT NULL DEFAULT 0`; no table rewrite of data, no locks beyond the ALTER). Vercel
   rebuilds the web. Check: `GET /health` fresh uptime; `GET /devices/<id>/integrations` → `supported:false` for
   3.0.0 PCs.
3. Publish PC agent: `node apps/local-agent/scripts/pack-npm.mjs` then the web-OTP publish
   (`%TEMP%\pa-publish\publish2.mjs <npm dir> <out dir>`, approve the link); verify the registry tarball SHA-1
   equals the local pack.
4. Commit 4 + push; publish the app OTA (2.6.0, code only) so the app suggests 3.1.0.
5. Update the test PC (from source) and the main PC (`pocket-agent update`, detached).
6. Owner: add `https://pocket-agent-api.onrender.com/integrations/google/callback` to the Google client's redirect
   URIs (Google Cloud → Clients).
7. Live checks: snapshot arrives, verify key, add remote, token, Google sign-in from the test PC.

### 17.7 Rollback

- **Server:** Render dashboard → *Rollback* to the previous deploy, or `git revert <server commit> <agent commit>` +
  `git push origin main`. The migration is additive: the old server ignores the new columns, so no down-migration
  is needed. If ever wanted (not recommended while 3.1.0 PCs exist):
  `ALTER TABLE "devices" DROP COLUMN "integrations", DROP COLUMN "integrationsRevision", DROP COLUMN
  "integrationsUpdatedAt", DROP COLUMN "integrationKey", DROP COLUMN "integrationKeyVerifiedAt", DROP COLUMN
  "integrationKeyVerifiedBy";` and delete the `_prisma_migrations` row `20261206133349_device_integrations`.
- **PC agent:** `npm i -g @mrcodium/pocket-agent@3.0.0` on each PC; `npm dist-tag add @mrcodium/pocket-agent@3.0.0
  latest` (web OTP) to move "latest" back; revert commit 4. A 3.1.0 PC talking to a rolled-back server sends no
  snapshots (the old server never announces the feature), so nothing breaks.
- **App:** `npm run ota:rollback` (apps/mobile) if the follow-up OTA misbehaves.

## 18. Milestone 4 release results (2026-12-06)

Released in the documented order (§17.6) after the owner's release approval. Times are IST.

### 18.1 Steps and results

| # | Step | Result |
|---|---|---|
| 1 | `PUBLIC_API_URL=https://pocket-agent-api.onrender.com` on Render | Set by the owner in the dashboard |
| 2 | Commit + push (19:38): `2602441` Local Agent 3.1.0 · `c9472ff` server · `6aaa0ff` docs | Render built and started the new code; `prisma migrate deploy` applied `20261206133349_device_integrations`; `/health` OK; callback page answers 400 with `no-store`, `no-referrer` and the strict CSP; `/devices/:id/integrations` answers 401 without a session; Vercel web deploy succeeded; both PCs reconnected |
| 3 | npm publish `@mrcodium/pocket-agent@3.1.0` (14:16 UTC) | Registry SHA-1 `646347993947ff37411f45fcb2b8ee630933bb1e`, 7 files; the installed files' hashes equal the local build; `latest` = 3.1.0 |
| 4 | `a60acb7` `LATEST_AGENT_VERSION = '3.1.0'` + app OTA | See §18.2 (one fix needed: `dd92bf7`). OTA `86802c92-bdcb-4df6-98c4-8b53db50d098` for app 2.6.0 ("PC agent 3.1.0: the app suggests the update"): API 200, signature valid with the app's certificate, all 69 files match their hashes |
| 5 | Update both PCs | Test PC "MCP test (temporary)": rebuilt from `dd92bf7`, restarted detached, 3.1.0, connected. Main PC (DESKTOP-DC2HIC3): `pocket-agent update` 3.0.0 → 3.1.0 in 16 s, "Updated to 3.1.0 and reconnected"; status online |
| 6 | Google callback URL + live verification | Owner added `https://pocket-agent-api.onrender.com/integrations/google/callback` to the client in project `pocket-agent-integrations`; live results in §18.3–18.4 |

### 18.2 Issue found during step 4 and its fix

The first OTA export failed (nothing was published; the previous update stayed live): `Unable to resolve
"@noble/curves/ed25519.js" from packages/core/src/sealed-secret.ts`. The app bundles `@pocket-agent/core` from source,
and the core index re-exported the sealing module, whose crypto libraries the app doesn't have until Milestone 5.

Fix `dd92bf7` (no behaviour change): the sealing module is its own entry point, `@pocket-agent/core/sealed-secret`;
the core index no longer exports it; the PC agent imports the subpath. The published npm 3.1.0 is unaffected (its
bundle already contains the module; only an import path changed). Checks after the fix: PC agent 431 passed, 1
skipped; core 15/15; lint and typecheck clean (PC agent, core, web, mobile); npm package built and smoke-tested;
mobile `expo export` succeeded. While checking, the mobile app's npm `node_modules` were briefly replaced by a pnpm
install; they were restored with `npm ci` from the app's lockfile before the OTA was built (the app is its own npm
project — use npm/npx there, never pnpm).

### 18.3 Production verification with a temporary account (20 / 20)

To leave the owner's account and PCs untouched, a throwaway account (`m4-live-check-418e3534@example.invalid`, random
password not kept) and a temporary PC "M4 live check (temporary)" (PC agent 3.1.0, its own state directory) were
used. The script called the production API exactly as the app does (`x-pocket-agent-client: mobile` + bearer
session).

| Check | Result |
|---|---|
| Register; pair; pairing prints the PC key fingerprint | pass (`G046-VF6N-3HPQ-R2TX-59AB-B9PA-2502-A5H2`) |
| PC 3.1.0 online; server announced support; mirror + key reported | pass |
| App's fingerprint equals the PC screen's; key starts unverified | pass |
| Add a remote server from the app (DeepWiki), marked untrusted | pass (201) |
| `https://localhost/mcp` refused by the PC's SSRF guard with real DNS | pass (422 `blocked_address`) |
| Test connection to the real server | pass (ready, 3 tools, MCP 2026-07-28) |
| Untrusted: every tool starts at Ask; Allow + agent limits applied | pass |
| Secret refused while the key is unverified | pass (409 `key_unverified`) |
| Verify the key; sealed token set and opened only on the PC | pass |
| Replay → same answer, nothing done again; same envelope under a new request id refused | pass (400 `seal_failed`) |
| Stale remove refused; remove with the current revision; mirror updated | pass |
| The token never appears in the PC agent's log | pass |

### 18.4 Gmail sign-in from the phone (production)

Gmail was added to the temporary PC through the API; the temporary PC used the same Google client (copied from the
test PC's DPAPI vault to the temporary PC's vault on the same Windows account; never written to a file or sent
anywhere). The owner opened the sign-in link on the phone and signed in with the personal Google account.

| Check | Result |
|---|---|
| Sign-in link | `redirect_uri` = the production callback; scopes `gmail.readonly gmail.compose gmail.modify openid email`; PKCE S256; 43-character (32-byte) state |
| Callback page on the phone | "Signed in. You can go back to the app." |
| PC reports the connected account (from the ID token) | pass — the personal Gmail address |
| Test connection through Google's hosted Gmail MCP server | pass — ready, 30 tools |
| Tool policies | 15 sensitive tools at Ask (send, reply, forward, trash, spam, sensitive labels, label removal, create filter); 7 read-only at Allow; none sensitive at Allow |
| Same state used again on the callback | refused (400) |
| Google tokens in the server's integrations answer (12.7 kB) | none (no access / refresh token, client secret or `GOCSPX` value) |
| Tokens in the temporary PC's logs | none |
| Sign-out from the API (with `ifRevision`) | pass — account cleared; no Google tokens left in that PC's vault |

### 18.5 Cleanup status

| Item | Status |
|---|---|
| Temporary PC "M4 live check (temporary)" | revoked on the server (200); agent stopped; its state directory (vault with the copied client and key) deleted |
| Temporary account session | logged out (204); `/auth/me` then 401 |
| Temporary account record | **remains** — the API has no account-deletion route; it owns no active PC and no session. Delete via the database if wanted |
| Scratch scripts | deleted |
| Main PC | 3.1.0, online |
| Test PC "MCP test (temporary)" | 3.1.0, running (kept on purpose for the email-preview and Milestone 5 checks) |

Not verified live yet: the in-app notices on the phone, and everything in the app UI (Milestone 5).
