import { blankDefinition, DRAFT_STATUS_TEXT, freshness } from '@pocket-agent/core';
import {
  checkDefinition,
  EDITABLE_DRAFT_STATUSES,
  WorkflowDefinition,
  type WorkflowDraftView,
} from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiClientError } from '@/lib/api';
import { enter, exit, layout } from '@/lib/motion';
import { fonts, radius, useTheme } from '@/lib/theme';
import {
  createDraft,
  discardDraft,
  headRevision,
  serverCopy,
  updateDraft,
  useDrafts,
  useRefreshWorkflows,
  useWorkflow,
  useWorkflows,
} from '@/lib/workflows';
import { Badge, Button, buzz, Card, T, thud } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';
import { DraftErrors } from './draft-card';
import { draftTone, FreshnessBanner, JsonBlock, Technical, WorkflowOverview } from './parts';
import { WorkflowForm } from './workflow-form';

const SAVED_TEXT =
  'Saved as a draft. Your PC checks it when it’s online; the new revision then needs your approval.';

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/** What the editor edits: a new workflow, an edit of a workflow's head, or an existing draft. */
interface Target {
  deviceId: string;
  workflowId: string | null;
  /** The head revision an edit is based on (null: a new workflow). */
  base: { rev: number; hash: string } | null;
  /** The text the editor starts with. */
  initial: string;
  /** Editing an existing draft. */
  draft: WorkflowDraftView | null;
  title: string;
}

/**
 * The draft editor: the definition as JSON text, checked here for syntax only (the PC validates it).
 * Saving works offline: it is always a draft, and nothing changes on the PC until the user approves
 * the revision the PC makes from it.
 */
export function DraftEditorScreen({
  deviceId,
  workflowId,
  draftId,
  fromRev,
}: {
  deviceId: string;
  workflowId: string | null;
  draftId: string | null;
  fromRev: number | null;
}) {
  if (draftId) return <ExistingDraft deviceId={deviceId} draftId={draftId} />;
  if (workflowId) return <WorkflowEdit deviceId={deviceId} workflowId={workflowId} fromRev={fromRev} />;
  return (
    <Editor
      target={{
        deviceId,
        workflowId: null,
        base: null,
        initial: pretty(blankDefinition()),
        draft: null,
        title: 'New workflow',
      }}
    />
  );
}

function Loading({ title, error, retry }: { title: string; error?: string | null; retry?: () => void }) {
  const { c } = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title={title} />
      <View style={{ padding: 16, gap: 12 }}>
        {error ? (
          <>
            <Notice>{error}</Notice>
            {retry && <Button label="Try again" variant="outline" size="sm" onPress={retry} />}
          </>
        ) : (
          <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
            <Skeleton height={44} />
            <Skeleton height={320} />
          </View>
        )}
      </View>
    </View>
  );
}

function ExistingDraft({ deviceId, draftId }: { deviceId: string; draftId: string }) {
  const drafts = useDrafts({ deviceId });
  if (drafts.state.status !== 'ready')
    return (
      <Loading
        title="Draft"
        error={drafts.state.error}
        retry={drafts.state.status === 'error' ? () => void drafts.refresh() : undefined}
      />
    );
  const draft = drafts.state.data.find((d) => d.draftId === draftId);
  if (!draft) return <Loading title="Draft" error="This draft is not in the cloud copy any more." />;
  return (
    <Editor
      target={{
        deviceId: draft.deviceId,
        workflowId: draft.workflowId,
        base: draft.baseRev && draft.baseRevHash ? { rev: draft.baseRev, hash: draft.baseRevHash } : null,
        initial: pretty(draft.body.definition),
        draft,
        title: 'Edit draft',
      }}
    />
  );
}

function WorkflowEdit({
  deviceId,
  workflowId,
  fromRev,
}: {
  deviceId: string;
  workflowId: string;
  fromRev: number | null;
}) {
  const wf = useWorkflow(workflowId);
  if (wf.state.status !== 'ready')
    return (
      <Loading
        title="Edit workflow"
        error={wf.state.error}
        retry={wf.state.status === 'error' ? () => void wf.refresh() : undefined}
      />
    );
  const { revisions, workflow } = wf.state.data;
  const head = headRevision(revisions);
  // Rolling back = editing from an older revision's content, still based on the head (plan §3.1).
  const from = (fromRev !== null && revisions.find((r) => r.rev === fromRev)) || head;
  return (
    <Editor
      target={{
        deviceId,
        workflowId,
        base: head ? { rev: head.rev, hash: head.hash } : null,
        initial: pretty(from?.definition ?? blankDefinition()),
        draft: null,
        title: from && from !== head ? `${workflow.name}: from revision ${from.rev}` : workflow.name,
      }}
    />
  );
}

/** Syntax only: whether the text is JSON (an object). The PC does the real validation. */
function parse(text: string): { value: unknown; error: null } | { value: null; error: string } {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return { value: null, error: 'The definition must be a JSON object.' };
    return { value, error: null };
  } catch (err) {
    return { value: null, error: `Not valid JSON: ${(err as Error).message}` };
  }
}

function Editor({ target }: { target: Target }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const refreshAll = useRefreshWorkflows();
  const list = useWorkflows();
  // The draft as this editor knows it (its version is what the next save names in If-Match).
  const [draft, setDraft] = useState<WorkflowDraftView | null>(target.draft);
  const [text, setText] = useState(target.initial);
  const [syntax, setSyntax] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // A save refused because the draft changed elsewhere: the server's copy, for the user to choose.
  const [theirs, setTheirs] = useState<WorkflowDraftView | null>(null);
  // The draft's live status (the PC checking it), from the shared cache.
  const live = useDrafts({ deviceId: target.deviceId }).state.data?.find((d) => d.draftId === draft?.draftId);
  const status = live && draft && live.version >= draft.version ? live : draft;
  const device = list.state.data?.devices.find((d) => d.deviceId === target.deviceId);
  const pcName = device?.name;

  const editable = !draft || EDITABLE_DRAFT_STATUSES.has(draft.status);
  // The form needs a well-formed definition; anything else is fixed in Advanced first.
  const json = parse(text);
  const shaped = json.value ? WorkflowDefinition.safeParse(json.value) : null;
  const formDef = shaped?.success ? shaped.data : null;
  const problems = formDef ? checkDefinition(formDef) : [];
  // Typing in Advanced rebuilds the form from the new text.
  const [advancedEdits, setAdvancedEdits] = useState(0);
  const orphaned = draft?.status === 'orphaned';

  async function save(over?: WorkflowDraftView) {
    const parsed = parse(text);
    if (parsed.error !== null) {
      setSyntax(parsed.error);
      buzz(false);
      return;
    }
    setSyntax(null);
    setError(null);
    setSaving(true);
    thud();
    try {
      const base = over ?? draft;
      const next =
        base && !orphaned
          ? await updateDraft(base.draftId, base.version, parsed.value)
          : await createDraft({
              deviceId: target.deviceId,
              workflowId: orphaned ? null : target.workflowId,
              base: orphaned ? null : target.base,
              definition: parsed.value as WorkflowDefinition,
            });
      if (orphaned && draft) await discardDraft(draft.draftId).catch(() => undefined);
      setDraft(next);
      setTheirs(null);
      setSaved(true);
      buzz(true);
    } catch (err) {
      buzz(false);
      const current = serverCopy(err);
      if (current && err instanceof ApiClientError && err.code === 'version_conflict') {
        setTheirs(current);
      } else {
        if (current) setDraft(current);
        setError((err as Error).message);
      }
    } finally {
      setSaving(false);
      void refreshAll();
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar
        title={target.title}
        subtitle={pcName}
        right={
          <Button
            label={saving ? 'Saving…' : orphaned ? 'Save as new' : 'Save'}
            size="sm"
            testID="workflow-draft-save"
            loading={saving}
            disabled={(!editable && !orphaned) || !!theirs}
            onPress={() => void save()}
          />
        }
      />
      <KeyboardAwareScrollView
        contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: insets.bottom + 32 }}
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
      >
        <FreshnessBanner device={device} />

        {status && (
          <Animated.View entering={enter.fade} layout={layout} style={{ gap: 6 }}>
            <Badge
              label={DRAFT_STATUS_TEXT[status.status]}
              tone={draftTone(status.status)}
              dot
              pulse={status.status === 'claimed'}
            />
            <DraftErrors draft={status} />
          </Animated.View>
        )}

        {saved ? (
          <Notice tone="success">{SAVED_TEXT}</Notice>
        ) : (
          <T variant="small" tone="muted">
            {target.base
              ? `An edit of revision ${target.base.rev}. `
              : target.workflowId
                ? ''
                : 'A new workflow. '}
            Saving makes a draft, also while your PC is offline. Your PC checks it when it’s online; the new
            revision then needs your approval.
          </T>
        )}

        {!editable && !orphaned && draft && (
          <Notice tone="warning">
            {draft.status === 'claimed'
              ? 'Being checked by your PC. Try again in a moment.'
              : 'This draft is closed and can’t be edited.'}
          </Notice>
        )}
        {orphaned && (
          <Notice tone="warning">
            The workflow was deleted on your PC. Save to create it as a new workflow.
          </Notice>
        )}
        {error && <Notice>{error}</Notice>}

        {theirs && (
          <Animated.View entering={enter.rise(0)} exiting={exit.fade} layout={layout}>
            <Card style={{ padding: 14, gap: 10 }}>
              <T variant="subheading">This draft was changed elsewhere</T>
              <T variant="small" tone="muted">
                Version {theirs.version} is saved now ({DRAFT_STATUS_TEXT[theirs.status]}). Nothing was
                overwritten: choose which to keep.
              </T>
              <JsonBlock value={theirs.body.definition} maxHeight={240} />
              <Button
                label="Use the saved copy"
                variant="outline"
                full
                onPress={() => {
                  setText(pretty(theirs.body.definition));
                  setDraft(theirs);
                  setTheirs(null);
                }}
              />
              <Button
                label="Keep mine (save over it)"
                full
                loading={saving}
                disabled={!EDITABLE_DRAFT_STATUSES.has(theirs.status)}
                onPress={() => void save(theirs)}
              />
            </Card>
          </Animated.View>
        )}

        {formDef ? (
          <WorkflowForm
            key={advancedEdits}
            definition={formDef}
            deviceId={target.deviceId}
            disabled={!editable && !orphaned}
            onChange={(next) => {
              setText(pretty(next));
              setSaved(false);
              if (syntax) setSyntax(null);
            }}
          />
        ) : (
          <Notice tone="warning">
            {shaped
              ? `This workflow has a part the form can’t show (${shaped.error?.issues[0]?.path.join('.') || 'definition'}). Fix it under Advanced.`
              : 'The JSON under Advanced isn’t valid yet. Fix it there to use the form.'}
          </Notice>
        )}

        {formDef && (
          <Card style={{ padding: 16, gap: 12 }}>
            <View style={{ gap: 2 }}>
              <T variant="subheading">Summary</T>
              <T variant="small" tone="muted">
                This is what you will be asked to approve after your PC checks the draft.
              </T>
            </View>
            <WorkflowOverview definition={formDef} deviceId={target.deviceId} />
          </Card>
        )}
        {problems.length > 0 && (
          <Notice tone="warning">
            Your PC would reject this draft:{' '}
            {problems
              .slice(0, 4)
              .map((p) => p.message)
              .join(' ')}
          </Notice>
        )}

        <Technical label="Advanced: edit as JSON" testID="advanced-json">
          <View style={{ gap: 6 }}>
            <T variant="smallMedium">Definition (JSON)</T>
            <TextInput
              value={text}
              onChangeText={(t) => {
                setText(t);
                setAdvancedEdits((n) => n + 1);
                setSaved(false);
                if (syntax) setSyntax(null);
              }}
              multiline
              editable={editable || orphaned}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              accessibilityLabel="Workflow definition (JSON)"
              testID="workflow-definition"
              selectionColor={c.primary}
              placeholderTextColor={c.mutedForeground}
              style={{
                minHeight: 320,
                fontFamily: fonts.mono,
                fontSize: 13.5,
                lineHeight: 20,
                color: c.foreground,
                backgroundColor: c.code,
                borderRadius: radius.lg,
                borderWidth: 1.5,
                borderColor: syntax ? c.destructive : c.border,
                padding: 12,
                textAlignVertical: 'top',
              }}
            />
            {syntax && (
              <T variant="caption" tone="danger" accessibilityLiveRegion="polite">
                {syntax}
              </T>
            )}
          </View>
        </Technical>

        {saved && draft?.workflowId && (
          <Button
            label="Back to the workflow"
            variant="outline"
            full
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/workflows'))}
          />
        )}
        {freshness(device).online ? null : (
          <T variant="caption" tone="muted">
            Your PC is offline: the draft waits for it.
          </T>
        )}
      </KeyboardAwareScrollView>
    </View>
  );
}
