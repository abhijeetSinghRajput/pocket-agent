# Workflow scheduler: Stage A live-test report (2026-12-17)

Plan: `docs/workflow-scheduler-live-test-plan.md`. Release checklist: `docs/workflow-scheduler-release-checklist.md`.
**Release is not authorized by this report.** Nothing was pushed, merged, deployed or published.

## Set-up

| Part | What ran |
|---|---|
| Test copy | A separate git worktree (`C:\Users\user\pa-st`) of the branch. Its agent's version was set to 3.14.0 there only (uncommitted). |
| Test agent | That copy's Local Agent, fully isolated: its own `POCKET_AGENT_HOME`, user profile, `APPDATA`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. It never saw the owner's Claude settings, sessions or hooks. |
| Owner's installed agent | **Untouched.** 3.13.4, `cli.js` dated 2026-12-15, and `config.json`, `policy.json` and `~/.claude/settings.json` hashes identical before and after. |
| Cloud | The local API (branch code, local Postgres and Redis in Docker), the local web dashboard (port 3100), and the phone app's web build (port 8081). |
| Phone | "PA Workflow Test" (`com.mrcodium.pocketagent.workflowtest`, 2.8.2, sha256 `bfd90c23…b8b8d`), **built on this PC**: portable JDK 17 and the Android SDK in the user folder, CMake 4.1.2 for long Windows paths. It was served through a single ngrok tunnel and a local proxy (API, WebSockets and the APK at a secret path). |
| Test account | `stagea-…@test.invalid`, in the local database only. |
| Integrations (test home only) | `fx`, the repository's MCP test server. `mailsim`, the same server with a Gmail-shaped `send_message` (template `gmail`), used because real Gmail was blocked (below). |

## Results

**Owner decision rows.** These need the owner's action and are not failures:
- `BLOCKED`: real Gmail and real push. What each needs is below.
- `N/A (Stage B)`: production-only checks.
- `SKIPPED (live)`: covered by automated tests instead.

| Area | Result |
|---|---|
| G1–G6 approval preview, Gmail-shaped tool, real agent, cloud, web, phone web build and database | **16 / 16 pass** |
| G3 on a real Android phone (preview shown, Deny from the phone, preview deleted) | **pass** |
| G1–G6 with real Gmail | **BLOCKED**: needs the owner (below) |
| W1–W16, provider-independent | **all pass**: W4 after two fixes; real push is BLOCKED |
| C1 3.13.4 PC, C2 2.8.2 app, C3 device, C4 dialogs, C6 npm package | **pass** |
| C5 chat approvals live | skipped: covered by automated tests (22/22) |
| O2 migrations, O3 logs, O4 rollback | **pass**; O1 is production-only |

### Details

| Test | Result | Evidence |
|---|---|---|
| G1 default policy | PASS | Refused: "Sensitive tools need an approval preview…". 0 approvals created. |
| G2 `sensitiveTools: deny` with previews on | PASS | Refused: "…denies sensitive tools". 0 approvals. |
| G3 preview content | PASS | To (34 chars), Subject, Body cut to 300, `sensitive: true`. Stored only while pending. |
| G3 push/notification text | PASS | "…needs your approval / Allow pa_mailsim.send_message?". No values. |
| G3a Deny | PASS | `preview` null in the database right after the decision. Run: "did not allow". |
| G3b Allow | PASS | Preview null at once. Run succeeded (`send_message:done`). |
| G3c expiry | PASS | Not served after expiry. Row cleared 0.76 s after expiry. Run: "Nobody approved this in time". |
| G3d cancel | PASS | Approval `Cancelled`, preview null. |
| G3e PC restart while waiting | PASS | Approval `Cancelled`, preview null. Run `failed / interrupted`. |
| G4 calls the preview can't show | PASS | `draftId`, attachments, text plus HTML body, and no recipient each refused with its reason. 0 approvals. (Forward and reply: unit tests; the test server has no such tools.) |
| G5 unrecognised write tool | PASS | `fx.crash` refused: "doesn't recognise this tool as only reading". The server never received the call (still alive). |
| G6 values anywhere | PASS | 0 hits in run logs, steps, runs, audit, notifications, agent events, approvals, the API log, the agent log and PC run journals. Only the workflow's own definition (7 revisions) holds them, as authored. |
| G3 on the phone | PASS | Device screenshots: the card with To, Subject, the body cut with "…", "Sensitive: this can send, delete or share", and the run detail "The user did not allow this action." Owner saw To `you@example.com`, Subject `PHONE-OV01A3…`, body cut at about 300, marked Sensitive. Tapped Deny: `Denied / deny` at 15:50:03, preview null, run "did not allow", the audit has ids and the decision only. |
| W1 opt-in | PASS | Fresh 3.14.0 PC: `Disabled (default)`, then `Enabled`. |
| W2 web editor | PASS | Created in the editor. The approval dialog says "Sensitive tools: refused…". Run now succeeded. Notification "Inbox / echo:3 unread". |
| W3 cron on time | PASS | `54 19 * * *` Asia/Kolkata. Started 7.65 s after the minute. |
| W4 catch-up | PASS (after fixes) | PC off 15:30:25–15:38:07, fire at 15:35. `once`: 1 run (`catchUp: true`) after wake. `skip`: 0 runs, logged, next run tomorrow. |
| W5 overlap | PASS | `skip`: 0 runs during a held run, 2 skips logged. `queue-one`: exactly 1 queued run after it. |
| W6 daily cap | PASS | 2 succeeded, the 3rd `blocked / daily_cap`. |
| W7 offline draft | PASS | Pending while offline; active unchanged. On reconnect: revision 2 pending. After approval the run used revision 2. |
| W8 conflicting drafts | PASS | Second draft `conflict` (with revision 2); Rebase gave revision 3; old draft `superseded`. |
| W9 reject / restore | PASS | Reject the newest → older eligible. Restore → newest eligible (0.76 s). Approving the older one while the newer is eligible → `stale_approval`. |
| W10 tampered revision | PASS | "The active revision changed on disk after approval. Disabled." Run blocked (`approval_mismatch`); the tampered step never ran. |
| W11 offline actions | PASS | approve, runNow, setEnabled and delete each → `device_offline`. The last-synced view was kept. |
| W12 approval step | PASS | Allow continued (`echo` ran). Deny stopped. Both recorded. |
| W13 remote approval off | PASS | Approval step denied in 0.7 s; nothing asked. |
| W14 delete | PASS | History gone on the PC (2→0) and in the cloud. Workflow 404 in the cloud, tombstoned on the PC. |
| W15 retention 1 day | PASS | A run aged 2 days left the cloud (run, steps, logs). The PC kept it. 25 newer runs kept. Retention set back to 90. |
| W16 in-app notifications | PASS | Correct categories and links (run → `/workflows/<id>/runs/<runId>`, approval → `/workflows/asks/<id>`). |
| W16 real push (FCM) | BLOCKED | See below. |
| C1 3.13.4 PC | PASS | A copy of the installed package, isolated. Online; `supportsWorkflows: false`; folders and integrations round-trips 200; 0 workflow frames or errors in its log. |
| C2 2.8.2 phone app | PASS | 7 live responses parsed with **its own** (`main`) schemas, including the new notification categories. Its realtime uses `safeParse`, so unknown `workflow.*` events are ignored. |
| C3 device | PASS | APK downloaded on Android (15:44), app signed in (15:48). Run approval with preview decided on the phone. "Phone failure test: failed" notification present and opened the run (owner). |
| C4 web dialogs | PASS | Revoke (`alertdialog`) and New chat (`dialog`): focus inside, Escape closes. |
| C6 npm package | PASS | `@mrcodium/pocket-agent@3.14.0` dry run: 7 files, a 1.1 MB tarball, scheduler code inside, no test fixtures. |
| O2 migrations | PASS | Local dev database was missing the preview migration; `/workflows/asks` returned 500 until `migrate deploy` applied it. Render runs `migrate deploy` before starting, so production can't hit this. |
| O3 logs | PASS (local) | 0 hits for the test values in the API and agent logs. Repeat on Render in Stage B. |
| O4 rollback | PASS | Rehearsed earlier on a scratch database. |

Superseded attempts kept in the raw log (each rerun recorded above):
- W4 at 14:31: the test stopped the PC too late. A heavy build made the CLI take about 50 s to stop.
- W4 at 15:18: this exposed defect 3.
- W9 at 14:45: read the value before sync, 0.76 s early.
- C1 at 15:19: wrong query in my check.

## Defects found and fixed during Stage A (with tests; all verified live)

| # | Defect | Fix |
|---|---|---|
| 1 | A run that finished just before the agent was killed stayed "running" in the cloud forever. The change was written, but its sync item was never queued. | `762bde3`: on start, the outbox queues again whatever the store changed after its last queued change. Live: the stuck run became `succeeded` after a restart ("queued 31 recent changes"). |
| 2 | Failed, blocked and timed-out runs were notified as normal "Workflow messages". The high-priority "Workflow failed" category was never used. | `205fbbb`. Live: a failed run arrived as `workflow_failed`. |
| 3 | A workflow approved less than 30 s before the PC slept wasn't caught up on wake (`catchUp: once`). Its schedule was first recorded on the next tick. | `c0497f6`: approving and enabling record the schedule at once. Live: PC stopped 5 s after approval; the catch-up ran. |
| 4 | On the phone, after the owner's own Deny from a notification link, the screen said "This request was already answered or expired." (device screenshot, 9:20 PM). The decision itself was recorded correctly. | The screen now says "You denied this request." / "You allowed this request." Verified in the phone app's web build; **not yet re-checked on the device** (the installed test APK predates it). |

## Regression after the fixes

| Check | Result |
|---|---|
| Local agent: typecheck, lint | pass |
| Local agent: full suite | 774 passed, 2 failed, 1 skipped. The 2 are the known vault/ids timing tests; rerun alone: 50 / 50 |
| Workflow browser E2E (desktop, mobile web, phone app) | 3 / 3 |
| Phone app: `tsc`, lint (workflow screens) | pass |

## Findings not fixed (for the owner)

| Finding | Severity | Note |
|---|---|---|
| The API accepts a draft for a PC below 3.14.0; it stays "pending" forever | Low | The web editor doesn't offer such PCs. Refusing it in the API would be defence in depth. |
| A blocked run for a tampered revision creates no run record | Low (UX) | The apps show "disabled / blocked" without the reason. The reason is only in the PC log. |
| With remote approval off, an approval step says "The user declined." | Low (wording) | Nobody was asked. |
| Tapping a workflow notification in the pre-OTA app opens a route it doesn't have | Low | Until the phone update arrives. The order is API → web → OTA → PC. |
| The web Workflows page doesn't list PCs that can't run workflows | Info | No "update this PC" hint per PC. |

## Blocked: needs the owner

1. **Real Gmail (G1–G6 with Gmail).** The local API needs the managed Google OAuth client:
   - `GOOGLE_MCP_CLIENT_ID` and `GOOGLE_MCP_CLIENT_SECRET` in its environment (secrets: the owner places them).
   - `https://doable-display-ozone.ngrok-free.dev/integrations/google/callback` added as an authorized redirect URI on that client.
   - A Google sign-in to a test mailbox from the phone.

   Alternative: run G1–G6 with real Gmail in Stage B, on production with a test account.
2. **Real push (FCM).** Either way is acceptable:
   - Local: an FCM service-account JSON for `pocket-agent27` as `FCM_SERVICE_ACCOUNT_FILE`, plus a push-capable test build (the test package isn't registered in Firebase).
   - Stage B: the owner's real app against production.

## Left on this PC

- **Test copy:** `C:\Users\user\pa-st`, which also holds the built APK.
- **Android toolchain:** `%LOCALAPPDATA%\pa-toolchain` (JDK 17) and `%LOCALAPPDATA%\Android\Sdk`. Reusable for local builds; about 3 GB.
- **Logs, screenshots and raw results:** `%TEMP%\pa-stageA`.
- **Local database:** the Stage A test account and its workflows remain in the local database only.
- **Stopped:** every server, the tunnel and both test agents.
