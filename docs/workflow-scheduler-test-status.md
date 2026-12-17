# Workflow scheduler: test status (2026-12-17)

Branch `feat/workflow-scheduler`, full sweep at commit `388e517`; after the final review fixes (`3de36bb`): local scheduler 57/57, API workflows integration 15/15, API unit 176/176, browser E2E 3/3 on the dev PC (Windows 11, Node
24.19, Postgres 17 and Redis 7 in Docker). "Baseline" means the same suites run before any scheduler
code, at `28bdef0` (the S0 docs commit), on the same PC.

## Clean checkout, 2026-12-17 (commit `be92c98`)

A fresh `git worktree` of `be92c98` in `%TEMP%`, with only the local `.env` files copied in (local Postgres and Redis on 127.0.0.1). Production was not touched.

| Step | Result |
|---|---|
| `pnpm install --frozen-lockfile`, `pnpm build:packages` | pass |
| `pnpm typecheck`, `pnpm lint` | pass, pass |
| protocol / core | 96 / 96, 324 / 324 |
| web unit | 101 passed, **2 failed**: `chat.test.ts` ×2 (compact execution activity) |
| API unit | 176 / 176 |
| local agent | 771 passed, **2 failed**, 1 skipped: `mcp-auth-vault` "keeps every concurrent update" (20 s timeout) and `mcp-accounts` "10,000 fresh ids" (60 s timeout). Rerun alone: 50 / 50 |
| API integration | 258 passed, **3 failed**, 1 skipped: `chat-history` ×2, and `approvals` "clears it when denied…". The `approvals` test rerun alone: 22 / 22 |
| phone app `npm ci`, `tsc --noEmit`, `expo lint` | pass |
| web `pnpm build`, phone web export | pass |
| Workflow browser E2E | 3 / 3 |

**Same tests on a clean `main` (`1174691`), to prove the deterministic failures already existed:** web `chat.test.ts` 2 failed / 50 passed and API `chat-history.int.test.ts` 2 failed / 11 passed, the same 4 tests. The branch doesn't change the code they test (chat history projection, chat activity rows). The other 3 are timing tests that pass when rerun alone, as recorded in the baseline below.

**Failures introduced by the workflow scheduler: none.**


After the draft-status fix (`fcf2d82`), the approval preview (`c282f08`) and its review fixes:

| Check | Result |
|---|---|
| lint (api, local-agent, protocol, core, web and phone workflow screens) | pass |
| typecheck (api, local-agent, web, phone) | pass |
| protocol / core / API unit | 96 / 324 / 176, all pass |
| PC scheduler, gateway and preview tests | 100 / 100 |
| API workflows integration | 16 / 16. One earlier draft test timed out once; two reruns passed 16/16 |
| Workflow browser E2E (desktop, mobile web, phone app) | 3 / 3, run after the draft fix and again after the review fixes |
| Full PC agent suite, run right after the E2E | 758 passed, 13 failed, 1 skipped. All 13 are vault/sign-in tests (DPAPI through PowerShell) timing out under load; rerun alone: 167 / 167. None touch this work |
| Android device (EAS `workflow-test` APK) | Passed in full; its one finding (the draft badge) is fixed |

The earlier sweep follows.

## Summary

| Check | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| protocol tests | 96 / 96 |
| core tests | 322 / 322 |
| API unit tests | 176 / 176 |
| local agent tests | 754 passed, 1 failed (existing), 1 skipped |
| web tests | 101 passed, 2 failed (existing) |
| API integration tests | 255 passed, 3 failed (existing), 1 skipped |
| phone app `tsc --noEmit`, `expo lint` | pass, pass |
| workflow browser E2E (`apps/web/e2e/workflows.config.ts`) | 3 / 3, twice in a row |

**New failures caused by the scheduler work: none.** Every failure below was already failing at the baseline.

## A. Failures that already existed (not caused by this work)

| Suite | Test | Baseline | Final sweep | Nature |
|---|---|---|---|---|
| web unit | `chat.test.ts` › compact execution activity › closes the current row at a permission and keeps later results in a new row | fail | fail | Deterministic assertion mismatch in the chat's execution-activity rows (`expect(failure).toMatchObject({ state: 'failed', … })`). Chat code, not touched by this work. |
| web unit | `chat.test.ts` › compact execution activity › keeps separate command failures, progress text, approvals and errors in event order | fail | fail | Same as above. |
| API integration | `chat-history.int.test.ts` › flagged projected chat history › keeps ambiguous results out of both turns and preserves authorized attachments and pending approvals | fail | fail | Deterministic, chat projection (`expected 'activity' to be 'permission'`). Unrelated. |
| API integration | `chat-history.int.test.ts` › flagged projected chat history › shows a run's links and result under its row, and a background task ending | fail | fail | Same area. |
| local agent | `mcp-auth-vault.test.ts` › integration vault › keeps every concurrent update | fail (timeout 20 s) | fail (timeout) | Slow on this PC under parallel load (DPAPI calls through PowerShell). Unrelated. |
| local agent | `mcp-accounts.test.ts` › 10,000 fresh ids never repeat … | fail (timeout 60 s) | pass this time | Timing-dependent, same cause. |
| API integration | `approvals.int.test.ts` › MCP integration approvals › clears it when denied, when the PC cancels … | fail | fail | Timing-dependent under full-suite load. |
| API integration | `approvals.int.test.ts` › remote approvals › expired requests cannot be approved | fail | pass this time | Timing-dependent. |

## B. Timing flakes seen during the work (pass when rerun alone)

| Suite | Test | Seen | Rerun alone |
|---|---|---|---|
| API integration | `commands.int.test.ts` › expires commands that never reached the PC in time | once, full-suite load | 38 / 38, twice |
| local agent | `local-agent.test.ts` › cli › prints its version | under parallel load | passes (spawns the CLI with tsx; slow under load) |
| local agent | `scheduler-s2.test.ts` › 50-run sync comparison | once, at the default 20 s timeout | fixed: the test now has a 180 s timeout (it fsyncs every journal entry) |

## C. Failures introduced and fixed during the work (none left)

| Found by | Problem | Fix (commit) |
|---|---|---|
| API integration | Settings answer listed the new notification categories, which the apps' strict schema rejects | Always-on categories kept out of the settings answer (`74af9ec`) |
| Security review | Blocked folders only checked at the root; links followed; programs from the working folder; argv to the cloud; per-agent setting ignored; run token leak on start failure; unbounded asks; resync revived deleted runs | `802a28f` |
| Web E2E | Editor compared the server copy with `JSON.stringify`, so key order made it send an extra update refused by the PC's claim | Canonical compare (`690a0f3`) |
| Web E2E | Shared `Modal` dropped `role="dialog"` (existing bug, every dialog) | Defaults to `dialog` (`690a0f3`) |
| Phone E2E | Web build of the app crashed on native-only push calls | Push setup skipped on web (`d164f3d`) |
| Final code/security review | search walked into blocked folders; 4th question of a run always denied; state-file lost update (double run); daily cap hidden by pruning; cancel didn't end a waiting question; oversized revision never synced; unknown agent version skipped the re-check; rebase vs claim race; concurrent decisions; duplicate sync batch; workflow frames to an older server | All fixed with tests (`3de36bb`) |
| Review of "No AI" | `agentName(null)` falls back to "Claude", so a no-AI workflow would have read "Claude" | `workflowAgentLabel()` → "No AI" (`388e517`) |

## D. Not covered by automated tests (manual checks before release)

- ~~The phone app on a real Android device.~~ Done on 2026-12-17 (see the update above).
- **A sensitive tool approval with a preview on a phone**, against real Gmail: covered by automated PC and API tests and by the web/phone build, not yet with a live run (release checklist §6).
- **A live Claude AI step.** Needs an API-key or cloud-provider sign-in. This PC uses Claude Max, which is blocked by D1. Covered with a fake SDK and two live no-prompt checks: the sign-in detection, and the version plus isolation re-check.
- **Codex, OpenCode, Copilot, Antigravity, Cursor AI steps:** disabled until each passes its isolation checks.
- **Push notifications to a phone** (FCM): only in-app notifications were seen in the E2E.

## How to rerun

```
pnpm build:packages && pnpm typecheck && pnpm lint && pnpm test
pnpm infra:up && pnpm test:integration
cd apps/web && pnpm build
cd ../mobile && EXPO_PUBLIC_API_URL=http://localhost:4000 npx expo export --platform web --output-dir %TEMP%\pa-mobile-web
cd ../web && npx playwright test -c e2e/workflows.config.ts
```
