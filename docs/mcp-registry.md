# MCP connector registry

The registry is one reviewed list of every MCP service and local program Pocket Agent knows. It lives in `packages/core/src/mcp-registry.ts`, and brand marks live in `connector-brands.ts`.

The server, the PC and the app all read the same list:
- the app catalog: `catalogV1` and `catalogV2` in `mcp-catalog.ts`;
- the PC templates: `apps/local-agent/src/integrations/catalog.ts`;
- the older lookups: `CONNECTORS`, `connectorFor`, `PROVIDER_CAPABILITIES`, `PROVIDER_READ_TOOLS`, `sharedSignInFor` and `credentialGuideFor`.

A service is matched **only** by a catalog template or an exact, verified MCP host. Names, icons or metadata a server reports are never used to decide what it is.

## Adding or changing a connector

1. **Verify how it signs in, live and without credentials.** Check its Protected Resource Metadata, authorization server metadata, DCR, CIMD and device flow. Record the result in the pull request (D9: nothing is listed before this check).
2. **Add one `ConnectorDefinition` entry:**
   - `id`: a stable provider key, never reused.
   - `kind`: `service`, or `local` for a program on the PC.
   - `release`: start as `planned`. A milestone turns it `active`; planned entries are invisible to every existing lookup.
   - `match`: exact lower-case hosts with no port, and its templates.
   - `auth`: strategies in order. OAuth comes first and the key (`manual`) last, or the key is marked `unsupported` with a reason. See below.
   - `capabilities`, `tools.read`: account handling, and which tools only read.
   - `catalog` and `template`: only if it appears in the app's catalog.
     - Catalog v1 can list only `gmail`, `github`, `filesystem` and `remote`, because installed apps parse that fixed list.
     - New entries are `since: 2`, with a server switch (`flag`) and a minimum PC `agentVersion`.
3. **Brand mark:** only with a recorded source, terms and check date in `connector-brands.ts`. Otherwise `icon: null`.
4. **`validateRegistry()` must report no problems**, enforced by tests.
5. **Scopes: least privilege.** Required scopes must cover every tool the connector offers. Record the provider's own per-tool metadata as a test fixture, as `test/fixtures/google-calendar-auth.json` does for Calendar.

### Auth strategies (in order of preference)

| Strategy | Meaning | Rules |
|---|---|---|
| `managed` | Pocket Agent's own app for the provider (Google), through the server's broker | Only on the connector's own exact hosts. Needs required scopes. Only on PCs with OS-level secure storage (`managedOAuthSupported`: Windows today). |
| `shared` | A public client shared by all users (GitHub's device flow) | The connector's `sharedSignIn` holds the client and endpoints. Verification hosts are checked. |
| `discover` | The MCP authorization spec: Protected Resource Metadata, then the authorization server, then a client | The client comes from CIMD (only when enabled and advertised), else DCR, else none. |
| `manual` | A pasted key or token (always last) | `unsupported` with a reason when the service can't accept one (Google: tokens expire hourly). |
| `none` | No sign-in (programs on the PC) | Must be the only strategy. |

**Reserved issuers.** An issuer that belongs to a managed provider (`accounts.google.com`) is never used through discovery on any other host (`provider_reserved`). Pocket Agent's Google app only ever signs in to Google's own servers.

## Authentication challenges (every request)

A 200 at `initialize` only means that request didn't need sign-in.
- **Probe without side effects:** `initialize`, then `tools/list`, then the well-known Protected Resource Metadata. The probe **never calls a tool**.
- **Provisional:** a server that answers without sign-in is "no sign-in detected yet" (`connected_unverified`) until a tool call succeeds without credentials.
- **A challenge** is any 401 on any request (`initialize`, `tools/list`, `tools/call`, the stream, others), or a 403 with `insufficient_scope`. Use `classifyChallenge`; `resource_metadata` is used only if it's https and same-origin.
- **What a challenge does** (`nextAuthState`):
  - with OAuth credentials: refresh once, then sign in again;
  - with a key: key rejected;
  - with no credentials: re-discover, at most once per connection per 10 minutes;
  - on `insufficient_scope`: step up only within the registry's allowlist (the connector's required + optional scopes). Required scopes are always kept, and requested scopes outside the allowlist are dropped. Scopes a server asks for are untrusted. **Without an applicable registry allowlist (an unknown connector, or a strategy without a scope set), the result is `step_up_refused` with no scopes**; the server's list is never requested.
- **Sticky:** after the first challenge, a server is never treated as needing no sign-in again (`stickyProbeKind`).

## Browser sign-in: bound completion (mandatory for M8.4 and M8.5)

The threat model and tests are in the M8.1 security addendum v3. The pure rules are in `packages/core/src/oauth-completion.ts`. The server enforcement is in `apps/api/src/integrations/oauth-binding.ts`.

**Mandatory gates.** Approval of an M8.1 step is **not** approval of the OAuth runtime.

1. **Launch link.**
   - The app never receives a provider's consent URL; it gets a one-time Pocket Agent launch link (60 s).
   - The launch sets the browser-binding cookie `__Host-pa_oauth` (`Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`, no `Domain`), then redirects to the provider.
2. **The callback (C2) refuses a missing or mismatched cookie before storing anything.** Then it stores the code under a single-use handle (120 s), shows the destination disclosure page, and redirects only to the fixed server-side return URL. The response carries no code, plus `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
3. **Completion (K1–K4)** requires all of:
   - K1: the starting user's session;
   - K2: the app's completion secret, matching its stored SHA-256;
   - K3: the unused, unexpired handle, consumed by **any** attempt;
   - K4: a PC still owned by that user and not revoked.

   Only then is the code relayed to the PC. The managed exchange ticket is created at completion, not at the callback.
4. **The server enforces C2 and K1–K4 itself.** It never trusts the app or the PC to have checked them. Hash comparisons use `hashesEqual` (Node `crypto.timingSafeEqual` on equal-length 32-byte buffers). Shared core code never claims to be constant-time.
5. **Nothing leaks.** Launch links, cookies, codes, handles and secrets must never appear in logs, audit records, events, mirrors, analytics, referrer headers or third-party resources. The callback and disclosure pages load no third-party scripts, fonts or images.
6. **Release gate.** A switched catalog connector is never listed while `OAUTH_BOUND_COMPLETION_REQUIRED` is off (`catalogV2`, tested). Turn it on only after the app update has reached the owner's devices.
7. **Acceptance tests T1–T10 of the addendum** are required for M8.4 and M8.5, run for managed Google, a custom Google client and standard MCP OAuth. They include the forwarded-consent-URL attack (T1).

**Residual risk (accepted, documented):** a victim who receives a forwarded launch link, confirms a disclosure page naming a stranger's Pocket Agent account, and then copies the final URL back. Device-flow sign-ins (GitHub) keep the inherent forwarding risk of RFC 8628, reduced by in-app account confirmation.

## Catalog versions

- **Catalog v1** (default): the fixed template list. It is byte-identical to what apps received before the registry (golden test `apps/api/test/catalog.test.ts`).
- **Catalog v2** (`GET …/integrations?catalog=2`): every listed, active connector the PC can add, whose switch is on and **while bound completion is required**. Each entry has its `connector` and an auth summary (kinds only: never scopes, endpoints or secrets).

## Review checklist

- [ ] Sign-in verified live; the fixture is recorded if scopes are involved.
- [ ] Exact hosts only; no lookalike or wildcard.
- [ ] Strategy order: OAuth first, key last (or unsupported with a reason); `none` alone.
- [ ] Least-privilege scopes cover every tool; no step-up beyond them.
- [ ] Catalog v2 only (new templates), with a switch and a minimum PC version.
- [ ] Brand asset recorded, or `icon: null`.
- [ ] `validateRegistry()` is clean; all golden tests pass unchanged.
