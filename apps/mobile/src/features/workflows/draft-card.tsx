import { draftStatusText, type RevisionView } from '@pocket-agent/core';
import { EDITABLE_DRAFT_STATUSES, type WorkflowDraftView } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { layout } from '@/lib/motion';
import { Button, T, toneColor, type Tone } from '@/ui/core';
import { useTheme } from '@/lib/theme';
import { Check, Clock, LoaderCircle, TriangleAlert, X, type LucideIcon } from 'lucide-react-native';
import { Segmented } from '@/ui/form';
import { Sheet } from '@/ui/sheet';
import { draftName, draftTone, JsonBlock, RowCard, stamp } from './parts';

export type DraftAction = 'discard' | 'rebase' | 'recreate';

/** A rejected draft's errors, each with the field it is about. */
export function DraftErrors({ draft }: { draft: WorkflowDraftView }) {
  const errors = draft.result?.errors ?? [];
  const warnings = draft.result?.warnings ?? [];
  if (!errors.length && !warnings.length) return null;
  return (
    <View style={{ gap: 4 }} testID="draft-errors">
      {errors.map((e, i) => (
        <T key={`e${i}`} variant="small" tone="danger">
          {e.path ? `${e.path}: ` : ''}
          {e.message}
        </T>
      ))}
      {warnings.map((e, i) => (
        <T key={`w${i}`} variant="small" tone="warning">
          {e.path ? `${e.path}: ` : ''}
          {e.message}
        </T>
      ))}
    </View>
  );
}

/** Where a conflict draft's rebase goes: the revision the PC named as current. */
export function conflictTarget(
  draft: WorkflowDraftView,
  revisions: RevisionView[],
): { rev: number; hash: string } | null {
  const rev = draft.result?.currentRev;
  if (!rev) return null;
  const hash = draft.result?.currentRevHash ?? revisions.find((r) => r.rev === rev)?.hash;
  return hash ? { rev, hash } : null;
}

/** One draft of a workflow, with its status badge and what can be done with it. */
export function DraftCard({
  draft,
  revisions,
  index,
  busy,
  onAction,
  first = true,
  last = true,
}: {
  draft: WorkflowDraftView;
  revisions: RevisionView[];
  index: number;
  /** In a grouped list: round only at the group's ends. */
  first?: boolean;
  last?: boolean;
  busy: string | null;
  onAction: (action: DraftAction, draft: WorkflowDraftView) => void;
}) {
  const router = useRouter();
  const [comparing, setComparing] = useState(false);
  const s = draft.status;
  const editable = EDITABLE_DRAFT_STATUSES.has(s);
  const target = s === 'conflict' ? conflictTarget(draft, revisions) : null;
  const key = (a: DraftAction) => `${a}:${draft.draftId}`;
  const working = busy !== null;
  return (
    // No entering of its own: it is inside a section that rises (nested entering animations can stay
    // invisible on Android).
    <Animated.View layout={layout}>
      <RowCard first={first} last={last} testID="workflow-draft">
        <T variant="bodyMedium" numberOfLines={1} style={{ fontSize: 17 }}>
          {draftName(draft)}
        </T>
        <DraftStatusLine
          text={draftStatusText(draft, revisions)}
          tone={draftTone(s)}
          busy={s === 'claimed'}
        />
        <T variant="small" tone="muted">
          {draft.baseRev ? `Edited from revision ${draft.baseRev}` : 'New workflow'} · Saved{' '}
          {stamp(draft.submittedAt)}
        </T>
        {s === 'conflict' && (
          <T variant="small">
            Based on revision {draft.baseRev ?? '?'}; revision {draft.result?.currentRev ?? '?'} now exists.
          </T>
        )}
        {(s === 'rejected' || s === 'accepted') && <DraftErrors draft={draft} />}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 }}>
          {editable && (
            <Button
              label="Edit"
              size="sm"
              variant="outline"
              disabled={working}
              onPress={() =>
                router.push({
                  pathname: '/workflows/edit',
                  params: { deviceId: draft.deviceId, draftId: draft.draftId },
                })
              }
            />
          )}
          {s === 'conflict' && (
            <>
              <Button label="Compare" size="sm" variant="outline" onPress={() => setComparing(true)} />
              <Button
                label="Rebase"
                size="sm"
                testID="rebase-draft"
                loading={busy === key('rebase')}
                disabled={!target || working}
                onPress={() => onAction('rebase', draft)}
              />
            </>
          )}
          {s === 'orphaned' && (
            <Button
              label="Create as a new workflow"
              size="sm"
              testID="recreate-draft"
              loading={busy === key('recreate')}
              disabled={working}
              onPress={() => onAction('recreate', draft)}
            />
          )}
          {(editable || s === 'orphaned') && (
            <Button
              label="Discard"
              size="sm"
              variant="ghost"
              testID="discard-draft"
              loading={busy === key('discard')}
              disabled={working}
              onPress={() => onAction('discard', draft)}
            />
          )}
        </View>
      </RowCard>
      <ConflictSheet
        open={comparing}
        onClose={() => setComparing(false)}
        draft={draft}
        revisions={revisions}
        canRebase={!!target && !working}
        onRebase={() => {
          setComparing(false);
          onAction('rebase', draft);
        }}
        onDiscard={() => {
          setComparing(false);
          onAction('discard', draft);
        }}
      />
    </Animated.View>
  );
}

const STATUS_ICON: Partial<Record<Tone, LucideIcon>> = {
  success: Check,
  danger: X,
  warning: TriangleAlert,
  primary: Clock,
};

/**
 * A draft's status as one line: an icon and the status word in its colour, then what it means in
 * muted words ("✓ Accepted · Revision 3 active").
 */
function DraftStatusLine({ text, tone, busy }: { text: string; tone: Tone; busy: boolean }) {
  const { c } = useTheme();
  const cut = text.indexOf(': ');
  const word = cut < 0 ? text : text.slice(0, cut);
  const rest =
    cut < 0
      ? null
      : text
          .slice(cut + 2)
          .replace(' approved and active', ' active')
          .replace(/^./, (x) => x.toUpperCase());
  const Icon = busy ? LoaderCircle : STATUS_ICON[tone];
  return (
    <View
      accessible
      accessibilityLabel={text}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
    >
      {Icon && <Icon size={17} color={toneColor(c, tone)} strokeWidth={2.6} />}
      <T variant="bodyMedium" tone={tone}>
        {word}
      </T>
      {rest && (
        <T variant="body" tone="muted" style={{ flexShrink: 1 }}>
          · {rest}
        </T>
      )}
    </View>
  );
}

type Side = 'base' | 'draft' | 'current';

/** A conflict's three-way view: the revision it was based on, the draft, and the current one. */
function ConflictSheet({
  open,
  onClose,
  draft,
  revisions,
  canRebase,
  onRebase,
  onDiscard,
}: {
  open: boolean;
  onClose: () => void;
  draft: WorkflowDraftView;
  revisions: RevisionView[];
  canRebase: boolean;
  onRebase: () => void;
  onDiscard: () => void;
}) {
  const { height } = useWindowDimensions();
  const [side, setSide] = useState<Side>('draft');
  const base = revisions.find((r) => r.rev === draft.baseRev);
  const current = revisions.find((r) => r.rev === draft.result?.currentRev);
  const shown =
    side === 'base' ? base?.definition : side === 'current' ? current?.definition : draft.body.definition;
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Conflict: a newer revision exists"
      description="Rebase puts your draft on the current revision (you check it again before approving). Nothing is merged by itself."
    >
      <View style={{ gap: 12 }}>
        <Segmented
          options={[
            { value: 'base', label: `Base ${draft.baseRev ?? ''}`.trim() },
            { value: 'draft', label: 'Your draft' },
            { value: 'current', label: `Current ${draft.result?.currentRev ?? ''}`.trim() },
          ]}
          value={side}
          onChange={setSide}
          compact
          strong
          label="Which version"
        />
        <ScrollView style={{ maxHeight: height * 0.45 }} nestedScrollEnabled>
          {shown === undefined ? (
            <T variant="small" tone="muted">
              That revision is not in the cloud copy.
            </T>
          ) : (
            <JsonBlock value={shown} maxHeight={height * 0.45} />
          )}
        </ScrollView>
        <Button label="Rebase" size="lg" full disabled={!canRebase} onPress={onRebase} />
        <Button label="Discard draft" variant="outline" size="lg" full onPress={onDiscard} />
      </View>
    </Sheet>
  );
}
