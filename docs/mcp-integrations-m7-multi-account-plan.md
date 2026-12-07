# Pocket Agent — Milestone 7: several accounts per MCP integration (plan)

Status: **revision 2.2 (2026-12-07). M7.1 committed locally (not pushed or deployed, §15). M7.2 built and tested locally, not committed or published (§16). M7.3 built and committed locally (§17), not released; phone verification waits for the release steps.**
Builds on: [mcp-integrations.md](mcp-integrations.md) (M1–M3), [mcp-integrations-ui-plan.md](mcp-integrations-ui-plan.md)
(M4/M5), [mcp-integrations-m5-plan.md](mcp-integrations-m5-plan.md), [mcp-integrations-m6-plan.md](mcp-integrations-m6-plan.md).

Goal: one provider (Gmail, GitHub, Slack, Notion, a custom remote server, Filesystem) → several **connections**, each
with its own credentials, sign-in state, tool permissions, status and errors; one card per provider in the app; agents
that can tell the accounts apart; a per-provider default account for reading; approvals that always show which
account acts.

## 0. Owner decisions

| # | Decision (2026-12-07) |
|---|---|
| D1 | Flat records grouped by provider (§2). |
| D2 | Agents see label + email/login (§8). |
| D3 | Tapping a provider card always opens the provider screen. |
| D4 | Connection ids: immutable, globally unique (UUIDv7), never reused; labels and emails separate from ids (§3.1). |
| D5 | Unfinished setup: removed after 24 h; never available to agents; cleanup correct even if the PC was offline (§4.4). |
| D6 | Duplicates rejected by provider-specific **verified** account identity, never by email or label (§4.3). |
| D7 | Labels of PC-created (CLI) connections are read-only in the app. |
| D8 | New connections start with safe defaults; one-time copy from another account during setup, no ongoing sync; sensitive tools always Ask (or Off), never Allow (§4.6). |
| D9 | Lock-screen notifications show the account label only, never the email (§5.2). |
| D10 | Per-provider default account for **read-only** operations, added now (§8.3). |
| D11 | Rollout: server → PC agent 3.4.0 → app OTA for compatible 2.7.0 installs, each stage gated and reversible (§11, §14). |

---

## 1. What exists today (inspected 2026-12-07, main @ 7dca69e)

### 1.1 The PC already stores independent instances

Every record in `integrations.json` (`apps/local-agent/src/integrations/config.ts`) is already independent:

| Already per record (`IntegrationConfig.id`) | Where |
|---|---|
| Credentials: secrets, Google tokens, generic OAuth tokens | `vault.ts` → `integrations[id]` |
| Upstream MCP client, status, back-off, token refresh | `upstream.ts` (one client per id) |
| Tool policy `allow/ask/off`, fingerprints, changed tools | `config.tools`, `fingerprints`, `changedTools` |
| Agents allowed | `config.agents` |
| Pending browser / device sign-in | `signIns`, `devices`, `codes` keyed by id; Redis `oauth-pending:<device>:<id>` |
| Agent-facing MCP server | `pa_<id>` → tools `mcp__pa_<id>__<tool>` (`agent-servers.ts`) |
| Approval preview | `IntegrationPreview.integration` = id |

### 1.2 Limitations

1. No grouping: the app shows one card per record.
2. No label, no verified account subject: Google keeps only `email`, shared OAuth keeps `account` (GitHub login). The
   same account can be connected twice.
3. `add {template:'gmail'}` always builds id `gmail`; a second add fails with `exists`.
4. Google consent uses `prompt=consent` only (no account chooser); GitHub device flow uses whatever account the browser
   is signed in to.
5. Bridge `serverInfo`/`instructions` are identical for every Gmail record; agents can't tell accounts apart.
6. Approvals and pushes say "Gmail", not which account.
7. `ifRevision` is PC-wide: a change on one integration makes a pending change on another `stale`.
8. Generic OAuth sign-out revokes tokens; with the same account connected twice, one sign-out would kill both.
9. No capability metadata; the app hard-codes template behaviour.
10. Ids are human-chosen slugs (`gmail`), reusable after removal.

---

## 2. Model: flat connections + provider grouping (D1)

```text
Provider (registry entry, packages/core)             ← one card in the app; default account lives here
 └─ Connection = one IntegrationConfig record          ← own credentials, upstream, policy, status
      connectionId  (UUIDv7, canonical, immutable)     ← protocol, routes, approvals, audit, defaults
      handle        (`id` field, immutable, random)    ← vault key + agent-facing server name pa_<handle>
      label ("Work"), identity (verified subject, display email/login)
```

One record per connection keeps credentials where they are, lets a rolled-back PC (3.3.x) keep running every
account, and lets app 2.7.0 (before the OTA) work with N records. Grouping is a pure function in `packages/core`
(`groupConnections`).

---

## 3. Data model and protocol

### 3.1 Identifiers (D4)

| Name | Form | Used for | Changes? |
|---|---|---|---|
| `connectionId` | UUIDv7 (36 chars, CSPRNG; the same kind the server already uses for its rows) | Canonical id: app ↔ server ↔ PC requests, routes, approvals, audit, Redis sign-in keys, defaults, duplicate records | Never. Never reused. |
| `id` (the **handle**) | New: `<provider slug ≤ 8>_<8 chars Crockford base32 from CSPRNG>`, e.g. `gmail_7k2m9q4x`. Legacy: unchanged (`gmail`, `github`). | Vault key; agent-facing MCP server name `pa_<handle>` | Never. Never reused. |
| `label` | 1–40 chars, user text | Display only | Yes |
| identity display | email / login / workspace name | Display only | Follows the account |

Why two ids: agents need a short server name (tool names are capped at 64 characters: `mcp__pa_` 8 + handle 17 + `__`
2 = 27, leaving 37 for the tool name; a 36-char UUID would leave 18, too few for Gmail's 29-char tools). The handle
is random, immutable and never reused, but it is **only a routing alias**; everything that identifies a connection
across PC, server and app uses `connectionId`. Neither contains the label, email or anything about the account.

**Never reused:** the PC keeps `retired: { connectionIds: string[], handles: string[] }` in `integrations.json`.
A new id or handle that matches a live or retired value is regenerated (collisions are already negligible at 122 / 40
random bits; the list makes "never" a guarantee). Retired entries are kept indefinitely (≈ 60 bytes each).

Legacy records keep their handle (`gmail`) so running chats, agent permission rules and policies don't change; they
get a fresh `connectionId` at migration.

### 3.2 PC file `integrations.json` (additive; `version` stays 1)

Per record (new optional fields):

| Field | Meaning |
|---|---|
| `connectionId` | §3.1 |
| `provider` | Registry connector id (`gmail`, `github`, `slack`, …), `remote:<host>` for custom servers, `filesystem`. |
| `label` | §3.1; unique per provider on the PC (case-insensitive). |
| `connectionRevision` | Increases on every change to this record (§5.3). |
| `setup` | `{ state: 'pending' \| 'complete', createdAt, expiresAt }` (§4.4). |
| `lastOkAt` | Last successful connection or test. |
| `copiedFrom` | `{ connectionId, at }` — audit only, written once by the setup copy; never read for sync (§4.6). |

File-level (new optional fields):

| Field | Meaning |
|---|---|
| `retired` | §3.1 |
| `defaults` | `Record<provider, connectionId>` — default account for reading (§8.3). |
| `defaultsRevision` | Increases when `defaults` changes (compare-and-set from the phone). |

Rollback backup (3.4.0+ only): two HMAC-checked slots `integration-meta.{a,b}.json` plus the DPAPI file
`integration-identities.vault`, so a re-upgrade after a rollback restores what 3.3.x dropped, only where record and
account continuity are proven (§9.5).

### 3.3 Vault (`integrations.vault`, keyed by handle as today)

Per record, next to the existing tokens/secrets:

```ts
identity?: {
  scheme: 'oidc' | 'github' | 'registry' | 'credential' | 'folders' | 'none';
  subjectKey: string;        // HMAC-SHA256(identityKey, provider | scheme | issuer | subject) — duplicate checks
  display: string | null;    // email / login / workspace — shown, never compared
  verifiedAt: string;
}
```

Vault-level: `identityKey` (32 random bytes, created once). The raw subject (`sub`, GitHub user id, token) is never
stored, sent, logged or compared outside this HMAC. Shared non-account resources stay PC-wide: the Google OAuth client,
the GitHub shared client id, dynamic client registrations per issuer.

### 3.4 Protocol (`packages/protocol/src/integrations.ts`) — additive and optional

**Mirror (`IntegrationMirror`) gains:** `connectionId`, `provider`, `label`, `identity: { display, kind, verified }`,
`setup: { state, expiresAt }`, `connectionRevision`, `lastOkAt`, `isDefault`.
`name` becomes the composed display name (`"Gmail · Work"`) for any connection that has a label, so app 2.7.0
(pre-OTA) and the web show distinguishable rows with no code change.

**Snapshot (`IntegrationsSnapshotPayload`) gains:** `defaults`, `defaultsRevision`.

**Requests:**
- Every per-connection action gains `connectionId?` (UUID). PCs ≥ 3.4.0 resolve by `connectionId`; if
  `integrationId` is also present it must name the same record, else `invalid`. Old PCs get `integrationId` only (the
  server translates, §5.1).
- `add` / `add_remote` + `connection?: { label?: string }` → create a new **pending** connection with fresh ids.
  Without `connection` the old behaviour stays (`exists`), so old apps never create duplicates.
- `update` + `label?` (refused `cli_only` for `origin:'cli'`, D7).
- `copy_policies { connectionId, fromConnectionId }` — allowed only while the target is pending (§4.6).
- `complete_setup { connectionId, label }` — marks setup complete (§4.4).
- `set_default { provider, connectionId: uuid | null, ifDefaultsRevision }` (no handle: PC 3.4.0 resolves it).
- `IntegrationRequestPayload` + `ifConnectionRevision?` (§5.3).

**New error codes:** `duplicate_account`, `account_mismatch`, `label_taken`, `setup_expired`, `setup_incomplete`.

**Approval preview (`IntegrationPreview`) gains** `connection?: { label: string|null; identity: string|null;
isDefault: boolean; providerConnections: number }`; `integrationName` is composed (`"Gmail · Work"`) so old apps show
the label too.

**Catalog** (`IntegrationsResponse.catalog[]`) gains `capabilities` (§7).

**Feature flag** `integrations.v3`, announced to PCs ≥ 3.4.0 (`INTEGRATIONS_V3_AGENT_VERSION`). The server sends
v3 actions/fields only to PCs that received the flag.

### 3.5 Server database

**No Prisma migration.** The mirror stays in the `Device.integrations` JSON (validated by the protocol schema). Redis
sign-in keys change from `oauth-pending:<device>:<handle>` to `…:<connectionId>` for v3 PCs (10-minute TTL keys, no
data migration). Audit metadata adds `connectionId` and `label`, never the email.

---

## 4. PC agent (Local Agent 3.4.0)

### 4.1 Migration on start (idempotent, before the gateway loads)
For each record without `connectionId`: assign UUIDv7, `provider` from `template` / connector host, `label` null,
`setup.state:'complete'`, `connectionRevision:0`. Back up the original once as `integrations.json.pre-3.4`. Write the
sidecar. **Never creates, merges or deletes records; never touches the vault's tokens.** Identity is backfilled lazily
(§4.3) — no re-sign-in forced. Records that 3.3.x rewrote after a rollback are re-matched to the sidecar by handle.

### 4.2 Add a connection
`add {connection}` → new record with fresh `connectionId` + handle, `setup.state:'pending'`,
`expiresAt = createdAt + 24 h`, default tool policy (§4.6). Sign-in then runs as today on that record.

### 4.3 Verified identity and duplicates (D6)

After **every** credential is obtained (sign-in, reconnect, token pasted):

| Provider / scheme | Verified subject | Display |
|---|---|---|
| Google (Gmail, later Drive…) — `oidc` | ID token from Google's token endpoint over TLS: `iss` = accounts.google.com, `aud` = this PC's client id, unexpired → `sub` (`openid email` are already requested) | `email` |
| GitHub (device flow or token) — `github` | `GET https://api.github.com/user` with the new token → numeric `id` (logins can be renamed; never compared) | `login` |
| Other OAuth with OIDC — `oidc` | ID token `iss` + `sub` (same checks) | `email`/`preferred_username` |
| Registry providers with an identity call — `registry` | Defined per connector, e.g. Slack `auth.test` → `team_id` + `user_id`; Notion `users/me` → workspace + owner user id | workspace / name |
| Token-only servers without identity — `credential` | HMAC of the credential itself (same token pasted twice = duplicate). Shown as "Account not verified". | label only |
| Filesystem — `folders` | Sorted set of canonical real paths | folder list |

Rules:
- **Duplicate** = same `subjectKey` on another live connection **of the same provider** (the same Google account may
  be both a Gmail and a Drive connection). → `duplicate_account` ("already connected as *Personal*"); the new tokens
  are **discarded without revoking** (revoking would end the existing connection's grant); the pending record stays
  so the user can sign in with another account.
- **Reconnect** must return the same subject: a different account signing in to *Work* → `account_mismatch`, tokens
  discarded, Work unchanged. A connection can never silently turn into another account.
- **Lazy backfill for existing connections:** Google refresh responses carry an ID token → subject filled at next
  refresh; GitHub → `/user` at next connect. Until filled, a new connection of that provider triggers the backfill
  first; if it can't be done (offline/needs auth), the add is refused with `setup_incomplete` ("reconnect *X* first so
  duplicates can be checked") rather than risking a duplicate.
- Email, login and label are never used to decide duplicates.

### 4.4 Pending setup and the 24-hour cleanup (D5)
- `setup.state` becomes `complete` only via `complete_setup` after: credentials present (if the provider needs any),
  identity verified, label set. Connections with no sign-in (e.g. a public remote server) complete at once.
- **Never available to agents**, enforced three times: `forChat` skips pending records (no `pa_` server offered);
  the gateway refuses `tools/list` / `tools/call` for a pending record even if a bridge for it is somehow started;
  the chat context note never lists them.
- **Cleanup runs on the PC, which is the source of truth:** at agent start *before* the gateway loads and before the
  first snapshot, then hourly. Anything with `now > expiresAt` is removed with its vault entry, any running sign-in is
  cancelled, its ids go to `retired`. A PC that was off for days therefore cleans up on its first start, before
  anything can use the record.
- **Late completions are refused:** a sign-in code or device approval arriving after `expiresAt` → `setup_expired`,
  tokens discarded (and revoked best-effort, which is safe because a pending record's identity is unique, §4.3).
- **Server side while the PC is offline:** the mirror carries `setup.expiresAt`; past it the server hides the record
  from `GET` and refuses every action on it with `setup_expired` (410) before anything reaches the PC. Pending
  records (not expired) are listed only for apps that ask with `?include=pending`, so older apps never show them.
  The server never edits the PC's data.
- Clock: `expiresAt` is set and checked by the PC's own clock; the server's check is display-only, so skew can only
  hide a record early, never keep it alive.

### 4.5 Scoped sign-out / remove
Sign-out deletes only that record's tokens (state `needs_auth`, policies kept). Remove deletes the record and its
vault entry, retires its ids, cancels its sign-ins, and clears it as default (§8.3). Tests prove other connections'
vault bytes, policies and live upstream are untouched.

### 4.6 Permissions for a new connection (D8)
- **Defaults:** the same rules as today's first connection, which are already safe: sensitive tools Ask; read-only
  (annotation or registry read list) Allow on trusted registry providers; everything else Ask; untrusted remote
  servers: everything Ask.
- **Copy once:** `copy_policies` is accepted only while the target is pending; it copies tool policies for tool names
  both have, then clamps: sensitive in the target + `allow` → `ask`; `off` stays `off`. Agents list is copied too.
  It records `copiedFrom` for audit and creates **no link** — later changes to either account never affect the other.
- **Sensitive tools:** Ask or Off only, never Allow (existing rule, enforced at set time and at load time).

### 4.7 Also in 3.4.0
`select_account` in Google consent; agent naming and context (§8); approval preview account fields and `From`;
snapshot de-duplication of tool descriptions per provider; CLI: `mcp add <template> --label`, `mcp label`,
`mcp default <provider> <label|none>`, `mcp list` grouped.

---

## 5. Server API

### 5.1 Routes
`:iid` accepts a `connectionId` (UUID) or a legacy handle. The server looks it up in the stored mirror and sends
`connectionId` to v3 PCs, `integrationId` (handle) to older PCs.

| Route | Change |
|---|---|
| `POST /devices/:id/integrations` | `connection: { label? }` → add another account; `not_supported` for PCs without `integrations.v3`. |
| `PATCH /devices/:id/integrations/:iid` | `label`, `ifConnectionRevision`. |
| `POST …/:iid/copy-policies`, `POST …/:iid/complete` | New, v3 only, pending connections only. |
| `PUT /devices/:id/integration-defaults/:provider` | `{ connectionId | null, ifDefaultsRevision }`, v3 only. |
| Existing delete / sign-out / secrets / test / probe / oauth / google routes | Same paths; forward `ifConnectionRevision`; refuse expired pending (`setup_expired`). |

### 5.2 Notifications and audit (D9)
- **Push / lock screen:** `Wants to send an email with Gmail · Work` — label only. If a connection has no label yet,
  the provider name only ("with Gmail"), never the identity. A test asserts no `@` from any identity appears in any
  push body/title for integration approvals.
- **In app:** label + email/login, `From` for email actions.
- **Audit:** connection id, label, action; never email, arguments or previews.

### 5.3 Revisions and idempotency per connection
- `ifConnectionRevision` is compared with that record's `connectionRevision`; changes to *Personal* never stale a
  pending change on *Work*. Two concurrent changes to the same connection → exactly one `stale`.
- Defaults use `ifDefaultsRevision` (compare-and-set).
- Old apps' PC-wide `ifRevision` is still honoured.
- `requestId` replay log (PC, 24 h) unchanged; Redis sign-in state per `(device, connectionId)`, so sign-ins on two
  accounts can run at the same time.

---

## 6. App (OTA on 2.7.0) and web

```text
MCP tab → PC card → Providers list (one card per provider)
                     └─ Provider screen  /devices/[id]/integrations/p/[provider]   (always, D3)
                          ├─ Default for reading: Personal ▸
                          ├─ Connection rows → Connection screen  /devices/[id]/integrations/[connectionId]
                          └─ + Add another <noun>
```

- **Providers list:** icon, name, "3 accounts" / "2 folder sets", worst status wins, PC badge if any connection is
  CLI-managed. Pending connections don't count.
- **Provider screen:** rows `Label — identity — status`; "Default" tag; pending rows "Finish setup (expires in 5 h)".
  "Add another…" hidden when the capability is off or the PC lacks v3 ("Update the PC agent to add more accounts").
- **Add flow:** explain → sign in (Google chooser / "sign in to the GitHub account you want first") → "Signed in as
  …" (verified) or the duplicate message → label (chips Personal / Work / College / custom) → permissions: defaults
  or "Copy from Personal (one time)" with sensitive tools shown fixed at Ask → done (`complete_setup`). Leaving
  midway keeps it pending; it disappears after 24 h.
- **Connection screen:** identity, label (read-only with "Managed on the PC" for CLI connections), status, Test, last
  successful connection, tools Allowed / Ask first / Off, Make default for reading, Reconnect (same account
  required), Sign out, Remove ("Remove Work? Personal stays connected.").
- **Approval card:** "Account: Work · abhijeet.work@gmail.com", `From` for email, and "Default account" when the agent
  used the default.
- **Web** (read-only): same grouping.

---

## 7. Provider capability metadata

In the connector registry (`packages/core/src/connectors.ts`), shared by app, web, server and PC:

```ts
connections: {
  multiple: boolean;                      // supportsMultipleConnections
  identity: 'oidc' | 'github' | 'registry' | 'credential' | 'folders' | 'none';  // how it is verified
  reconnect: boolean;                     // supportsReconnect
  independentPermissions: true;           // always, in this design
  defaultForReading: boolean;             // offer a default account
  readOnlyTools?: readonly string[];      // registry list on top of readOnlyHint (e.g. Gmail search_threads, get_thread, list_labels…)
  noun: { one: string; many: string };    // account / workspace / folder set / server
  addFromPhone: boolean;
}
```

| Provider | multiple | identity | noun | default for reading | from phone |
|---|---|---|---|---|---|
| Gmail | ✔ | oidc (Google) | account | ✔ | ✔ |
| GitHub | ✔ | github (user id) | account | ✔ | ✔ |
| Slack / Notion (when added) | ✔ | registry | workspace / account | ✔ | ✔ |
| Custom remote | ✔ | oidc if offered, else credential, else none | server | ✔ | ✔ |
| Filesystem | ✔ | folders | folder set | ✖ | ✖ (PC only) |

Unknown providers: `multiple: true, identity: 'none', noun: connection, defaultForReading: false`.

---

## 8. Agent account selection and routing

### 8.1 Routing
`pa_<handle>` → `mcp__pa_<handle>__<tool>`; the PC maps handle → `connectionId` → credentials. Labels and emails are
never part of routing. The M3 checks (session reference, agent, integration) are unchanged; pending records are
refused (§4.4).

### 8.2 What the agent sees (all six agents)
1. **Server title / instructions** per connection: `Gmail — account "Work" (abhijeet.work@gmail.com). Other Gmail
   accounts here: pa_gmail ("Personal", default for reading), pa_gmail_k3… ("College").`
2. **Tool description prefix** (bridge only; upstream fingerprints unaffected): `[Gmail · Work ·
   abhijeet.work@gmail.com]`. Every agent reads tool descriptions, even those that ignore server instructions.
3. **Chat context note** (the channel 2.22.0 uses for "the user is on their phone"), when a provider has ≥ 2 complete
   connections: the account map, the defaults, and the rules in §8.3.
4. **Results say which account answered:** for providers with ≥ 2 connections, the gateway appends one text block
   `(Gmail account: Work)` to tool results (structured content untouched), so the agent can tell the user.

### 8.3 Default account for reading (D10)
- Stored on the PC per provider (`defaults`); set from the phone or CLI; must be a complete connection. Removing,
  signing out or expiring the default clears it — another account is **never** promoted automatically.
- With exactly one complete connection there's no ambiguity: it's used and named.
- Agent rules (context note + instructions):
  - No account named → **read-only** tools may use the provider's default; say which account was used.
  - No default, or the request is ambiguous ("my other email") → ask the user.
  - "All accounts" → call each account's read-only tools.
  - Anything that isn't read-only → never use the default implicitly; the user must name the account, otherwise ask.
- "Read-only" = `readOnlyHint` from a trusted provider or the registry read list; untrusted servers' hints aren't
  believed (same as today's policy rule).

### 8.4 What is enforced vs. instructed
- **Instructed (model behaviour, tested per agent, not guaranteed):** picking the account the user meant, asking when
  ambiguous, using the default only for reads, fanning out for "all".
- **Enforced in code:**
  - Sensitive tools are Ask or Off on every connection; they can never run without an approval that shows the
    account label + email (and `From` for email). The user's approval *is* the account confirmation, so no
    sensitive action can happen on a silently chosen account.
  - Pending connections are unreachable.
  - Per-connection policies (e.g. College: sending Off).
  - **Multi-account write gate (owner-approved, on by default, enforced by the PC gateway):** when a provider has
    ≥ 2 complete connections, every tool that is not read-only runs as **Ask** on all of them, whatever its stored
    policy (Allow → Ask; Off stays Off). Enforced in the gateway's policy check for `tools/call`, not in agent
    instructions. It can be turned off per provider only on the PC (`pocket-agent mcp writes-ask <provider> off`),
    never from the phone, and sensitive tools stay Ask/Off even then. Read-only means `readOnlyHint` from a trusted
    provider or the registry's read list; untrusted servers' hints aren't believed (every tool asks there anyway).

---

## 9. Migration and backward compatibility

### 9.1 Existing users
Nothing to do. `gmail` keeps its handle, tokens, policies and agents; gains a `connectionId`, `provider`, empty label;
becomes the first (and, while alone, implicitly used) Gmail account. No default is set automatically. No record is
created or merged by migration.

### 9.2 Version matrix

| Server | PC | App | Behaviour |
|---|---|---|---|
| new | ≤ 3.3.1 | any | No v3 flag: mirror has no new fields; app shows one connection per provider, "Add another" hidden with "update PC"; v3 routes → `not_supported`. |
| new | 3.4.0 | 2.7.0 pre-OTA | N records with composed names; per-record features as today; cannot add another account (no `connection` sent); approvals show "Gmail · Work" via `integrationName`; push shows label only. Pending records are hidden from it by the server. |
| new | 3.4.0 | 2.7.0 + M7 OTA | Full feature. |
| old (rolled back) | 3.4.0 | any | Old server's schema strips unknown mirror fields; app sees the old view; PC still enforces everything (pending hidden from agents, policies, cleanup). |
| new | 3.4.0 → rolled back to 3.3.1 | any | §9.3 |

### 9.3 PC rollback 3.4.0 → 3.3.1
3.3.1 parses the file (zod strips unknown fields) and runs every **complete** record as a separate integration. Two
risks and their handling:
- **Pending records would become usable** under 3.3.1 (it doesn't know `setup`). Mitigation: 3.4.0 stores pending
  records with `enabled: false` in `integrations.json` and keeps the truth in `setup`; 3.3.1 therefore never offers
  them to agents. `complete_setup` sets `enabled: true`.
- **3.3.1 drops new fields on its next write.** Credentials and policies stay; on re-upgrade 3.4.0 restores
  `connectionId`, label, provider, defaults, retired ids from the integrity-checked backup, only where record and
  account continuity are proven (§9.5).
- The multi-account gate of §8.4 doesn't exist in 3.3.1: sensitive tools still ask (3.3.1 rule); non-sensitive
  writes follow their stored policy. Documented as a rollback limitation.

### 9.5 Rollback backup of account ids and labels (owner condition, 2026-12-07)

**The invariant that makes token mappings safe:** credentials are keyed by the **handle** (`id`) in the vault, in
every version (3.1.0 → 3.4.0). No version re-keys, renames or moves a vault entry, and a handle never changes and is
never reused. Downgrade or upgrade therefore can't attach a token to another connection: 3.3.1 sees
`handle → tokens` exactly as 3.4.0 does. The backup only restores **metadata** (connectionId, label, provider, setup
state, default, retired ids) and must never attach metadata to the wrong account. Everything below exists for that.

**Files (all in the agent's state directory; 3.3.1 never reads or writes the new ones):**

| File | Holds | Protection |
|---|---|---|
| `integrations.json` | Source of truth. 3.4.0 writes its fields inline too. | Atomic replace (as today) |
| `integration-meta.a.json`, `integration-meta.b.json` | Two-slot metadata backup (below) | Atomic replace + HMAC |
| `integration-identities.vault` | `metaKey` and `identityKey` (32 random bytes each); per handle: `subjectKey` (HMAC of the verified account subject, §4.3), `credentialFingerprint` (HMAC of the stable credential: Google refresh token, secret value, OAuth refresh token), record `createdAt` | DPAPI (own entropy), atomic replace. Separate from `integrations.vault` because 3.3.1 rewrites that file and drops fields it doesn't know. |
| `integrations.json.pre-3.4` | One-time copy taken before the first migration | Never written again |

**Slot format:**
`{ format: 1, generation, integrationsRevision, writtenAt, entries: [{ handle, connectionId, provider, label,
createdAt, setup }], defaults, defaultsRevision, retired, mac }`, where
`mac = HMAC-SHA256(metaKey, canonical JSON of everything except mac)`.

**Write (3.4.0, after every change to integrations.json):**
1. Write `integrations.json` atomically (temp file, flush, rename) — unchanged.
2. Build the slot with `generation = max(valid generations) + 1`, write it to a temp file, flush (`fsync`), rename it
   over the **older** slot, flush the directory where the OS allows. The newest valid slot is never the one being
   overwritten, so a crash or power loss leaves at least one complete, valid slot.
3. Reads accept a slot only if it parses, its `mac` verifies with `metaKey`, and `format` is known. Constant-time
   compare. A slot from another PC or Windows user can't verify (its `metaKey` is DPAPI-bound), so it's ignored.

**Downgrade (3.4.0 → 3.3.1):** nothing to do at downgrade time; the slots are current because they are written on
every change. 3.3.1 runs complete records under their unchanged handles, ignores the slots and the identities vault,
and never sees pending records as usable (they are stored `enabled: false`). Its next write drops inline 3.4 fields;
the slots and identities vault are untouched.

**Upgrade (3.3.1 → 3.4.0, or first start of 3.4.0 after a rollback): reconciliation, before the gateway loads.**
For every record in `integrations.json`, by handle:

1. Inline 3.4 fields present → they are the truth (no rollback happened for this record).
2. Otherwise look up the newest valid slot entry with the same handle. Re-attach its metadata **only if all checks
   pass**:
   - **Record continuity:** `createdAt` in the file equals the entry's and the identities vault's `createdAt` (3.3.1
     keeps `createdAt`; a record removed and re-added under 3.3.1 with the same handle gets a new one).
   - **Account continuity:** the vault's current credential has the same `credentialFingerprint` (fast path, no
     network), **or** the account is re-verified now (Google ID token at refresh, GitHub `/user`, etc.) and its
     `subjectKey` equals the stored one.
3. Outcomes:
   - All checks pass → connectionId, label, setup, default restored.
   - Record continuity fails → treated as a new connection: new connectionId, no label; the entry's connectionId is
     retired; a default pointing to it is cleared.
   - Account continuity fails (a different account was signed in under 3.3.1) → same as above, so a label like
     "Work" can never end up on another account.
   - Account can't be verified yet (offline, needs sign-in) → the record runs **without** the restored label and
     connectionId-bound settings (shown as "Checking account…"), the provider's default for reading is suspended, and
     reconciliation retries on every connect. Approvals always show the identity read from the **current** tokens,
     never from the backup.
4. Slot entries whose handle is gone → removed under 3.3.1: connectionId and handle go to `retired`.
5. Records with no entry → added under 3.3.1: new connectionId, provider derived, no label.
6. Pending entries keep their original `expiresAt`; the 24-hour rule applies as usual (an expired pending record
   without credentials is removed; one with credentials stays pending and disabled until the user finishes or it is
   removed by the rule).
7. After reconciliation, `integrations.json` (with inline fields) and a new slot generation are written; the old
   slots are left as they were until the next normal write.

**Failure handling:** newest slot invalid → use the other valid slot (an older generation can only miss recent label
edits; the continuity checks still protect correctness). Both invalid or `integration-identities.vault` unreadable →
no metadata is restored at all: every record gets a new connectionId and no label (safe; the owner re-labels). Never
guessed, never merged by email or label. Ids stay unique because new ids are random (122-bit UUIDs, 40-bit handles
checked against every live handle).

**Tests (M7.2):** crash at every step of the write (kill between temp write, rename, and second file) → a valid slot
always remains; tampered byte / wrong key / slot from another home → ignored; downgrade then upgrade with no change →
everything restored; re-sign-in to another account under 3.3.1 → label not restored; remove + re-add of the same
handle under 3.3.1 → treated as new; GitHub token rotated under 3.3.1 → restored after `/user` check; offline
upgrade → "Checking account", no label, default suspended; both slots corrupt → new ids, no labels, tokens still
working under their handles.

### 9.4 CLI-managed connections (D7)
`origin:'cli'`: connection settings **and label** are read-only in the app (`cli_only`); tool policies and "make
default" stay available from the phone, as tool policies are today.

---

## 10. Security implications

- **No new secret paths.** Tokens stay in the DPAPI vault per connection. New data leaving the PC: connectionId,
  provider, label, identity display string, setup state, revisions, defaults — all non-secret.
- **No cross-connection credential use:** credentials are resolved by handle only; a fixture server records the
  bearer to prove `pa_<B>` never presents A's token.
- **Identity:** raw subjects never leave the PC and are stored only as an HMAC with a per-PC key; display strings are
  never used for decisions. Reconnect is bound to the same subject.
- **No revocation on duplicate/mismatch**, so a rejected sign-in can't end another connection's grant.
- **Unpredictable, non-reused ids:** UUIDv7 / random handles; retired lists guarantee no reuse, so old approvals,
  audit lines or chat bindings can never point at a different account.
- **Pending connections:** unreachable by agents (three checks), disabled on disk for rollback safety, removed after
  24 h by the PC on start/hourly, refused by the server after expiry.
- **Labels are untrusted text:** trimmed, ≤ 40 chars, letters/digits/space/`-_.'&` only (they reach agent prompts).
- **Privacy:** lock screen shows label only; email only inside the app and to the agent (D2); logs and audit never
  hold email, arguments or previews; existing redaction tests extended to the new fields.
- **Default account** is a read-only convenience; it never authorises writes and is never auto-promoted.
- **Limits stated honestly:** account choice by the model is not a security boundary; the approval and the
  multi-account write gate are.

---

## 11. Milestones and rollout (D11) — each: tests, typecheck, lint, report, wait for approval

**M7.1 — Protocol + core + server** (deploy first)
Build: protocol fields/actions/errors, `integrations.v3` flag; core `groupConnections`, capabilities, status roll-up,
label validation, push text helper; server pass-through, route id translation, v3 routes, `not_supported` gate,
expired-pending hiding, per-connection Redis keys, push/audit changes.
Gate: v3 behaviour only for PCs that received `integrations.v3` (none exist yet) — production behaviour unchanged.
Checks before deploy: old app parses new responses (fixture of today's app schema), PC 3.3.1 mock unaffected, push
privacy test. Rollback: redeploy the previous commit; nothing stored that old code can't read.

**M7.2 — Local Agent 3.4.0**
Build: §4 and §8 in full, CLI. Gate: v3 actions refused unless the server announced `integrations.v3`; migration
idempotent with backup and sidecar. Checks: migration fixtures from 3.1.0/3.2.0/3.3.1, rollback test (3.4.0 file read
by 3.3.1 code, pending stays disabled, re-upgrade restores ids), all six adapters. Release: npm 3.4.0, this PC
updated first, then `LATEST_AGENT_VERSION` 3.4.0. Rollback: `LATEST_AGENT_VERSION` back to 3.3.1,
`npm i -g @pocket-agent/local-agent@3.3.1` (§9.3).

**M7.3 — App OTA (2.7.0 runtime) + web**
Build: §6. Gate: the OTA targets runtime 2.7.0 only; multi-account UI shown only when the PC reports v3 fields. Checks:
the bundle uses no new native module (expo export + runtime fingerprint compare); phone-verified on the owner's
device; screenshots. Rollback: republish the previous OTA (ed1d261e line).

**M7.4 — Live verification** with a second Google and a second GitHub account, every agent for the selection tests;
results recorded in `docs/mcp-integrations.md`.

---

## 12. Open items for the owner

1. Test accounts for M7.4: a second personal Google account and a second GitHub account.
2. ~~Multi-account write gate default~~ — approved 2026-12-07: on by default, enforced by the PC (§8.4).
3. M7.1 approved 2026-12-07 (no deploy, publish, flag change for existing users or OTA). M7.2 / M7.3 need separate
   approval. Condition met: rollback backup documented (§9.5).

---

## 13. Test plan

| # | Requirement | How |
|---|---|---|
| 1 | Two+ Gmail accounts | Unit: Google token fixture with two `sub`s → two records, separate vault entries, distinct handles/ids. Live: each account's `search_threads` returns its own mail. |
| 2 | Multiple GitHub accounts | Unit: device-flow + `/user` fixture, two user ids. Live: `get_me` per connection. |
| 3 | Remove one, other unaffected | Unit: remove B → A's vault bytes identical, upstream `ready`, policy and default unchanged; B's ids in `retired`. |
| 4 | Sign out / reconnect one | Unit + live: B `needs_auth`, A works; reconnect keeps B's ids and policies; reconnect with another account → `account_mismatch`, B unchanged. |
| 5 | Independent permissions | Unit: `send_message` Off on C, Ask on B → C refused before upstream, B asks; copy-once then change source → target unchanged; copy after setup → refused; copied `allow` on sensitive → `ask`. |
| 6 | Correct account selection | Live per agent: "search my work email for X" → call on Work's handle (gateway log); results carry "(Gmail account: Work)". |
| 7 | Ambiguous → clarify; default for reads | Live per agent: with a default, "show my unread mail" → default used and named; without default → agent asks; "send hello to Y" with no account named → agent asks; if it calls anyway, the approval names the account and Deny sends nothing. |
| 8 | Sensitive shows account | API: preview has label + identity + `From`; push contains label, **no `@`/identity** (assert over all integration pushes); app card shows it. |
| 9 | No credentials in snapshots/logs | Secret-scan tests over snapshot, server DB row, audit, PC/API logs, push: no tokens, secrets, raw subjects or HMACs; email only in mirror/approval. |
| 10 | Single-account migration | Fixtures 3.1.0/3.2.0/3.3.1 → same handles, tokens, effective policies, `pa_` names; no extra records; twice → identical. Live: this PC's Gmail/GitHub survive the update without re-sign-in. |
| 11 | Concurrency + replay per connection | Interleaved changes on A and B with `ifConnectionRevision` both succeed; same-connection race → one `stale`; `set_default` race → one `stale`; repeated `requestId` → same answer, nothing done twice; simultaneous sign-ins on A and B both complete. |
| 12 | Compatibility | Automated §9.2 matrix (old schemas parse new payloads; server ↔ PC 3.3.1 mock; app 2.7.0 schema fixture). Live: app 2.7.0 pre-OTA against PC 3.4.0. |
| 13 | Ids never reused | Property test: 10k create/remove cycles → no id or handle repeats; retired list survives rollback/re-upgrade via sidecar. |
| 14 | Duplicates by verified identity | Google same `sub` with a different email display → duplicate; GitHub same id after a login rename → duplicate; same email display but different `sub` → allowed; same account in Gmail and Drive → allowed; credential-scheme same token twice → duplicate; duplicate tokens discarded and **not** revoked (fixture revoke endpoint never hit). |
| 15 | Pending never reachable, cleanup offline | Pending: no `pa_` server in `forChat`, gateway refuses list/call, not in context note, `enabled:false` on disk; PC started 30 h after creation → removed before gateway load and first snapshot; late OAuth code → `setup_expired`; server hides and refuses expired pending while the PC is offline. |
| 16 | Default rules | Default cleared on remove/sign-out/expiry and never auto-promoted; must be complete; CLI connection can be made default from the phone; label of CLI connection refused (`cli_only`). |

\* Codex end-to-end is still blocked by its sign-in on this PC (known since M3).

## 14. Release and rollback summary

| Stage | Gate | Release | Rollback |
|---|---|---|---|
| M7.1 server/web | `integrations.v3` only for 3.4.0+ PCs | Deploy from main (Render/Vercel) | Redeploy previous commit |
| M7.2 PC 3.4.0 | v3 actions only after the server's flag; migration with backup + sidecar | npm 3.4.0; this PC first; then `LATEST_AGENT_VERSION` | `LATEST_AGENT_VERSION` 3.3.1 + reinstall 3.3.1 (§9.3) |
| M7.3 app | OTA runtime 2.7.0 only; UI only when the PC reports v3 fields | OTA | Republish previous OTA |

Order: server → PC → app. Each stage is safe with the previous versions of the other two.

---

## 15. M7.1 as built (2026-12-07, local only — nothing committed, deployed, published or announced)

**Protocol** (`packages/protocol/src/integrations.ts`, `approvals.ts`): `INTEGRATIONS_V3_AGENT_VERSION` 3.4.0 and
`integrations.v3`; `ConnectionId` (UUID), `ProviderKey`, `ConnectionLabel` (1–40, letters/digits/space `-_.'&`, no `@`,
no control or direction characters); optional mirror fields (`connectionId`, `provider`, `label`, `identity`, `setup`,
`connectionRevision`, `lastOkAt`, `isDefault`); snapshot/response `providers` (`defaultConnectionId`, `writesAsk`) and
`defaultsRevision`; every per-connection action carries the handle plus optional `connectionId`; `connection` on add;
`label` on update; new actions `copy_policies`, `complete_setup`, `set_default`; `ifConnectionRevision`; five new error
codes; `ProviderCapabilities` in the catalog; `IntegrationPreview.connection`. App bodies: `CopyPoliciesRequest`,
`CompleteSetupRequest`, `SetDefaultRequest`; `SetSecretRequest` / delete accept `ifConnectionRevision` instead of
`ifRevision` (the server only allows that for 3.4.0+ PCs).

**Core** (`packages/core/src/integration-accounts.ts`): capability registry, `PROVIDER_READ_TOOLS`, `providerOf`
(same derivation the PC migration will use), `groupConnections` (default first, pending last, expired dropped, worst
status wins), label checks/suggestion, `findConnection`, `setupExpired` (missing expiry = expired, fail closed),
`pushIntegrationName` + `scrubEmails` (lock-screen text), `gatedPolicy` + `isReadOnlyTool` (the write gate's rule, for
the PC to enforce in M7.2). New app error messages for the five codes.

**Server** (`apps/api`): `integrations.v3` announced only to PCs reporting ≥ 3.4.0 (none exist); routes accept a
connection id or a handle and send the handle + connection id (3.4.0+ PCs) or the handle only (older PCs);
`ifConnectionRevision` forwarded only to 3.4.0+ PCs; v3 routes `POST …/:iid/copy-policies`, `POST …/:iid/complete`,
`PUT /devices/:id/integration-defaults/:provider` and `connection` adds return `not_supported` for older PCs before
anything is sent; pre-checks (label taken, CLI label read-only, copy only into pending from a finished connection of
the same provider, default only to a finished connection of that provider); pending hidden unless
`?include=pending`, expired pending hidden and refused (410); OAuth pending state per connection id; audit records
connection ids and labels, never identities; push text uses `pushIntegrationName` (label only, emails scrubbed).
No database migration.

**PC agent** (no release): the request handler refuses the three new actions, `connection` on add and
`ifConnectionRevision` with `not_supported` (it previously would not have compiled against the new protocol, and must
never ignore them). M7.2 replaces this.

**Compatibility evidence:** the released schemas (main @ 7dca69e; unchanged since before the last app OTA, 03cd04a)
are kept as test fixtures; tests prove they parse 3.4.0 snapshots, new server responses and new previews, and reject
v3-only actions (hence the server gate).

**Checks:** typecheck (all workspace packages + the mobile app), lint, unit tests (protocol 57, core 95, api 45,
web 82, local agent 472 + 1 skipped), API integration tests against Postgres/Redis 195/195 (17 new M7 tests + one new
lock-screen test).

---

## 16. M7.2 as built: Local Agent 3.4.0 (2026-12-07, local only — not committed, published or released)

**New files** (`apps/local-agent/src/integrations/`): `accounts.ts` (ids, migration/reconciliation, 24-hour
removal, verified-identity checks, backup writer, scoped remove), `identities.ts` (`integration-identities.vault`,
DPAPI, own entropy: `metaKey`, `identityKey`, per-handle HMAC'd subjects), `meta-backup.ts` (two signed slots),
`account-verify.ts` (Google `sub`, GitHub numeric id, OIDC `sub`, credential HMAC, re-verifier), `open.ts` (wires
store + vault + identities + backup + accounts for the agent, CLI and tests), `atomic-rename.ts`.

**Changed:** `config.ts` (M7 fields, per-provider settings, retired ids), `store.ts` (connection revision on every
change, `touch`, never-reused handles, backup after every write), `gateway.ts` (cleanup before load, pending
unreachable, write gate, account in instructions / tool descriptions / results / approvals), `preview.ts` (account +
`From` from the verified identity), `snapshot.ts` (M7 fields, composed names, per-entry validation, providers),
`remote.ts` (all v3 requests, identity checks on every sign-in and pasted token, per-connection revisions,
pending expiry), `google-oauth.ts` (account chooser, `sub` from ID tokens, re-verification refresh),
`oauth-flows.ts` (identity before device-flow tokens are stored; ID token from code flow), `cli.ts` (`add-template
--label`, `label`, `default`, `writes-ask`, scoped `remove`, identity checks, re-verification in `list`/`test`),
`service.ts` (wiring, hourly cleanup + re-verification). Protocol: `IntegrationMirror.accountError`. Package version
3.4.0 locally (`LATEST_AGENT_VERSION` unchanged, nothing published).

**Enforced in the PC agent (not instructions):**
- Write gate: with 2+ finished connections of a provider, every non-read-only tool asks whatever is stored;
  sensitive tools never run without an approval; Off stays Off. Turning the gate off is CLI-only, per provider.
- Default account for reading: never promoted automatically, cleared on remove/expiry, suspended while an account
  awaits re-verification; writes on a default still go through the gate, and the approval marks "default account".
- Pending setups: excluded from agents (adapter list, bridge, calls), stored disabled, removed before any load once
  expired (also on the first start after the PC was off), late sign-ins refused.
- Duplicates by verified subject per provider (HMAC in the identities file); reconnect bound to the same subject;
  refused tokens dropped, never stored or revoked; a weaker credential-only binding is upgraded by a provider check,
  never the reverse.
- Credential isolation: every token is resolved by handle; tested with two accounts on one server.
- The mirror: each entry validated against the protocol; an invalid one is sent without its M7 fields or left out.

**Deviations from the plan (for review):**
- The per-chat "context note" (§8.2.3) was not added to the six adapters: the account map and rules reach every
  agent through the bridge's server instructions, a tool-description tag on every tool and a note on every result
  (multi-account providers only).
- Tool-description de-duplication in the snapshot (§4.12) was not needed yet; the existing size fallback stays.
- Registry identity calls (Slack, Notion) don't exist yet (neither is in the catalog): such providers would be
  "account not verified" and duplicates could not be detected for them.

**Bugs found and fixed while testing:** a shared zod default (nested arrays in an object default are not copied)
would have leaked retired ids between reads in one process; Windows sharing errors (EPERM/EBUSY) on atomic replace
are now retried briefly (store, vault, identities, backup).

**Checks:** typecheck (all packages + mobile), lint, format; unit tests protocol 57, core 95, api 45, web 82, local
agent 509 + 1 skipped (37 new in `mcp-accounts.test.ts`, 1 in `mcp-m6.test.ts`); API integration 195/195; CLI smoke
test with real DPAPI; live rollback with the installed npm 3.3.1 against a temporary home (§16.1).

### 16.1 Rollback evidence

Automated (`test/mcp-accounts.test.ts`, 3.3.1 schema copied from main @ 7dca69e): 3.3.1 reads a 3.4.0 file (pending
stays off); unchanged → ids, labels, default, pending state restored, vault byte-identical; another account under
3.3.1 → label withheld, then replaced (new id, old retired, label not restored); same account with a rotated token →
restored after the check, default included; offline → stays waiting; removed + re-added handle → new connection;
removed → ids retired; both slots corrupt → nothing restored, tokens on their handles; identities unreadable → new
keys, nothing restored. Backup: crash after the temp write / after the flush / after the rename, torn slot, tampered
slot, other key, extra field.

Live (2026-12-07, real `pocket-agent` 3.3.1 from npm and the 3.4.0 source CLI, temporary `POCKET_AGENT_HOME`, real
DPAPI): two connections of one server with labels, tokens and a default → 3.3.1 listed both and rewrote the file
(fields dropped) → 3.3.1 stored a different token on one → back on 3.4.0: the unchanged one came back with its id,
label and default; the changed one waited, then (after the account check) became a new connection with a new id and
no label, its old id retired. Putting one account's token on the other was refused.

---

## 17. M7.3 as built: app and web (2026-12-07, committed locally, not released)

- **MCP list:** one card per service (`groupConnections`): worst status, "3 accounts", chips for untrusted, changed
  tools, unfinished setup, added on the PC. The MCP tab shows one icon per service and ignores unfinished setups.
- **Provider screen** (`/devices/[id]/integrations/p/[provider]`, opened for every service, owner D3): the write-gate
  note with 2+ accounts, "Default for reading" (sheet: an account or none), one row per account (label, verified
  account, status; unfinished ones "Finish within N hours"), "Add another <service> account" for 3.4.0 PCs, an
  "update the PC" hint otherwise.
- **Account screen** (the existing detail screen): for an unfinished account a "Finish adding this account" card
  (sign-in hint per provider, "Signed in as …", refused sign-in text, name with Personal / Work / College chips,
  one-time "Copy settings from …", Finish); for a finished one an ACCOUNT section (name, verified account, last
  worked, Rename — read-only with the CLI command for PC-added ones — and default for reading). Remove says the
  other accounts stay; for an unfinished one it is "Cancel adding this account".
- **Approvals** (app and web): an "Account" line (label · verified address, emphasised with 2+ accounts) and a
  "Default account" badge.
- **Requests:** the list asks for `?include=pending`; remove / sign-out / token send the connection's own revision
  to 3.4.0 PCs (PC-wide revision otherwise).
- **Web** (read-only): one entry per service, accounts listed under it.
- **Checks:** app typecheck + lint, a full Android bundle (`expo export`), web typecheck + lint + tests (82), core
  tests (97). Not phone-verified yet: that needs the M7.1 server, PC agent 3.4.0 and an app build on the phone.
