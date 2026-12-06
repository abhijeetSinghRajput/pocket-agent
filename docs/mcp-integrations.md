# Pocket Agent — MCP integrations

Status: **architecture approved by the owner (2026-12-06)**; Milestones 1–3 approved (Codex end-to-end verification pending); release: PC agent 3.0.0, server, web, app update (OTA, app 2.6.0). Spike scripts: [`poc/mcp/`](../poc/mcp/) (their raw results stay out of the repository).

Goal: connect an external MCP server **once per PC** and let every coding agent that Pocket Agent runs use its tools
(Claude Code, Codex, Antigravity, OpenCode, Copilot, Cursor, and future adapters), without a Claude-only design and
without writing service-specific tools (Gmail uses Google's own hosted MCP server).

## 1. Architecture

```text
 Phone (Pocket Agent app)            API (Render)                         User's PC (Local Agent)
 ┌────────────────────┐   HTTPS   ┌──────────────────────┐   WSS    ┌──────────────────────────────────────────────┐
 │ Integrations UI    │──────────►│ commands, status     │◄────────►│ McpGateway                                   │
 │ approvals          │           │ mirror (no secrets), │          │  ├─ integrations.json (config, no secrets)   │
 │                    │           │ OAuth code relay     │          │  ├─ integration vault (DPAPI, current user)  │
 └────────────────────┘           └──────────────────────┘          │  ├─ upstream MCP clients (SDK v2):           │
                                                                    │  │    stdio · Streamable HTTP · legacy SSE   │
  Agents (all six) ── stdio ──► pocket-agent mcp-bridge ── 127.0.0.1 + token ──►  per-tool policy allow/ask/off  │
                                (Node built-ins only)               │  └─ approvals (Pocket Agent's own system)    │
                                                                    └───────────────┬──────────────────────────────┘
                                                                                    │ HTTPS (bearer, refreshed on the PC)
                                                                         gmailmcp.googleapis.com, other MCP servers
```

1. **Gateway inside the Local Agent** (`apps/local-agent/src/integrations/`). It is the only MCP *client* of upstream
   servers: one shared connection per integration (not one per chat), tool discovery and caching, connection
   lifecycle and reconnection, token refresh, per-tool policy, and approvals. Upstream transports: stdio,
   Streamable HTTP (2025 and 2026-07-28 eras, negotiated) and legacy SSE. It uses the official MCP TypeScript SDK v2
   (`@modelcontextprotocol/client`), which implements the 2026-07-28 spec including `input_required` approval rounds.
2. **Stdio bridge** (`pocket-agent mcp-bridge`). What each agent launches as an MCP server: a tiny Node script that
   relays JSON-RPC lines to the gateway's local endpoint (127.0.0.1, per-run token, browser requests rejected), the
   same trust model as the existing hook relay. Agent configs, environment and ACP payloads never contain secrets.
   Stdio is the one transport every agent supports (verified, §2).
3. **Agent adapters** (Milestone 3) turn one list, `mcpServersFor(provider)`, into each agent's format: Claude SDK
   `mcpServers`, Codex `thread/start` `config.mcp_servers`, ACP `session/new` `mcpServers`. Enabling per agent is
   enforced twice: the adapter only lists allowed integrations, and the gateway rejects calls from other agents.
4. **Confirmations come from the gateway**, the same for every agent and independent of each agent's permission
   mode. The agent itself is pre-authorised only for the bridge connection (owner decision, §4).
5. **Credentials stay on the PC** (DPAPI). The API keeps a non-secret mirror for the app (names, status, tool lists,
   errors). Secrets typed on the phone travel encrypted to the PC's own key (Milestone 4).
6. **Scope**: chats Pocket Agent starts or wakes. The user's own editor sessions are untouched (we never edit
   `~/.claude.json`, `~/.codex/config.toml` or other agent settings).

## 2. Agent compatibility (Milestone 1, verified 2026-12-06 on Windows 11)

Test: a client-supplied stdio MCP server with two tools (`pa_echo`, harmless; `pa_send`, a stand-in for a sensitive
action), handed to each agent exactly the way Pocket Agent starts chats. Pass = both calls in the server's own log
**and** a per-run random code in the agent's reply.

| Agent | How the server is passed | Result | Asks permission for MCP tools? |
|---|---|---|---|
| Claude Code (Agent SDK 0.3.319, CLI 2.1.319) | `query({ options: { mcpServers } })` | ✅ pass | yes, `canUseTool` per call (`mcp__pa_probe__pa_echo`) |
| Codex 0.172.0 | `thread/start` `config: { mcp_servers: { … } }` | ✅ server started per thread (`ready`); tool calls: see note | — |
| Antigravity 1.5.25 (`agy acp`) | ACP `session/new` `mcpServers` (stdio) | ✅ pass | yes, `allow_once`/`reject_once` only; no `mcpCapabilities` advertised (stdio only) |
| OpenCode 1.19.6 (`opencode acp`) | ACP `session/new` | ✅ pass (http + sse advertised) | **no** — runs MCP tools without asking |
| Copilot CLI 1.0.116 (`copilot --acp`) | ACP `session/new` | ✅ pass (http + sse advertised) | yes; prompt title is the bare tool name |
| Cursor CLI 2026.11.22 (`agent acp`) | ACP `session/new` | ✅ pass (http + sse advertised) | yes, `allow_once`/`allow_always`/`reject_once` |

Note (Codex): the first runs failed only because Codex's ChatGPT sign-in on this PC had been revoked server-side
("refresh token was revoked"); the MCP server itself started and reported `ready`. The rerun after re-authentication
is recorded in §2.1.

### 2.1 Codex rerun after re-authentication

_Pending._ Two device sign-ins (2026-12-06) expired before they were approved; `codex login status` now reports "Not logged in" (the revoked credentials were cleared). Codex stays **partly verified** (server starts per thread, tool calls unproven) until the owner signs in and the test is rerun.

Consequences for the design:

- **Stdio works for all six agents**, so a single stdio bridge is enough.
- Permission prompts differ by agent (`pa_probe-pa_echo: pa_echo`, `Run mcp_pa_probe_pa_echo`, bare `pa_echo`), and
  OpenCode never asks. Therefore the gateway is the one place that enforces confirmations, and (Milestone 3) bridge
  tools get a recognisable server name so the PC only auto-answers an agent's prompt for its own bridge tools.

## 3. Gmail (Google's official hosted MCP server)

Server: `https://gmailmcp.googleapis.com/mcp/v1` (Streamable HTTP, 30 tools; `tools/list` works without sign-in). No
custom Gmail tools are written. Google's AI Tools Addendum requires AI agents to use Workspace MCP servers or the
Workspace CLI, with technical enforcement from 2027-02-01, which rules out community servers that call the REST API.

### 3.1 Google client: per user, personal mode

Each user creates their own OAuth client in **personal mode** in their own Google Cloud project (the owner's is
`pocket-agent-integrations`): a **Web application** client
with **"Use this client for an AI-powered agent"** ticked. Google says such a client works only for its creator and
needs no app verification. Pocket Agent therefore never operates a shared Google OAuth app, so there is no
restricted-scope verification or CASA assessment for Pocket Agent, and no shared client secret. Scopes:
`gmail.readonly`, `gmail.compose`, `gmail.modify`.

### 3.2 Token flow (owner requirement: the PC refreshes directly with Google)

1. The PC creates a PKCE verifier and `state`, and builds the consent URL. Both values stay on the PC.
2. The user approves in a browser. On the PC itself (CLI), Google redirects to the PC's loopback listener. From the
   phone (Milestone 4), Google redirects to the Pocket Agent API callback, which forwards **only the one-time
   authorization code and `state`** to that user's PC over its WebSocket. The API stores nothing.
3. The PC exchanges the code (with the verifier and the client secret, both stored only on the PC) and stores the
   refresh token in its DPAPI vault.
4. The PC refreshes access tokens **directly with Google**. No Pocket Agent server is involved.

**The only point where the API handles anything credential-related** is step 2 from the phone: the authorization
code, single-use, valid for minutes, and useless without the verifier and secret that never leave the PC. The API
never sees an access token, refresh token or client secret. (The redirect URI registered on the user's Google client
must include the API callback; that is set up in Milestone 4.)

### 3.3 Results with the owner's personal Gmail (2026-12-06)

| Check | Result |
|---|---|
| Consent + code exchange (PKCE) | ✅ refresh token issued; stored with DPAPI |
| Token refresh directly from the PC | ✅ |
| Latest emails / search (`search_threads`) | ✅ after Google's approval prompt (below) |
| Full thread (`get_thread`) | ✅ prompt per external email; "Always allow this tool" was remembered by Google |
| Draft (`create_draft`) | ✅ no prompt (only touches the user's own mailbox) |
| Send (`send_message`) | ✅ Google showed To/Subject/Body; sent after "Allow once" |
| Approval bound to the exact arguments | ✅ changing the subject after approval produced a new prompt; denied, nothing sent |
| Deny | ✅ `isError`, "The user declined the confirmation request." |
| Trash (`trash_message`) | ✅ prompt offers only Allow once / Don't allow |
| Delete a draft | ❌ not possible through the server (no delete-draft tool; trashing a draft is refused) |

### 3.4 Why the gateway must speak MCP 2026-07-28

On protocol 2025-06-18, Google withholds every received email (`omittedContent` reason `DATA_PROTECTION_POLICY`,
while sent mail is returned). Content from outside senders is returned only after the user approves it through the
2026-07-28 in-band elicitation flow: the call returns `resultType: "input_required"` with an
`approval_choice` form, and the client retries with the unchanged `requestState` plus `inputResponses`. None of the
agents can do this. The gateway does (SDK v2 with `versionNegotiation: 'auto'` and an `elicitation/create` handler;
verified against Google), and turns each prompt into a Pocket Agent approval.

Google's choices are `ALLOW_ONCE`, `ALLOW_TOOL_ALWAYS`, `ALLOW_AUDIENCE_ALWAYS` (send), `ALLOW_RESOURCE_ALWAYS`,
`ALLOW_OWNER_ALWAYS` and `DENY_ONCE`. Google remembers "always" choices server-side per client.

## 4. Security decisions (owner, 2026-12-06)

1. **Per-PC integrations.** Configuration and credentials belong to one PC. OAuth tokens are never synced between
   devices, and refresh tokens are never stored in the central API database.
2. **Local storage.** Non-secret configuration in `integrations.json` in the agent's state directory. Secrets (API
   keys, header values, Google client secret, refresh and access tokens) in one vault file encrypted with Windows
   DPAPI (CurrentUser scope, own entropy), written atomically. On other platforms: a 0600 file (same as the device
   credential today).
3. **Never exposed** to the phone, the API, agent prompts, agent configs, command lines or logs. Secrets reach a
   stdio server as environment variables of that child process only, and an HTTP server as request headers only.
4. **Pre-authorise only the bridge connection.** Agents' own permission systems are not bypassed globally; in
   Milestone 3 only the bridge's own tools are pre-approved in the agent, and the gateway decides.
5. **Per-tool policy: `allow`, `ask`, `off`.** Sensitive tools (send, reply, forward, delete/trash, spam, filters,
   sensitive labels, and anything an MCP server marks `destructiveHint`, or whose name says it sends, deletes or
   publishes) can only be `ask` or `off`; `allow` is refused when set and clamped to `ask` if found in the file.
   Google does not mark `send_message`, `reply` or `forward` as destructive, so the gateway has its own list.
6. **No "always" for sensitive actions.** When an upstream server offers "always allow" choices for a sensitive
   tool, the gateway removes them; only Allow once / Deny reach the user.
7. **Fail closed.** No approver available, an approval that times out, a malformed answer, or the PC going offline
   all mean deny. A `tools/call` is never retried automatically after a lost connection (it could send twice).
8. **One approval per call.** When the gateway has just asked the user about an exact call and the upstream server
   then asks for confirmation of that same call, the gateway answers the upstream with `ALLOW_ONCE` (never an
   "always" choice), so the user is not asked twice. If the gateway did not ask (policy `allow`), the upstream's
   prompt goes to the user.
9. **Isolation.** Integrations are scoped to a device, devices to a user; every API route checks ownership; OAuth
   `state` is single-use, expires in 10 minutes and is bound to (user, device) (Milestone 4). DPAPI also isolates
   Windows accounts on a shared PC.
10. **Approval preview (owner decision, option A).** An integration approval may show To / Cc / Bcc / Subject and
    the first 300 characters of the body (email tools only; any other tool shows no argument values). The preview
    travels in its own `preview` field and is kept **only on the open approval**: stripped from the stored event,
    never put in a push notification (which says only "Wants to send an email with Gmail"), and deleted from the
    approval as soon as it closes (approved, denied, expired, cancelled, chat ended; plus a periodic sweep).
11. **No previews in logs, crash reports or analytics** (owner, 2026-12-06). The API logger redacts any `preview` /
    `requestPayload` field, and an error from a frame that carried a preview is logged with the preview values
    scrubbed (a database error can quote the data it was writing). The PC logs one line per decision (integration,
    tool, agent, outcome), never arguments, results or previews. The phone stores no preview on disk (the widget
    keeps counts only). There is no crash reporting or analytics SDK in any part of Pocket Agent today; adding one
    must scrub `preview` and `requestPayload` first. Tests cover each of these.

## 5. Known limitations

- **Personal-mode refresh-token lifetime is unconfirmed.** Google's 7-day expiry for Testing-status apps may or may
  not apply to personal-mode clients; to be checked after 2026-12-13. Refresh tokens also stop working after six
  months unused, after a password change, or when the user revokes access.
- **Institutional Google accounts** (for example a university domain) can be blocked by the admin: third-party app
  access control (`admin_policy_enforced`), a ban on creating Cloud projects, or "external agent" rules that return
  `AdminPolicyBlock` per tool call. There is no way to check in advance; the owner's SRM account will be tried only
  after the personal account works.
- **Google "always" choices live at Google**, per client. Revoking them means removing the app's access in the
  Google Account (Security → Third-party connections).
- **Drafts cannot be deleted** through Google's server.
- **Per-agent enablement is not a security boundary against a hostile local process.** Any process of the same
  Windows user can read the local endpoint token (as with the hook relay); it still cannot get past `ask` prompts,
  which are answered on the phone.
- **The mirror is per PC.** A user with two PCs connects Gmail on each.
- **Cursor's ACP behaviour has changed before** (forum reports in 2026); the compatibility test should be rerun when
  Cursor updates.

## 6. Milestone 2 as built (Local Agent only; no agent adapter changes)

Code: `apps/local-agent/src/integrations/` and `src/mcp-bridge.ts`.

| File | Role |
|---|---|
| `config.ts` | Zod schema of an integration (stdio / `http` / `sse` transport, secret references, Google auth, agents, per-tool policy). HTTPS only, or HTTP to localhost; no credentials in URLs; `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`… cannot be set |
| `store.ts` | `integrations.json` (no secrets), serialised atomic writes |
| `vault.ts` | `integrations.vault`: one DPAPI blob (entropy `Pocket Agent-integrations-v1`), atomic writes, re-read when another process changed it |
| `policy.ts` | Sensitive-tool rules, `allow`/`ask`/`off`, removal of "always" choices |
| `catalog.ts` | Gmail (official Google server; sensitive list), GitHub (remote server + token), Filesystem (pinned version, chosen folders) |
| `google-oauth.ts` | PKCE consent URL, code exchange and refresh **directly with Google** on the PC, loopback listener for sign-in on the PC |
| `upstream.ts` | One SDK v2 client per integration: stdio / Streamable HTTP / SSE, version negotiation (2026-07-28 → 2025 fallback), lazy connect, back-off after failures, idle close for stdio, secrets as child env or request headers, one token refresh after a 401, secret redaction in errors; a `tools/call` is never retried |
| `gateway.ts` | Agent check, tool policy, approvals (`Approver`), upstream confirmations, the bridge-facing MCP server, audit log lines (no arguments or results) |
| `cli.ts` | `pocket-agent mcp …` |
| `../mcp-bridge.ts` | The stdio program agents launch; Node built-ins only; relays to `POST /mcp/<id>` on the local endpoint |

The running agent creates the gateway at start (a broken file only logs a warning) and serves `POST /mcp/<id>`,
`POST /integrations/reload` and `GET /integrations` on its existing local endpoint (127.0.0.1, per-run token,
browser requests refused). Until Milestone 3 wires approvals to the phone, the service's approver denies everything,
so `ask` tools and upstream prompts are refused there (fail closed); `pocket-agent mcp call` asks in the terminal.

Live check (2026-12-06, temporary agent home): `mcp test gmail` → connected, MCP 2026-07-28, 30 tools; `allow` on
`send_message` refused; unattended `search_threads` → Google's prompt declined, inbox withheld; unattended
`send_message` → refused before reaching Google; the bridge process listed 29 tools (one turned off) and ran
`list_labels` against the real account.

## 7. Milestone 3 as built: integration approvals on the phone

- **One approval path.** `PhoneApprover` (`integrations/phone-approver.ts`) reports each `ask` as
  `agent.permission.requested` on the chat that made the call (tool `mcp__pa_<id>__<tool>`), so the existing
  pipeline does the rest: approval row with a (session, request) duplicate guard, push with Allow / Deny,
  compare-and-set decision, "PC offline" refusal, expiry, and the PC's applied / stale acknowledgement.
- **Chat binding.** Each chat's bridges get a random `--session` reference; the adapter binds it to the session id
  once known and releases it when the chat ends. A call whose reference is unknown, not yet bound, or made by
  another agent than the chat's is refused.
- **Fail closed.** 10-minute wait (owner), then deny with a note in the chat; remote approval off → deny; the agent
  giving up (cancel, its own timeout, chat stopped) aborts the wait, a later answer finds nothing waiting
  ("stale"), and the gateway re-checks the cancellation before running anything — a cancelled or expired approval
  can never execute later.
- **Allow once / Deny only.** No "Allow for this session" is offered, and every "always" choice of an upstream
  server is removed (owner rule applies to all integration approvals, not only sensitive ones). When the user
  allowed a call, the gateway answers the server's own confirmation with "once", so the user is asked once.
- **Adapters (only `pa_*` bridge tools are pre-approved inside an agent):** Claude managed chats and woken turns
  (`mcpServers` + `canUseTool` allowing only `mcp__pa_<id>__…` of that chat); Antigravity / OpenCode / Copilot /
  Cursor (`session/new` `mcpServers`; a permission prompt is auto-allowed once only when one of the call's titles
  names a `pa_` server of that chat and a real tool of that integration — Copilot's server name comes from its
  earlier `tool_call`); Codex (`thread/start` `config.mcp_servers` with a 900 s tool timeout; its MCP elicitation
  accepted only for its own `pa_` servers). Anything else keeps the agent's normal flow.

### 7.1 Live results (2026-12-06, production server, temporary test PC "MCP test (temporary)")

Prompt in each chat: send an email to mrcodium@gmail.com with Gmail. One approval per call reached the phone in every
case (no double prompt).

| Agent | Allow | Deny |
|---|---|---|
| Claude Code | ✅ sent (received in Gmail) | — |
| Antigravity | ✅ sent | ✅ not sent |
| Cursor | ✅ sent | ✅ not sent |
| OpenCode | ✅ sent | ✅ not sent |
| Copilot | — | ✅ not sent; agent reported "not allowed" |
| Codex | **pending** end-to-end verification (sign-in not working on this PC); adapter implemented and unit-tested |

Gmail's Sent folder held exactly 4 test emails, one per Allow. The production server did not yet have the preview
(it ignores the new field), so the phone showed "Wants to use mcp__pa_gmail__send_message" with argument names; the
preview, its clearing and the push text are verified by the API integration tests against Postgres.

## 8. Milestones

1. ✅ Compatibility spike (this document §2–§3).
2. ✅ Gateway, stdio bridge, local storage (config + DPAPI vault), Google OAuth on the PC, CLI `pocket-agent mcp …`,
   tests (§6). No agent adapter changes.
3. ✅ (Codex pending) Agent adapters; gateway approvals through Pocket Agent's approval system on the phone (§7).
4. API: commands, non-secret mirror, secrets sealed to the PC's key, OAuth code relay, migration, audit.
5. App and web: Integrations section.
6. Gmail end to end with each agent; release.
