import type { ApprovalDto, CommandDto, CommandStatus } from '@pocket-agent/protocol';

/**
 * Applying live events to cached lists in place (phone and web), so a status change costs no request. Each helper
 * says when it can't (the item isn't cached, or the server is too old to send what changed): then the app fetches.
 */

/** How far along a command is: events and fetches can arrive out of order; nothing moves a command back. */
const COMMAND_RANK: Record<CommandStatus, number> = {
  Pending: 0,
  Delivered: 1,
  Accepted: 2,
  Executing: 3,
  Completed: 4,
  Failed: 4,
  Expired: 4,
};

/** A `command.status.changed` payload. */
export interface CommandChange {
  commandId: string;
  status: CommandStatus;
  error?: string | null | undefined;
  deliveredAt?: string | null | undefined;
  completedAt?: string | null | undefined;
}

/** Whether `next` is at least as far along as `current` (a later or equal state). */
export function commandAhead(current: CommandStatus, next: CommandStatus): boolean {
  return COMMAND_RANK[next] >= COMMAND_RANK[current];
}

/**
 * The list with the change applied to its command. `applied: false` means fetch instead: the command isn't in the
 * list, or the event comes from a server that doesn't say what else changed. An older status than the cached one
 * is ignored (it arrived late) and counts as applied.
 */
export function applyCommandChange(
  list: CommandDto[] | undefined,
  change: CommandChange,
): { list: CommandDto[] | undefined; applied: boolean } {
  if (!list || change.deliveredAt === undefined) return { list, applied: false };
  const i = list.findIndex((c) => c.id === change.commandId);
  if (i < 0) return { list, applied: false };
  const current = list[i]!;
  if (!commandAhead(current.status, change.status)) return { list, applied: true };
  const next: CommandDto = {
    ...current,
    status: change.status,
    error: change.error ?? null,
    deliveredAt: change.deliveredAt ?? null,
    completedAt: change.completedAt ?? null,
  };
  return { list: [...list.slice(0, i), next, ...list.slice(i + 1)], applied: true };
}

/**
 * A fetched list, with any newer status the app already heard live (a fetch that started before the event can
 * answer after it, with the older state).
 */
export function withNewerCommandChanges(
  fetched: CommandDto[],
  heard: ReadonlyMap<string, CommandChange>,
): CommandDto[] {
  if (!heard.size) return fetched;
  return fetched.map((c) => {
    const h = heard.get(c.id);
    if (!h || h.deliveredAt === undefined || COMMAND_RANK[h.status] <= COMMAND_RANK[c.status]) return c;
    return {
      ...c,
      status: h.status,
      error: h.error ?? null,
      deliveredAt: h.deliveredAt ?? null,
      completedAt: h.completedAt ?? null,
    };
  });
}

/** A new approval added to a newest-first list (once; a pending list takes only pending ones). */
export function addApproval(list: ApprovalDto[] | undefined, a: ApprovalDto): ApprovalDto[] | undefined {
  if (!list) return list;
  if (list.some((x) => x.id === a.id)) return list;
  return [a, ...list].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
}
