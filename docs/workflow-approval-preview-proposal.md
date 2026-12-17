# Proposal: what a workflow run approval shows (open S7 security item)

Status: **proposal, not implemented. Revision 2 (2026-12-17)** after the owner's review. Needs the
owner's decision.
Builds on: `docs/workflow-scheduler-plan.md` §5, `docs/security.md` ("Workflow scheduler"), the
integration-preview rule for chat approvals (owner decision 2026-12-06, option A).

## The problem

When a scheduled run calls a sensitive tool (for example `pa_gmail.send_message`), the gateway asks
the phone. Today the question is only the tool's name: *"Allow pa_gmail.send_message?"*. The user
can't see the recipient, the subject or the text, so an agent steered by injected content could get
a harmful send approved blindly. The security review rated this **medium**.

The scheduler's rule so far: **argument values never leave the PC.** A preview means some values
(email To, Subject, the start of the body) do leave the PC, so this is a privacy decision. That is
why it needs the owner's approval.

## 1. Data flow, confirmed from the code (how chat approvals do it today)

Workflow previews would use the same path. Each line was checked in the repository.

| Step | Where | What exactly | How long | Code |
|---|---|---|---|---|
| 1. Built on the PC | Local Agent, in memory | `buildPreview`: the integration and action in words; for email **To, Cc, Bcc, Subject, the first 300 characters of the body**, and the acting account (From). Each value is cut at 300 characters, at most 6 fields. No other tool gets any argument value. | Until the approval ends | `apps/local-agent/src/integrations/preview.ts`, `phone-approver.ts:92-101` |
| 2. Sent to the cloud | WebSocket over TLS (wss) to the API on Render | Inside the `agent.permission.requested` frame. The PC keeps the frame in its **in-memory** outbox until the API acknowledges it. Never written to disk on the PC. | Seconds | `outbox.ts` |
| 3. Not in the event log | API | The event stored in `AgentEvent` (30-day retention) has the preview **removed** before it is written. | — | `apps/api/src/sessions/ingest.ts` `withoutPreview` |
| 4. On the approval only | Postgres, table `approvals`, column `requestPayload.preview` | The preview, while the approval is **Pending**. | Until decided, expired or cancelled | `approvals/service.ts` `openApproval` |
| 5. Shown to the app | `GET /approvals` | Returned **only while Pending** (`a.status === 'Pending' ? preview : null`). | — | `approvals/service.ts:41-56` |
| 6. Deleted | Postgres | `clearPreviews` removes the key when the approval is decided (PC confirms), cancelled or expired. A sweep removes any closed approval's preview in case a path was missed. The sweep runs with the expiry job, every 10 seconds. | ≤ ~10 s after it closes | `approvals/service.ts` lines 147, 168, 258, 340, 367, 372 |
| 7. Not in logs | API logs (pino) | `preview` and `requestPayload` are redacted in every logged object, and database errors on such frames are scrubbed of the preview values. | — | `apps/api/src/lib/privacy.ts`, `server.ts` |
| 8. Not in push | FCM (Google) | The push says *"Wants to send an email with Gmail"*: the action words and the account label at most, never the field values or the email identity. | — | `notifications/triggers.ts` `wantsTo` |
| 9. Not in live events | Redis pub/sub | Only ids (`approval.created {approvalId}`); the app then fetches the approval. | — | `realtime/bus.ts` |
| 10. On the phone or browser | App memory | Shown on the approval card. Not saved by the app (no AsyncStorage, nothing in the web service worker cache). | Until the screen closes | `apps/mobile/src/lib`, `apps/web/public/sw.js` |

**Residual copies.** These are outside the application code, so they must be stated honestly:
- **Postgres internals:** a deleted JSON key stays in old row versions until Postgres reclaims them (autovacuum), and in the write-ahead log until it is recycled.
- **Database backups:** Render's backups taken while an approval was open can contain the preview for the backup retention period.
- **TLS ends at Render's edge;** traffic inside Render's network to the service follows Render's own setup.
- None of these is readable through the app or the API. Reaching them requires database or backup access.

## 2. Revised proposal (the owner's five conditions)

| # | Owner condition | How it would be met |
|---|---|---|
| 1 | Preview only while the approval is pending | Stored on the `WorkflowAsk` row only while it is `Pending`; `GET /workflows/asks` returns it only then (same rule as step 5) |
| 2 | Deleted as soon as the approval ends | Cleared when the decision is recorded (stricter than chat approvals, which wait for the PC's confirmation), and on expiry, cancel or `workflow.ask.closed`. The existing 15-second workflow job also sweeps any closed ask that still has one. |
| 3 | Never in run history or logs | Not in `workflow.sync`, the run journal, step records, `WorkflowRunLog`, notifications or push. The PC's ask record keeps the tool name only. Pino redaction covers `preview` as today. A test asserts none of these contain the values. |
| 4 | Explicit opt-in for sensitive previews | A new policy field, `sensitivePreview: 'off' \| 'on'`, **default `off`**. It's part of the approved policy (and its hash), so turning it on means approving a revision whose approval screen states: *"Approvals of sensitive tools will show the recipient, subject and the first 300 characters on your phone, stored in the cloud only while you decide."* |
| 5 | With preview off, an option to deny sensitive tools | A new policy field, `sensitiveTools: 'deny' \| 'ask'`. **Recommended default: `deny`.** With preview off, sensitive tools are refused without asking. `ask` with preview off (the blind approval of today) must be chosen explicitly. |

Resulting behaviour for a sensitive tool call in a run:

| `sensitivePreview` | `sensitiveTools` | What happens |
|---|---|---|
| off (default) | deny (recommended default) | Refused at the gateway; recorded as `policy_denied`; no values leave the PC |
| off | ask (explicit) | The phone is asked with the tool name only (today's behaviour) |
| on (explicit) | ask | The phone is asked with the preview (pending only, then deleted) |
| on | deny | Refused (deny wins) |

Non-sensitive tools are unchanged. `run_command` and `pa_workspace` never show values, preview or not: `run_command` shows the program and the pattern number, `pa_workspace` the path and size.

## 3. What it would change (only after approval)

| Area | Change |
|---|---|
| protocol | `RunPolicy.sensitivePreview?: 'off'\|'on'`, `RunPolicy.sensitiveTools?: 'deny'\|'ask'` (absent = off / deny); `WorkflowAskPayload.preview?: IntegrationPreview` |
| local agent | `runForWorkflow`: deny when policy says so; otherwise build the preview only when `sensitivePreview: 'on'` |
| API | `WorkflowAsk.preview Json?`; cleared on decide, expire, cancel and close; swept; returned only while Pending |
| web / mobile | The preview on the run-approval card (reuse the chat approval's component); the policy approval screen states the opt-in in plain words |
| tests | Preview present only while pending; gone after each way out; never in sync items, journal, logs, push or notifications; default policy refuses sensitive tools without an ask |
| docs | `security.md`: this rule, with the residual copies listed |

## 4. Decision needed

- [ ] Approve the revised proposal: default off and deny, explicit opt-in per workflow, pending-only, deleted on close.
- [ ] Confirm the default for `sensitiveTools` when preview is off. Recommended: `deny`. The alternative is `ask` (blind).
- [ ] Accept the residual copies (Postgres internals and backups), or ask for option D (an end-to-end encrypted preview the cloud can't read), which is a larger piece of work.
