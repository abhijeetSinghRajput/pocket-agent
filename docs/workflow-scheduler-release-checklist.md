# Workflow scheduler: release checklist

Status: **release authorized by the owner on 2026-12-17** ("Go live now"), with real Gmail and real
push to be tested on production right after (Stage B). The steps below are being executed in order.
Branch: `feat/workflow-scheduler` (local). Plan: `docs/workflow-scheduler-plan.md`.

Each box is done by the owner (or on the owner's say-so). The order matters: the API goes first,
because older PCs and apps keep working against it, and the PC agent goes last, because it is
what turns the feature on (3.14.0).

## 0. Decisions before releasing

- [ ] *(Open compliance task, not a release blocker.)* **Anthropic clarification** (text in the planning chat). The scheduler doesn't depend on it: workflows without AI steps, and other agents once they pass their checks, work regardless. Until it's resolved, D1 stays in force: scheduled Claude steps run only with an API key, a cloud provider or a gateway sign-in, and a Claude Max / subscription sign-in stays blocked.
- [x] **Run-approval preview:** approved with conditions (2026-12-17) and implemented: previews off by default, sensitive tools refused unless previews are on and the call can be fully shown, a workflow-level `sensitiveTools: 'deny'`. See `docs/workflow-approval-preview-proposal.md` §4–5.
- [x] **Final security review of the preview** (2026-12-17): the two high and the two medium findings were fixed with tests.
- [x] **Owner's decisions on the review's remaining points** (2026-12-17):
  - Agent-written outputs stay in run history, with the privacy warning in `docs/security.md`.
  - Tools not recognised as only reading fail closed in workflow runs. They never run automatically and are refused unless fully previewable.
- [x] **Android device test** (2026-12-17, EAS `workflow-test` APK via a tunnel): approve, run, PC offline view, offline draft, reconnect → revision 2, approve, run on revision 2, in-app notification. Its one finding (the draft badge) is fixed. The test API, tunnel and stand-in PC are stopped.
- [ ] **Scope of this release:** the scheduler itself (triggers, deterministic steps, drafts, approvals, sync, history) for every user, with no AI provider needed. AI steps:
  - [ ] Claude Code (tier A) with API-key / cloud sign-ins only. Codex, OpenCode, Copilot, Antigravity and Cursor stay `isolation_unsupported` until each passes its isolation and terms checks; each is enabled on its own, in its adapter.
  - [ ] OpenCode: if the S0 retest is wanted first, connect a provider in OpenCode and rerun the throwaway test (`AppData\Local\Temp\pa-s0-spikes\opencode-spike.mjs`).
- [x] **Phone bottom bar:** keep "Workflows" as the 6th bottom-bar slot (owner decision 2026-12-17).
- [ ] **Live acceptance, stage A** (2026-12-17, report: `docs/workflow-scheduler-stage-a-report.md`):
  - [x] G1–G6 with a Gmail-shaped tool through the real agent, cloud, web, database and logs: 16/16. G3 on a real Android phone (APK built on this PC): pass.
  - [x] W1–W15 and W16 in-app: all pass. Three scheduler defects were found and fixed (`762bde3`, `205fbbb`, `c0497f6`) and verified live.
  - [x] A phone wording defect after the owner's own decision was fixed and verified in the phone web build. Re-check it on a device after the OTA.
  - [x] C1, C2, C3, C4 and C6 pass. C5 is covered by automated tests (22/22).
  - [x] O2–O4 pass. O1 is production-only.
  - [ ] **PENDING (needs the owner):** G1–G6 with **real Gmail**, which needs the Google OAuth client on the local API or a Stage B run.
  - [ ] **PENDING (needs the owner):** **real push (FCM)**, which needs an FCM service account or a Stage B check.
  - [ ] Owner sign-off.
- [ ] **Other vendors' terms** checked (OpenAI/ChatGPT plan, GitHub Copilot, Cursor, Google) before any of them is enabled later.

## 1. Review and merge (no deploy yet)

- [ ] Review the branch: `git log 28bdef0..feat/workflow-scheduler` (the scheduler commits, S0 docs onward).
- [x] Re-ran the checks on a clean checkout (2026-12-17, commit `be92c98`; details in `docs/workflow-scheduler-test-status.md`):
  - [x] `pnpm install --frozen-lockfile && pnpm build:packages`: pass.
  - [x] `pnpm typecheck && pnpm lint`: pass.
  - [x] `pnpm test`: the only failures already existed. Web `chat.test.ts` ×2 also fails on a clean `main`. The local-agent vault and ids timeouts ×2 pass when rerun alone. API unit 176/176.
  - [x] `pnpm test:integration`: chat-history ×2 also fails on a clean `main`. The `approvals` timing test passes alone (22/22).
  - [x] Workflow E2E: 3 passed.
  - [x] `cd apps/mobile && npm ci && npx tsc --noEmit && npx expo lint`: pass.
  - [ ] Repeat on the final commit if anything changes before the merge.
- [x] Removed the `workflow-test` profile from `apps/mobile/eas.json` (it held the temporary tunnel address). The variant code in `app.config.ts` stays: without that profile, no build uses it.
- [x] Final code/security review done (`3de36bb` fixed its 11 findings). The preview change was reviewed separately, and its findings were fixed.
- [x] Workflow browser E2E rerun after the draft-status fix and the preview: 3 / 3 (see `docs/workflow-scheduler-test-status.md`).
- [ ] Merge into `main` (no push until step 2).

## 2. API (Render)

- [ ] Push `main`. Render deploys from `render.yaml`.
- [ ] Migrations `20261216164414_workflow_scheduler`, `20261216183130_workflow_optional_agent` and `20261217120000_workflow_ask_preview` (adds `workflow_asks.preview`) run at start-up (`prisma migrate deploy` in `render.yaml`'s start command), in that order, after `main`'s last migration `20261211160000_chat_runs_connectors`. They only add things: 9 tables (`workflows`, `workflow_revisions`, `workflow_revision_states`, `workflow_skill_blobs`, `workflow_runs`, `workflow_run_steps`, `workflow_run_logs`, `workflow_drafts`, `workflow_asks`), `devices.workflowSyncSeq` (NOT NULL DEFAULT 0) / `workflowsSyncedAt`, `users.workflowHistoryRetentionDays` (NOT NULL DEFAULT 90), a nullable `workflows.agentId` and `workflow_asks.preview`. Nothing is dropped or renamed.
  - [x] **Rehearsed locally on 2026-12-17** (scratch database `pa_migration_check` in the dev Docker Postgres; production not touched). `main`'s 27 migrations were applied first, then 200 users and 200 PCs on 3.13.4. Then the branch's `migrate deploy`:
    - The 3 migrations applied in order. A second run reported "No pending migrations" (start-up reruns it safely).
    - Existing rows got the defaults (90 days, seq 0). No difference between the schema and the migrated database (`prisma migrate diff --exit-code`).
    - Old-style inserts without the new columns, and cascade deletes, work.
    - The old code's `migrate deploy` against the migrated database runs cleanly, so a rollback redeploy starts.
  - [ ] On production: `ADD COLUMN … DEFAULT <constant>` is a metadata-only change on Postgres 11+, so the locks on `users`/`devices` are brief. Confirm the Render Postgres version is 11 or newer before deploying.
- [ ] Back up the database before deploying (Render dashboard), and record the backup time. Rollback = redeploy the previous commit; the new tables can stay. They are unused by older code.
- [ ] Older clients against the new API: a 3.13.4 PC chats, approves and uses integrations as before and receives no workflow frames (live-test plan C1). The installed phone app works as before (C2).
- [ ] Check `GET /health`, then sign in on the web and open `/workflows`: with only older PCs it says "No PC can run workflows yet" (update Pocket Agent to 3.14.0), and New workflow is disabled.
- [ ] Watch the logs for `workflow sync items rejected` and `workflow` warnings.
- [ ] After the Gmail preview test: search the Render logs for the test values. Nothing may be found (live-test plan O3).

## 3. Web dashboard (Vercel)

- [ ] Deploy `apps/web` (Vercel builds from `main`). No new environment variables.
- [ ] Smoke: `/workflows`, `/workflows/asks`, and that the Workflows nav entry shows on desktop and on a phone-size screen.
- [ ] Includes two fixes found by the E2E: the shared `Modal` now has `role="dialog"`, and the editor's draft compare.
- [ ] Regression: every existing dialog opens and closes (the `Modal` role change applies to all of them; C4), and chat approvals with an email preview are unchanged (C5).

## 4. Phone app

- [ ] JS-only change, so it's an **OTA update**: `cd apps/mobile && npm run ota -- "Workflows"` (see `docs/releases.md`). The script refuses if native parts changed.
  - [x] Verified on 2026-12-17: no package or lockfile changes vs `main`, and the native fingerprint of the branch (`nativeFingerprint()`) is `5fe739e90c06a16444145f10bbe2163188eef3c1`, **identical** to the one recorded for the installed 2.8.2 APK. `app.config.ts` gained the test-variant code, but it only applies when `POCKET_AGENT_VARIANT` is set, which no remaining build profile does.
  - [ ] The OTA preflight also needs the commit pushed and `origin/main` current, so it can only run after step 2.
- [ ] On a real phone: Devices → a PC → **Workflows**, the list, a workflow, the approval sheet, a run, "PC offline since …" (turn off the PC's Pocket Agent), and an offline edit saved as a draft.
  - [ ] Check the editor's freshness banner shows "PC offline since …". In the browser test it rendered empty during its animation; this needs a device check.
  - [ ] Tap a workflow notification: it opens the run, and a run-approval notification opens Run approvals.
  - [ ] Push (FCM) arrives for a failed run and for a run approval, with no preview values in its text (never verified with real push so far; the Android test saw in-app notifications only).
  - [ ] Regression smoke of chats and chat approvals after the update (C3).

## 5. PC agent 3.14.0 (npm) — last

- [ ] Bump `apps/local-agent/package.json` to `3.14.0` (it matches `WORKFLOWS_AGENT_VERSION`; below it the server never offers workflows).
- [ ] Release notes: scheduled workflows; off until `pocket-agent workflows enable`; Claude needs an API key / cloud sign-in for scheduled steps (D1); other agents not yet available for unattended runs; sensitive tools, and tools Pocket Agent doesn't recognise as only reading, are refused unless the workflow turns on approval previews and the call can be fully shown.
- [ ] Package contents: `npm pack --dry-run` in `apps/local-agent` lists the built scheduler and no tests or fixtures, and the version is 3.14.0 (C6).
- [ ] Publish: `pnpm --filter @pocket-agent/local-agent publish:npm`. It prints the npm approval link; see the "npm publish from phone" memory note.
- [ ] On a test PC: `pocket-agent update`, `pocket-agent workflows status` (Disabled), then `pocket-agent workflows enable`.

## 6. End-to-end on real systems (after 2–5)

Stage B of `docs/workflow-scheduler-live-test-plan.md`: repeat its tests on the deployed systems. The items below are the minimum.

- [ ] **Deterministic workflow** (Gmail search + notify) on a PC with workflows enabled. Approve it on the phone, then:
  - [ ] Run now.
  - [ ] Check the schedule fires and catch-up after the PC sleeps.
- [ ] **Offline draft:** edit on the phone with the PC off. Turn the PC on: the draft becomes the next revision and waits for approval. Approve it, and the next run uses it.
- [ ] **Claude step** (needs an API-key or cloud-provider sign-in in Claude Code on that PC):
  - [ ] A step with `pa_workspace` read/write in a test folder and `report_result`.
  - [ ] Check a write outside the policy is refused, and that the phone is asked for `ask` rules.
- [ ] **PENDING: sensitive tool preview with real Gmail** (a Gmail send in an `mcp` step; not done yet, only automated tests so far):
  - [ ] With the default policy, it is refused and nothing is asked.
  - [ ] With `sensitivePreview: 'on'`, the phone shows To, Subject and the body start, and after deciding the preview is gone (`workflow_asks.preview` is null).
  - [ ] With `sensitiveTools: 'deny'`, it is refused.
  - [ ] A write tool that isn't recognised as only reading (for example Notion `notion-create-pages`), allowed by the policy, is refused and never runs.
  - [ ] Each of the four ways an approval ends (deny, allow, expiry, cancel), plus a PC restart, removes the preview; the test values appear in no log or record (G3a–G3e, G6).
- [ ] A subscription-signed-in PC shows "auth method unsupported" for a Claude step (already verified live on the dev PC).
- [ ] **Version change:** after `claude update`, the next run notes "Claude was updated … isolation re-check passed".
- [ ] **Retention:** set history retention to 1 day on a test account and check old runs leave the cloud but not the PC.

## 7. After release

- [ ] Watch: `workflow sync items rejected`, `isolation_violation`, `approval_mismatch`, draft claims stuck in `claimed` (they should return to pending after 2 minutes).
- [ ] Follow-ups: S5 agents once each passes isolation; per-workflow counts in `GET /workflows`; possibly a PC-side list of tools the user marks safe, since unrecognised write tools are refused in workflows.
- [x] Removed the local worktrees used for the clean-checkout checks and the scratch database `pa_migration_check` (2026-12-17).

## Rollback

| Part | How |
|---|---|
| PC agent | `npm i -g @pocket-agent/local-agent@3.13.4` (or `pocket-agent workflows disable` to stop scheduled runs at once) |
| Phone app | OTA rollback per `docs/releases.md` |
| Web | Redeploy the previous Vercel deployment |
| API | Redeploy the previous commit; the tables stay unused. Its `migrate deploy` runs cleanly against the migrated database (rehearsed). 3.14.0 PCs see no `workflows` server feature and send no workflow frames |
