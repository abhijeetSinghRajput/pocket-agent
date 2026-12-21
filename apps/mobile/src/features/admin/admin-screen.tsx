import { formatDate, timeAgo } from '@pocket-agent/core';
import { AdminUsersResponse, type AdminUserRow } from '@pocket-agent/protocol';
import { Users } from 'lucide-react-native';
import { useCallback, useMemo, useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { apiRequest } from '@/lib/api';
import { enter } from '@/lib/motion';
import { usePoll } from '@/lib/query';
import { Avatar, Badge, Button, Card, Divider, T } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Screen } from '@/ui/screen';
import { SearchField } from '@/ui/search';

const SIGN_IN: Record<AdminUserRow['signIn'], string> = {
  google: 'Google',
  password: 'Password',
  both: 'Google + password',
};

/** Every user, from GET /admin/users (the API refuses anyone who isn't an admin). */
function useAdminUsers() {
  const fetcher = useCallback(
    (signal: AbortSignal) => apiRequest('/admin/users', AdminUsersResponse, { signal }).then((r) => r.users),
    [],
  );
  return usePoll(['admin-users'], fetcher, 60_000);
}

/** A number and what it counts, in the summary at the top. */
function Stat({ label, value }: { label: string; value: number }) {
  return (
    <Card style={{ flex: 1, minWidth: '45%', paddingHorizontal: 14, paddingVertical: 12, gap: 2 }}>
      <T variant="caption" tone="muted">
        {label}
      </T>
      <T variant="title" style={{ fontVariant: ['tabular-nums'] }}>
        {value}
      </T>
    </Card>
  );
}

/** One user: who, how they sign in, when last active, and what they use. */
function UserCard({ u }: { u: AdminUserRow }) {
  const facts: [string, string][] = [
    ['Joined', formatDate(u.createdAt)],
    ['Last sign-in', u.lastSignInAt ? timeAgo(u.lastSignInAt) : 'Never'],
    ['PC last seen', u.lastSeenAt ? timeAgo(u.lastSeenAt) : 'Never'],
    ['PCs', u.devices ? `${u.devices} (${u.devicesOnline} online)` : '0'],
    ['Chats', String(u.chats)],
    ['Workflows', String(u.workflows)],
  ];
  return (
    <Card style={{ padding: 16, gap: 12 }}>
      <View testID="admin-user" style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Avatar name={u.name} url={u.avatarUrl} size={44} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <T variant="subheading" numberOfLines={1} style={{ flexShrink: 1 }}>
              {u.name}
            </T>
            {u.isAdmin && <Badge label="Admin" tone="primary" />}
          </View>
          <T variant="small" tone="muted" numberOfLines={1}>
            {u.email}
          </T>
          <T variant="caption" tone="muted">
            {SIGN_IN[u.signIn]} · signed in on {u.activeSessions}{' '}
            {u.activeSessions === 1 ? 'device' : 'devices'}
          </T>
        </View>
      </View>
      <Divider />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 10 }}>
        {facts.map(([label, value]) => (
          <View key={label} style={{ width: '50%', paddingRight: 8 }}>
            <T variant="caption" tone="muted">
              {label}
            </T>
            <T variant="smallMedium" numberOfLines={1}>
              {value}
            </T>
          </View>
        ))}
      </View>
    </Card>
  );
}

/** Admins only (opened from Profile): everyone with an account and how they use Pocket Agent. */
export function AdminScreen() {
  const { state, refresh, refreshing } = useAdminUsers();
  const [query, setQuery] = useState('');
  const users = useMemo(() => state.data ?? [], [state.data]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? users.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q)) : users;
  }, [users, query]);
  // "Today": the last 24 hours from when the screen opened.
  const [day] = useState(() => Date.now() - 86_400_000);
  const activeToday = users.filter(
    (u) =>
      (u.lastSeenAt && Date.parse(u.lastSeenAt) > day) ||
      (u.lastSignInAt && Date.parse(u.lastSignInAt) > day),
  ).length;

  return (
    <Screen
      title="Users"
      subtitle="Only admins see this"
      back
      tabBar={false}
      onRefresh={() => void refresh()}
      refreshing={refreshing}
      contentStyle={{ paddingHorizontal: 16, gap: 12, paddingBottom: 32 }}
    >
      {state.status === 'loading' && (
        <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
          <Skeleton height={76} />
          <Skeleton height={150} />
          <Skeleton height={150} />
        </View>
      )}
      {state.status === 'error' && (
        <View style={{ gap: 12 }}>
          <Notice>{state.error}</Notice>
          <Button label="Try again" variant="outline" size="sm" onPress={() => void refresh()} />
        </View>
      )}
      {state.data && (
        <>
          <Animated.View entering={enter.rise(0)} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
            <Stat label="Users" value={users.length} />
            <Stat label="Active today" value={activeToday} />
            <Stat label="PCs online" value={users.reduce((n, u) => n + u.devicesOnline, 0)} />
            <Stat label="Workflows" value={users.reduce((n, u) => n + u.workflows, 0)} />
          </Animated.View>
          <SearchField value={query} onChangeText={setQuery} placeholder="Search by name or email" />
          {shown.length ? (
            shown.map((u, i) => (
              <Animated.View key={u.id} entering={enter.rise(Math.min(i + 1, 8))}>
                <UserCard u={u} />
              </Animated.View>
            ))
          ) : (
            <EmptyState icon={Users} title="No one found" body={`No user matches “${query}”.`} />
          )}
        </>
      )}
    </Screen>
  );
}
