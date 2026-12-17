import {
  definitionChanges,
  rejectedLineageWarning,
  revisionActions,
  sensitiveToolsText,
  type RevisionView,
  type WorkflowListItem,
} from '@pocket-agent/core';
import { useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useTheme } from '@/lib/theme';
import { Button, Divider, T } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';
import { InfoRow, JsonBlock, NeedsPcOnline } from './parts';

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
  const { c } = useTheme();
  const { height } = useWindowDimensions();
  // The revision stays on the sheet while it leaves.
  const [shown, setShown] = useState<RevisionView | null>(revision);
  if (revision && revision !== shown) setShown(revision);
  const r = shown;
  const active = revisions.find((x) => x.rev === workflow.activeRev) ?? null;
  const changes = r ? definitionChanges(active?.definition ?? null, r.definition) : [];
  const warning = rejectedLineageWarning(revisions, workflow);
  const can = r ? revisionActions(r, workflow, online) : null;
  const sensitive = r ? sensitiveToolsText(r.definition.policy) : null;
  const working = busy !== null;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissable={!working}
      title={r ? `Approve revision ${r.rev}?` : 'Approve revision'}
      description={
        active
          ? `Changes against the active revision ${active.rev}. Scheduled runs use the approved revision.`
          : 'No revision is active yet: this is the whole workflow. Scheduled runs use the approved revision.'
      }
    >
      {r && (
        <View style={{ gap: 12 }}>
          <ScrollView style={{ maxHeight: height * 0.5 }} nestedScrollEnabled>
            <View style={{ gap: 12, paddingBottom: 4 }}>
              {warning && <Notice tone="warning">{warning}</Notice>}
              {changes.length === 0 && (
                <T variant="small" tone="muted">
                  No changes against the active revision.
                </T>
              )}
              {changes.map((ch) => (
                <View key={ch.field} style={{ gap: 6 }} testID="approval-change">
                  <T variant="smallMedium">{ch.field}</T>
                  {ch.before !== '' && (
                    <>
                      <T variant="caption" style={{ color: c.destructive }}>
                        Before
                      </T>
                      <JsonBlock value={ch.before} maxHeight={180} />
                    </>
                  )}
                  <T variant="caption" style={{ color: c.success }}>
                    {ch.before !== '' ? 'After' : 'New'}
                  </T>
                  <JsonBlock value={ch.after} maxHeight={180} />
                </View>
              ))}
              <Divider />
              <T variant="smallMedium">What you approve</T>
              <InfoRow label="Revision" value={String(r.rev)} />
              <InfoRow label="Content hash" value={r.hash} mono />
              <InfoRow label="Policy hash" value={r.policyHash} mono />
              {sensitive && (
                <View style={{ gap: 4 }} testID="sensitive-tools">
                  <T
                    variant="smallMedium"
                    style={sensitive.tone === 'warning' ? { color: c.warning } : undefined}
                  >
                    {sensitive.title}
                  </T>
                  <T variant="small" tone="muted">
                    {sensitive.detail}
                  </T>
                </View>
              )}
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
