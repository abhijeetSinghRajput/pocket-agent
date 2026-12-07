'use client';

import { commandError, grantTimeLeft, grantWhat, liveChatGrants } from '@pocket-agent/core';
import { CommandResponse, type AgentEventDto, type AgentSessionDto } from '@pocket-agent/protocol';
import { ShieldCheck } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Sheet } from '@/components/ui/sheet';
import { apiRequest } from '@/lib/api';

async function revoke(sessionId: string, grantId?: string): Promise<string | null> {
  const { command } = await apiRequest(`/sessions/${sessionId}/grants/revoke`, CommandResponse, {
    method: 'POST',
    body: { idempotencyKey: crypto.randomUUID(), ...(grantId ? { grantId } : {}) },
  });
  return command.status === 'Failed' ? commandError(command) : null;
}

/**
 * MCP chat approvals of this chat (docs/mcp-chat-grants-plan.md, G2), as in the app: a slim strip
 * under the header while any is live; it opens the list, each with Revoke.
 */
export function ChatGrantsStrip({
  session,
  events,
  onChange,
}: {
  session: AgentSessionDto;
  events: readonly AgentEventDto[];
  onChange: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Revoked here, until the PC's next report says so too. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const grants = useMemo(
    () => liveChatGrants(events, now).filter((g) => !gone.has(g.id)),
    [events, now, gone],
  );
  if (session.endedAt || grants.length === 0) return null;

  async function run(key: string, ids: string[], grantId?: string) {
    setBusy(key);
    setError(null);
    try {
      const failed = await revoke(session.id, grantId);
      if (failed) setError(failed);
      else {
        setGone((g) => new Set([...g, ...ids]));
        onChange();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const first = grants[0]!;
  const names = [...new Set(grants.map((g) => g.name))].join(', ');
  const summary =
    grants.length === 1
      ? `${first.name} · ${grantWhat(first)} · ${grantTimeLeft(first, now)}`
      : `${grants.length} approvals · ${names}`;

  return (
    <>
      <button
        type="button"
        data-testid="chat-grants-strip"
        onClick={() => setOpen(true)}
        aria-label={`Approved in this chat: ${summary}. Review or revoke`}
        className="flex w-full shrink-0 items-center justify-center gap-1.5 bg-success/12 px-3 py-1 text-xs font-medium text-success outline-none hover:bg-success/18 focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ShieldCheck className="size-3.5 shrink-0" strokeWidth={2.4} aria-hidden />
        <span className="truncate">Approved in this chat: {summary}</span>
      </button>
      <Sheet
        open={open && grants.length > 0}
        onOpenChange={setOpen}
        title="Approved in this chat"
        description="The agent can do these without asking again until they end (at most an hour, or when the chat ends). Sending, replying and forwarding always ask."
        testId="chat-grants-list"
      >
        <div className="flex flex-col gap-3">
          {error && <Notice>{error}</Notice>}
          {grants.map((g) => (
            <div key={g.id} className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{g.name}</p>
                <p className="text-xs text-muted-foreground">
                  {grantWhat(g)} · {g.used} done · {grantTimeLeft(g, now)}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy}
                onClick={() => void run(g.id, [g.id], g.id)}
              >
                {busy === g.id ? 'Revoking…' : 'Revoke'}
              </Button>
            </div>
          ))}
          {grants.length > 1 && (
            <Button
              variant="destructive"
              disabled={!!busy}
              onClick={() =>
                void run(
                  'all',
                  grants.map((g) => g.id),
                )
              }
            >
              {busy === 'all' ? 'Revoking…' : 'Revoke all'}
            </Button>
          )}
        </div>
      </Sheet>
    </>
  );
}
