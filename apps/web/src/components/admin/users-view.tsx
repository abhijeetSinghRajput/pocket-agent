'use client';

import { AdminUsersResponse, type AdminUserRow } from '@pocket-agent/protocol';
import { Search, ShieldCheck, Users } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { PageHeader } from '@/components/page';
import { UserAvatar } from '@/components/user-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiRequest } from '@/lib/api';
import { formatDate, timeAgo } from '@/lib/format';
import { usePoll } from '@/lib/use-poll';

const SIGN_IN: Record<AdminUserRow['signIn'], string> = {
  google: 'Google',
  password: 'Password',
  both: 'Google + password',
};

/** A number and what it counts, in the summary row. */
function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl bg-card px-4 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

/** One user: who, how they sign in, when last active, and what they use. */
function UserRow({ u }: { u: AdminUserRow }) {
  const facts: Array<[string, string]> = [
    ['Joined', formatDate(u.createdAt)],
    ['Last sign-in', u.lastSignInAt ? timeAgo(u.lastSignInAt) : 'Never'],
    ['PC last seen', u.lastSeenAt ? timeAgo(u.lastSeenAt) : 'Never'],
    ['PCs', u.devices ? `${u.devices} (${u.devicesOnline} online)` : '0'],
    ['Signed in on', `${u.activeSessions} ${u.activeSessions === 1 ? 'device' : 'devices'}`],
    ['Chats', String(u.chats)],
    ['Workflows', String(u.workflows)],
  ];
  return (
    <li className="flex flex-col gap-3 px-4 py-4" data-testid="admin-user">
      <div className="flex items-center gap-3">
        <UserAvatar user={u} className="size-10" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <span className="[overflow-wrap:anywhere]">{u.name}</span>
            {u.isAdmin && (
              <Badge variant="accent">
                <ShieldCheck className="size-3" aria-hidden /> Admin
              </Badge>
            )}
          </p>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {u.email} · {SIGN_IN[u.signIn]}
          </p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="truncate font-medium">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

/** Admins only (the API refuses everyone else): every user and how they use Pocket Agent. */
export function AdminUsersView() {
  const fetcher = useCallback(
    (signal: AbortSignal) => apiRequest('/admin/users', AdminUsersResponse, { signal }),
    [],
  );
  const { state, refresh } = usePoll(['admin-users'], fetcher, 60_000);
  const [query, setQuery] = useState('');
  const users = useMemo(() => state.data?.users ?? [], [state.data]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? users.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q)) : users;
  }, [users, query]);
  // "Today": the last 24 hours from when the page opened.
  const [day] = useState(() => Date.now() - 86_400_000);
  const activeToday = users.filter(
    (u) =>
      (u.lastSeenAt && Date.parse(u.lastSeenAt) > day) ||
      (u.lastSignInAt && Date.parse(u.lastSignInAt) > day),
  ).length;

  return (
    <>
      <PageHeader
        title="Users"
        description="Everyone with a Pocket Agent account. Only admins see this page."
      />
      {state.status === 'loading' && <p className="text-sm text-muted-foreground">Loading users…</p>}
      {state.status === 'error' && (
        <div className="flex flex-col items-start gap-3 rounded-xl bg-card p-4">
          <p className="text-sm text-destructive">{state.error}</p>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      )}
      {state.data && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Users" value={users.length} />
            <Stat label="Active today" value={activeToday} />
            <Stat label="PCs online" value={users.reduce((n, u) => n + u.devicesOnline, 0)} />
            <Stat label="Workflows" value={users.reduce((n, u) => n + u.workflows, 0)} />
          </div>
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name or email"
              aria-label="Search users"
              className="pl-9"
            />
          </div>
          {shown.length ? (
            <ul className="divide-y rounded-xl bg-card">
              {shown.map((u) => (
                <UserRow key={u.id} u={u} />
              ))}
            </ul>
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-xl bg-card px-4 py-10 text-center">
              <Users className="size-6 text-muted-foreground" aria-hidden />
              <p className="text-sm text-muted-foreground">No user matches “{query}”.</p>
            </div>
          )}
        </div>
      )}
    </>
  );
}
