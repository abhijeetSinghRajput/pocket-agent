# Connecting a connector from inside a chat

Status: P1 and P1.1 released and verified on the phone. Live-tools spike done (batch 2026-12-14); per-agent modes decided except Copilot and Antigravity. P2 released (API, app OTA, PC 3.12.0) and smoke-tested on the phone, except PC offline. P3 not started.

## Decisions (owner, 2026-12-14)

- One connector-agnostic **ConnectPrompt**: any verified template or Browse listing, as a chat card or inside a
  drawer. It never knows about one connector.
- Connecting **reuses the existing flows**: the same `useIntegrationActions` calls and `browserSignIn` (Google,
  OAuth) as the connector screens. Anything a browser tab can't do (a key to paste, a device code, a developer's
  own Google client, an unfinished "add account" setup) opens that connector's own screen, which returns by itself.
- After connecting, the user is **back in the same chat**, at the same message, with the same drawer open. Nothing
  is sent or run by itself: for email, the new account is selected and the user presses Send again.
- Connected means **the PC reports it connected** (`signedInNow`), not "the browser closed".
- "Connect" (giving a connector to the PC) is **not a tool approval**: P2 gets its own request type, not an approval.

## P1: how it works (mobile)

| Piece | File | Role |
| --- | --- | --- |
| Return record | `apps/mobile/src/lib/connect-intents.ts` | Per place (`<chat>|<place>`): target, chat, PC, row to focus, stage (`connecting`, `finishing`, `connected`, `interrupted`, `failed`), connection id. Saved on the phone (30 min). A record left `connecting` by an earlier app run becomes `interrupted`. |
| Connect | `apps/mobile/src/features/integrations/use-connect.ts` | Reuse or add the connection on the chat's PC, then sign in in a browser tab over the chat (no navigation). Otherwise hand off to `/devices/[id]/integrations/[iid]?connect=1&back=1`. Cancelled: a connection added just now is removed. |
| Prompt | `apps/mobile/src/features/integrations/connect-prompt.tsx` | Icon, title, description, Not now / Connect; then waiting, Connected, interrupted (connect again), failed, PC offline. Calls `onConnected(connection)` once. `onLeave` lets a drawer (a Modal) close before a screen opens over it. |
| Chat place | `apps/mobile/src/features/chat/chat-place.ts` | Chat id and PC for cards inside a chat (provided by `chat-screen.tsx`). |
| Email drawer | `apps/mobile/src/features/chat/email-card.tsx` | No Gmail account: ConnectPrompt (Gmail) in the "Send from Gmail" drawer. When connected, it waits for the PC to confirm the address, selects the account and shows Confirm send. The drawer reopens when the chat is shown again while a record exists. |
| Screen return | `integration-detail-screen.tsx` (`back`) | Opened from a chat: goes back as soon as it is connected, or when sign-in is cancelled. |
| App closed during sign-in | `app/(app)/integrations/oauth-return.tsx` | A stale return link (the secret was lost with the app, D10) opens the record's chat with `focus=<row>`; the card says "Connect again". |
| Scroll back | `ChatMessages` `focusKey` | `/chat/[id]?focus=<row key>` brings that row to the middle once it is there. |

Returning normally needs nothing else: the sign-in tab opens over the chat, and a connector screen is pushed on top
of it, so the chat (scroll, typed text, open cards) stays mounted underneath.

## P2: design

### What it is built on

- **P1 unchanged:** the ConnectPrompt card (`place = connector:<request id>`, `focusKey = <tool row>`),
  `connect-intents` for coming back, `useConnect` for connecting.
- **Pocket Agent is every agent's MCP server.** Each connection reaches an agent as Pocket Agent's own stdio bridge
  (`pa_<id>`, `mcp-bridge.ts`), given at session start in one of three ways:
  - Claude Code: Agent SDK `mcpServers` (`claudeServers`).
  - Codex: `thread/start` config (`codexConfig`).
  - ACP (Antigravity, OpenCode, Copilot, Cursor): `session/new` / `session/load` `mcpServers` (`acpServers`).
    One code path for all four (`AcpSessions`), so their IDE features (Cursor's MCP refresh, OpenCode's plugin
    API) don't apply.

  So there are three paths to adapt, not six.

### Asking

- The PC agent's built-in `pocket_agent` server gets `suggest_connector({ need, reason })`.
- It resolves through the API: `GET /connectors/resolve`, which returns only verified, phone-connectable entries
  and also answers "already connected" and "PC only".
- It waits for the user's answer, with a timeout.
- The request travels as its own event type, `connector.request` (not an approval): PC → API → phone (push,
  badge); the answer goes phone → PC.
- On the phone, "Connect" runs P1's flow. `onConnected` answers `connected`; "Not now" answers `declined`. Not
  asked again in that chat after "Not now".

### Tools in the running chat: `pa_connected`

- Every chat gets one extra bridge, `pa_connected`, from its start. It has no tools and advertises
  `tools.listChanged`.
- When a connection is made during the chat, the gateway exposes that connection's tools through the chat's
  `pa_connected` and sends `notifications/tools/list_changed`. For the agent this is not a new server: an existing
  one changed its tool list.
- Tool names inside it carry the connection handle (`<id>__<tool>`). The gateway maps them back, so policies,
  approvals and the app's connector marks work as for `pa_<id>`.
- At the next session start (or resume) the chat gets the real `pa_<id>` bridge, and `pa_connected` is emptied,
  so no tool is offered twice.

### One interface, decided by tests

```ts
type ToolRefresh = 'live-list-changed' | 'live-set-servers' | 'next-turn-reload' | 'none';
interface AgentToolRefresh {
  /** From the spike's results for this agent and version range, kept in code. Never from documentation alone. */
  mode(agentVersion: string): ToolRefresh;
  /** Makes a new connection usable in this chat: now ('live'), from the next message, or not at all. */
  apply(chat: ChatRef, connection: ConnectionRef): Promise<'live' | 'next-turn' | 'unavailable'>;
}
```

- **live-list-changed:** `pa_connected` and list_changed. `suggest_connector` returns `connected` with the tool
  names, and the same turn continues.
- **live-set-servers** (Claude Code only, if list_changed fails there): `setMcpServers()` with every current
  `pa_` server plus the new one. It replaces the whole dynamic set, so nothing may be left out.
- **next-turn-reload:** `suggest_connector` returns `connected, available from your next message`. Before that
  message the PC reloads the session with the new server:
  - ACP: `session/load` with the new `mcpServers` (same session id, history kept).
  - Codex: resume with the new config.
- **none:** the user is told that the tools come with a new chat.

### Live-tools spike (before any P2 code)

**Goal.** For each of the six agents, find out whether a tool added during a running conversation can be used in
that same conversation, and through which path. This is proven by the tool actually running, never by a
notification having been delivered.

**Isolation.**

- Lives in `apps/local-agent/spike/live-tools/`, run with tsx. It is not built, packed or shipped.
- No Pocket Agent API, phone, account, real connection or gateway.
- A temp working folder, and a dummy tool with no side effects.
- Agents are driven through the same calls Pocket Agent uses:
  - Claude: Agent SDK `query` with streaming input.
  - Codex: app-server `thread/start` / `turn/start` / `thread/resume`.
  - ACP: `session/new` / `session/prompt` / `session/load`.

  The server specs come from the real `claudeServers` / `codexConfig` / `acpServers`, so the result holds for
  Pocket Agent's own launch.

**Dummy server (`pa_connected`).**

- A stdio MCP server that advertises `tools.listChanged: true` and starts with no tools.
- A local control channel tells it to add `spike_echo_<nonce>`. That tool returns `ECHO-<secret>` for the value
  it is given.
- It writes every event, with timestamps, to JSONL: `initialize`, each `tools/list` (and how many tools it
  returned), the `list_changed` it sent, and each `tools/call` with its arguments.

**One run.** Each run is a fresh session in a temp folder.

1. Turn 1: "Remember the codeword `<word>`. Reply OK. Don't use tools." The session id is recorded.
2. The tool is added, and `list_changed` is sent.
3. Turn 2: "If a tool named `spike_echo_<nonce>` is available, call it with value `<value>` and reply with exactly
   what it returns, then the codeword. Otherwise reply `NO_TOOL` and the codeword."

**Results, each recorded separately.**

| Id | Result | How it is known |
| --- | --- | --- |
| R1 | list_changed sent | The server wrote the notification to the transport. |
| R2 | list_changed honoured | The agent called `tools/list` again after R1 and got the new tool. |
| R3 | **Tool executed** | The server received `tools/call` for the new tool with the turn's `<value>`. **This alone counts as live success.** |
| R4 | Result reached the reply | The reply contains `ECHO-<secret>`. |
| R5 | Same conversation | Same session id, and the reply has turn 1's codeword. |
| P | Permission prompt | Whether the agent asked before calling (auto-allowed only for `pa_connected` tools; recorded either way). |

A pass on R1 or R2 without R3 is recorded as "notified, not usable". It is never counted as live.

**Controls, in every agent's set.**

- **Positive control:** the tool is there from the start. If the agent can't call it, every other result for that
  agent is void.
- **Negative control:** no tool is ever added. The agent must answer `NO_TOOL`, and the server must see no
  `tools/call`. This catches a model claiming a call it never made.

**Fallbacks, verified separately (their own fresh sessions).**

| Id | Path | Steps |
| --- | --- | --- |
| F-ACP | `session/load` | Turn 1 with `pa_connected` empty. The ACP client is closed. A new client sends `session/load` with the same id and `mcpServers` that include a server which already has the tool. Turn 2. Record: load accepted, R3, R5. |
| F-Codex | resume | Turn 1. `thread/resume` with config that includes a server which has the tool. Turn 2. Record: resume accepted, R3, R5. |
| F-Claude | `setMcpServers` | Turn 1 with `pa_base` (tool `base_ping`) and `pa_connected` empty. `setMcpServers({ pa_base, pa_connected2 })`, where `pa_connected2` has the tool. Turn 2 calls both. Record: R3 for the new tool, and that `base_ping` still works, which proves the replace kept it. |

**Repetitions and record.**

- Each case runs 3 times, because models vary.
- Recorded every time: agent CLI and model version, OS, and pass counts.
- Results go to `spike/live-tools/results/<date>.json`, plus the matrix below.

**Agents.** On this PC: Codex 0.172.0, OpenCode 2.4.5, Copilot CLI 1.0.123, and Claude Code through the Agent SDK.
Antigravity and Cursor were not found on this shell's PATH; they are checked with Pocket Agent's own detection
first. Any agent that isn't present is marked "not run", never "fail".

**Results (batch 2026-12-14).**

Evidence: `apps/local-agent/spike/live-tools/results/2026-12-14/`:

- per run: `driver.jsonl` (the agent protocol, both ways), `server.jsonl` (everything the dummy server saw) and
  `result.json`;
- per agent: `<agent>.json`;
- `matrix.md`, `summary.json` (from `report.mjs`).

Controls ran once each; live and fallback ran 3 times each.

| Agent | Version | Positive | Negative | R1 sent | R2 on notification | R2 at next turn | **R3 live executed** | R5 same chat | Fallback | **Fallback R3** | Fallback R5 | Tools only grew |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | 2.1.319 (Agent SDK 0.3.319, Haiku 5.5) | 1/1 | 1/1 | 3/3 | 3/3 | – | **3/3** | 3/3 | `setMcpServers` | **3/3** | 3/3; `base_ping` kept 3/3 | 8/8 |
| Codex | codex-cli 0.172.0 | 1/1 | 1/1 | 3/3 | 0/3 | 0/3 | **0/3** | 3/3 | `thread/resume` (new app-server) | **3/3** | 3/3 | 8/8 |
| Antigravity | 1.5.12 (installed) | NOT RUN | | | | | | | | | | |
| OpenCode | 2.4.5 | 1/1 | 1/1 | 3/3 | 3/3 | – | **3/3** | 3/3 | `session/load` | **3/3** | 3/3 | 8/8 |
| Copilot | CLI 1.0.125 (positive: 1.0.123) | 1/1 | 1/1 | 3/3 | 0/3 | 3/3 | **2/3** | 3/3 | `session/load` | **2/3** | 3/3 | 8/8 |
| Cursor | cursor-agent 2026.11.22-e9042b2 | 1/1 | 1/1 | 3/3 | 0/3 | 0/3 | **0/3** | 3/3 | `session/load` | **3/3** | 3/3 | 8/8 |

**What the runs showed.**

- **Claude Code** and **OpenCode** asked for the tool list again the moment `list_changed` arrived. The new tool ran
  in the same turn, every time.
- **Copilot** ignores the notification. It asks for the list again at the start of the next turn (about 1.2 s after
  the prompt), racing the model's first call:
  - live: the tool ran in 2 of 3 runs; in the third it was listed but the reply was `NO_TOOL`;
  - `session/load`: the same, 2 of 3; in the failed run the tool was listed 3 s before the prompt and the reply was
    still `NO_TOOL`.
- **Codex** and **Cursor** never asked for the list again after the notification. The tool was never offered or run
  live, but their fallbacks ran it every time.
- In every run each `tools/list` answer kept every tool an earlier one had. The dummy server's registry is
  append-only, and adding an existing name is refused (`selftest`).
- Copilot updated itself during the batch (1.0.123 to 1.0.125); only its positive control ran on 1.0.123.
- Isolation checks:
  - Claude ran without user/project settings (no Pocket Agent hooks, no other MCP servers) and without a saved
    transcript.
  - Codex chats carry the `pocket-agent` originator (checked in its rollout file), so the PC agent doesn't follow
    them.
  - Nothing touched the API, the phone or a real connection.
- Antigravity is NOT RUN: the running PC agent shows every Antigravity chat it didn't start on the phone, and
  stopping it would cut the phone session.

**Tokens, as each agent reported them** (8 runs each; agents count cached tokens differently, so rows don't compare):

| Agent | Tokens |
| --- | --- |
| Claude Code | in 691,202 (cached 595,776), out 3,055, $0.028 |
| Codex | in 503,799 (cached 418,176), out 814 |
| OpenCode | in 73,233 (+201,088 cached), out 1,751 |
| Copilot | in 449,463 (cached 159,232), out 674 |
| Cursor | not reported by its ACP |

**Decided (owner, 2026-12-14), from the batch above:**

| Agent | Mode | Evidence |
| --- | --- | --- |
| Claude Code | `live-list-changed` through `pa_connected` | live R3 3/3 |
| OpenCode | `live-list-changed` through `pa_connected` | live R3 3/3 |
| Codex | `next-turn-reload`: `thread/resume` with the new config | live 0/3, resume 3/3 |
| Cursor | `next-turn-reload`: `session/load` with the new `mcpServers` | live 0/3, load 3/3 |
| Copilot | **pending more evidence**: not live (2/3) | `session/load` was also 2/3, so reload alone doesn't make it reliable |
| Antigravity | **pending test** | NOT RUN |

- `pa_connected` (one server whose tool list grows) is the preferred mechanism. A new server is added only by the
  fallbacks.
- **The ACP adapter keeps a mode per agent.** Copilot, Cursor, OpenCode and Antigravity share `AcpSessions`, but
  their behaviour differs, so no ACP-wide default.
- No model call is made to connect or to refresh tools. Spike token figures are not an estimate for production
  (cached tokens, and each agent counts differently).
- Antigravity is tested only once an isolated test mode exists: phone routing off, an agent process separate from
  the running PC agent, cleanup afterwards. No phone-visible test chats.
- Order: **P1 is completed and released on its own before any P2 code.**

**Mode.** The Mode column is decided from these results only:

- `live-list-changed`: R3 in at least 2 of 3 runs, R5 in all runs.
- Otherwise `live-set-servers` (Claude) or `next-turn-reload`, if the fallback passes the same bar.
- Otherwise `none`.

**Exit.** The matrix is filled in and reviewed by the owner. Only then does P2 code start.

## P2: as built (released 2026-12-14)

| Piece | File | What it does |
| --- | --- | --- |
| Protocol | `packages/protocol/src/connector-requests.ts` | Defines `agent.connector.requested` / `agent.connector.resolved` (session events) and `connector.answer` (server to PC). Gated by the `connector-requests` server feature, sent to PCs from 3.12.0. |
| PC: `pocket_agent` | `apps/local-agent/src/integrations/connect-requests.ts` | `suggest_connector({ need, reason })`. Puts the request in the chat and waits up to 10 min for the phone. A declined service isn't asked again in that chat; one open request per chat. |
| PC: `pa_connected` | same file, and `mcp-bridge.ts --connected` | For Claude Code and OpenCode only. Starts empty and grows (append-only) with the connections made in the chat. Tools are named `<connection>__<tool>`; calls go through the gateway like `pa_<id>`. The bridge polls `/connected/version` every second and sends `list_changed`. |
| PC: servers per chat | `agent-servers.ts` | Every chat gets `pocket_agent` when the server supports it; live agents also get `pa_connected`. Prompts for these servers are pre-approved (the gateway still asks for each connection's tools). `pa_connected` tools are reported as their connection's (`mcp__pa_<id>__<tool>`), for the app's icons. |
| PC: wording | `app-context.ts`, Codex context | Agents are told to call `suggest_connector` instead of saying they can't. |
| API | `routes/commands.ts` | `POST /sessions/:id/connector-requests/:requestId`. Checks the owner, that the request exists, isn't answered or expired, and that the PC is online, then relays `connector.answer`. The chat shows as waiting while a request is open. The push says "<agent> wants to connect <service> · Tap to connect it". Both events are in the chat timeline. |
| Core | `chat.ts` | One `connector` item per request; its answer updates the same item. |
| App | `features/chat/connector-request-card.tsx` | Finds the service in Browse by the agent's name (exact, or one name containing the other; never a loose hit), then shows P1's ConnectPrompt (`place = connector:<request>`). Connecting or Not now answers the PC. Something PC-only or not in Browse answers "unavailable". Answered: one line saying how it ended. |

Codex, Cursor and Copilot are told the tools come with the next chat. Their reload before the next message is P3.

### Smoke test (2026-12-14, PC 3.12.0, app 2.8.2 OTA, Claude Code in a Pocket Agent chat)

| Check | Result |
| --- | --- |
| `suggest_connector` called by the agent | pass |
| Push and Connect card on the phone | pass |
| Connect completed (GitHub, `github_cvmq9z17`) | pass |
| New tool runs in the same chat, without a restart (`pa_connected` … `get_me`) | pass: returned the real profile |
| Not now: the agent is told; the same service isn't asked again in the chat | pass |
| Not in Browse: "Tell the agent" answers unavailable | pass (Figma, Asana, Jira) |
| Timeout: no answer for 10 min, the agent is told | pass (Sentry) |
| PC offline: the app can't answer, and says so | **not run** (it would cut the chat running the test). The API side is covered by an integration test. |
| Existing chats, tools and MCP connections | unaffected |

Fixed during the test: the card for a service not in Browse showed a generic plug instead of the service's mark
(the app OTA uses its identity icon), and the agent's unavailable message had a doubled full stop (in the next PC
release).

## P3

### Reload before the next message (Codex, Cursor, Copilot): evidence first

Pocket Agent runs one Codex app-server for all Codex chats, and one ACP process per ACP agent, so a reload must
happen in that same process. The first spike only reloaded in a new process. Batch `2026-12-14-p3` (3 runs each):

| Agent | Same process, as is | R3 | Same process, unloaded first | R3 | R5 |
| --- | --- | --- | --- | --- | --- |
| Codex 0.172.0 | `thread/resume` (accepted, new config ignored) | 0/3 | `thread/unsubscribe` → `thread/resume` | **3/3** | 3/3 |
| Cursor 2026.11.22 | `session/load` | **3/3** | – | – | 3/3 |
| Copilot 1.0.125 | `session/load` ("already loaded") | 0/3 | `session/close` → `session/load` | **3/3** | 3/3 |

### As built (PC 3.13.0, not released yet)

- `suggest_connector` tells reload agents their tools arrive with the user's next message
  (`agent.connector.resolved.when = next-message`). The card says so; it says `now` / `next-chat` for the others.
- The runtime marks the chat (`reloadServers`). Before the next turn it rebuilds the chat's servers under the same
  reference (`AgentIntegrations.refresh`, so its chat approvals stay) and reloads:
  - Codex: `thread/unsubscribe`, then `thread/resume` with the new config.
  - Cursor: `session/load`.
  - Copilot: `session/close`, then `session/load`. Per profile: `reload: 'load' | 'close-load'`.
- During an ACP reload, the history the agent replays is ignored. The chat's model and mode are sent again
  afterwards.
- A failed reload opens the chat again with the servers it had (never left unloaded), says so in the chat, and the
  message still runs.
- Antigravity has no reload (pending its isolated test); OpenCode and Claude Code stay live.

### Still to do

- PC offline check of P2 (pending, manual).
- Antigravity: an isolated test mode, with phone routing off.
- The web connector card, once Android is stable.
