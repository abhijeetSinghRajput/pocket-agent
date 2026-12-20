'use client';

import { MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { ApprovalCard, ApprovalMeta, approvalTitle } from '@/components/approvals/approval-card';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/dialog';
import { openChatId, routes } from '@/lib/nav';
import { useApprovalCache, useApprovals } from '@/lib/use-approvals';

/**
 * A permission request pops up wherever you are. Inside that session's chat it is asked inline
 * instead, and on the Approvals page it is already listed — so no dialog there.
 * "Later" only hides it here; it stays pending in Approvals until decided or expired.
 *
 * The sheet is the only surface: its heading says what is asked, where from and the time left,
 * and the request sits on it directly (no card inside the sheet, no box inside the card).
 */
export function ApprovalPrompt() {
  const pathname = usePathname();
  const { state } = useApprovals('pending');
  const applyDecided = useApprovalCache();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const chatId = openChatId(pathname);
  const onApprovalsPage = pathname === '/approvals';

  const next = onApprovalsPage
    ? undefined
    : (state.data ?? []).find((a) => !dismissed.has(a.id) && a.sessionId !== chatId);
  const dismiss = (id: string) => setDismissed((d) => new Set(d).add(id));
  const title = next ? approvalTitle(next) : 'Permission needed';

  return (
    <Modal
      open={!!next}
      onOpenChange={(open) => !open && next && dismiss(next.id)}
      title={title}
      header={
        next && (
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="text-lg leading-snug font-semibold" aria-hidden>
              {title}
            </h2>
            <ApprovalMeta approval={next} onOpenChat={() => dismiss(next.id)} />
          </div>
        )
      }
    >
      {next && (
        <div className="flex flex-col" data-testid="approval-prompt">
          <ApprovalCard
            key={next.id}
            approval={next}
            plain
            onDecided={(decided) => {
              dismiss(next.id);
              // The answer is the approval as it now is: no fetch.
              applyDecided(decided);
            }}
          />
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button variant="ghost" className="h-10 text-muted-foreground" onClick={() => dismiss(next.id)}>
              Later
            </Button>
            <Button asChild variant="ghost" className="h-10 text-muted-foreground">
              <Link href={routes.chat(next.sessionId)} onClick={() => dismiss(next.id)}>
                <MessageSquare aria-hidden /> Open chat
              </Link>
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
