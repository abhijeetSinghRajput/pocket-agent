# Workflow scheduler: live-test plan (3.14.0 acceptance)

Status: **prepared 2026-12-17, not executed.** Owner: the release owner. Nothing here is run
against production until the owner authorizes the release.
Related: `docs/workflow-scheduler-release-checklist.md` (order of deployment),
`docs/workflow-approval-preview-proposal.md` (preview rules), `docs/security.md`.

## How the tests are staged

| Stage | Where | When | Purpose |
|---|---|---|---|
| **A. Pre-release, local** | Local API, web and Postgres on the dev PC; a second Pocket Agent from the branch with its own home folder; the owner's phone through a tunnel | Before release authorization | Real Gmail, real phone and real PC, with no production system involved |
| **B. Post-deploy smoke** | Production (Render, Vercel, OTA, npm 3.14.0) on one test PC and the owner's phone | After each deployment step, in the checklist's order | The deployed build behaves as stage A did |

Stage A gives the evidence for the release decision. Stage B confirms the deployment.

### Stage A set-up (local only)

1. `pnpm infra:up`. Start the API on 4000 and the web on 3100 (port 3000 belongs to another project on this PC).
2. Start a second Pocket Agent from the branch with a separate home, so the installed 3.13.4 agent and its connections are untouched. Pair it with a **test account** on the local API.
3. Connect Gmail in that agent with the **owner's own test mailbox**. Test emails go only to addresses the owner controls.
4. Reach the phone through a tunnel. Use the web dashboard in the phone's browser, or a temporary `workflow-test` build. That build profile was removed from `eas.json`. If it's needed, re-add it locally, **never commit it**, and remove it again afterwards.
5. `pocket-agent workflows enable` on the second agent only.
6. After the tests: stop the servers and the tunnel, revoke the test agent's Gmail connection, and delete the test account.

**Evidence for each test:**
- Screenshots from the phone.
- `workflow_asks` rows: `select status, decision, preview is null from workflow_asks`.
- API log excerpts (searched for the test values).
- The PC's run folder (`workflows/runs/<runId>`) searched for the test values.

**Test values.** Each test uses unique strings so they can be searched for afterwards, for example recipient `owner+pa-live-<n>@…` and subject `PA-LIVE-<n>-<random>`.

## 1. Gmail approval preview (sensitive tools)

All four policies use the same workflow, with no AI agent, a manual trigger and one `mcp` step:

```json
{
  "name": "Live preview test",
  "agent": null,
  "trigger": { "kind": "manual" },
  "catchUp": "skip", "overlap": "skip", "instructions": "", "skills": [],
  "steps": [
    { "kind": "mcp", "id": "send", "integration": "<gmail-integration-id>", "tool": "send_message",
      "args": { "to": ["<owner test address>"], "subject": "PA-LIVE-1-<random>",
                "body": "Live preview test. First 300 characters are shown on the phone…" } }
  ],
  "policy": { "paths": [], "commands": [], "onAskTimeout": "deny", "askTimeoutMin": 5,
              "tools": [{ "tool": "pa_<gmail-integration-id>.send_message", "decision": "ask" }] },
  "retry": { "maxAttempts": 0, "backoffMin": 5, "retryOn": [] },
  "limits": { "runTimeoutMin": 15, "stepTimeoutMin": 10, "maxRunsPerDay": 24 },
  "notify": { "onSuccess": true, "onFailure": true },
  "memory": { "keepLastRuns": 20, "passPreviousResult": false }
}
```

| # | Policy change | Steps | Pass when |
|---|---|---|---|
| G1 | none (default) | Approve revision 1 and Run now | The run fails at `send` with "Sensitive tools need an approval preview…". **No** approval reaches the phone. No email is sent. The journal shows `decision: deny, ran: false`. The approval screen says "Sensitive tools: refused". |
| G2 | `"sensitiveTools": "deny", "sensitivePreview": "on"` | Edit (new revision), approve, then Run now | Refused with "denies sensitive tools". No approval is asked, and no email is sent. |
| G3 | `"sensitivePreview": "on"` | Edit, then approve. The approval screen says "Sensitive tools: asked, with a preview" in the warning colour. Run now | **On the phone:** a run approval shows the To, Subject and the first 300 characters of the body, plus the acting account. **In the push notification:** only "<name> needs your approval" and "Allow pa_….send_message?", with **no** address or subject. |
| G3a | (G3) **Deny** on the phone | — | The run step fails as "did not allow". No email is sent. `workflow_asks.preview` is null **immediately** after tapping, and the card no longer shows it. |
| G3b | (G3) **Allow** on the phone | Run again, then Allow | The email arrives with exactly the To, Subject and body shown. `preview` is null at once. The run succeeds. |
| G3c | (G3) Let it **expire** | Run, then wait past `askTimeoutMin` | The run step is refused for the timeout. The preview stops being served at expiry, and the row is null within 15 s. |
| G3d | (G3) **Cancel** the run while it waits | Cancel run | The approval closes ("Cancelled"), and the preview is null. |
| G3e | (G3) **Restart the PC agent** while an approval waits | Stop and start the test agent | After reconnect, the approval shows Cancelled and its preview is null. |
| G4 | (G3 policy) Calls the preview can't fully show, one at a time: `draftId`, `attachments`, both `body` and `htmlBody`, a `forward`, a `reply` without `to` | Edit the step's args or tool, approve, then run | Each is refused with its specific reason. No approval is asked and nothing is sent. |
| G5 | (G3 policy) A non-email write tool that isn't recognised as only reading (for example Gmail `label_message`, or a Notion create) allowed in the policy | Approve and run | Refused with "doesn't recognise this tool as only reading". It never runs. Note: `label_message` counts as unrecognised. |
| G6 | — | After G1–G5 | The test values (`PA-LIVE-`, the test address) appear **nowhere** in: the `workflow_run_logs`, `workflow_run_steps`, `audit_logs`, `notifications` or `agent_events` tables, the API log output, the PC run folder and the sync outbox. Only the email itself (in Gmail) and the agent's own outputs, if an AI step were used, may hold them. |

## 2. Other release acceptance tests

### 2.1 Workflows without AI (provider-independent; these are release blockers)

| # | Test | Pass when |
|---|---|---|
| W1 | Opt-in: on a fresh 3.14.0 PC, `pocket-agent workflows status` | "Disabled". The web/phone shows the PC can't run workflows until it's enabled |
| W2 | Create on the web: a Gmail `search_threads` + `notify` workflow, then approve and Run now | The run succeeds, and the notification shows the count |
| W3 | Schedule: a cron trigger 2 minutes ahead, in the owner's time zone | The run starts within a minute of the time, and the next run time is shown |
| W4 | Catch-up: put the PC to sleep across a scheduled time, then wake it. Try `catchUp: once`, then `skip` | `once`: one run after wake. `skip`: none, and the next run is on time |
| W5 | Overlap: a long run, then Run now twice | `skip`: the second is skipped. `queue-one`: one is queued, not two |
| W6 | Daily cap `maxRunsPerDay: 2` | The 3rd run that day is refused, with the reason |
| W7 | Offline draft: stop the PC, edit on the phone, then start the PC | The draft becomes revision N+1, pending. The active revision is unchanged until approved. The next run uses N+1 after approval |
| W8 | Two drafts on the same base (phone and web) while offline | One becomes a revision. The other shows Conflict, and Rebase works |
| W9 | Reject the newest pending revision | The older pending one becomes approvable. Restore works |
| W10 | Tampered revision file on the PC | The next run is blocked with `approval_mismatch`, and the workflow is disabled |
| W11 | Execution actions while the PC is offline (approve, Run now, enable, delete) | Disabled with "Needs your PC online". Run now never runs later |
| W12 | Run approval step (`approval` kind), answered from the phone | Allow continues and Deny stops. Each choice is recorded in the run |
| W13 | Remote approval turned off on the PC | Run approvals are denied at once |
| W14 | Delete history, then delete the workflow | Runs leave the PC and the cloud. The workflow's revisions and runs are gone from the cloud |
| W15 | Retention: 1 day on a test account, with runs older than that | Old runs leave the cloud and stay on the PC |
| W16 | Notifications | Push (FCM) for a failure and a run approval. Tapping opens the run or Run approvals |

### 2.2 Compatibility and regression (release blockers)

| # | Test | Pass when |
|---|---|---|
| C1 | A 3.13.4 PC against the new API | Chat, approvals and integrations work as before. No workflow frames reach it. The web shows "Update Pocket Agent to 3.14.0" for workflows |
| C2 | The phone app before the OTA (2.8.2 as installed) against the new API | The app works as before (no Workflows entry yet) |
| C3 | The phone app after the OTA | The Workflows screens work, and the chats and approvals regression smoke passes |
| C4 | Web dialogs (the shared `Modal` role fix) | Every existing dialog opens, traps focus and closes. Screen-reader role is "dialog" |
| C5 | Chat approvals with an email preview (existing feature) | Unchanged: the preview shows while pending and clears after |
| C6 | The npm package: `npm pack --dry-run` of the local agent | It contains `dist/` with the scheduler and no tests or fixtures, and the version is 3.14.0 |

### 2.3 AI steps (verified per provider; not blockers for provider-independent functionality)

| # | Test | Pass when |
|---|---|---|
| A1 | Claude with a Claude Max sign-in | `auth_method_unsupported` (already verified live on the dev PC) |
| A2 | Claude with an API-key or cloud-provider sign-in: a step with `pa_workspace` read/write in a test folder and `report_result` | Writes inside the policy work. Outside it, refused. `ask` rules reach the phone. The result is validated against the schema |
| A3 | Claude version change (`claude update`) | The next run notes "isolation re-check passed" |
| A4 | Codex, OpenCode, Copilot, Antigravity, Cursor | Bound workflows show `isolation_unsupported`. Enabling each comes later, after its isolation checks |

### 2.4 Operations (release blockers)

| # | Test | Pass when |
|---|---|---|
| O1 | Database backup before the API deploy | A backup exists and its time is recorded |
| O2 | Migrations at start-up | Render logs show the 3 migrations applied, then the server starts. `GET /health` returns OK |
| O3 | Logs after the Gmail test | Searching the Render logs for the test values finds nothing. No `workflow sync items rejected` |
| O4 | Rollback rehearsal (done locally 2026-12-17) | The old code's `migrate deploy` runs cleanly against the migrated database, and the old inserts work |

## 3. Exit criteria

- **Release:** every test in 1, 2.1, 2.2 and 2.4 passes in stage A, and the owner signs off.
- **Not blocking:** 2.3 and vendor compliance checks don't block provider-independent functionality.
- **Any failure** of G1–G6 or a security-relevant W or C test blocks the release until it's fixed and the test is rerun.
