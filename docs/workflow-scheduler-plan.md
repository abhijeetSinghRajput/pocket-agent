# Pocket Agent Scheduler: technical proposal, revision 5

Status: proposal (2026-12-16). Nothing is implemented. Once approved, it replaces the uncommitted `docs/workflow-scheduler-plan.md` (revision 4). No code changes.
Builds on: `docs/architecture.md`, `docs/security.md`, `docs/mcp-chat-grants-plan.md`, `docs/connect-in-chat-plan.md`.

### Owner decisions

| # | Decision | Date |
|---|---|---|
| D1 | Scheduled Claude steps are blocked when Claude Code is signed in with a subscription (Pro/Max/Ultra). Only supported API or cloud-provider sign-ins are allowed. Ask Anthropic for written clarification. | 2026-12-16 |
| D2 | Approved: gateway-enforced permissions with per-run policies; immutable revisions and run snapshots; the completion and safe-retry rules; per-run MCP isolation, with each agent enabled only after its tests pass; running on the PC; the clarified offline-command rules. | 2026-12-16 |
| D3 | **The cloud keeps a synchronized copy** of workflow definitions, revisions, skills, configuration, run history, step results, logs, AI outputs, status and timestamps. The PC remains the owner of execution. Agents, connector credentials and execution stay on the PC. This replaces revision 2's PC-only design (§5). | 2026-12-16 |
| D4 | ~~Read-only offline~~ → **Offline drafts** (revised 2026-12-16). With the PC offline, the phone saves edits as drafts in the cloud. Drafts are pending and never change the active workflow. On reconnect the PC validates them and creates a new revision, which still needs policy approval. Invalid drafts are kept with clear errors, and drafts that compete are never silently overwritten. The PC is the only creator and activator of revisions (§5.6). | 2026-12-16 |
| D6 | **Approval eligibility.** The newest revision that is still pending (not rejected, not discarded, newer than the active one) is the only one eligible for approval. Rejecting or discarding it makes the next older pending revision eligible again. Older revisions stay visible. Every approval names the exact revision, its hash and its policy hash (§3.1). | 2026-12-16 |
| D5 | Cloud retention: run history, step results, logs and outputs for **90 days by default, configurable**. Definitions, revisions and skills are kept as long as the workflow exists. | 2026-12-16 |

### Owner clarification (2026-12-16): provider independence

The scheduler is Pocket Agent's own system, not a feature of any AI provider:
- **Pocket Agent owns** scheduling, workflow storage, triggers, deterministic execution, approvals, cloud sync and run history.
- **AI is used** to understand requests, help create workflows and reason inside an AI step. The selected agent (Claude, Codex, OpenCode, …) is only an execution and reasoning provider behind its adapter.

Consequences:
- The Anthropic clarification is an **open compliance task, not a blocker** for scheduler development, testing or release.
- No Claude subscription or Anthropic API key is needed to use the scheduler. A workflow can have **no AI agent at all**: `agent: null`, allowed when it has no AI step.
- Claude scheduled execution stays disabled under a Claude Max / subscription sign-in (D1) until the terms question is resolved.
- Each agent is enabled independently, in its adapter, once its security and compatibility checks pass.

## Implementation status (2026-12-16, branch `feat/workflow-scheduler`, not pushed)

| Milestone | State | Notes |
|---|---|---|
| S0 | Done for the scheduler; per-agent checks continue | Docs fixed (§7), security section written, Claude isolation verified. Per-agent items stay open without blocking anything: Codex fails isolation; OpenCode retest pending (free-tier limit); Copilot not run; vendors' terms checks; Anthropic clarification (compliance task). |
| S1 | Done | Store, immutable revisions, snapshots, journal, cron/interval triggers with catch-up and overlap, deterministic steps, PC opt-in (`pocket-agent workflows enable`). |
| S2 | Done | Cloud copy (Prisma models + migration), sequenced sync with resync, drafts with claim tokens, relayed requests, run approvals, retention. |
| S3 | Done | Gateway-enforced run policy, per-run bridges, `pa_workspace`, `pa_workflow`; security-review fixes applied. |
| S4 | Done with fake SDK; live API-key run pending | Isolated Claude session, D1 sign-in detection (live probe on this PC: Claude Max → `auth_method_unsupported`). A live run needs an API-key or cloud-provider sign-in. |
| S5 | Blocked | Codex failed isolation; OpenCode and Copilot not verified. They stay `isolation_unsupported`. Antigravity and Cursor are tier C. |
| S6 | Done; device check pending | Web dashboard and phone app screens, tested end to end in real browsers (web desktop + Pixel 7, and the phone app's web build) against the real API and a PC running the real workflow feature (`apps/web/e2e/workflows.config.ts`, 3 passed). Still to check on a real Android device (see `docs/workflow-scheduler-test-status.md` §D). |
| S7 | Done | Opt-in resume (`session_lost`), security review fixes, isolation re-check when an agent's version changes (verified live: Claude Code 2.1.319). Run approvals of sensitive tools: preview approved with conditions on 2026-12-17 and implemented (`docs/workflow-approval-preview-proposal.md`, `docs/security.md`). Not done: agent-native structured output (`report_result` covers it). |

See also: `docs/workflow-scheduler-test-status.md` (tests, existing vs new failures) and `docs/workflow-scheduler-release-checklist.md`.

**Implementation notes (differences from the text above, all stricter or equivalent):**
- Run now and Cancel are relayed `workflow.request` ops, not `Command` rows: they are never stored or re-sent, so an offline PC never runs them later (§7 asked for a 2-minute TTL; this is stricter).
- Run approvals use their own table (`WorkflowAsk`), because scheduled runs have no chat session (§5.5).
- One sync item must fit one frame: step outputs over 120 KB are replaced by a marker in the cloud copy (the PC keeps the full output); a skill or revision over 120 KB stays on the PC only. §5.1 said 256 KB per step.
- The PC rewrites a draft's skill references to its own hashes (the phone never hashes).
- `run_command` on Windows runs `.exe`/`.com` programs only (no shell, so no `.cmd`/`.bat`).
- The feature turns on for PCs from 3.14.0 (`WORKFLOWS_AGENT_VERSION`); the Local Agent package is still 3.13.4, so a release (version bump) is needed before a real PC uses it.

## Revision 5 changes (from revision 4)

| Area | Revision 4 | Revision 5 |
|---|---|---|
| Approval eligibility | "Only the latest pending revision can be approved"; older ones superseded | An explicit revision **state machine** and **eligibility rule** (§3.1). Reject and discard are available and reversible. An older valid revision becomes eligible again when newer ones are rejected or discarded. |
| Schema | `Workflow.pendingRevs` | A separate, changeable `RevisionState` per revision, outside the revision's immutable content and hash. `Workflow.eligibleRev` is derived. The approval record includes `revHash` and `policyHash`. |
| Protocol | `approvePolicy` | `approveRevision`, `rejectRevision`, `discardRevision` and `restoreRevision`, each carrying `{rev, revHash, policyHash}`, refused if stale |
| Draft base check | The latest revision on the PC | The **head**: the newest revision that is active or pending |
| Tests | — | A new eligibility test matrix (§10 S2, Verification) |

## Revision 4 changes (from revision 3)

| Area | Revision 3 | Revision 4 |
|---|---|---|
| Offline editing (D4) | Read-only | Cloud **drafts** (§5.6): pending until the PC validates them, then a new revision that needs approval |
| Edit path | `workflow.request op save` (PC online only) | **Every edit is a draft**, online or offline. With the PC online, it is processed within seconds; with the PC offline, on reconnect. One path, one set of rules. |
| Cloud writes | No client writes to workflow tables | One exception: `WorkflowDraft`, a table of proposals. Every table the PC owns stays writable by the PC only. |
| Schema | — | New `WorkflowDraft` model and state machine; `Workflow.pendingRevs` (replaced in revision 5 by `RevisionState`); `WorkflowRevision.origin`; a PC-side draft ledger |
| Sync protocol | — | `workflow.drafts.pending`, `workflow.draft.claim`, `workflow.draft.content`, and a `draftResult` sync item |
| Milestones | — | S2 adds drafts and their REST routes; S6 adds the draft UI |

## Revision 3 changes (from revision 2)

| Area | Revision 2 | Revision 3 |
|---|---|---|
| Cloud data (§5) | Nothing about workflows stored in the cloud | A cloud replica of workflows, revisions, skills, runs, steps, logs and outputs. The PC is the only writer, and data reaches the cloud through a durable, sequenced sync. |
| Offline phone | "PC offline", nothing shown | The full last-synced view, read-only, with "PC online / offline since …" and "Last synced …" shown everywhere |
| Schema (§8) | PC-side only | New Prisma models `Workflow`, `WorkflowRevision`, `SkillBlob`, `WorkflowRun`, `WorkflowRunStep`, `WorkflowRunLog`, plus sync fields on `Device` and a retention setting |
| Protocol | `workflow.request` relay plus progress relay | Adds `workflow.sync` / `workflow.sync.ack` / `workflow.sync.resync`. The relay stays for edits, approvals and Run now. |
| Local agent | In-memory outbox | A persistent sync outbox (`sync/outbox.jsonl`) that survives restarts |
| Security docs | Unchanged | `docs/security.md` gains a "Workflow data in the cloud" section: what syncs and what never does |
| Milestones (§10) | S0–S6 | S0–S7: a new S2 for cloud sync; the phone UI milestone includes the offline view |

## Context

Revision 1 settled the direction:

- Reuse the user's own agents (Claude Code, Codex, Antigravity, OpenCode, Copilot, Cursor).
- Run the scheduler on the PC.
- Bind each workflow to one agent explicitly, with no automatic fallback.
- Start a fresh session per run.

The owner then added seven requirements:

1. Keep data minimal in the cloud (superseded by D3 in revision 3).
2. Enforce permissions at the gateway.
3. Run every execution from an immutable snapshot.
4. Make completion detection reliable.
5. Give each run its own MCP configuration.
6. Treat the Claude terms of service as an early decision.
7. Define offline command semantics.

This revision applies them. It is based on further reading of the repository and of vendor docs.

### Summary of changes from revision 1

| Area | Revision 1 | Revision 2 |
|---|---|---|
| Cloud data | `Device.workflows` mirror, a `WorkflowRun` table, run summaries | *(Superseded by revision 3, §5: the cloud keeps a full synchronized replica.)* |
| Workflow edits | `workflow.save` command (the definition would sit in `Command.payload`) | Relay-only `workflow.request` request/response; only `workflow.run` / `workflow.cancel` are Commands, with IDs only. The PC syncs the result back to the cloud (revision 3). |
| Permission enforcement | The workflow policy gate in front of each agent's approval callback | **The MCP gateway is the only enforcement point.** Native agent tools are removed; work in the project goes through a new gateway server, `pa_workspace`. |
| Agent eligibility | `unattendedOk` from the approval route | `isolationTier` A/B/C from a verified **isolation contract** (§2.2) |
| Versioning | A policy hash on the workflow | Immutable `WorkflowRevision` + content-addressed skills; each run pins a `RunSnapshot` |
| Completion | The `report_result` tool | An outcome decision table over transport end events, process state, watchdog, `report_result` and the persisted journal |
| MCP config | Per-chat `mcpServers`, global user servers ignored | A dedicated agent process per run, with strict per-run MCP and user servers suppressed (verified per agent) |
| Claude ToS | A risk to decide before S2 | **Decision D1 in S0**, with the supported sign-in methods identified (§6) |
| Offline commands | "Settle the contradiction" | The actual behaviour is stated (§7); interactive commands are separated from local scheduled runs |
| Milestones | S0–S6 | S0 widened to decisions plus the isolation spikes; `pa_workspace` added; the API milestone shrinks |

---

## 1. Architecture

```
Phone ──WSS── API (Render) ─────────────WSS── Local agent (PC)  ← execution owner, the only writer
  reads the cloud replica      Postgres replica (read-only for      ┌ Workflow Store: revisions, skills, run journals
  (works with the PC offline)    clients): workflows, revisions,     ├ Sync Outbox (persistent, sequenced) ──workflow.sync──▶
  edits/approve/Run now go        skills, runs, steps, logs,         ├ Scheduler Runtime: triggers, runs, outcome resolver
  to the PC through the relay     outputs; lastSyncedAt per device   ├ Agent Adapter Layer: dedicated process per run
  drafts: phone → cloud (any time)  relay: workflow.request/response,  ├ MCP Gateway (existing): the ONLY tool enforcement point
                                  run.progress (live)                └ existing: ApprovalBroker, PhoneApprover, policy.json
```

- **The PC is the only writer of workflow data.** The cloud only applies what the PC syncs. It never creates or changes a revision, a run or a step itself. The phone writes only *drafts*, which are proposals the PC may accept or reject (§5.6).
- Agents, connector credentials and execution never leave the PC.

- The Scheduler Runtime depends only on `AgentAdapter` and `McpGateway`. It never imports a provider module.
- Deterministic steps (`mcp`, `notify`, `condition`, `approval`) run in the scheduler and never start an agent.

## 2. Gateway-enforced permissions and per-run isolation (points 2 and 5)

### 2.1 Enforcement model
- **Every tool a scheduled agent can use is an MCP tool served by the Pocket Agent gateway.** The gateway decides allow, ask or deny on its own. Whether the agent auto-approved the call does not matter, because the gateway checks it again on arrival.
- **Run-scoped identity.**
  - Each run's bridge processes start with `--run <runId>` and a per-run random capability token, held by `SessionRefs` in `phone-approver.ts`. The gateway resolves the token to the run's `RunSnapshot.policy`.
  - Today the shared ingest token plus a session reference identifies a chat. A run token is unique to the run and dies with it.
- **The effective policy is the intersection.** It is the stored integration policy (`McpGateway.policyFor` → `effectivePolicy` in `integrations/policy.ts`) narrowed by the run snapshot's policy.
  - Tools outside the snapshot are hidden in `tools/list` and refused if called.
  - Sensitive tools are never `allow`, as today.
  - Grants last only for the run, use the run token as their key in `chat-grants.ts`, and are never shared with chats.
- **New built-in gateway server `pa_workspace`.** It sits next to the existing built-ins (`integrations/builtin-servers.ts`) and is how the agent works in the project:
  - Tools: `read`, `list`, `search`, `write`, `edit`, and `run_command`.
  - `run_command` takes an argv-pattern allow-list from the policy and runs with no shell interpolation.
  - Every path is resolved and checked against the snapshot's `paths` (inside the existing `folderAccess` allow-list) on every call.
  - Its tools appear in the policy as `pa_workspace.write(src/**)` and similar.
- **Native agent tools** (Claude Read/Edit/Bash, Codex shell/apply_patch, ACP fs/terminal):
  - They are **removed from the session** where the agent supports it.
  - Where they can only be *denied* at the process level, they are denied for the whole run.
  - They are never left to the agent's own approval settings.

### 2.2 Isolation contract (decides whether an agent may run unattended)

An adapter may run a scheduled step only if it can guarantee all three of these for a **dedicated agent process started for this run** (never the process shared with interactive chats):

1. **Only Pocket Agent MCP servers.** The user's global and project servers are suppressed, as are vendor connectors such as claude.ai connectors and Copilot's built-in GitHub MCP.
2. **No native mutating tools**, either removed or denied at the process level.
3. **Nothing written** to the user's agent config, and the user's sign-in reused unchanged.

| Agent | Mechanism | Tier |
|---|---|---|
| Claude Code (SDK 0.3.319) | `settingSources: []`, `strictMcpConfig: true`, `mcpServers` (ours only), `tools: []`, `env: {...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1'}`. Every item is verified in `sdk.d.ts` and the docs. Today `managed.ts` sets none of these. | **A**: verified, subject to D1 |
| Codex app-server | The `thread/start` `config` is a per-key override that merges with `config.toml`. Plan: list the user's server names (via app-server status or a config read limited to names), then set `mcp_servers.<name>.enabled=false`, `features.shell_tool=false` and `sandbox_mode=read-only`. A separate `CODEX_HOME` would break file-based sign-in. | **B**: spike |
| OpenCode (`opencode acp`) | `session/new` servers are *added* to the configured ones. Plan: launch the process with the user's servers set `"disabled": true` and `permissions` deny `edit`/`bash`, using `OPENCODE_CONFIG*` env vars. Those vars exist in the binary but are undocumented. | **B**: spike |
| Copilot (`copilot --acp`) | Process flags `--disable-builtin-mcps`, `--disable-mcp-server <name>` (per name) and `--available-tools`/`--deny-tool` (deny wins over `--yolo`). `session/new` servers are probably added; `COPILOT_HOME` would break sign-in. | **B**: spike |
| Antigravity (`agy acp`) | No per-session settings on `acp` (`--settings` exists only on top-level `agy`). Moving `--gemini-dir` moves sign-in too. | **C**: not supported |
| Cursor (`cursor-agent acp`) | An open vendor bug says `session/new` `mcpServers` is silently ignored. No per-session way to disable tools was found. | **C**: not supported |

Tier A may be offered once D1 is resolved. Tier B is offered only after its S0 spike passes. Tier C agents can be bound to a workflow, but the workflow cannot be enabled; it is blocked with `isolation_unsupported` and the reason is shown. They are re-checked on every agent version change.

**Isolation probe.** At preflight, the adapter starts the run's process and calls MCP `tools/list` through our bridge. It then asks the agent's own tool inventory where one exists (Claude system `init` lists tools and MCP servers; ACP and Codex report it at session start). If anything appears beyond what the snapshot allows, the run fails with `isolation_violation` before the prompt is sent.

### 2.3 S0 isolation test results (2026-12-16)

These were throwaway tests in a temporary folder outside the repo, one short prompt each. No user config was changed. Where a test needed a "user" MCP server, one was simulated: for Codex with process-level `-c` overrides, and for OpenCode with `OPENCODE_CONFIG` pointing at a temp file.

| Agent | Result | Evidence |
|---|---|---|
| **Claude Code** (SDK 0.3.319, CLI 2.1.319) | ✅ **Passes.** Tier A confirmed. | With `settingSources: []`, `strictMcpConfig: true`, `tools: []` and only `pa_test`, the system `init` listed **one** tool (`mcp__pa_test__pa_echo`) and one MCP server. `canUseTool` was still called for it, and the turn ended `success`. Without isolation, the same PC gave **41** tools (Bash, Edit, …) plus the user's claude.ai connector. Sign-in detection without secrets works: `accountInfo()` gave `apiProvider: firstParty`, `subscriptionType: Claude Max`, `apiKeySource: none`, which is exactly the case D1 blocks. |
| **Codex** (0.172.0, app-server) | ❌ **Not passing yet.** Stays tier B. | `mcpServerStatus/list` gives server names without secrets. A per-thread `config.mcp_servers.<name>` **replaces the whole entry**, so `{enabled:false}` alone is rejected ("invalid transport"), but `{command:'pa-disabled', enabled:false}` works. The simulated user server did not start; only `pa_test` did. `features.{apps, image_generation, goals, sleep_tool, view_image, browser_use, computer_use, in_app_browser, multi_agent(_v2), code_mode(_host)} = false` and `web_search = 'disabled'` removed those tools. **But the model still reported `functions.exec`, `apply_patch` and `collaboration.*` (sub-agents).** With `approvalPolicy: untrusted` and a `read-only` sandbox these would ask through our callback, but reads that Codex considers safe could still run natively, outside the gateway. MCP calls arrive as `mcpServer/elicitation/request`, which the existing code already handles. |
| **OpenCode** (2.4.5, `opencode acp`) | ⏳ **Incomplete:** free usage limit reached (429, retry in about 61 min). | `OPENCODE_CONFIG_CONTENT` **is honoured** and merges over `OPENCODE_CONFIG`: the simulated user server was turned off (`enabled:false` with a placeholder `command`), and `tools`/`permission` removed edit, glob, grep, read, shell, sub-agent, webfetch and websearch (the control run had all of them). **One gap:** a code-mode tool, `execute`, remained. It exposes `tools.pa_test.pa_echo` plus OpenCode built-ins (`automation.*`, `generate_image/video`, `worktree_create`, `session.move/rename`), and called `pa_echo` with **no** ACP permission request. Our gateway still sees MCP calls made through `execute`, but OpenCode's own built-ins behind it bypass us. The rerun with `tools.execute:false` was cut off by the usage limit. The limit error is structured (`provider.free-limit`, `status 429`, `retryAfterMs`), which maps cleanly to `quota_exhausted` with a reset time. |
| **Copilot** | Not run (owner's choice; quota). | — |
| **Antigravity, Cursor** | Not run. They stay tier C (§2.2). | — |

**Consequences for the plan:**
- **Claude** is the first agent for S4, under D1. Only API-key, cloud-provider or gateway sign-ins can run scheduled steps. This PC is signed in with Claude Max, so on this PC scheduled Claude steps would be blocked with `auth_method_unsupported` until an API key or provider is set up in Claude Code.
- **Codex:** the remaining work is finding documented switches for `functions.exec`, `apply_patch` and sub-agents, or confirming they are governed by the approval callback with **no** native auto-run in `read-only` + `untrusted`. Until then, `unattendedOk = false`.
- **OpenCode:** rerun with `tools.execute:false` after the limit resets. If `execute` can be turned off and `pa_echo` still works directly, OpenCode passes.
  - **Retest attempts (2026-12-16 21:43 and 22:57):** both hit the free-tier limit again (`provider.free-limit`, retry after about 67 minutes). The limit seems to roll forward with each attempt, so the retest needs a provider connected in OpenCode (or a paid plan). Until it passes, OpenCode stays `isolation_unsupported`; if any unrestricted tool remains after `execute` is off, it does not pass (owner rule).
- **The isolation probe is weak for Codex and OpenCode.** Their tool lists here came from the model itself, not from a protocol message. For them the probe must rely on what the protocol reports (MCP startup status, tool-call events), plus refusing any tool call outside our servers at runtime. Claude's `init` message is the only authoritative tool inventory found so far.

## 3. Execution versioning (point 3)

- **`WorkflowRevision`** (immutable): `{ workflowId, rev, hash, createdAt, definition, instructions, skills: SkillRef[], policy, agentBinding }`.
  - It is stored as `workflows/<id>/rev/<rev>.json`, and `hash` is the sha256 of the canonical JSON.
  - Every save creates a new revision. Revisions are never edited.
- **Skills** are content-addressed. Each version is stored at `skills/<name>/<sha256>/` (a `SKILL.md` plus files), and `SkillRef = { name, sha256 }`.
  - Skills are imported into this store on purpose. The agent's own global skills folders (for example `~/.claude/skills`) are never read at run time, because they can change.
- **The policy approval is bound to the revision hash.** The workflow's `activeRev` moves only to an approved revision. A newer unapproved revision is *pending* and is never scheduled. (Cloud *drafts*, §5.6, are proposals that come before a revision.) Approval follows §3.1.
- **`RunSnapshot`**, written to `runs/<runId>/snapshot.json` before preflight: `{ runId, workflowId, rev, revHash, skillHashes, policyHash, agent: {id, model, versionAtStart}, trigger, scheduledFor }`.
  - The run reads only from the snapshot, plus the skills store, which is append-only.
- **Edits during a run.** Saving creates rev N+1, and the running execution keeps rev N. Deleting or disabling the workflow does *not* cancel a running execution; cancelling is a separate explicit action.
- **Skills reach the agent.**
  - All agents: a `pa_workflow.read_skill(name)` tool that serves only the snapshot's skill versions, plus each skill's name and description in the prompt.
  - Claude only (optional, NI): `plugins: [{type:'local', path: runs/<runId>/plugin}]` built from the snapshot. It works only if plugin skills load with `settingSources: []`.

### 3.1 Revision states and approval eligibility (D6)

**Content and state are separate:**
- A revision's content (definition, instructions, skills, policy) and its `hash` never change.
- Its **state** is separate, changeable metadata, `RevisionState`. The state is not part of the hash.
- Only the PC changes states, and the change reaches the cloud through sync.

**States:**

| State | Meaning | Eligible for approval? |
|---|---|---|
| `pending` | Created from an accepted draft, not yet decided | Only if it is the newest pending revision newer than `activeRev` |
| `active` | The approved revision that scheduled runs use (exactly one per workflow, or none) | — |
| `previous` | Was active before a newer revision was approved | No (see "Rollback" below) |
| `rejected` | The user declined it at approval review (with an optional reason) | No |
| `discarded` | The user withdrew the change | No |
| `superseded` | Pending, but older than a revision that has since been approved | No |

**Transitions** (all made by the PC, and all needing the PC online, like approval):
```
pending ──approve──▶ active        (the old active → previous; pending revs older than it → superseded)
pending ──reject───▶ rejected      ──restore──▶ pending
pending ──discard──▶ discarded     ──restore──▶ pending
```
- `restore` is allowed only while the revision is newer than `activeRev`. Otherwise it would be superseded at once, so it is refused with `older_than_active`.

**Eligibility rule** (one pure function, `eligibleRev(workflow)`, used by the PC, the API and the UI):
> `eligibleRev = max { r | state(r) = pending ∧ r > activeRev }`, or none if there is no such revision.

Consequences:
- **Rejecting or discarding the newest pending revision makes the next older pending revision eligible at once,** as long as it is newer than `activeRev`. A newer revision being rejected never blocks an older valid one permanently.
- **Restoring a newer revision** makes it the eligible one again, and the older one becomes ineligible, but it stays `pending`, not superseded.
- **Approving the eligible revision K** marks every pending revision older than K as `superseded`. No pending revision newer than K can exist, because K was the newest.
- **All revisions stay visible** in the history with their state, who decided and when. Nothing is deleted while the workflow exists.

**Lineage note.** A draft is based on the **head**: the newest revision that is `active` or `pending` (see the base check in §5.6). So rev N+2 may contain N+1's changes.
- If N+1 is rejected and N+2 is approved, N+1's changes are activated **as part of N+2**.
- The approval screen therefore always shows the full diff of the eligible revision **against `activeRev`**, not against its parent.
- It also warns: "Includes changes from revision N+1, which you rejected."

**Approval names one exact revision:**
- `workflow.request {op:'approveRevision', workflowId, rev, revHash, policyHash}`.
- The PC checks that `rev === eligibleRev`, that `revHash` matches the stored content hash, and that `policyHash` matches the hash of that revision's policy. Otherwise it refuses with `stale_approval` and returns the current `eligibleRev`, so the phone can re-render. Example: a newer revision arrived, or this one was rejected on another device.
- The approval record `{rev, revHash, policyHash, approvedAt, approvedBy (user + session), agentVersion, authMethod}` is stored in `RevisionState` and synced.
- **At every run's preflight** the PC checks `activeRev`'s approval record against the revision's actual `revHash` and `policyHash`. On a mismatch the workflow is disabled with `approval_mismatch`.
- `rejectRevision`, `discardRevision` and `restoreRevision` carry the same `{rev, revHash}` and are refused with `stale_decision` if the state changed in the meantime.

**Rollback** (approving a `previous` revision again) is not part of this flow. To roll back, the user edits from that revision, which creates a draft and a new pending revision, then approves it as usual. This keeps "newest eligible" as the only rule.

## 4. Completion reliability (point 4)

**Run journal** `runs/<runId>/journal.jsonl` (append, fsync per entry):
`run.started` → `step.started` → `gateway.call {tool, mutating, decision, ok}` → `result.reported` → `transport.end {kind, detail}` → `process.exit {code}` → `step.ended {outcome}` → `run.ended`.

**Evidence per agent step:**

| Signal | Claude | Codex | ACP agents |
|---|---|---|---|
| T: turn-end event | `result` message (`subtype` success / error_*) | `turn/completed` status (completed / failed / interrupted) | `session/prompt` response `stopReason` (end_turn / max_tokens / refusal / cancelled …) |
| P: process state | SDK process exit/error | app-server exit, RPC channel closed | ACP process exit, RPC closed |
| W: watchdog | step and run timeouts | same | same |
| R: `report_result` | validated against `outputSchema`, last call wins, accepted only while the step is active | same | same |
| J: journal | gateway-side mutating calls, recorded by the gateway, not the agent | same | same |

**Outcome rules** (first matching row wins):

| # | Rule | Outcome |
|---|---|---|
| 1 | W fires | `TimedOut` (interrupt → stop → kill the process tree) |
| 2 | P dies before T | `Failed(agent_crashed)` |
| 3 | T is error, refusal or max_* | `Failed(agent_error:<detail>)`; any R is kept as partial output |
| 4 | T is success and the step has an `outputSchema`, but no valid R | One repair turn in the same session ("call report_result"); still none → `Failed(no_result)` |
| 5 | T is success and R is valid, or there is no schema | `Succeeded`; the output is R or the final assistant text |

- **The agent can't claim success by itself.** R alone is never enough without T. A process exit code of 0 is never enough without T.
- **Retry is safe only if J has no mutating gateway calls in the failed attempt.** Otherwise the run is not retried automatically and the user is notified with the list of calls.
- **Restart recovery:** a run with `step.started` and no `step.ended` becomes `Failed(interrupted)`, and J shows what already happened. Runs are never resumed automatically.

## 5. Cloud replica of workflow data (D3, D4, D5; replaces revision 2's §5)

### 5.1 What syncs, and what never leaves the PC

| Synced to the cloud (Postgres) | Never leaves the PC |
|---|---|
| Workflows: name, enabled, active and draft revision, next and last run, last status | Agent credentials and sign-in files; the agent only reports its sign-in *method* (e.g. `apiKey`) |
| Every `WorkflowRevision`: definition, instructions, steps, policy, agent binding, approval record | Connector credentials (the DPAPI vault) and `integrations.json` secrets |
| Skills: content-addressed `SkillBlob` (`SKILL.md` + files), uploaded once per sha256 | Agent processes, the run-token secrets, the ingest token |
| Runs: snapshot, trigger, status, failure code, timestamps, agent/model/version/sign-in method, usage | Contents of local files read or written through `pa_workspace` (only the path and size are logged, as for chats today) |
| Steps: status, attempts, timings, `report_result` data, final assistant text | Environment variables, `run_command` stdout/stderr beyond the capped excerpt (see below) |
| Logs: assistant messages, tool-call records (tool, decision, status, summarized input via the existing `claude-code/summarize.ts` rules), gateway journal entries, errors | |

- **Logs follow the privacy rules chats already use.**
  - Tool inputs are summarized, not stored raw.
  - Write/Edit bodies are logged by size only.
  - Connector tool arguments are kept as names only, as `docs/security.md` already requires.
  - `run_command` output is capped at 4 KB per call, with a marker when cut.
- **Size limits per run:** logs 2 MB, outputs 256 KB per step. Anything larger is truncated in the cloud and marked, and the full copy stays on the PC.

### 5.2 Sync protocol (the PC writes, the cloud applies)
- **Persistent outbox on the PC** (`%APPDATA%\PocketAgent\sync\outbox.jsonl`).
  - Every change to the workflow store, and every journal entry, is appended with a per-device, increasing `seq`.
  - The existing in-memory outbox (`apps/local-agent/src/outbox.ts`) is not used for this, because it loses data on restart.
- **Messages:**
  - `workflow.sync {fromSeq, items: [{seq, entity: workflow|revision|skill|run|step|log, op: upsert|tombstone, data}]}` is sent in batches of 256 KB or less, the envelope limit. Logs and skills are split into chunks.
  - The API applies a batch in one transaction, idempotently (upsert by `(deviceId, seq)` and the entity key), then answers `workflow.sync.ack {seq}`.
  - The PC drops acknowledged entries from its outbox once the matching local data is past `keepLastRuns`.
- **On reconnect,** the API sends its high-water mark (`Device.workflowSyncSeq`) and the PC resends from there.
  - `workflow.sync.resync` asks for a full snapshot (all workflows, revisions, skills, and runs within retention). It is used after a cloud reset, a seq gap, or a schema version bump.
- **Live progress** still uses the relay-only `workflow.run.progress` so the phone updates instantly. The durable copy arrives through sync, batched every 2 s or so while a run is active.
- **Conflicts can't happen:**
  - The PC is the only writer.
  - The phone's edits are drafts (§5.6). The PC turns them into revisions, and those come back through sync.
  - The cloud rejects sync items for workflows owned by another device.

### 5.3 Phone and dashboard behaviour
- **Data source.** Lists, details, revision history, run history, step results, logs and outputs are read **from the cloud replica** through new REST routes. They work the same whether the PC is online or not.
- **Freshness is shown on every workflow screen:**
  - PC status from existing presence: "PC online", or "PC offline since 14:02".
  - `lastSyncedAt` per device: "Last synced 14:01".
- **A run that looks "running" in the cloud while the PC is offline** is shown as "Running when last synced, PC offline since …", never as running now. The PC sends the real outcome when it reconnects.
- **With the PC offline (D4):**
  - Editing and creating workflows are available as **drafts** (§5.6).
  - Approve policy, enable/disable, delete, Run now and Cancel are disabled, with "Needs your PC online". These act on execution, so they are never queued.
- **The active workflow shown is always the PC's latest synced revision.** Drafts appear separately, each with its status badge. A draft never replaces what the phone shows as active.

### 5.4 Retention and deletion (D5)
- **Runs, steps and logs:** deleted in the cloud after `workflowHistoryRetentionDays`, default 90, set per user. This is added to the existing `apps/api/src/jobs/retention.ts`.
- **Workflows, revisions and skills** are kept while the workflow exists.
- **Deleting a workflow** (from the phone, PC online) creates a tombstone that is synced, and the cloud then deletes its revisions, runs and unreferenced skills.
- **"Delete history"** removes runs on both the PC and the cloud.
- **The PC keeps its own local history** per `memory.keepLastRuns`. Cloud retention never deletes PC data.
- **When a PC is removed,** its synced workflows stay visible read-only, marked "PC removed", until the user deletes them.

### 5.5 Still minimal (unchanged from revision 2)
- `Command` rows for `workflow.run` / `workflow.cancel` carry IDs only.
- `Approval` rows hold the tool name and run ID, with no argument values.
- Scheduled sessions do **not** create `AgentSession`, `AgentEvent` or `ChatMessage` rows. Run logs live only in the workflow tables, so chat retention and run retention stay separate.
- Push payloads follow the existing rule: a title, the workflow name and the PC name. No outputs or logs.
- `docs/security.md` gains a section, "Workflow data in the cloud", with the table in §5.1, and its threat table gets a row for the replica: data that is stale, or a phone trying to write to it.

### 5.6 Drafts (D4: offline drafts; also the only edit path)

**Principle:** a draft is an untrusted *proposal* stored in the cloud. Only the PC turns a draft into a `WorkflowRevision`, and only an approved revision becomes active. Every edit is a draft, whether the PC is online or not. With the PC online it is processed within seconds; with the PC offline, it waits until the PC reconnects.

**What a draft holds:**
- The complete proposed definition, not a diff.
- `baseRev` and `baseRevHash`: the revision it was edited from. This is null for a new workflow.
- Any new or changed skill files, inline and at most 1 MB. The PC hashes them into its skills store, and the cloud `SkillBlob` stays written by the PC only.
- `version`, used for optimistic locking.
- The author device and session.

Delete, enable/disable, approve, Run now and Cancel are **not** drafts. They need the PC online.

**Draft state machine** (in the cloud; every change is audited):
```
pending ──claim──▶ claimed ──▶ accepted  (terminal; linked to the new revision)
   ▲                  │   └──▶ rejected  (errors kept)  ──edit──▶ pending
   │                  │   └──▶ conflict  (stale base)   ──rebase/edit──▶ pending
   └──lease expired───┘
pending | rejected | conflict ──user discards──▶ withdrawn     (only by explicit user action)
any open draft ──user rebases into a new draft──▶ superseded   (the old draft is kept and linked)
workflow deleted on the PC ──▶ orphaned (kept; "create as a new workflow" is offered)
```
- A draft is **never deleted automatically** while it is `pending`, `rejected`, `conflict` or `orphaned`.
- `accepted`, `withdrawn` and `superseded` drafts follow the 90-day history retention (D5).

**Processing on reconnect (or immediately when online):**
1. **The API tells the PC what's pending.** After the sync handshake, the API sends `workflow.drafts.pending` with the IDs, versions, `workflowId`, `baseRev` and `submittedAt` of open drafts, oldest first. It sends this again whenever a draft is submitted while the PC is online.
2. **The PC claims each draft in `submittedAt` order,** one workflow at a time, with `workflow.draft.claim {draftId, version}`.
   - The API marks the draft `claimed` with a `claimToken` and a 2-minute lease, and returns `workflow.draft.content`.
   - While a draft is claimed, phone edits get 409 "Being checked by your PC".
   - If the version changed, the API answers `changed` and the PC re-reads the list.
3. **The PC validates the draft,** in this order:
   - **Base check (conflict).** `baseRev` must equal the workflow's **head**: the newest revision that is `active` or `pending` (§3.1). Rejected, discarded and superseded revisions are never the head. For a new workflow, the name must not collide; a collision is a warning, not a rejection.
     - If the base is stale, the result is `conflict` with `currentRev` and `currentRevHash`. Drafts are **never merged automatically**.
   - **Schema.** The strict Zod `WorkflowRevision` check, plus size limits.
   - **Policy.** `paths` must be inside `folderAccess`; there must be no bypass or native-tool rules; the integrations and tools must exist; `commands` must be well-formed argv patterns; the cron/tz must be valid.
   - **References.** Skill files parse, and `report_result` schemas are valid JSON Schema.
   - An agent that is missing or signed out is **not** a validation failure. The revision is created and the problem is shown later, at approval and at preflight.
4. **If the draft is valid,** the PC writes `rev = latest + 1` with `origin: {kind:'draft', draftId, draftVersion}`. It creates `RevisionState {status:'pending'}` and leaves `activeRev` **unchanged**. The new revision becomes the eligible one (§3.1).
5. **If the draft is invalid,** the result is `rejected` with `errors: [{path, code, message}]`.
6. **Durable reporting.** The PC appends the revision, and then a `draftResult` item, to the sync outbox in that order. The API applies the result only if its `claimToken` matches.
7. **Idempotency.** The PC keeps a ledger, `workflows/drafts-ledger.json`, of `(draftId, version) → result`. If the PC crashes after writing the revision and before the ack, the next claim returns the same result, and no second revision is created.

**Several drafts are handled explicitly:**
- **Two edits to the same draft** (phone and dashboard): the save carries `If-Match: version`. A mismatch gives 409 with the server copy, and the user chooses. Nothing is overwritten.
- **Several drafts on the same workflow,** all based on rev N: the oldest valid one becomes rev N+1. Each of the others becomes `conflict`, showing "Based on revision N; revision N+1 now exists", with a three-way view (base, theirs, current).
  - The user can **Rebase**, which creates a new draft from their content on base N+1 and marks the old one `superseded`, after reviewing the diff.
  - Or the user can **Discard** it.
- **Accepted revisions waiting for approval:** several can be `pending` at once. Exactly one is eligible, chosen by the §3.1 rule. Reject, discard and restore change which one, and approving marks the older pending ones `superseded`. All of them stay visible.
- **A new-workflow draft** gets its `workflowId` from the PC when accepted, recorded in `draftResult`. Two new-workflow drafts with the same name both become separate workflows, and the second gets a name warning.

**Approval and activation (unchanged authority):**
- After a draft is accepted, the phone shows "Revision N+1 is ready; approve to activate", with the policy diff. Approval goes to the PC through `workflow.request op approveRevision {rev, revHash, policyHash}` (PC online), following §3.1.
- The PC moves `activeRev` and syncs it. Until then, scheduled runs keep using the previous `activeRev`.
- A revision created from a draft is never approved automatically, even when its policy is unchanged.

**Security:**
- Drafts are untrusted input to the PC: strict validation, size caps, and nothing runs before approval.
- The draft API checks that the user owns the workflow and the device.
- Drafts never contain credentials. The schema has no secret fields, and connector accounts are referenced by ID only.

## 6. Claude authentication and terms (point 6): decided as D1

**What the docs say:**
- Agent SDK overview: third-party developers may not "offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK".
- Legal and compliance:
  - Developers must "use API key authentication through Claude Console or a supported cloud provider".
  - They must not "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users".
  - They must not "collect, store, or intermediate Claude.ai credentials".
- The same page allows "an end user … signing in to the unmodified Claude Code binary with their own Claude subscription".
- The docs do not specifically address a local service that drives the user's own Claude Code through the SDK.

**Sign-in methods identified as supported for programmatic use** (these are configured in Claude Code itself; Pocket Agent never holds the credentials):
1. A Claude Console API key (`ANTHROPIC_API_KEY` or `apiKeyHelper`).
2. Amazon Bedrock, Google Vertex AI or Microsoft Foundry.
3. An LLM gateway (`ANTHROPIC_AUTH_TOKEN`).

These are allowed **only if the user already has them configured**, so no new key becomes mandatory.

**Detection without reading secrets.** On the run's process, use SDK `query.accountInfo()` (`apiProvider`, `apiKeySource`, `tokenSource`) and the system init `apiKeySource`.

**D1 (decided 2026-12-16):**
- Claude may be used for scheduled steps only when the detected sign-in is an API key, a cloud provider or a gateway.
- With a Pro/Max/Ultra subscription sign-in, the step is blocked as `auth_method_unsupported`. The message says so, and the user can choose another agent or configure an API key in Claude Code.
- Ask Anthropic for written clarification or approval (via their sales contact) about subscription users. Revisit this if they approve.

**Wider exposure (outside the scheduler):** interactive managed chats already drive the SDK with subscription logins. The owner should review this as a separate item.

Other vendors (OpenAI Codex with a ChatGPT plan, Copilot, Cursor, Google) get the same terms check in S0 before their tier counts as launchable.

## 7. Offline command semantics (point 7)

**Actual behaviour, from the code:**
- `createCommand` (`apps/api/src/commands/service.ts:182`) refuses a command for an offline PC: it is set to `Failed(device_offline)` and never queued.
- A command created while the PC was online, which was still `Pending` (not delivered) when the socket dropped, is re-sent on reconnect by `resendPending` (`:324`, called from `agent-gateway.ts:469`), but only before its `expiresAt`.
- TTLs come from `COMMAND_TTL_MS` (`packages/protocol/src/commands.ts:218`): `instruction` 15 min, `session.start` 2 min, others 1–5 min, `agent.install` 15 min.
- The PC runs each `commandId` at most once and drops anything past its expiry.

**Doc fixes** (part of S0; docs only):
- `docs/websocket-events.md:62`: "Commands still Pending — created while the PC was connected but not yet delivered — are re-sent after reconnect only until their `expiresAt` (`COMMAND_TTL_MS`). Commands are never created for an offline PC."
- `docs/security.md:64` and `docs/architecture.md:329`: change "nothing is queued" to that same bounded statement.

**The scheduler's rules:**
- **Interactive commands** (`instruction`, `session.*`, `workflow.run`, `workflow.cancel`) follow the rule above. `workflow.run` gets a short TTL (2 min), so a "Run now" never runs late as a surprise.
- **Scheduled triggers are not commands.**
  - They are local, persisted PC state created by an approved revision. The cloud never sends or replays them.
  - A trigger missed while the PC was off or asleep is handled only by the revision's `catchUp` (`skip` | `once`, default `skip`).
  - Losing the cloud connection does not stop a run. An "ask" during that time cannot reach the phone, so it counts as `approval_timeout` and is handled according to the policy's `onAskTimeout`.
  - Disabling scheduled runs on the PC stops all triggers regardless of the cloud.

---

## 8. Schema (revised, `packages/protocol/src/workflows.ts`)

```ts
Workflow = { id, name, enabled, activeRev: number|null, eligibleRev: number|null /* derived, §3.1 */, createdFromAgent?: AgentId }
RevisionState = { workflowId, rev, status: 'pending'|'active'|'previous'|'rejected'|'discarded'|'superseded',
                  changedAt, changedBy?: {userId, sessionId}, reason?: string, supersededByRev?: number,
                  approval?: { revHash, policyHash, approvedAt, approvedBy, agentVersion, authMethod } }   // not part of the revision hash
WorkflowRevision = {
  workflowId, rev, hash, createdAt,
  origin: { kind: 'draft', draftId, draftVersion } | { kind: 'pc' },   // which draft produced it
  agent: { id: AgentId, model?: string, effort?: string, continuity: 'fresh'|'resume' },
  trigger: {kind:'cron',expr,tz} | {kind:'interval',everyMin} | {kind:'manual'},
  catchUp: 'skip'|'once', overlap: 'skip'|'queue-one',
  instructions: string, skills: SkillRef[], steps: Step[],
  policy: RunPolicy, retry: {maxAttempts:0..3, backoffMin, retryOn: FailureCode[]},
  limits: {runTimeoutMin, stepTimeoutMin, maxRunsPerDay}, notify: {...}, memory: {keepLastRuns, passPreviousResult},
  // approval lives in RevisionState (state is changeable; content is not)
}
RunPolicy = {
  paths: string[],                                      // inside folderAccess; checked on every call
  tools: Rule[]  /* e.g. {tool:'pa_workspace.write', match:'src/**', decision:'allow'|'ask'} */,
  commands: ArgvPattern[],                              // for pa_workspace.run_command
  onAskTimeout: 'deny'|'pause-run', askTimeoutMin,
}   // no field can express bypass, yolo, force or full access; native tools are never listed
Step = agent{prompt, outputSchema?, tools?: subset} | mcp{integration,tool,args} | condition | approval | notify
RunSnapshot = { runId, workflowId, rev, revHash, skillHashes, policyHash, agent:{id,model,versionAtStart,authMethod}, trigger, scheduledFor }
FailureCode += isolation_unsupported | isolation_violation | auth_method_unsupported | agent_crashed
            |  agent_error | no_result | interrupted | unsafe_retry
```

Removed from revision 1: the `deviceId` / `projectPath` fields (now `policy.paths`) and the `policyApproval` stored on the workflow (now per revision).

**Sync protocol additions (`packages/protocol`):**
```ts
SyncItem = { seq: number, entity: 'workflow'|'revision'|'revisionState'|'skill'|'run'|'step'|'log'|'draftResult',
             op: 'upsert'|'tombstone', key: string, data?: unknown, chunk?: {index, total} }
AgentToBackend  += workflow.sync { fromSeq, items: SyncItem[] }   // ≤ 256 KB per envelope
                 + workflow.response { requestId, ok, error? }    // relay answer to workflow.request
                 + workflow.run.progress { runId, stepId, text }  // relayed only, not stored
BackendToAgent  += workflow.sync.ack { seq } | workflow.sync.resync { reason }
                 + workflow.request { requestId, op, args }       // delete|setEnabled|deleteHistory (no 'save'), plus:
                     //   approveRevision | rejectRevision{reason?} | discardRevision | restoreRevision
                     //   args always include { workflowId, rev, revHash } (+ policyHash for approve)
                     //   errors: stale_approval | stale_decision | older_than_active (+ current eligibleRev)
                 + workflow.drafts.pending { items: [{draftId, version, workflowId|null, baseRev|null, submittedAt}] }
                 + workflow.draft.content { draftId, version, claimToken, leaseUntil, draft: DraftBody }
                 | workflow.draft.content { draftId, error: 'gone'|'changed'|'claimed' }
AgentToBackend  += workflow.draft.claim { draftId, version }
BackendToWeb    += workflow.synced { deviceId, workflowIds, lastSyncedAt }  // so open screens refresh
Command kinds   += workflow.run { workflowId } (TTL 2 min) | workflow.cancel { runId }

DraftBody   = { name, definition: WorkflowRevisionInput, skillFiles?: {name, files: {path: text}}[] }   // ≤ 1 MB
DraftResult = { draftId, version, claimToken, outcome: 'accepted'|'rejected'|'conflict',
                workflowId?, rev?, revHash?, errors?: {path, code, message}[], currentRev?, currentRevHash?, warnings? }
```

**Cloud schema (`apps/api/prisma/schema.prisma`, new models; the PC is the only writer, through sync):**
```prisma
model Workflow         { id String @id; userId; deviceId; name; enabled Boolean; activeRev Int?; eligibleRev Int?
                         agentId String; nextRunAt DateTime?; lastRunAt DateTime?; lastRunStatus String?
                         pcUpdatedAt DateTime; syncedAt DateTime; deletedAt DateTime? ; @@index([userId, deviceId]) }
model WorkflowRevision { workflowId; rev Int; hash String; policyHash String; definition Json; origin Json; createdAt
                         @@id([workflowId, rev]) }                                   // immutable once synced
model RevisionState    { workflowId; rev Int; status String; changedAt DateTime; changedBy Json?; reason String?
                         supersededByRev Int?; approval Json?; @@id([workflowId, rev]) }  // changeable, written only by PC sync
model SkillBlob        { userId; sha256 String; name String; files Json /* path → text, ≤ 1 MB */; size Int
                         @@id([userId, sha256]) }
model WorkflowRun      { id String @id /* runId from the PC */; workflowId; rev Int; revHash; trigger Json
                         status String; failureCode String?; scheduledFor DateTime?; startedAt; endedAt?
                         agent Json /* id, model, version, authMethod */; usage Json?; truncated Boolean
                         syncedAt DateTime; @@index([workflowId, startedAt]) }
model WorkflowRunStep  { runId; stepId String; attempt Int; kind; status; startedAt; endedAt?
                         output Json?; finalText String?; failureCode String?; usage Json?
                         @@id([runId, stepId, attempt]) }
model WorkflowRunLog   { runId; seq Int; at DateTime; kind String; data Json; @@id([runId, seq]) }
model WorkflowDraft    { id String @id /* client-generated UUID, so create is idempotent */; userId; deviceId
                         workflowId String?; baseRev Int?; baseRevHash String?; body Json /* DraftBody */
                         version Int @default(1); status String /* pending|claimed|accepted|rejected|conflict|withdrawn|superseded|orphaned */
                         claimToken String?; leaseUntil DateTime?; result Json? /* DraftResult */
                         supersededBy String?; authorSessionId String; createdAt; updatedAt; submittedAt; resolvedAt DateTime?
                         @@index([deviceId, status, submittedAt]) @@index([workflowId, status]) }
// Device += workflowSyncSeq Int @default(0), workflowsSyncedAt DateTime?, workflowsEnabled Boolean @default(false)
// NotificationSettings (or user settings) += workflowHistoryRetentionDays Int @default(90)
```
- The API checks that each synced item's `workflowId` belongs to the sending device's user and device.
- No client route writes to the PC-owned tables (`Workflow`, `WorkflowRevision`, `RevisionState`, `SkillBlob`, runs, steps, logs). The API rejects any sync that would change an existing `WorkflowRevision` whose hash differs.
- **The only table clients write is `WorkflowDraft`,** through these routes:
  - `POST /workflows/drafts` creates a draft; it is idempotent by its UUID.
  - `PUT /workflows/drafts/:id` saves with `If-Match: version`, only when the status is pending, rejected or conflict.
  - `POST /workflows/drafts/:id/rebase {onRev}` creates a new draft and marks the old one superseded.
  - `POST /workflows/drafts/:id/discard` marks it withdrawn.
  - `GET` routes list drafts per workflow and device.
- The API changes `claimed` / `accepted` / `rejected` / `conflict` only on PC messages that carry a valid `claimToken`. A job in `command-expiry.ts` releases expired leases back to `pending`.
- A synced tombstone for a workflow moves that workflow's open drafts to `orphaned`.

## 9. Runtime changes (local agent)

New, under `apps/local-agent/src/scheduler/`:
- `store.ts`: revisions, skills store, snapshots and journal. Uses the existing `integrations/atomic-rename.ts` for writes.
- `triggers.ts`: cron with timezone, catch-up and overlap.
- `runner.ts`: the state machine.
- `outcome.ts`: the §4 rules.
- `adapters/*`: one adapter per agent.
- `relay.ts`: handlers for `workflow.request`.
- `revisions.ts`: the `RevisionState` transitions and `eligibleRev()` (shared with the API from `packages/protocol`), plus the approval checks and the preflight approval check.
- `drafts.ts`: claim, validate (base check, schema, policy, references), create the revision, the ledger, and `draftResult` in the outbox.
- `sync.ts`: the persistent outbox (`sync/outbox.jsonl`), batching and chunking, ack and resend from the high-water mark, full resync, and the redaction and size caps of §5.1 (reusing `claude-code/summarize.ts`).

Changes to existing code:
- `integrations/gateway.ts`: run-token resolution, intersection with the run policy, mutating-call journaling, and `tools/list` filtering.
- `integrations/builtin-servers.ts`: add `pa_workspace` and `pa_workflow` (`read_skill`, `report_result`).
- `integrations/agent-servers.ts`: `forRun(runId)`, building per-run server specs with the run token.
- `service.ts`: on connect, start `sync.ts` after `config.update` (the same place `resendPending` runs in the API).
- **Provider runtimes get an "isolated run" start option.**
  - Claude `managed.ts`: `settingSources`, `strictMcpConfig`, `tools`, `env`, `accountInfo()`.
  - Codex and ACP spawners: a dedicated process with per-run flags or env.
  - Interactive chats are unchanged.

## 10. Milestones (revised for revision 3)

- **S0: Decisions and spikes (docs and throwaway spikes, no product code)**
  - Record D1 to D5. Send the clarification request to Anthropic, and do the terms checks for the other vendors.
  - The offline-command doc fixes (§7).
  - The new "Workflow data in the cloud" section in `docs/security.md` (§5.5).
  - Isolation spikes for Codex, OpenCode and Copilot (§2.2).
  - Confirm that SDK `tools: []` + `strictMcpConfig` work together with `canUseTool`.
  - **Accept:** each agent's isolation tier is set to A, B-passed, or C; the security doc is updated.
- **S1: Local store, versioning and deterministic runtime (PC only)**
  - Revisions, the skills store, snapshots, the journal, triggers and the outcome resolver.
  - The `mcp` / `notify` / `condition` / `approval` steps, and the PC opt-in.
  - **Accept:** a daily Gmail-search-and-notify workflow runs with no agent process; editing mid-run leaves the run on rev N.
- **S2: Cloud sync and replica (new)**
  - The protocol additions, the persistent outbox, the Prisma models plus migration, sync apply/ack/resync in the API gateway, read-only REST routes, `workflow.request` relay, and retention in `jobs/retention.ts`.
  - **Drafts:** the `WorkflowDraft` model, the draft routes with `If-Match`, the claim/lease protocol, the PC's `drafts.ts` validation and ledger, `draftResult` sync, and orphaning.
  - **Accept:**
    - After 50 runs with the PC disconnected and restarted partway through, the cloud matches the PC exactly (a comparison test).
    - A resync rebuilds an empty cloud.
    - No client route can write tables the PC owns; only `WorkflowDraft` is writable.
    - Drafts: an offline edit becomes `pending`, and on reconnect becomes rev N+1 with state `pending` and `activeRev` unchanged.
    - **Eligibility matrix** (pure `eligibleRev()` unit tests, plus PC↔API integration). With active = N and pending N+1, N+2, N+3:
      - Eligible = N+3.
      - Reject N+3 → N+2.
      - Discard N+2 → N+1.
      - Restore N+3 → N+3 (N+1 and N+2 stay pending and visible).
      - Approve N+3 → active N+3; N+1 superseded; N+2 still discarded; N becomes previous.
      - Reject all three pending → none eligible, and active N keeps running.
      - Restoring a revision older than active → `older_than_active`.
    - Approving N+2 while N+3 is eligible → `stale_approval` with eligibleRev N+3. A wrong `revHash` or `policyHash` → `stale_approval`.
    - A tampered revision file on the PC (hash mismatch) → the workflow is disabled with `approval_mismatch` at preflight.
    - Rejecting N+1, then approving N+2 (based on N+1): the approval diff is against N and shows the "includes rejected changes" warning.
    - A draft based on a rejected revision → `conflict` with the current head.
    - An invalid draft stays `rejected` with field errors.
    - Of two drafts on base N, one is accepted and the other gets `conflict`; neither is lost.
    - A PC crash between writing the revision and the ack does not create a duplicate revision.
    - A concurrent `PUT` with a stale version gets 409.
    - Runs older than the retention setting are deleted in the cloud and kept on the PC.
- **S3: Gateway enforcement**
  - Run tokens, policy intersection, `pa_workspace`, `pa_workflow`, run-scoped grants, and mutating-call journaling.
  - **Accept:** a fake agent that auto-approves everything is still denied or asked exactly as the run policy says; paths outside `paths` are refused; synced logs contain no file bodies.
- **S4: Claude adapter (tier A, D1 applied)**
  - Isolated start, the isolation probe, sign-in method detection, and the §4 outcome rules.
  - **Accept:** a subscription sign-in gives `auth_method_unsupported`; an API-key sign-in passes the policy suite; killing the process mid-step gives `agent_crashed` with no automatic retry after mutating calls.
- **S5: Tier B adapters (Codex, OpenCode, Copilot)**
  - Each is enabled only after its S0 spike and the S4 suite pass. Antigravity and Cursor stay `isolation_unsupported`.
- **S6: Phone and dashboard UI**
  - Workflow list, details, revisions with diffs, run history, step results, logs and outputs, all read from the replica.
  - A "PC online / offline since …" and "Last synced …" banner on every workflow screen.
  - The revision history shows each state (pending, active, previous, rejected, discarded, superseded). One **eligible** revision is highlighted with Approve, Reject and Discard. Rejected and discarded revisions offer Restore. The approval screen shows the diff against the active revision and the hashes it is approving.
  - Editing always creates a draft. Drafts are shown with status badges (Pending / Being checked / Accepted → approve / Rejected with errors / Conflict with a three-way view and Rebase or Discard / Orphaned).
  - Approve, enable, delete, Run now and Cancel go through the relay and are disabled while the PC is offline.
  - Live progress, and notifications that deep-link to the run.
  - **Accept:** with the PC offline, the phone shows the complete last-synced workflow and history with correct labels; edits save as pending drafts and the active revision is unchanged; execution actions are disabled; and a run cut off mid-way shows "Running when last synced".
- **S7: Continuity and hardening**
  - Opt-in `resume` (excluding Copilot), native structured output where verified, re-checking isolation on agent version changes, and a security review covering the replica.
- Every milestone must pass `pnpm typecheck && pnpm lint && pnpm test`.

## Risks
1. **D1 outcome:** subscription-only Claude users can't schedule Claude steps without Anthropic approval. Interactive chats have the same exposure.
2. **Tier B relies on undocumented behaviour,** such as `OPENCODE_CONFIG*`, server names for disabling, and the Codex config merge. The isolation probe at each preflight is the safeguard.
3. **Gateway-only tools change how agents behave.** Agents may perform worse without their native tools. Measure this in S3.
4. **Runs need the local agent running as the logged-in user.** They stop when the PC sleeps or the user logs off. Catch-up policy only.
5. **The cloud now holds workflow content and AI outputs** (D3). Mitigations: the redaction rules and size caps in §5.1, 90-day retention, user-only access checks on every read route, and an updated `docs/security.md`. A breach of the cloud database would expose instructions and outputs, but never credentials or file contents.
6. **Sync drift.** The sequenced outbox, idempotent apply, resync, and an S2 comparison test address this.
7. **Draft conflicts annoy users** when several devices edit while the PC is offline. Mitigations: an "Another draft is pending for this workflow" warning before editing, and a clear three-way view with one-tap Rebase.
8. **Drafts are untrusted input to the PC.** Strict validation, size caps, approval before anything runs, and a fuzz test of the draft validator in S2 address this.

## Verification (implementation phase)
- **Unit:**
  - The schema rejects bypass and native-tool rules.
  - Revision hashing and snapshot immutability.
  - Every row of the outcome table, using recorded transcripts.
  - Policy intersection in the gateway.
- **Integration:**
  - A fake adapter covers crash, timeout, missing result and restart recovery.
  - The isolation probe catches a planted user MCP server.
  - A sync comparison test (PC store against the cloud) across disconnects, restarts and resync.
  - Redaction: no file bodies, connector argument values or secrets in synced logs.
  - The retention job deletes cloud history and leaves PC data alone.
- **End to end on the phone:**
  - Create, approve, scheduled run, an ask, a deny.
  - Edit during a run (the run keeps its revision).
  - PC offline at trigger time (catch-up).
  - "Run now" while offline fails immediately and is never replayed.
  - With the PC off, the phone shows the full last-synced history with the correct "offline since" and "last synced" labels.
  - With the PC off, edit a workflow on the phone and on the dashboard against the same base. Reconnect: one draft becomes a pending revision that needs approval, and the other shows a conflict. Rebase it, then approve, and the next scheduled run uses the new revision.
  - Submit an invalid draft (a path outside the allowed folders): it stays visible as rejected, with the error on the field.
  - Create three pending revisions. Reject the newest: the previous one becomes approvable on the phone and the dashboard. Approve it: the run snapshot records that revision's `revHash` and `policyHash`, and the rejected revision stays visible and can be restored.
  - Approve from a stale screen (another device already rejected that revision): the phone shows "This revision changed" and refreshes to the current eligible revision.
