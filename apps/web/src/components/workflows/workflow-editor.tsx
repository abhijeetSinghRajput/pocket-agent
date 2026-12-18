'use client';

import { blankDefinition, freshness, newDraftRequest, type WorkflowDevice } from '@pocket-agent/core';
import {
  canonicalJson,
  checkDefinition,
  WorkflowDefinition,
  type DraftError,
  type WorkflowDraftView,
} from '@pocket-agent/protocol';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { PageHeader } from '@/components/page';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import {
  BackLink,
  FreshnessBanner,
  JsonBlock,
  LoadError,
  Loading,
  Technical,
  WorkflowOverviewCard,
} from '@/components/workflows/shared';
import { WorkflowForm } from '@/components/workflows/workflow-form';
import { routes } from '@/lib/nav';
import { createDraft, updateDraft, useAllDrafts, useWorkflow, useWorkflowList } from '@/lib/use-workflows';
import {
  conflictCopy,
  definitionText,
  headRevision,
  isApiError,
  isEditableDraft,
  parseDefinitionText,
  workflowDevices,
  workflowErrorText,
} from '@/lib/workflows';

export const SAVED_AS_DRAFT =
  'Saved as a draft. Your PC checks it when it’s online; the new revision then needs your approval.';

/**
 * Editing a workflow. Every save is a draft (plan §5.6): it works with the PC offline, and only the
 * PC turns it into a revision, which then needs approval. It is edited as a form, with a summary in
 * plain words of what will be asked for approval; the raw JSON stays under "Advanced". The PC
 * validates everything again.
 */
export function WorkflowEditor({ workflowId, draftId }: { workflowId?: string; draftId?: string }) {
  return workflowId ? <EditExisting id={workflowId} draftId={draftId} /> : <EditNew draftId={draftId} />;
}

type Base = { rev: number; hash: string } | null;

function EditExisting({ id, draftId }: { id: string; draftId?: string }) {
  const q = useWorkflow(id);
  const detail = q.state.data;
  const back = <BackLink href={routes.workflow(id)}>Workflow</BackLink>;
  if (!detail)
    return (
      <>
        {back}
        {q.state.status === 'error' ? <LoadError message={q.state.error} /> : <Loading />}
      </>
    );
  const head = headRevision(detail);
  const headBase = head ? { rev: head.rev, hash: head.hash } : null;
  const found = draftId ? detail.drafts.find((d) => d.draftId === draftId) : undefined;
  const draft = found && isEditableDraft(found) ? found : undefined;

  return (
    <>
      {back}
      <PageHeader
        title={`Edit ${detail.workflow.name}`}
        description={
          draft
            ? `Editing your draft (based on revision ${draft.baseRev ?? '?'}).`
            : head
              ? `Editing from revision ${head.rev}. Saving makes a draft; the active revision stays as it is.`
              : 'Saving makes a draft.'
        }
      />
      <FreshnessBanner device={detail.device} className="-mt-3 mb-4" />
      {draftId && !draft && (
        <div className="mb-4">
          <Notice>
            {found
              ? 'That draft can’t be changed any more. Saving makes a new draft from the latest revision.'
              : 'That draft isn’t here any more. Saving makes a new draft from the latest revision.'}
          </Notice>
        </div>
      )}
      <EditorForm
        key={draft?.draftId ?? 'head'}
        workflowId={id}
        device={detail.device}
        initialText={definitionText(draft?.body.definition ?? head?.definition ?? blankDefinition())}
        initialDraft={draft ?? null}
        initialBase={draft ? null : headBase}
        latestBase={headBase}
        doneHref={routes.workflow(id)}
      />
    </>
  );
}

function EditNew({ draftId }: { draftId?: string }) {
  const list = useWorkflowList();
  const drafts = useAllDrafts();
  const back = <BackLink href={routes.workflows}>Workflows</BackLink>;
  const data = list.state.data;
  if (!data || (draftId && !drafts.state.data))
    return (
      <>
        {back}
        {list.state.status === 'error' ? <LoadError message={list.state.error} /> : <Loading />}
      </>
    );
  const found = draftId ? drafts.state.data?.drafts.find((d) => d.draftId === draftId) : undefined;
  const draft = found && found.workflowId === null && isEditableDraft(found) ? found : undefined;
  const devices = workflowDevices(data.devices);

  return (
    <>
      {back}
      <PageHeader
        title="New workflow"
        description="Saving makes a draft. Your PC checks it, then you approve the first revision."
      />
      {devices.length === 0 ? (
        <Notice>No PC can run workflows yet. Update Pocket Agent on your PC first.</Notice>
      ) : (
        <EditorForm
          key={draft?.draftId ?? 'new'}
          workflowId={null}
          devices={devices}
          device={devices.find((d) => d.deviceId === draft?.deviceId) ?? devices[0]}
          initialText={definitionText(draft?.body.definition ?? blankDefinition())}
          initialDraft={draft ?? null}
          initialBase={null}
          latestBase={null}
          doneHref={routes.workflows}
        />
      )}
    </>
  );
}

function EditorForm({
  workflowId,
  devices,
  device: initialDevice,
  initialText,
  initialDraft,
  initialBase,
  latestBase,
  doneHref,
}: {
  workflowId: string | null;
  /** For a new workflow: the PCs it can be made for. */
  devices?: WorkflowDevice[];
  device: WorkflowDevice | undefined;
  initialText: string;
  initialDraft: WorkflowDraftView | null;
  /** The revision a new draft is made from (the head when the editor opened). */
  initialBase: Base;
  /** The head now (a draft that can't be changed any more is saved again from here). */
  latestBase: Base;
  doneHref: string;
}) {
  const [text, setText] = useState(initialText);
  const [deviceId, setDeviceId] = useState(initialDevice?.deviceId ?? null);
  const [draft, setDraft] = useState(
    initialDraft ? { draftId: initialDraft.draftId, version: initialDraft.version } : null,
  );
  const [base, setBase] = useState<Base>(initialBase);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState<WorkflowDraftView | null>(null);
  // A retried create reuses its draft id, so a save that did arrive isn't made twice.
  const createId = useRef<string | null>(null);

  const device = devices ? devices.find((d) => d.deviceId === deviceId) : initialDevice;
  const online = freshness(device).online;
  const parsed = parseDefinitionText(text);
  // The form needs a well-formed definition; anything else is fixed in Advanced first.
  const shaped = parsed.ok ? WorkflowDefinition.safeParse(parsed.definition) : null;
  const formDef = shaped?.success ? shaped.data : null;
  const problems = formDef ? checkDefinition(formDef) : [];
  // Typing in Advanced rebuilds the form from the new text.
  const [advancedEdits, setAdvancedEdits] = useState(0);
  const errors: DraftError[] = initialDraft?.status === 'rejected' ? (initialDraft.result?.errors ?? []) : [];

  const save = async (version = draft?.version) => {
    if (!parsed.ok || !deviceId) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      if (draft && version !== undefined) {
        const r = await updateDraft(draft.draftId, version, parsed.definition);
        setDraft({ draftId: r.draft.draftId, version: r.draft.version });
      } else {
        const req = newDraftRequest({ deviceId, workflowId, base, definition: parsed.definition });
        createId.current ??= req.draftId;
        let r = await createDraft({ ...req, draftId: createId.current });
        createId.current = null;
        // A retry of a save that did arrive returns that draft: bring it up to this text.
        // (The server stores JSON with its own key order: compare canonically.)
        if (canonicalJson(r.draft.body.definition) !== canonicalJson(parsed.definition))
          r = await updateDraft(r.draft.draftId, r.draft.version, parsed.definition);
        setDraft({ draftId: r.draft.draftId, version: r.draft.version });
      }
      setSaved(true);
    } catch (err) {
      const copy = conflictCopy(err);
      if (isApiError(err, 'version_conflict') && copy) setConflict(copy);
      else if (isApiError(err, 'not_editable')) {
        // Checked by the PC meanwhile: the next save makes a new draft from the latest revision.
        setDraft(null);
        setBase(latestBase);
        setError(
          'This draft can’t be changed any more (your PC checked it). Save again to make a new draft.',
        );
      } else {
        // Only a lost connection may have created it anyway; otherwise the next save is a new draft.
        if (!isApiError(err, 'unreachable')) createId.current = null;
        setError(workflowErrorText(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {devices && devices.length > 1 && (
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">PC</span>
          <select
            value={deviceId ?? ''}
            disabled={!!draft}
            onChange={(e) => setDeviceId(e.target.value)}
            className="h-10 max-w-sm rounded-md border bg-background px-3 text-base outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:text-sm"
          >
            {devices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {devices && <FreshnessBanner device={device} />}
      {!online && (
        <p className="text-sm text-muted-foreground">
          Your PC is offline. You can still save: the draft waits until your PC is back.
        </p>
      )}

      {errors.length > 0 && (
        <div className="rounded-md bg-destructive/12 px-3 py-2.5 text-sm text-destructive" role="alert">
          <p className="font-medium">Your PC rejected this draft:</p>
          <ul className="mt-1 list-disc pl-5">
            {errors.map((e, i) => (
              <li key={i}>
                {e.message}{' '}
                <span className="font-mono text-[12px] opacity-70">({e.path || 'definition'})</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {formDef ? (
        <WorkflowForm
          key={advancedEdits}
          definition={formDef}
          deviceId={deviceId}
          onChange={(next) => {
            setText(definitionText(next));
            setSaved(false);
          }}
        />
      ) : (
        <Notice>
          {parsed.ok
            ? `This definition has a part the form can’t show (${shaped?.error?.issues[0]?.path.join('.') || 'definition'}: ${shaped?.error?.issues[0]?.message ?? 'invalid'}). Fix it under Advanced.`
            : 'The JSON under Advanced isn’t valid yet. Fix it there to use the form.'}
        </Notice>
      )}

      {formDef && (
        <section className="rounded-2xl bg-card px-4 pt-4 pb-1 sm:px-5" data-testid="editor-summary">
          <h2 className="text-[15px] font-semibold">Summary</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            This is what you will be asked to approve after your PC checks the draft.
          </p>
          <WorkflowOverviewCard definition={formDef} deviceId={deviceId} className="mt-1" />
        </section>
      )}
      {problems.length > 0 && (
        <div
          className="rounded-xl bg-warning/12 px-4 py-3 text-sm"
          role="status"
          data-testid="editor-problems"
        >
          <p className="font-medium text-warning">Your PC would reject this draft:</p>
          <ul className="mt-1 list-disc pl-5">
            {problems.slice(0, 6).map((p, i) => (
              <li key={i}>{p.message}</li>
            ))}
          </ul>
        </div>
      )}

      <Technical label="Advanced: edit as JSON" testId="advanced-json">
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">Definition (JSON)</span>
          <textarea
            data-testid="definition-editor"
            value={text}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            rows={24}
            aria-invalid={!parsed.ok || undefined}
            onChange={(e) => {
              setText(e.target.value);
              setAdvancedEdits((n) => n + 1);
              setSaved(false);
            }}
            className="min-h-80 rounded-md border bg-background px-3 py-2 font-mono text-[13px] leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 aria-invalid:border-destructive"
          />
        </label>
        {!parsed.ok && <p className="text-sm text-destructive">{parsed.error}</p>}
      </Technical>

      {conflict && (
        <div
          className="flex flex-col gap-3 rounded-xl border border-warning/40 bg-warning/5 p-4"
          data-testid="draft-conflict"
        >
          <p className="text-sm">
            <span className="font-medium">This draft was changed somewhere else</span>{' '}
            <span className="text-muted-foreground">
              (now version {conflict.version}). Nothing was overwritten. Their copy:
            </span>
          </p>
          <JsonBlock value={conflict.body.definition} />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setText(definitionText(conflict.body.definition));
                setDraft({ draftId: conflict.draftId, version: conflict.version });
                setConflict(null);
              }}
            >
              Use their copy
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !isEditableDraft(conflict)}
              onClick={() => {
                setDraft({ draftId: conflict.draftId, version: conflict.version });
                setConflict(null);
                void save(conflict.version);
              }}
            >
              Keep mine and save
            </Button>
          </div>
        </div>
      )}

      {error && <Notice>{error}</Notice>}
      {saved && (
        <p
          role="status"
          className="rounded-md bg-success/10 px-3 py-2.5 text-sm text-success"
          data-testid="saved-as-draft"
        >
          {SAVED_AS_DRAFT}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={busy || !parsed.ok || !deviceId || !!conflict}>
          {draft ? 'Save draft' : 'Save as draft'}
        </Button>
        <Button asChild variant="outline">
          <Link href={doneHref}>{saved ? 'Done' : 'Cancel'}</Link>
        </Button>
      </div>
    </form>
  );
}
