import { canSetPolicy, refusedBeforeSignIn } from '@pocket-agent/core';
import type { IntegrationMirror, IntegrationToolMirror, ToolPolicyValue } from '@pocket-agent/protocol';
import { Check, ChevronRight, KeyRound, Wrench } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { Group } from '@/features/integrations/detail-rows';
import { Chip } from '@/features/integrations/parts';
import { useTheme } from '@/lib/theme';
import { Card, Press, Spinner, T, buzz } from '@/ui/core';
import { EmptyState } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';

/**
 * Tool permissions like Claude's connector page (Milestone 9.4): "Set all tools" at the top, then every tool by its
 * readable name with its setting; a tap opens a sheet with the three choices. Same rules as before, still enforced
 * on the PC: a sensitive tool (send, delete, share) is never Always allowed.
 */

const TITLE: Record<ToolPolicyValue, string> = {
  allow: 'Always allow',
  ask: 'Needs approval',
  off: 'Blocked',
};
const SHORT: Record<ToolPolicyValue, string> = { allow: 'Always', ask: 'Ask', off: 'Blocked' };
const BODY: Record<ToolPolicyValue, { one: string; all: string }> = {
  allow: { one: 'Runs without asking each time', all: 'Run without asking each time' },
  ask: { one: 'Asks you before each use', all: 'Ask you before each use' },
  off: { one: 'Agents can’t use this tool', all: 'Agents can’t use these tools' },
};
const ORDER: ToolPolicyValue[] = ['allow', 'ask', 'off'];

/** `create_draft_email` → "Create draft email" (the server's own title wins when it gives one). */
export function toolTitle(t: Pick<IntegrationToolMirror, 'name' | 'title'>): string {
  if (t.title?.trim()) return t.title.trim();
  const words = t.name.replace(/[_\-.]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : t.name;
}

/** One setting shared by every tool, or "Custom". */
export function allToolsSummary(tools: IntegrationToolMirror[]): string {
  const set = new Set(tools.map((t) => t.policy));
  return set.size === 1 ? TITLE[[...set][0]!] : 'Custom';
}

/** The change "Set all tools" sends: only tools that differ; sensitive ones get Ask instead of Always. */
export function allToolsChange(
  tools: IntegrationToolMirror[],
  policy: ToolPolicyValue,
): Record<string, ToolPolicyValue> {
  const out: Record<string, ToolPolicyValue> = {};
  for (const t of tools) {
    const next = canSetPolicy(t, policy) ? policy : 'ask';
    if (next !== t.policy) out[t.name] = next;
  }
  return out;
}

function Choices({
  current,
  all,
  canAllow,
  onPick,
}: {
  current: ToolPolicyValue | null;
  all: boolean;
  canAllow: boolean;
  onPick: (p: ToolPolicyValue) => void;
}) {
  const { c } = useTheme();
  return (
    <View>
      {ORDER.map((p) => {
        const locked = p === 'allow' && !canAllow;
        const on = current === p;
        return (
          <Press
            key={p}
            accessibilityRole="radio"
            accessibilityState={{ selected: on, disabled: locked }}
            accessibilityLabel={TITLE[p]}
            testID={`policy-${p}`}
            disabled={locked}
            scale={0.99}
            onPress={() => onPick(p)}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
              paddingVertical: 14,
              opacity: locked ? 0.45 : 1,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <T variant="bodyMedium" style={on ? { color: c.primary } : undefined}>
                {TITLE[p]}
              </T>
              <T variant="small" tone="muted" style={on ? { color: c.primary } : undefined}>
                {locked
                  ? all
                    ? 'Not for sensitive tools: they keep asking you'
                    : 'Not available: this tool sends, deletes or shares, so it always asks you'
                  : all
                    ? BODY[p].all
                    : BODY[p].one}
              </T>
            </View>
            {on && <Check size={22} color={c.primary} />}
          </Press>
        );
      })}
    </View>
  );
}

export function ToolPermissions({
  integration: i,
  disabled,
  onSet,
}: {
  integration: IntegrationMirror;
  disabled: boolean;
  /** Sends one change for these tools (the PC checks it again). */
  onSet: (tools: Record<string, ToolPolicyValue>) => Promise<void>;
}) {
  const { c } = useTheme();
  const [tool, setTool] = useState<IntegrationToolMirror | null>(null);
  const [all, setAll] = useState(false);
  const tools = i.tools;
  const someSensitive = tools.some((t) => t.sensitive);

  const pick = async (change: Record<string, ToolPolicyValue>) => {
    setTool(null);
    setAll(false);
    if (Object.keys(change).length === 0) return;
    buzz(true);
    await onSet(change);
  };

  if (tools.length === 0) {
    const conn = i.connection;
    const signedOut =
      (i.auth === 'google' && !i.google?.signedIn) ||
      i.status.state === 'needs_auth' ||
      refusedBeforeSignIn(i) ||
      (conn?.kind === 'oauth' && !!conn.signIn && !conn.signIn.signedIn && !i.secrets.some((s) => s.set));
    // Signed in (or nothing to sign in to) and not failed: the PC is fetching its tools now.
    const loading =
      !signedOut && !conn?.failure && i.status.state !== 'error' && i.status.state !== 'disabled';
    if (loading) {
      return (
        <Card style={{ padding: 24, alignItems: 'center', gap: 10 }}>
          <Spinner />
          <T variant="bodyMedium">Loading tools…</T>
          <T variant="small" tone="muted" center>
            {`Connecting to ${i.name}. Its tools appear here in a moment.`}
          </T>
        </Card>
      );
    }
    return (
      <Card style={{ padding: 16 }}>
        <EmptyState
          icon={signedOut ? KeyRound : Wrench}
          title={signedOut ? 'Sign in to see its tools' : 'No tools listed yet'}
          body={
            signedOut ? 'Once you sign in, its tools appear here.' : 'Its tools appear here once it connects.'
          }
        />
      </Card>
    );
  }

  const row = (label: string, value: string, onPress: () => void, testID: string) => (
    <Press
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      testID={testID}
      disabled={disabled}
      scale={0.99}
      onPress={onPress}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
    >
      <T variant="body" style={{ flex: 1 }}>
        {label}
      </T>
      <T variant="body" tone="muted">
        {value}
      </T>
      <ChevronRight size={18} color={c.mutedForeground} />
    </Press>
  );

  return (
    <>
      <Card style={{ overflow: 'hidden' }}>
        {row('Set all tools', allToolsSummary(tools), () => setAll(true), 'set-all-tools')}
      </Card>
      {/* One tile per tool, grouped (round at the ends), as in Claude's tool list. */}
      <Group>
        {tools.map((t) => (
          <Press
            key={t.name}
            accessibilityRole="button"
            accessibilityLabel={`${toolTitle(t)}, ${SHORT[t.policy]}`}
            testID="tool-row"
            disabled={disabled}
            scale={0.99}
            onPress={() => setTool(t)}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
              paddingVertical: 14,
              paddingHorizontal: 16,
            }}
          >
            <ConnectorIcon integration={i} size={32} />
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <T variant="body" numberOfLines={2}>
                {toolTitle(t)}
              </T>
              {t.changed && <Chip label="Changed: reset to Ask" tone="warning" />}
            </View>
            <T variant="body" style={{ color: c.primary }}>
              {SHORT[t.policy]}
            </T>
            <ChevronRight size={18} color={c.mutedForeground} />
          </Press>
        ))}
      </Group>

      <Sheet open={!!tool} onClose={() => setTool(null)} title={tool ? toolTitle(tool) : ''}>
        {tool && (
          <View style={{ gap: 8 }}>
            {!!tool.description && (
              <T variant="small" tone="muted">
                {tool.description}
              </T>
            )}
            {tool.title && tool.title !== tool.name && (
              <T variant="caption" tone="muted">
                {tool.name}
              </T>
            )}
            <Choices
              current={tool.policy}
              all={false}
              canAllow={canSetPolicy(tool, 'allow')}
              onPick={(p) => void pick(p === tool.policy ? {} : { [tool.name]: p })}
            />
          </View>
        )}
      </Sheet>

      <Sheet open={all} onClose={() => setAll(false)} title="Set all tools">
        <View style={{ gap: 4 }}>
          <T variant="small" tone="muted">
            {i.name}
            {someSensitive ? ' · tools that send, delete or share always keep asking you.' : ''}
          </T>
          <Choices
            current={allToolsSummary(tools) === 'Custom' ? null : tools[0]!.policy}
            all
            canAllow
            onPick={(p) => void pick(allToolsChange(tools, p))}
          />
        </View>
      </Sheet>
    </>
  );
}
