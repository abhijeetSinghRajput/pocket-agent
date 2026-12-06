# Pocket Agent — Milestone 6: Universal connection setup and connector icons (plan)

Status: **revision 2.1 (2026-12-07): owner's decisions applied (§10); approved for Phase 0 only (code-free spike).
Phase 1 and later need separate approval. Nothing implemented or committed.** Builds on Milestones 4–5
([`mcp-integrations-ui-plan.md`](mcp-integrations-ui-plan.md), [`mcp-integrations-m5-plan.md`](mcp-integrations-m5-plan.md)):
the PC stays the source of truth, credentials stay on the PC (DPAPI), the server keeps a non-secret mirror,
secrets typed on the phone are sealed to the PC's verified key.

## 0. Why

Owner's experience with GitHub on app 2.7.0 (2026-12-06): after adding GitHub the app showed "Token: Set", nothing
said what kind of token, where to get it or which permissions; a 5-character value was accepted and sent; the
result was GitHub's raw text "Error POSTing to endpoint: bad request: Authorization header is badly formatted"; no
GitHub sign-in was offered, although GitHub supports it. Connectors also have no logos, so the list is hard to scan.

Goal: **any** MCP server, not only GitHub, gets the right setup automatically, explained in plain language, and
every connector looks the same on Android, the web dashboard and the PC.

## 1. Scope

| In | Out (later or never) |
|---|---|
| Detecting a remote server's authentication (none / browser sign-in / manual) | Credentials in URLs or query strings (never) |
| Browser sign-in for any MCP server that supports MCP authorization (OAuth 2.1) | Stdio servers' credentials from the phone (stay CLI-only, as in M4) |
| Guided credential setup (API key, personal access token, custom header) with docs, permissions, format checks, validation, recovery | Password-grant or cookie logins |
| Plain-language authentication errors and recovery | Paid connector directory / marketplace |
| Connector icons: `serverInfo.icons`, a curated registry, generic fallback, validation, caching | Arbitrary favicon scraping |
| Android app and the PC's CLI; **web dashboard: connector icons and authentication status** (read-only list per PC) | Full web connection management (later milestone; architecture ready) |

## 2. Part A — universal connection setup

### 2.1 How the PC detects what a server needs (MCP authorization, 2025-06-18 → 2026-07-28)

When a remote server is added (or on "Check connection"), the PC runs one **unauthenticated probe** through the
existing SSRF guard (§6.1):

1. `initialize` without credentials. **Succeeds → `none`**: connect directly (e.g. DeepWiki).
2. **401 with `WWW-Authenticate: Bearer … resource_metadata="…"`** (RFC 9728) → fetch the Protected Resource
   Metadata → its `authorization_servers` → the Authorization Server Metadata (RFC 8414, incl. path-insertion form,
   then OpenID discovery) → **`oauth`** if the AS supports the authorization-code flow with **PKCE S256** (MCP
   requires it). Also read `scopes_supported`, `scope` from the challenge, `resource_name`,
   `resource_documentation`.
3. **401 without usable OAuth metadata** → **`manual`**: the server needs authentication or configuration it
   doesn't describe. This is **not** taken as proof that an API key is required (owner decision §10.6). The app
   uses a curated guide if the host is a verified registry host; otherwise a safe fallback (§2.4).
4. Anything else (network, 5xx, not MCP) → **`unknown`** with the reason; the user can retry or choose "I have a
   token".

Real results checked on 2026-12-07 (unauthenticated, read-only):

| Server | Probe | Detected |
|---|---|---|
| DeepWiki `mcp.deepwiki.com/mcp` | initialize OK | `none` |
| GitHub `api.githubcopilot.com/mcp/` | 401, `resource_metadata=…/oauth-protected-resource/mcp/`; AS `github.com/login/oauth`, PKCE S256, **no dynamic registration, no client-metadata documents** | `oauth` via the shared Pocket Agent GitHub client (§2.3); guided token as fallback |
| Gmail (Google hosted) | catalog: Google sign-in (M3) | `oauth` (Google) |

The SDK in use (`@modelcontextprotocol/client` 2.4.0) already provides the pieces: `extractWWWAuthenticateParams`,
`discoverOAuthProtectedResourceMetadata`, `discoverAuthorizationServerMetadata`, `registerClient`,
`startAuthorization`, `exchangeAuthorization`, `refreshAuthorization`, `selectResourceURL`,
`validateClientMetadataUrl`, `validateAuthorizationResponseIssuer`. We wrap them; we don't re-implement OAuth.

### 2.2 The connection guide (one model for every credential)

Every connector that needs a credential has a **guide**, from the best available source:

1. **Curated registry** (reviewed, in the repo, §4): GitHub, Slack, Notion, Linear, Gmail, … — exact steps.
2. **Server-provided**: `resource_name`, `resource_documentation`, `service_documentation`, `scopes_supported`,
   `serverInfo.websiteUrl` / `description` — always labelled **"Provided by <host>"**, never called official;
   https only, through the existing link and SSRF rules (§6.2).
3. **Generic guide** (for `manual` with nothing better): "This server needs sign-in details it didn't describe.
   Check its documentation, or set it up on the PC." — offers "Add a header value" only as the user's explicit
   choice, never as the default.

```ts
ConnectionGuide {
  kind: 'none' | 'oauth' | 'manual' | 'api_key' | 'personal_access_token' | 'bearer_token' | 'custom_header'
  what: string            // "A GitHub personal access token: a password-like key you create on GitHub…"
  why: string             // "Pocket Agent's PC sends it to GitHub so agents can read your repositories."
  where: { label: string; url: string /* official https */; steps: string[] }
  permissions: { name: string; level: string; why: string; required: boolean }[]
  format?: { prefixes?: string[]; minLength?: number; maxLength?: number; pattern?: string; example: string }
  header: { name: string; prefix?: string }   // e.g. Authorization / "Bearer " — the user never types the prefix
  validate: 'connect' | { tool: string }      // how "Test" proves it works (read-only)
  errors: Record<AuthFailure, string>         // recovery sentences per failure (§2.5)
  source: 'registry' | 'server' | 'generic'   // 'server' is always shown as "Provided by <host>"
}
```

Example (registry, GitHub): kind `personal_access_token`; where → `https://github.com/settings/personal-access-tokens/new`
(fine-grained) with 5 steps; permissions: Metadata read (required), Contents read (read code), Issues/Pull requests
read & write (only if agents should file or update them); format prefixes `github_pat_`, `ghp_`; header
`Authorization` / `Bearer `; validate: `get_me`.

### 2.3 Browser sign-in for any server (generic OAuth, generalising the M3/M4 Google flow)

Same shape as the Google sign-in already in production: the phone starts, the PC owns PKCE and tokens, the server
only relays a one-time code.

1. App → server `POST …/integrations/:iid/oauth/start` → server makes a 32-byte single-use `state` (Redis, 10 min,
   bound to user, PC, integration, pending request) → PC builds the authorization URL: PKCE S256 verifier kept on
   the PC, `resource` = the MCP server (RFC 8707), scopes = the challenge's `scope`, else the guide's minimal set,
   else none; redirect = `<PUBLIC_API_URL>/integrations/oauth/callback`.
2. The phone opens the URL in the browser; the screen first shows **"You'll sign in at github.com"** (the
   authorization server's host, large).
3. Callback → server checks state (single use, `GETDEL`) and `iss` (RFC 9207, when the AS sends it) → relays the
   code to that PC → PC exchanges it (PKCE), stores tokens in DPAPI, refreshes them itself, never sends them out.
4. Step-up: a later `403 insufficient_scope` shows "GitHub needs more access: <scope>. Sign in again to allow it."

**Client registration** (which `client_id` the PC uses), in order:

1. **Shared Pocket Agent client** from the registry (owner decision §10.1): one OAuth app per provider, registered
   once by the owner, its **client id** shipped with the PC agent. Users register nothing.
2. **Client ID Metadata Document**, if the AS advertises support: Pocket Agent serves
   `https://pocket-agent-api.onrender.com/oauth/client.json` (public client, our callback only).
3. **Dynamic Client Registration** (RFC 7591), if the AS has a `registration_endpoint`; kept per PC and AS.
4. **Client registered on this PC** (advanced, CLI; like today's Google client) — still supported.
5. None possible → "This service supports sign-in, but Pocket Agent can't register with it" + the guided
   credential path.

**The shared GitHub client and its secret.** A secret shipped inside every PC agent is not secret, and keeping it
on the server would mean the server exchanges codes and sees tokens — which the architecture forbids. So the shared
client is a **public client**:

- **Preferred: GitHub device flow** (RFC 8628; GitHub supports it for OAuth apps, needs only the client id). The PC
  requests a device code; the phone shows the one-time code and opens `github.com/login/device`; the user approves;
  the PC polls and stores the token in DPAPI. No redirect, no secret, nothing through the server.
- **Alternative: authorization code + PKCE** with our callback, if GitHub allows it without a secret for this app
  type. Otherwise not used for the shared client.
- **Spike first (phase 0)**: with the owner's new GitHub OAuth app, confirm that (a) device flow works with only the
  client id, (b) the resulting token is accepted by `api.githubcopilot.com/mcp/`, (c) organisation OAuth-app
  restrictions behave as documented (org repos may need the org to approve "Pocket Agent"), (d) which scopes give
  read-only vs write access. If (b) fails, GitHub stays on the guided token until a GitHub App design is reviewed.
- **Revocation**: deleting a GitHub OAuth grant through the API needs the client secret, which the PC doesn't have.
  Sign-out therefore deletes the token on the PC immediately and the app shows "Also remove Pocket Agent at
  github.com/settings/applications" with a link. For providers with an RFC 7009 revocation endpoint usable by
  public clients, the PC revokes automatically.

Google (Gmail) keeps its current per-PC client (M3/M4); a shared Google client can follow the same pattern later.

The existing `/integrations/google/callback` stays as an alias, so Gmail and app 2.7.0 keep working.

### 2.4 User journeys

- **Catalog (GitHub)**: Add → the PC probes → app shows one **Connect GitHub** card: **"Sign in with GitHub"**
  (shared client, device flow: code shown, github.com opens, approve, done) or **"Use a personal access token
  instead"** (guided). No second screen to find.
- **Custom server**: URL → untrusted warning (M5) → probe → **Connected** (none) / **Sign in at <host>** (oauth) /
  **Needs sign-in details** (manual: curated guide for verified hosts; otherwise "Provided by <host>" docs links if
  any, the generic guide, "Set it up on the PC", and — only if the user chooses it — "Add a header value") /
  **Couldn't reach it** (unknown, with retry).
- **Credential setup**: What it is → Where to get it (button opens the official page) → Permissions (each with why)
  → Paste → live format check (no prefix typed, no spaces, plausible length) → **Encrypt and save** → automatic
  **Test** → "Connected · 41 tools" or a recovery card.
- **Recovery**: expired, revoked, wrong permissions, badly formatted → a card in the integration saying what
  happened and the one action that fixes it ("Create a new token" / "Sign in again" / "Allow Issues: read").
- **Status on the list**: "Needs sign-in", "Needs key", "Key expired", never a raw upstream message.

### 2.5 Failures and recovery (one mapping for all servers)

| Upstream signal | `AuthFailure` | Shown | Action |
|---|---|---|---|
| 401 + `invalid_token` / "badly formatted" / "bad credentials" | `rejected` | "<Service> didn't accept this key." | Replace key (guide opens) |
| 401 + `expired` / token-expired | `expired` | "This key or sign-in expired." | Create new / Sign in again |
| 403 + `insufficient_scope` (scope=…) | `insufficient_scope` | "<Service> needs more access: <scopes>." | Sign in again / edit token permissions |
| 403 otherwise | `forbidden` | "Your account can't use this." | Open docs |
| Refresh failed (`invalid_grant`) | `signin_lost` | "Signed out by <Service>." | Sign in again |
| Format check on the phone | `bad_format` | "This doesn't look like a <kind> (it should start with …)." | Fix before sending |

Raw upstream text is kept on the PC's log only (redacted), never as the main message.

### 2.6 UI (Android first, reusable)

New components in `apps/mobile/src/features/integrations/` (web gets the same structure):

- `ConnectionSetupCard` — the one card that drives setup for any connector (states: checking, none, oauth,
  manual, unknown, connected, recovering).
- `CredentialGuideSheet` — sections What / Where (official link button) / Permissions / Paste (live format check)
  / Test; reuses M5 sealing (`sealForPc`), so keys are still encrypted on the phone for the verified PC only.
- `SignInCard` — authorization host shown large, "Sign in with <Service>", scopes in plain words.
- `AuthRecoveryCard` — from `AuthFailure`.
- `ConnectorIcon` (Part B).

Logic stays in `packages/core` (tested there, M5 decision): guide resolution, format checks, failure mapping,
scope wording.

### 2.6.1 Device Flow screen (GitHub and any provider using RFC 8628)

`DeviceSignInSheet`, shown only inside the integration the user is setting up:

- **Trusted domain, large**: "Enter this code at **github.com**". The verification address comes from the PC, but
  the app shows and opens it **only if its host is on the registry's verified list for that provider**
  (`github.com`); any other host → the flow is refused with "Unexpected sign-in address" and nothing opens.
- **The code**: large, monospaced, grouped (`ABCD-1234`), with Copy. Never sent in push notifications, never logged,
  never stored on the server (it travels in the live answer only).
- **Anti-phishing text**: "Only enter this code on github.com, in the page that opens from here. Pocket Agent never
  asks for it by email, chat or phone. If you didn't start this sign-in, tap Cancel." Plus the PC's name: "Signing
  in for <PC name>".
- **Open github.com/login/device** button (browser); the address is the fixed verified one, not free text.
- **Countdown** to the code's expiry (`expires_in`, GitHub 15 min); at expiry: "This code expired" + **Get a new
  code**; the old code is discarded.
- **Polling (on the PC)**: waits `interval` seconds (default 5) between polls; `slow_down` adds 5 s permanently
  for that flow; `authorization_pending` keeps waiting; `access_denied` → "Sign-in was declined" and stop;
  `expired_token` → expired state and stop; any other error → stop with the mapped message. Polling also stops on
  Cancel, on removing the integration, on a new flow for the same integration (only one active per integration),
  and on PC restart. The PC never polls past `expires_in`.
- **Result**: the snapshot reports signed-in (and the account, when the provider exposes it); the sheet closes
  itself with "Signed in to GitHub as <login>"; the token stays on the PC.

Tests (added to §7): host check (verified / lookalike / other host refused), countdown and expiry, `slow_down`
interval growth, `access_denied`, cancel stops polling, second flow replaces the first, restart stops polling, no
code in logs, push or server storage.

### 2.7 Protocol and compatibility

- Mirror gains **new optional fields only**: `connection: { kind, state, host?, signedIn?, account?, guideId?,
  credential?: { name, set, lastFailure? } }` and `icon` (§3). The existing `auth: 'none' | 'google'` and all
  current fields stay exactly as they are, so **app 2.7.0 keeps parsing** (it ignores unknown keys).
- New actions: `probe`, `oauth_start` / `oauth_code` (generic code flow), `oauth_device_start` (returns the user
  code and verification URL; the PC polls by itself and reports through the snapshot), `oauth_cancel`,
  `oauth_signout`; `secret_set` unchanged. `connection.kind` ∈ `none | oauth | manual | unknown`.
- New error codes reach app 2.7.0 as its generic sentence (M5 mapping), never as raw text.
- Server: generic callback + alias; `server.features` gains `integrations.v2`, sent only to PCs ≥ 3.2.0; app shows
  "Update Pocket Agent on this PC" for older PCs, as in M5.

## 3. Part B — connector icons

### 3.1 Sources and priority

1. **Registry match** (§3.3) by catalog template, or by the server's **exact verified host**
   (`api.githubcopilot.com` → GitHub): the official brand icon, light and dark. **Never** by the server's
   `serverInfo.name`, `title`, `description`, `resource_name` or icon content (owner decision §10.2).
2. **`serverInfo.icons`** from `initialize` (MCP: `{ src, mimeType?, sizes?, theme? }`, plus `websiteUrl`,
   `description`), validated (§6.2).
3. **Generic MCP icon** (bundled).

Why the registry wins for known hosts: consistent, reviewed quality, and **no spoofing** — an untrusted custom
server can't show the GitHub logo unless it *is* GitHub's host; a custom server's own icon is always shown with
its "Untrusted" chip. (Open question §9.2 if you prefer metadata first.)

### 3.2 Choosing a variant

Prefer the variant matching the current theme (`theme`), then square sizes ≥ 2× the display size (24 dp list,
40 dp detail → 48/80 px), then raster formats in order PNG, WebP, JPEG; SVG only from the registry. If only the
"wrong" theme exists, draw it on a neutral tile so it stays visible.

### 3.3 Connector registry (`packages/core/src/connectors.ts`)

One reviewed list shared by Android, web and PC:
`{ id, name, hosts[], templates[], icon: { light, dark } (SVG source), brandColor, guide? (§2.2), docs }` —
initial entries **GitHub, Gmail, Slack, Notion, Linear**; **DeepWiki, Google Drive, Discord** only if their
official assets and usage terms are verified (§10.3). Each entry records the asset's source URL, the usage terms
URL, the date checked and the verified hosts; an entry without verified terms ships with the generic icon. Adding a
connector = one reviewed entry + its assets (extensible). Brand use is nominative only (identifying the service).

### 3.4 Validation, delivery and caching (icons are untrusted input)

- The **PC** fetches metadata icons (never the phone or browser directly: no tracking pixels, no IP leaks, one
  validation point), through the SSRF guard; **`https:` only** (server-provided `data:` URIs and every other scheme are
  refused); ≤ 128 KB; content type **and** magic bytes
  must agree (PNG / WebP / JPEG); dimensions ≤ 1024 px read from the header; **no remote SVG** (script/XXE risk).
- Accepted icons are stored **content-addressed** (SHA-256) on the PC; the snapshot carries only
  `icon: { sha256, mimeType, theme?, size }`; the PC uploads the bytes once to the server
  (`PUT /devices/:id/icons/:sha256`, size-capped, hash re-checked); the server serves them at
  `GET /integration-icons/:sha256` with `Cache-Control: immutable`, `X-Content-Type-Options: nosniff`, a fixed
  image `Content-Type` and `Content-Security-Policy: default-src 'none'`.
- Android caches by hash (expo-image disk cache); web by HTTP cache; PC CLI shows the connector name/initial
  (terminal), any PC UI uses the same registry.
- **Registry icons are separate**: reviewed asset files bundled with each client (app, web, PC), never fetched and
  never passed through the metadata-icon path.

## 4. Architecture and reusable pieces

| Layer | New / changed |
|---|---|
| `packages/protocol` | `ConnectionInfo`, `ConnectorIcon`, new actions and error codes (optional fields only) |
| `packages/core` | `connectors.ts` (registry), `connection-guide.ts` (resolve guide, format checks, failure mapping, scope wording), `icon-select.ts` |
| PC agent 3.2.0 | `auth-probe.ts`, `oauth-client.ts` (wraps the SDK; replaces the Google-only code path, Google kept as a registry entry), `icon-fetch.ts`, CLI `mcp oauth client`, `mcp probe` |
| Server | generic `oauth/start` + `oauth/callback` (+ Google alias), client-metadata document, icon store/serve, audit actions |
| App (2.7.x OTA if no native change) | `ConnectionSetupCard`, `CredentialGuideSheet`, `SignInCard`, `AuthRecoveryCard`, `ConnectorIcon`; screens switch to them |
| Web | `ConnectorIcon` + read-only Integrations list per PC with authentication status (same core logic); management later |

`react-native-svg` and `expo-image` are already in app 2.7.0 → the app part can ship as an **OTA**; checked with
the native fingerprint before publishing.

## 5. MCP compatibility

- Protocol versions 2025-06-18 → 2026-07-28 (SDK negotiates); servers without `icons` → registry/generic.
- Servers with OAuth but no usable registration → shared/CIMD/DCR/per-PC client in that order, else the guided
  fallback (§2.3).
- Credentials in custom headers (`X-API-Key: …`) via `custom_header`; **never** query-string keys.
- Legacy SSE servers: same probe over SSE.
- Stdio servers: unchanged (CLI on the PC; credentials as env vars).
- Older PCs (< 3.2.0): app shows current M5 behaviour + "Update Pocket Agent" for the new setup.

## 6. Security

### 6.1 Authentication

| Threat | Mitigation |
|---|---|
| Metadata URLs from a malicious server (SSRF) | All probe/metadata/AS fetches through the M4 SSRF guard (DNS pinning, private ranges, same-origin redirects only) |
| Phishing via a lookalike authorization server | AS host shown large before the browser opens; AS must be `https`; issuer in AS metadata must equal the discovered URL; untrusted servers whose AS host differs from the server's registrable domain get an extra warning |
| Code interception / CSRF | PKCE S256 on the PC; 32-byte single-use state bound to user/PC/integration/request (M4); `iss` check (RFC 9207); exact redirect URI |
| Token misuse across servers | `resource` indicator (RFC 8707); tokens stored per integration; sent only to that server's origin |
| Tokens leaving the PC | DPAPI vault; never in snapshots, logs, audit, server DB (M4 rules, tests extended) |
| Over-broad access | Minimal scopes first; step-up only on `insufficient_scope`; scopes shown in plain words |
| Wrong value pasted | Format checks before sealing; validation call is read-only |
| Dynamic registration abuse | Registrations scoped per PC + AS, revocable; CIMD document only lists our callback |
| Shared client id is public (anyone can show "Pocket Agent" on a consent screen) | Expected for public clients (as with the GitHub CLI); no secret exists to steal; tokens are bound to the user who approves; the app only starts flows the user asked for and shows the exact code to enter |
| Device-code phishing (someone sends the user a code) | The app shows the code only inside the integration the user is setting up, with the PC's name; codes expire (GitHub: 15 min); the PC polls only for its own request |
| A token outliving sign-out on the provider side | Immediate local deletion; automatic RFC 7009 revocation where possible; otherwise a direct link to the provider's app-access page (GitHub) |
| Credential mix-up between PCs | Tokens are per PC and per integration, in that PC's DPAPI vault; nothing is synced; each PC signs in itself |

### 6.2 Icons and links

Untrusted bytes validated on the PC (§3.4); no remote SVG; content-addressed; served with `nosniff` and strict
CSP; links in guides must be `https` and, for server-provided guides, are labelled with their host ("From
example.com"); registry links reviewed in code review.

## 7. Testing

- **Core (Vitest)**: guide resolution per source; format checks (GitHub, Slack, Notion, Linear, generic);
  failure mapping for every upstream signal; icon variant selection; registry host matching (exact, no suffix
  tricks).
- **PC agent** (fixture authorization and MCP servers, as in M4):
  - *Probe*: no auth; 401 + metadata (PKCE / no PKCE / issuer mismatch / private-IP metadata URL / cross-origin
    redirect / non-https AS); **401 without metadata → `manual`, never `api_key`**; 5xx / not MCP → `unknown`.
  - *Client registration*: shared client from the registry; CIMD; DCR (success, refusal, malformed response);
    per-PC CLI client; none available → credential fallback offered; registrations stored per PC + AS and reused.
  - *Flows*: device flow (approve, deny, `slow_down` interval growth, `authorization_pending`, expiry at
    `expires_in`, cancel / remove / restart / second flow stop polling, verification host not verified → refused,
    no device or user code in logs); authorization code + PKCE (state, `iss`, wrong verifier).
  - *Refresh*: scheduled and on 401; rotated refresh tokens saved atomically; two concurrent calls → one refresh;
    refresh failure (`invalid_grant`) → `signin_lost` without retry storms; PC restart mid-refresh.
  - *Revocation*: RFC 7009 when available (success / failure still deletes locally); GitHub path deletes locally
    and returns the settings link; no token remains in the vault after sign-out.
  - *Per-PC storage*: two PC homes sign in separately; one's tokens never readable by the other; vault reset;
    tokens never in snapshots, logs, audit, errors ("no secrets" tests extended to OAuth and device codes).
  - *Icons*: `https:` accepted; `data:`, `http:` and other schemes refused; oversize, wrong magic bytes, SVG,
    cross-origin redirects, private addresses, hash mismatch refused.
- **Server**: generic callback (state binding, single use, expiry, `iss`), alias compatibility, icon upload/serve
  headers and hash check; app 2.7.0 response parsing with the new optional fields.
- **Live** (owner's phone, test PC, production): "Sign in with GitHub" through the shared client (device flow), then
  sign-out and re-sign-in; the guided fine-grained PAT path; a refresh after token expiry where the provider issues
  expiring tokens; DeepWiki (none); one key-based server; expired/revoked token recovery;
  icons for GitHub/Gmail/DeepWiki in light and dark.
- **Compatibility matrix**: app 2.7.0 × (PC 3.1.0, PC 3.2.0) × new server; new app × PC 3.1.0 (shows today's M5
  behaviour + "Update Pocket Agent"); PC 3.1.0 × new server (no `integrations.v2` announced, nothing breaks);
  Gmail sign-in through the old `/integrations/google/callback` alias; snapshots with the new optional fields
  parsed by the 2.7.0 schema; web dashboard with PCs on both versions.

## 8. Phases and release order (each phase reported; releases need approval)

0. **Spike, code-free** (approved; starts after the owner registers the GitHub OAuth app and sends the client id):
   (a) device flow works with the client id only; (b) the resulting token is accepted by GitHub's MCP server;
   (c) organisation repository access and OAuth-app approval restrictions; (d) the minimum scopes for read-only and
   for write use; (e) the guided fine-grained PAT fallback works (format, permissions, test call). Throwaway scripts
   outside the repo only; results reported; **phase 1 needs separate approval**.
1. **Core + protocol**: registry, guides, failure mapping, icon selection, schemas (optional fields).
2. **PC agent 3.2.0**: probe, generic OAuth client, credential validation, icon fetch/upload, CLI.
3. **Server**: generic OAuth start/callback + alias, client-metadata document, icon store, feature flag.
4. **App (2.7.x)**: new cards/sheets/icons; works against 3.1.0 PCs with today's behaviour.
4b. **Web**: connector icons and read-only authentication status.
5. Tests + live run; then release in this order: **server → PC agent 3.2.0 (npm) → app OTA → web** (rollback per
   component as in M4/M5).

## 9. Remaining questions

1. The **GitHub OAuth app** must be created by you (Pocket Agent's GitHub account or org): name "Pocket Agent",
   homepage the web dashboard, callback `https://pocket-agent-api.onrender.com/integrations/oauth/callback`,
   **"Enable Device Flow" ticked**. Only the client id is needed by us; the secret is not used (keep it private, or
   don't generate one). I'll give exact steps when phase 0 starts.
2. If the phase-0 spike shows GitHub's MCP server rejects tokens from a third-party OAuth app, GitHub stays on the
   guided token and a GitHub App design comes back for review.

## 10. Owner decisions on revision 1 (2026-12-07)

1. **GitHub OAuth**: approved; **one shared Pocket Agent OAuth client**, users register nothing; guided personal
   access token kept as the fallback. Designed as a public client with device flow (§2.3).
2. **Icon priority**: official brand registry for **verified hosts/templates** → `serverInfo.icons` → generic.
   Server-provided names or branding never cause a brand match.
3. **Registry**: GitHub, Gmail, Slack, Notion, Linear; DeepWiki, Google Drive, Discord if official assets and usage
   terms are verified; extensible.
4. **Web dashboard**: connector icons and authentication status in this milestone; full web management later if it
   adds significant scope; architecture ready for it.
5. **Unknown servers' documentation**: shown, labelled **"Provided by <host>"**, https and existing security rules
   applied; never presented as official.
6. **401 without OAuth metadata** = needs manual authentication/configuration (`manual`), not proof of an API key;
   curated guide or safe fallback.
7. **Testing emphasis**: OAuth registration, token refresh, revocation, PC-specific credential storage and backward
   compatibility tested thoroughly (§7).

## 11. Phase 0 results and decisions (2026-12-07)

Spike (code-free, scripts outside the repo, deleted after): shared GitHub OAuth app `Ov23liGmlD0bNsXESjNp`
(device flow on, no secret). Device flow works with the client id only (verification host `github.com`, 15 min
code, 5 s interval). Tokens `gho_…`, 8 h, with a refresh token (~182 days); **refresh works without a client
secret and rotates the refresh token** (the PC saves both atomically). GitHub's MCP server accepts the tokens.
Without scopes only `get_me` works; every repository tool answers `403` with `WWW-Authenticate: Bearer
error="insufficient_scope", scope="repo"` (the MCP step-up signal). OAuth-app scopes have no read-only private
access: `repo` = read/write on all private repositories. Revoking through GitHub's API needs the client secret
(404 without). Malformed tokens (too short, "Bearer " typed by the user) → `400 invalid_token` "badly formatted";
invalid or revoked → `401 invalid_token`. GitHub's `serverInfo.icons` are two `data:` PNGs (light, dark).
Organisation restrictions and a fine-grained PAT were not tested (owner has no organisation; owner chose to skip).

Owner approved starting implementation on 2026-12-07 (Phase 1 onward, reported per phase; commits, deploys and
publishing each need separate approval), with these decisions:

1. **Icons**: server-provided icons may be `https:` **or `data:` with image/png, image/webp or image/jpeg** (same
   size, magic-byte and dimension checks; no SVG in any form). Supersedes the https-only rule in §3.4/§7.
2. **GitHub sign-in** requests `repo` and says so plainly ("access to all your repositories; changes still ask
   you first"); **"Limit to specific repositories"** leads to the guided fine-grained PAT. `read:org` only when
   the user wants organisation repositories.
3. **Sign-out** deletes the token on the PC at once and links to `github.com/settings/applications`.
