# Pocket Agent — MCP chat grants: one approval per kind of work, not per email (plan)

Status: **revision 1 (2026-12-07). Approved by the owner 2026-12-07; G1 + G1-app (§8) and G2 (§9) built, tested and committed locally; not released.**
Builds on: [mcp-integrations.md](mcp-integrations.md) (gateway, bridge, approvals),
[mcp-integrations-m7-multi-account-plan.md](mcp-integrations-m7-multi-account-plan.md) (connections, write gate).

Goal: a Gmail clean-up that labels 176 threads and trashes 35 asks the user **about three times**, not ~220 times,
without weakening anything the user did not approve: sending, replying, forwarding and permanent deletion still ask
for every single action.

## 0. Owner decisions

| # | Decision (2026-12-07) |
|---|---|
| G-D1 | Fix the approval orchestration in the gateway; never hide or suppress prompts. |
| G-D2 | Moving to Trash / Spam may be approved for a chat **with a count** ("up to 35 threads"); over the count asks again. This relaxes the earlier rule "sensitive tools are never approved for more than one call" for the trash group only. |
| G-D3 | Send / reply / forward and permanent deletion: every call asks, never part of a grant. |
| G-D4 | A grant ends when the chat ends or after **1 hour**, whichever comes first; it can be revoked any time. |
| G-D5 | Ships with M7 in the next PC release (3.4.0). |
| G-D6 | Default trash count when the agent didn't declare one: **25**. |
| G-D7 | Spam marks share the trash group and its count. |
| G-D8 | G2 (revoke from the phone) is the next stage right after G1, with its own approval. |

---

## 1. Root cause (audit, 2026-12-07)

Source: `%APPDATA%\PocketAgent\agent.log` on the owner's PC, the OpenCode chat of 2026-12-07 12:00–12:15 UTC.

| Gateway log line | Count | Phone prompts |
|---|---:|---:|
| `mcp gmail/label_thread (opencode): ran` | 176 | 176 (gateway `ask`) |
| `mcp gmail/trash_thread (opencode): ran` | 35 | 35 (gateway `ask`, sensitive) |
| `mcp gmail/create_label (opencode): ran` | 5 | 5 (gateway `ask`) |
| `mcp gmail/search_threads (-): server prompt: ALLOW_ONCE` | 4 | 4 (Google's own elicitation) |
| `search_threads` / `get_thread` / `list_labels` ran | 28 | 0 (read-only → `allow`) |
| **Total** | | **≈ 220** |

The ~220 prompts came from Pocket Agent's own MCP gateway, combining two things:

1. **The gateway asks for every call that isn't read-only, and the only choices are Allow once or Deny.**
   `effectivePolicy()` (`apps/local-agent/src/integrations/policy.ts`) makes every non-read-only tool `ask`;
   `PhoneApprover.decide()` (`phone-approver.ts`) always returns `ALLOW_ONCE`, and the gateway never remembers a
   decision (`gateway.ts` `runTool`).
2. **Google's Gmail MCP tools act on one item per call.** `label_thread`, `trash_thread`, `update_message_labels`
   each take a single `threadId` / `messageId`; there is no batch tool. So the number of emails decides the number of
   calls, and therefore the number of prompts.

Also: when Google's server asks for confirmation during a call the gateway itself allowed (a read), the gateway
forwards it to the phone (`onElicitation`, `call.approvedByUser === false`) — 4 extra prompts.

**Ruled out:**

| Layer | Finding |
|---|---|
| Agent runtimes | All six pre-approve only this chat's `pa_<id>` bridge tools and leave the decision to the gateway: Claude `canUseTool` + `isClaudeBridgeTool` (`providers/claude-code/managed.ts`), Codex thread config (`providers/codex/sessions.ts`), Antigravity / Cursor / Copilot / OpenCode via the shared ACP `isBridgeCall` (`providers/antigravity/sessions.ts`). No agent prompts in the log. |
| Google OAuth | No consent screens; tokens refresh silently on the PC. |
| Overlapping layers | No prompt was asked twice: an approved gateway call answers Google's own prompt with "once" automatically. |

## 2. What already exists that we reuse

Pocket Agent already has an **"Allow for session"** path, built for Claude Code's session rules:

- Protocol: `agent.permission.requested.remember` (string ≤ 300, what would be allowed) and the decision's
  `remember: true` (`packages/protocol/src/events.ts`, `approvals.ts`).
- API: stores `remember`, refuses `remember: true` when it wasn't offered (`remember_not_offered`), records
  `rememberedForSession` in the audit (`apps/api/src/approvals/service.ts`).
- Push: a third action button **"Allow for session"** when offered (`notifications/triggers.ts`).
- App 2.7.0 (`SessionAllowButton`, `features/approvals/parts.tsx`) and web (`permission-sheet.tsx`) already show it.
- PC: `RemoteDecision.remember` reaches the `ApprovalBroker` (`apps/local-agent/src/approvals.ts`).
- The approval preview's `fields` (≤ 6 label/value pairs) can describe a grant without a schema change.

So **the core fix lives in the PC agent**: with no protocol or API changes, installed app 2.7.0 can already approve a
grant from the app, the web or the notification.

## 3. Design

### 3.1 Groups (per provider; Gmail first)

A grant covers a **group** of tools of one connection (one Gmail account), never one tool name, so "organise" covers
labelling, un-labelling and archiving (archive = remove `INBOX`).

| Group | Gmail tools (Google's official server) | Grant |
|---|---|---|
| `read` | `search_threads`, `get_thread`, `get_message`, `list_labels`, `list_filters`, `list_drafts`, `get_draft` | Already `allow`; a grant only answers Google's own confirmation prompts for the chat |
| `organise` | `create_label`, `update_label`, `label_thread`, `unlabel_thread`, `label_message`, `unlabel_message`, `update_message_labels` | For the chat (1 h), no count |
| `drafts` | `create_draft`, `update_draft` | For the chat (1 h), no count (a draft is never sent) |
| `trash` | `trash_thread`, `trash_message`, `untrash_*`, `mark_*_spam`, `unmark_*_spam` | For the chat (1 h), **with a count** (G-D2) |
| never granted | `send_message`, `reply`, `forward`, `create_filter`, `apply_sensitive_*_label`, any tool not in the table, any future permanent-delete tool | Every call asks, Allow once only (G-D3) |

- The table is a fixed, reviewed map in code (`integrations/grant-groups.ts`), keyed by provider + tool name. It
  follows `catalog.ts` and is never read from the server's own descriptions.
- **Tool definition changes:** if a grouped tool's fingerprint changes (`tool-fingerprint.ts`), it drops out of its
  group until the map is reviewed again. It asks, as today.
- **Other providers** (GitHub, custom servers): no groups in this milestone. Non-sensitive `ask` tools get a
  per-**tool** chat grant (same lifetime); sensitive tools stay Allow once. Groups for GitHub can follow later.
- `create_filter` changes how future mail is handled, so it is deliberately outside every group.

### 3.2 The grant (PC only, in memory)

```
ChatGrant {
  sessionId            // the chat (resolved from the bridge's sessionRef — never from the agent)
  agent                // provider id that made the request
  connectionId         // the Gmail account (M7); grants never cross accounts
  group                // organise | drafts | trash | read | tool:<name>
  remaining?           // trash only: how many calls are still covered
  expiresAt            // min(created + 1 h, chat end)
  grantedVia           // approval request id (audit link)
  used                 // calls run under it (for progress)
}
```

- Stored in memory only: a PC agent restart, the chat ending (`SessionRefs.releaseSession`), stopping the chat or
  revoking all clear it. It is never written to disk or synced.
- `runTool`: when the policy is `ask`, the tool's group has a live grant for **this chat + this connection**, the tool
  is not in "never granted", and (for trash) `remaining > 0` → run without asking, decrement `remaining`, and pass
  `approvedByUser = true` so Google's own prompt for this call is answered "once" (as today).
- Write gate (M7 §8.4: 2+ accounts → every write asks): unchanged. A grant satisfies the gate's ask only for the
  connection it was granted for.
- `off` tools stay refused; a grant never turns `off` into anything.
- Each call is still audited one by one: `ran (chat grant <group>, 12/35)`.

### 3.3 How a grant is offered

**a) On the first ask (works with every agent, nothing for the agent to do).** When a groupable call needs approval,
the PC sends the normal prompt plus `remember`:

- organise: `Organise Gmail (Work) — labels and archive — for this chat, 1 hour`
- trash: `Move up to 25 more threads to Trash in Gmail (Work) for this chat, 1 hour` (default count when the agent
  did not declare one; see b)
- read (Google's own prompt on a read): `Let Gmail (Work) answer reads for this chat, 1 hour`

**Allow** runs this one call. **Allow for session** runs it and creates the grant (the push already has this button).
The never-granted tools never get `remember`, and the API already refuses `remember: true` when it wasn't offered.

**b) Up front, declared by the agent (task-level approval).** Each Gmail bridge gets one extra gateway tool
`request_access` (not from Google; the gateway answers it):

```
request_access({ groups: [{ group: 'organise' }, { group: 'trash', count: 35 }], reason: string ≤ 200 })
```

- One phone card lists everything requested: "Organise (labels, archive)", "Move up to 35 threads to Trash", and
  "Agent says: …". The scope text is written by the gateway; the agent's reason is shown separately and labelled as
  the agent's words.
- Allow → all the requested grants. Deny → none; each call asks as before.
- `send`/`reply`/`forward`, unknown groups, or `count` > 500 → refused with an error the agent can read. Calling it
  never changes `off` tools.
- The bridge instructions (`gateway.ts` `instructions`) tell the agent: before working on many emails, call
  `request_access` once with the groups and the trash count; sending and replying always ask per email.
- An agent that ignores it still works through a): at most one prompt per group, plus one per 25 trashes.

**c) Progressive.** When the chat later needs a group it doesn't have (or trash runs out), only that call waits, with a
prompt for that group only. Everything else carries on; nothing restarts.

### 3.4 Progress instead of prompts

The PC adds `agent.output` system lines on the chat (an existing event, shown by every app version):

- On grant: `Gmail (Work): organising allowed for this chat until 13:15.`
- At most every 30 s while calls run under a grant: `Gmail (Work) · organise: 96 done · trash: 20/35`.
- When the grant ends (chat end / expiry / count used / revoked): one summary line with the totals.

The app does not get a live progress widget in this milestone. These lines are the progress, and the audit log keeps
every call.

### 3.5 Review and revoke

- **PC:** `pocket-agent mcp grants` lists the live grants; `pocket-agent mcp grants revoke [--all]` ends them.
- **Phone (G2):** a "Granted in this chat" row in the chat header (Gmail · organise · 42 min left · Revoke), from a
  new `integration.grants` event; Revoke sends a new `integrations.grants.revoke` command. This needs protocol, API
  and app changes, so it is a separate stage (§5).
- Until G2: stopping the chat revokes every grant immediately, and the 1-hour limit applies regardless.

## 4. Security

| Concern | Answer |
|---|---|
| Grant leaking across chats or agents | Keyed by the chat the PC resolved from the bridge's random `sessionRef` and the agent id (`SessionRefs.resolve`), never by anything the agent sends. |
| Across accounts | Keyed by `connectionId`; the write gate still applies per account. |
| Sending / replying / forwarding | Never grouped, never offered `remember`; the API refuses `remember` when not offered. Unit test per tool name. |
| Permanent delete | Google's MCP has no such tool; any future tool not in the map is "never granted". |
| Bulk trash | Counted; Trash is recoverable for 30 days; over the count asks again. |
| Prompt injection via `request_access.reason` | Shown separately as "Agent says", capped at 200 characters; the scope lines are written by the gateway. |
| Changed server tools | A changed fingerprint drops the tool from its group (asks), as `changedTools` does today. |
| Persistence | Memory only; a restart, chat end, stop, revoke or 1 hour end it. |
| Remote approval switched off | Unchanged: integration prompts are refused, so no grant can be made. |
| Audit | Every call still logged, with the grant and the count; the API records `rememberedForSession` with the scope text. |
| Old PC agents | Never send `remember` for integrations, so nothing changes for them. |

## 5. Stages — each: tests, typecheck, lint, report, wait for approval

**G1 — PC agent (the actual fix).**
- `grant-groups.ts` (map + lookup), `chat-grants.ts` (store, expiry, counts, release on chat end).
- `PhoneApprover`: offer `remember` for groupable calls; on `decision.remember` create the grant.
- `gateway.ts`: check grants in `runTool` and `onElicitation`; the `request_access` tool; updated instructions;
  audit text.
- Progress lines; `pocket-agent mcp grants [revoke]`.
- Tests: grouping (every Gmail tool name, including the never-granted list), expiry at 1 h and at chat end, the trash
  count, cross-chat / cross-agent / cross-account isolation, the write gate, changed fingerprint, `request_access`
  validation, old decisions without `remember`, Google elicitation answered once.
- Live check on this PC with the personal Gmail test account (a throwaway label on ~30 threads, trash ~5 test
  emails) through OpenCode and Claude, counting prompts.

**G1-app (small OTA + web, same time as G1).** The integration approval text "Pocket Agent never remembers it for
next time" (`apps/mobile/src/features/approvals/integration-details.tsx`, `apps/web/.../integration-details.tsx`)
becomes true-to-life: "Allow runs this once. Allow for session covers <scope> in this chat for up to 1 hour." Labels
the third button "Allow for this chat" when the preview is an integration.

**G2 — review and revoke from the phone.** `integration.grants` event + `integrations.grants.revoke` command
(protocol, API allow-list, app OTA, web): the "Granted in this chat" row with Revoke.

## 6. Versions and rollout

- PC agent: `main` has M7.2 at 3.4.0 (unreleased); live shells (branch) needs 3.5.0. G1 goes into whichever PC
  release comes next. **The owner picks the order** (§7).
- No API deploy needed for G1 (existing fields). G1-app: OTA on 2.7.0 + web deploy. G2: API deploy, then OTA.
- Compatibility: an old app/web/push without the button still shows Allow once (it already shows "Allow for session"
  whenever `remember` is offered, so app 2.7.0 works as is). An old PC never offers it.
- Rollback: reinstall the previous PC agent; grants live only in memory, so nothing to clean up.

## 7. Open items for the owner

1. Release order: G1 with M7 in the next PC release, or a separate release before/after it?
2. Default trash count when the agent didn't declare one: **25** proposed.
3. Should `mark_*_spam` share the trash count (proposed: yes, same group) or ask every time?
4. G2 (revoke button in the chat) now, or after G1 has been used for a while?

## 8. As built — G1 + G1-app (2026-12-07, uncommitted)

PC agent (`apps/local-agent`, ships in 3.4.0 with M7 — G-D5):

- `integrations/grant-groups.ts`: the fixed Gmail map, `NEVER_GRANTED_GMAIL`, per-tool keys for other providers
  (never for sensitive tools), 1-hour TTL, default trash count 25, max 500, the phone texts.
- `integrations/chat-grants.ts`: `ChatGrants` in memory: add / use (counts) / list / revoke / releaseRef, lazy
  expiry, progress lines at most every 30 s plus a trailing line, an end line when used up, revoked or expired.
- `integrations/gateway.ts`: `runTool` uses a live grant for this chat + agent + account + group before asking,
  otherwise asks with `grant` (the "Allow for this session" offer); `onElicitation` answers the server "once" under a
  grant and offers one otherwise; `pocket_agent_request_access` (listed for Gmail only, handled by the gateway,
  included in `cachedToolNames` so ACP agents pre-approve it like any bridge tool); instructions tell agents to use
  it; audit lines say `ran under chat approval "organise" (12 left)`.
- `phone-approver.ts`: sends `remember` when offered; makes the grant only when the decision carries
  `remember: true` and it was offered.
- `agent-servers.ts`: a chat's grants go with its reference (`release`).
- `service.ts`: progress / end lines go to the chat as `agent.output` (system); `ingest-server.ts` +
  `integrations/cli.ts`: `pocket-agent mcp grants` and `pocket-agent mcp grants revoke [id]`.
- `preview.ts`: the request_access card uses the gateway's own fields.

App / web (G1-app): the integration approval note says what "Allow for this session" covers when the PC offers it
(`integration-details.tsx` in both, wired from the approval card and the permission sheet). No API or protocol change.

Checks: local agent 530 tests (21 new in `test/mcp-chat-grants.test.ts`; Gmail fixture gained `label_thread` /
`trash_thread`), typecheck, lint, prettier; web typecheck, lint, 82 tests; mobile tsc + eslint (approvals).

Not done yet: a live phone check (needs PC 3.4.0 running here, i.e. the M7 release steps) and G2.

## 9. As built — G2: review and revoke from the phone (2026-12-07)

- Protocol: `agent.grants.updated` (session event, the chat's complete list of `ChatGrantView`), command
  `grants.revoke` (optional `grantId`), `GRANTS_AGENT_VERSION` 3.4.0, `CHAT_GRANTS_FEATURE` (`chat-grants`),
  `RevokeGrantsRequest`.
- Server: `POST /sessions/:id/grants/revoke` (409 `agent_outdated` below 3.4.0; no interrupt capability needed — it
  only takes access away); the event is stored like any chat event; `grants.revoke` commands are left out of a
  chat's command list (older apps can't read the kind); `chat-grants` announced to 3.4.0+ PCs. No migration.
- PC: sends `agent.grants.updated` only when the server announced `chat-grants` (an older server would count it as
  an invalid frame), on every add / end / progress; the revoke command is handled before the per-agent dispatch, so
  it works for every agent and after a restart (nothing left: Completed).
- Core: `liveChatGrants` (newest list, minus expired, nothing after the chat ended), `grantWhat`, `grantTimeLeft`.
- App + web: an "Approved in this chat" strip under the chat header; it opens a sheet with each approval (what,
  how many done, minutes left) and Revoke / Revoke all.
- Checks: repo typecheck + lint; unit tests (protocol 57, core 100, web 82, API 45, PC 532); API integration suite
  197; mobile tsc + eslint. Web at phone size with a stand-in PC, light and dark: strip, sheet, and Revoke reaching
  the PC as `grants.revoke` with the approval's id (gist 9d20f8c9c9276078de1f64a4a7a2a6c0). The phone app itself was
  not screenshotted here.
