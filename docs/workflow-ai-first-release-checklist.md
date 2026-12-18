# AI-first workflows: release checklist

Status: **verified, not committed, not released.** Nothing is pushed, merged, deployed or published until the
owner approves each step. Branch: `workflows-ai-first` (working tree, 43 changed/new files).
Plan and test results: `docs/workflow-ai-first-plan.md`. Builds on `docs/workflow-scheduler-release-checklist.md`
(3.14.0, released 2026-12-17).

Order: API → web → phone (OTA) → PC agent, as for 3.14.0. Older PCs and apps keep working against the new API,
and the PC agent goes last because it turns the feature on.

## 0. Decisions before releasing

- [ ] **Claude subscription for unattended runs.** Scheduled Claude Code steps now use Claude Code's own sign-in,
      subscription included (owner direction 2026-12-18, replaces D1). Open: whether Anthropic's terms allow a
      third-party product to drive a subscription unattended. Pocket Agent adds no billing and bypasses nothing.
      Owner to confirm before a public release.
- [x] **Private writes** run unattended when approved by name: Calendar events with no guests on the primary
      calendar, new Notion pages, Gmail drafts and labels (owner decision 2026-12-18). Sending, sharing, deleting
      and invitations keep the preview-or-refuse rule.
- [x] **Agents:** Claude Code only. Codex, OpenCode, Copilot, Cursor and Antigravity stay blocked with their reason
      (no isolation, or not tested). Copilot spike blocked by its monthly quota; OpenCode by its free-model limit.
- [ ] Owner sign-off on the verification below.

## 1. Verification done (2026-12-18)

- [x] Typecheck, lint, Prettier: all packages and the phone app. Tests: core 335/335, API 176/176, PC agent all
      pass (4 slow vault/id tests time out only under the full parallel run and pass alone; same as 3.14.0).
- [x] Real run on this PC: Claude Code (Max sign-in, no API key) → Gmail → Calendar → Notion, scheduled, catch-up
      after the PC was off, duplicate check, cancel, blocked agent, prompt injection refused. Test data deleted.
- [x] Browser E2E (local API): dashboard desktop + Pixel 7 and the phone app's web build, 6/6, including an
      AI-made workflow (review notification, "set up by AI", plain words, approve).
- [x] **Real Android phone** ("PA Workflow Test" APK, local API through a tunnel, branch PC agent):
  - [x] Review notification for an AI-made workflow (in-app list)
  - [x] Review and approve; plain-language summary; no internal ids
  - [x] Run now → result on the run page and in the success alert
  - [x] Edit → draft → revision 2 with a clear "what changes" → approve → active; schedule off clears "Next run"
  - [x] Workflow from a Codex chat → Blocked with the reason, failure alert
  - [x] PC offline: "PC offline since …", Run now / Delete disabled, history readable; reconnect → online, queued
        changes synced, Run now succeeds
- [x] Fixed during phone testing (after the APK was built; verify after the OTA):
  - [ ] The AI step's result was shown twice on the run page (phone and web) → shown once.
  - [ ] Blocked-agent reasons showed internal codes ("(S0)", backticks) → plain wording.
- [ ] **Not verifiable before release:** real push (FCM) for the review and failure notifications (the test build
      has no push). Check in step 6.
- [x] Test set-up removed: test API, proxy, tunnel, test PC agent and its data, test account.

## 2. Commit and merge (owner approval)

- [ ] Review the diff (`git diff main`, plus the new files: `scheduler/chat-tools.ts`,
      `integrations/private-writes.ts`, tests, docs). Not part of it: `jpmc_jobs*` (unrelated untracked files).
- [ ] Commit on `workflows-ai-first`; merge into `main` (no push until step 3).
- [ ] Re-run `pnpm check` on the merge commit.

## 3. API (Render)

- [ ] Push `main`; Render deploys. **No migrations** in this release.
- [ ] New: a "Review workflow: <name>" notification when a PC writes a revision itself (origin `pc`), deduped per
      revision, never repeated by a resync. App drafts are not announced.
- [ ] Older PCs (3.14.0) and the installed app: unchanged behaviour (they never write `pc` revisions).
- [ ] Watch logs for `workflow review notification failed`.

## 4. Web dashboard (Vercel)

- [ ] Deploy from `main`. No new environment variables.
- [ ] Smoke: `/workflows`, an AI-made workflow shows "by AI in a chat on the PC", app logos and account emails,
      a run's result shown once.

## 5. Phone app (OTA)

- [x] JS-only: no changes to `apps/mobile/package.json`, the lockfile or `app.config.ts` (checked 2026-12-18).
- [ ] `cd apps/mobile && npm run ota -- "AI-first workflows"` after step 3 (the preflight needs `origin/main`).
- [ ] On the real app: Workflows → "Describe a workflow" opens a new chat with "Set up a workflow: ", app logos,
      account emails, the darker picker sheet, a run result shown once, the plain blocked reason.

## 6. PC agent 3.15.0 (npm), last

- [ ] Bump `apps/local-agent/package.json` to `3.15.0`.
- [ ] Release notes:
  - Ask any Claude Code chat for something recurring; it creates the workflow, you approve it on the phone or web.
  - Scheduled steps run on the agent that set them up, with its existing sign-in. No extra AI key or subscription.
  - Approved reads and private writes (Calendar events without guests, new Notion pages, Gmail drafts/labels) run
    without asking; sending, sharing, deleting and invitations still ask with a preview or are refused.
  - Codex, OpenCode, Copilot, Cursor and Antigravity can't run unattended yet; their workflows say why.
  - Run notifications now carry the agent's result.
- [ ] `npm pack --dry-run`: built `scheduler/chat-tools.js` and `integrations/private-writes.js` included, no tests.
- [ ] Publish: `pnpm --filter @pocket-agent/local-agent publish:npm` (prints the npm approval link; see the
      "npm publish from phone" memory note).
- [ ] On this PC: `pocket-agent update`, then confirm `pocket-agent workflows status` (Enabled).

## 7. After release (real systems)

- [ ] In a Claude Code chat from the phone: "Every day at 9 PM, read my Gmail, add important dates to my calendar
      and save notes to Notion" → review notification as a **real push** → approve → Run now → events, page and a
      success push with the result. Delete the test items afterwards.
- [ ] A failure push (for example a workflow from a Codex chat, Run now → Blocked).
- [ ] Turn the PC's Pocket Agent off and on: offline/online status on the phone.
- [ ] Retest Copilot isolation when its quota resets (`%TEMP%\pa-spikes\acp-isolation.mjs`); enable it only if it
      passes.

## Rollback

| Part | How |
|---|---|
| PC agent | `npm i -g @mrcodium/pocket-agent@3.14.0`, or `pocket-agent workflows disable` to stop scheduled runs at once |
| Phone app | OTA rollback per `docs/releases.md` |
| Web | Redeploy the previous Vercel deployment |
| API | Redeploy the previous commit (no migrations to undo) |
