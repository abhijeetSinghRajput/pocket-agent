import { commandError, isOpen } from '@pocket-agent/core';
import { CommandResponse, SessionResponse, type AgentSessionDto } from '@pocket-agent/protocol';
import { newId } from '@/features/chat/upload';
import { apiRequest } from '@/lib/api';

/** A chat an action did not reach, and why (the server's or the PC's words). */
export interface Failed {
  id: string;
  error: string;
}

/** Can this chat be ended from the phone? The same rule as the chat's own End session button. */
export const canEnd = (s: AgentSessionDto) => s.capabilities.interrupt && !s.endedAt;

/**
 * What the selected chats' actions do, by the same rules as one chat's: pin or unpin (not archived
 * ones), archive or unarchive, end (only those still running). A mixed selection goes the way that
 * changes something: some pinned and some not pins the rest, all pinned unpins them.
 */
export function plan(chats: readonly AgentSessionDto[]) {
  const listed = chats.filter((s) => !s.archived);
  const unpinned = listed.filter((s) => !s.pinned);
  return {
    pin: listed.length
      ? unpinned.length
        ? { pinned: true, ids: unpinned.map((s) => s.id) }
        : { pinned: false, ids: listed.map((s) => s.id) }
      : null,
    archive: listed.length
      ? { archived: true, ids: listed.map((s) => s.id) }
      : { archived: false, ids: chats.map((s) => s.id) },
    end: chats.filter(canEnd),
  };
}

/**
 * Pins or archives chats (on the server: every device sees it), each on its own so one failing
 * does not stop the rest. Returns the ones that failed; the caller refreshes the lists after.
 */
export async function organize(
  ids: readonly string[],
  change: { pinned?: boolean; archived?: boolean },
): Promise<Failed[]> {
  const results = await Promise.allSettled(
    ids.map((id) =>
      apiRequest(`/sessions/${id}/organize`, SessionResponse, { method: 'POST', body: change }),
    ),
  );
  return failures(ids, results);
}

/**
 * Ends chats as the chat's End session does: a stop command each, then waiting for the PC to say
 * it ran. All at once, so ending five takes as long as the slowest. Returns the ones that failed.
 */
export async function end(chats: readonly AgentSessionDto[]): Promise<Failed[]> {
  const results = await Promise.allSettled(
    chats.map(async (s) => {
      const failed = await stopSession(s.id);
      if (failed) throw new Error(failed);
    }),
  );
  return failures(
    chats.map((s) => s.id),
    results,
  );
}

/**
 * Ends one chat: the server makes a stop command, and the PC confirms when it has run. The chat's
 * own End session (features/chat/composer.tsx) uses this too. Returns why it failed, or null.
 */
export async function stopSession(id: string): Promise<string | null> {
  let { command } = await apiRequest(`/sessions/${id}/stop`, CommandResponse, {
    method: 'POST',
    body: { idempotencyKey: newId() },
  });
  const deadline = Date.parse(command.expiresAt);
  while (isOpen(command.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    ({ command } = await apiRequest(`/commands/${command.id}`, CommandResponse));
  }
  if (command.status === 'Completed') return null;
  return commandError(command) ?? 'Your PC did not confirm the session ended in time.';
}

function failures(ids: readonly string[], results: PromiseSettledResult<unknown>[]): Failed[] {
  return results.flatMap((r, i) =>
    r.status === 'rejected' ? [{ id: ids[i]!, error: (r.reason as Error).message }] : [],
  );
}
