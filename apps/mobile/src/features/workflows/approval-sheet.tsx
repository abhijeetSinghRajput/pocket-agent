import {
  changeLines,
  definitionChanges,
  plainText,
  rejectedLineageWarning,
  revisionActions,
  type RevisionView,
  type WorkflowListItem,
} from '@pocket-agent/core';
import { useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, Divider, T } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';
import { Hi, InfoRow, JsonBlock, NeedsPcOnline, Technical, useWorkflowApps, WorkflowOverview } from './parts';

export type RevisionDecision = 'approveRevision' | 'rejectRevision' | 'discardRevision';

/**
 * The approval screen for one revision (plan §3.1): the full diff against the active revision (not
 * its parent: it may carry changes of revisions that were rejected, and says so), and the exact
 * revision, content hash and policy hash the approval names.
 */
export function ApprovalSheet({
  open,
  onClose,
  workflow,
  revisions,
  revision,
  online,
  busy,
  error,
  onDecide,
}: {
  open: boolean;
  onClose: () => void;
  workflow: WorkflowListItem;
  revisions: RevisionView[];
  /** The revision under review (the eligible one). */
  revision: RevisionView | null;
  online: boolean;
  busy: string | null;
  error: string | null;
  onDecide: (op: RevisionDecision, rev: RevisionView) => void;
}) {
  const { height } = useWindowDimensions();
  const { apps } = useWorkflowApps(workflow.deviceId);
  // The revision stays on the sheet while it leaves.
  const [shown, setShown] = useState<RevisionView | null>(revision);
  if (revision && revision !== shown) setShown(revision);
  const r = shown;
  const active = revisions.find((x) => x.rev === workflow.activeRev) ?? null;
  const changes = r ? definitionChanges(active?.definition ?? null, r.definition) : [];
  const warning = rejectedLineageWarning(revisions, workflow);
  const can = r ? revisionActions(r, workflow, online) : null;
  const words = r && active ? changeLines(active.definition, r.definition, apps) : [];
  const working = busy !== null;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissable={!working}
      title={r ? `Approve revision ${r.rev}?` : 'Approve revision'}
      description={
        active
          ? `It replaces revision ${active.rev}. Runs use the new one from then on.`
          : 'Nothing runs until you approve. Check what it does and what it may do.'
      }
    >
      {r && (
        <View style={{ gap: 12 }}>
          <ScrollView style={{ maxHeight: height * 0.5 }} nestedScrollEnabled>
            <View style={{ gap: 12, paddingBottom: 4 }}>
              {warning && <Notice tone="warning">{warning}</Notice>}
              {active && (
                <View style={{ gap: 10 }} testID="approval-changes">
                  <T variant="smallMedium">What changes</T>
                  {words.length === 0 && (
                    <T variant="small" tone="muted">
                      Nothing changes against the active revision.
                    </T>
                  )}
                  {words.map((ch) => (
                    <View key={ch.label} style={{ gap: 2 }}>
                      <T variant="captionMedium" tone="muted">
                        {ch.label}
                      </T>
                      {ch.before && (
                        <T variant="small" tone="muted" style={{ textDecorationLine: 'line-through' }}>
                          {plainText(ch.before)}
                        </T>
                      )}
                      <Hi text={ch.after} />
                    </View>
                  ))}
                  <Divider />
                </View>
              )}
              <T variant="smallMedium">{active ? `Revision ${r.rev} in full` : 'What you are approving'}</T>
              <WorkflowOverview definition={r.definition} deviceId={workflow.deviceId} />
              <Technical testID="approval-technical">
                <InfoRow label="Revision" value={String(r.rev)} />
                <InfoRow label="Content hash" value={r.hash} mono />
                <InfoRow label="Policy hash" value={r.policyHash} mono />
                {changes.map((ch) => (
                  <View key={ch.field} style={{ gap: 6 }}>
                    <T variant="mono" tone="muted">
                      {ch.field}
                    </T>
                    {ch.before !== '' && <JsonBlock value={ch.before} maxHeight={160} />}
                    <JsonBlock value={ch.after} maxHeight={160} />
                  </View>
                ))}
              </Technical>
              <T variant="caption" tone="muted" testID="approval-fingerprint">
                You approve exactly revision {r.rev} (fingerprint {r.hash.slice(0, 8)}). Any later edit needs
                a new approval.
              </T>
            </View>
          </ScrollView>
          {error && <Notice>{error}</Notice>}
          <Button
            label={busy === 'approveRevision' ? 'Approving…' : `Approve revision ${r.rev}`}
            size="lg"
            full
            testID="approve-revision"
            loading={busy === 'approveRevision'}
            disabled={!can?.approve || (working && busy !== 'approveRevision')}
            onPress={() => onDecide('approveRevision', r)}
          />
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button
              label={busy === 'rejectRevision' ? 'Rejecting…' : 'Reject'}
              variant="outline"
              style={{ flex: 1 }}
              full
              testID="reject-revision"
              loading={busy === 'rejectRevision'}
              disabled={!can?.reject || (working && busy !== 'rejectRevision')}
              onPress={() => onDecide('rejectRevision', r)}
            />
            <Button
              label={busy === 'discardRevision' ? 'Discarding…' : 'Discard'}
              variant="outline"
              style={{ flex: 1 }}
              full
              testID="discard-revision"
              loading={busy === 'discardRevision'}
              disabled={!can?.discard || (working && busy !== 'discardRevision')}
              onPress={() => onDecide('discardRevision', r)}
            />
          </View>
          <NeedsPcOnline online={online} />
        </View>
      )}
    </Sheet>
  );
}
