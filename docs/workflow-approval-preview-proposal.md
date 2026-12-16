# Proposal: what a workflow run approval shows (open S7 security item)

Status: **proposal, not implemented** (2026-12-16). Needs an owner decision.
Builds on: `docs/workflow-scheduler-plan.md` §5, `docs/security.md` ("Workflow scheduler"), the
integration-preview rule for chat approvals (owner decision 2026-12-06,
`apps/api/src/approvals/service.ts` `clearPreviews`).

## The problem

When a scheduled run's agent calls a sensitive tool (for example `pa_gmail.send_message`), the
gateway asks the phone. Today the question is only the tool's name: *"Allow
pa_gmail.send_message?"*. The user can't see the recipient, the subject or the text. An agent
steered by injected content (an email it was asked to summarise, a web page) could get a harmful
send approved by a user who taps Allow on what looks like a routine prompt. The security review
rated this **medium**.

This follows the rule written for the scheduler: argument values never leave the PC (§5). That rule
was meant for **logs and synced run history**. It was not meant to forbid showing the user what they
are approving.

## Options considered

| | Option | Safety | Privacy | Cost |
|---|---|---|---|---|
| A | Keep blind approvals; document the risk | Weak: approvals can be tricked | Best | None |
| B | **Show the same preview chat approvals already show**, under the same lifecycle | Good: the user sees recipient, subject and the first 300 characters | Same as chat approvals today, already approved | Small: reuse `buildPreview` and `clearPreviews` |
| C | Never ask for sensitive tools in runs (deny them outright) | Best | Best | Removes legitimate uses (a workflow that sends a daily report email) |
| D | End-to-end encrypted preview (PC → phone, the cloud can't read it) | Good | Best | Large: phones have no key pair yet, and multi-device / web-dashboard keys are needed |

## Recommendation: B now, with C as a per-workflow option; D later if wanted

**1. Preview for workflow tool asks, identical to chat approvals:**
- The PC builds the preview with the existing `buildPreview` (`apps/local-agent/src/integrations/preview.ts`). That gives the integration, the action in plain words, and the fields the template shows, for example email To, Subject and the first 300 characters of the body. Argument values outside the template's fields are never included.
- It is sent only in `workflow.ask` (new optional `preview` field, `IntegrationPreview` from `packages/protocol/src/approvals.ts`).
- The API stores it on the `WorkflowAsk` row **only while it is Pending**. It is removed when the ask is decided, expires or is cancelled, the same way `clearPreviews` works for chat approvals (plus the same periodic sweep).
- It is never part of `workflow.sync`, the run journal, step records, notifications or push payloads. Push stays "*<workflow> needs your approval*".
- The audit log records the decision with the tool name only, as today.

**2. Stricter mode per workflow:** a new policy field `sensitiveTools: 'ask' | 'deny'` (default `ask`).
- `deny` (option C) refuses sensitive tools in that workflow without asking.
- Since the field is part of the policy, changing it changes the policy hash, so it needs re-approval.

**3. Still not shown:** `run_command` arguments (they may carry tokens). The ask shows the program and the matching allowed pattern, as now. `pa_workspace` asks show the relative path and the size, never file content.

## Why B is safe enough

- It's the rule the owner already accepted for chat approvals of the same integrations. Workflows add no new kind of data in the cloud.
- The preview exists in the cloud only while the user is deciding (minutes) and is then removed. It never enters run history (90-day retention) or synced logs.
- The phone already shows such previews for chat approvals, so the UI component exists (web and mobile render `IntegrationPreview`).

## Changes it would need (when approved)

| Area | Change |
|---|---|
| protocol | `WorkflowAskPayload.preview?: IntegrationPreview`; `RunPolicy.sensitiveTools?: 'ask' \| 'deny'` (absent = `ask`) |
| local agent | `runForWorkflow` passes `buildPreview(...)` to `runAsk`; `feature.askUser` puts it in `workflow.ask`; `deny` mode refuses sensitive tools before asking |
| API | `WorkflowAsk.preview Json?`; cleared on decide/expire/cancel and by the sweep; `GET /workflows/asks` returns it only while Pending |
| web / mobile | Show the preview on the run-approval card (reuse the chat approval's preview component) |
| tests | Preview present while pending and gone after deciding/expiring; never in sync items, logs or push; `deny` mode refuses without an ask |
| docs | `security.md`: replace "Accepted for now" with this rule |

## Decision needed

- **Approve B (+ the per-workflow `deny` option):** recommended.
- **Or keep A** (documented blind approvals).
- **Or require D** before showing anything.
