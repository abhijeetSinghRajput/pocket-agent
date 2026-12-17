# Workflow scheduler: release checklist

Status: **prepared, not executed** (updated 2026-12-17). Nothing has been pushed, deployed or
published. **Release not authorized yet:** no push, publish, deploy or 3.14.0 until the owner says so.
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
- [ ] **Phone bottom bar:** keep "Workflows" as the 6th slot, or move it to the desktop sidebar only.
- [ ] **Other vendors' terms** checked (OpenAI/ChatGPT plan, GitHub Copilot, Cursor, Google) before any of them is enabled later.

## 1. Review and merge (no deploy yet)

- [ ] Review the branch: `git log 28bdef0..feat/workflow-scheduler` (the scheduler commits, S0 docs onward).
- [ ] Re-run the checks on a clean checkout:
  - [ ] `pnpm install --frozen-lockfile && pnpm build:packages`
  - [ ] `pnpm typecheck && pnpm lint`
  - [ ] `pnpm test`. Expected failures, all from before this work (`docs/workflow-scheduler-test-status.md`): web `chat.test.ts` ×2 and local-agent vault timeouts ×2 under load.
  - [ ] `pnpm infra:up && pnpm test:integration`. Expected: chat-history ×2, plus timing flakes that pass when rerun alone.
  - [ ] Workflow E2E: `cd apps/web && pnpm build`, export the phone app (`cd apps/mobile && EXPO_PUBLIC_API_URL=http://localhost:4000 npx expo export --platform web --output-dir %TEMP%\pa-mobile-web`), then `npx playwright test -c e2e/workflows.config.ts`. Expected: 3 passed.
  - [ ] `cd apps/mobile && npx tsc --noEmit && npx expo lint`.
- [x] Removed the `workflow-test` profile from `apps/mobile/eas.json` (it held the temporary tunnel address). The variant code in `app.config.ts` stays: without that profile, no build uses it.
- [x] Final code/security review done (`3de36bb` fixed its 11 findings). The preview change was reviewed separately, and its findings were fixed.
- [x] Workflow browser E2E rerun after the draft-status fix and the preview: 3 / 3 (see `docs/workflow-scheduler-test-status.md`).
- [ ] Merge into `main` (no push until step 2).

## 2. API (Render)

- [ ] Push `main`. Render deploys from `render.yaml`.
- [ ] Migrations `20261216164414_workflow_scheduler`, `20261216183130_workflow_optional_agent` and `20261217120000_workflow_ask_preview` (adds `workflow_asks.preview`) run at start-up (`prisma migrate deploy`). It only adds tables and columns: `workflows`, `workflow_revisions`, `workflow_revision_states`, `workflow_skill_blobs`, `workflow_runs`, `workflow_run_steps`, `workflow_run_logs`, `workflow_drafts`, `workflow_asks`, plus `devices.workflowSyncSeq` / `workflowsSyncedAt` and `users.workflowHistoryRetentionDays`.
- [ ] Back up the database before deploying (Render dashboard). Rollback = redeploy the previous commit; the new tables can stay. They are unused by older code.
- [ ] Check `GET /health`, then sign in on the web and open `/workflows`: with only older PCs it says "No PC can run workflows yet" (update Pocket Agent to 3.14.0), and New workflow is disabled.
- [ ] Watch the logs for `workflow sync items rejected` and `workflow` warnings.

## 3. Web dashboard (Vercel)

- [ ] Deploy `apps/web` (Vercel builds from `main`). No new environment variables.
- [ ] Smoke: `/workflows`, `/workflows/asks`, and that the Workflows nav entry shows on desktop and on a phone-size screen.
- [ ] Includes two fixes found by the E2E: the shared `Modal` now has `role="dialog"`, and the editor's draft compare.

## 4. Phone app

- [ ] JS-only change: no new native dependency and `app.config.ts` unchanged. So it's an **OTA update**: `cd apps/mobile && npm run ota -- "Workflows"` (see `docs/releases.md`). The script refuses if native parts changed.
- [ ] On a real phone: Devices → a PC → **Workflows**, the list, a workflow, the approval sheet, a run, "PC offline since …" (turn off the PC's Pocket Agent), and an offline edit saved as a draft.
  - [ ] Check the editor's freshness banner shows "PC offline since …". In the browser test it rendered empty during its animation; this needs a device check.
  - [ ] Tap a workflow notification: it opens the run, and a run-approval notification opens Run approvals.

## 5. PC agent 3.14.0 (npm) — last

- [ ] Bump `apps/local-agent/package.json` to `3.14.0` (it matches `WORKFLOWS_AGENT_VERSION`; below it the server never offers workflows).
- [ ] Release notes: scheduled workflows; off until `pocket-agent workflows enable`; Claude needs an API key / cloud sign-in for scheduled steps (D1); other agents not yet available for unattended runs; sensitive tools, and tools Pocket Agent doesn't recognise as only reading, are refused unless the workflow turns on approval previews and the call can be fully shown.
- [ ] Publish: `pnpm --filter @pocket-agent/local-agent publish:npm`. It prints the npm approval link; see the "npm publish from phone" memory note.
- [ ] On a test PC: `pocket-agent update`, `pocket-agent workflows status` (Disabled), then `pocket-agent workflows enable`.

## 6. End-to-end on real systems (after 2–5)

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
  - [ ] A subscription-signed-in PC shows "auth method unsupported" (already verified live on the dev PC).
- [ ] **Version change:** after `claude update`, the next run notes "Claude was updated … isolation re-check passed".
- [ ] **Retention:** set history retention to 1 day on a test account and check old runs leave the cloud but not the PC.

## 7. After release

- [ ] Watch: `workflow sync items rejected`, `isolation_violation`, `approval_mismatch`, draft claims stuck in `claimed` (they should return to pending after 2 minutes).
- [ ] Follow-ups: the approval preview (if B), S5 agents once each passes isolation, and per-workflow counts in `GET /workflows`.

## Rollback

| Part | How |
|---|---|
| PC agent | `npm i -g @pocket-agent/local-agent@3.13.4` (or `pocket-agent workflows disable` to stop scheduled runs at once) |
| Phone app | OTA rollback per `docs/releases.md` |
| Web | Redeploy the previous Vercel deployment |
| API | Redeploy the previous commit; the tables stay unused |
