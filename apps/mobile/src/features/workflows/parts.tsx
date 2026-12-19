import {
  agentName,
  clockTime,
  connectorHandleName,
  dayLabel,
  daysAgo,
  freshness,
  NEEDS_PC_ONLINE,
  PERMISSION_TONE_WORDS,
  splitRich,
  workflowAgentLabel,
  workflowApps,
  workflowOverview,
  type Rich,
  type WorkflowApps,
  type WorkflowDevice,
} from '@pocket-agent/core';
import type {
  DraftStatus,
  ProviderId,
  IntegrationMirror,
  RevisionStatus,
  WorkflowDefinition,
  WorkflowDraftView,
} from '@pocket-agent/protocol';
import { ChevronRight } from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { View, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import Animated from 'react-native-reanimated';
import { useIntegrations } from '@/lib/integrations';
import { enter } from '@/lib/motion';
import { radius, useTheme } from '@/lib/theme';
import { useHighlighted } from './use-highlighted';
import { CodeBlock } from '@/ui/code-block';
import { Badge, Divider, Dot, Press, T, type TextVariant, type Tone } from '@/ui/core';
import { Notice, Roll } from '@/ui/feedback';
import { Fold, FoldBox } from '@/ui/fold';
import { Markdown } from '@/features/chat/markdown';
import { GroupTile } from '@/ui/group-tile';
import { Linked } from '@/ui/linked-text';
import { ConnectorIcon } from '../integrations/connector-icon';
import { AgentLogo } from '../sessions/badges';

/**
 * Parts every workflow screen shares. What the words say comes from `@pocket-agent/core`
 * (freshness, statuses); this only draws them.
 */

/** "PC online" / "PC offline since 14:02" and "Last synced 14:01": on every workflow screen. */
export function FreshnessBanner({ device, name }: { device: WorkflowDevice | undefined; name?: string }) {
  const { c } = useTheme();
  const f = freshness(device);
  return (
    <View style={{ gap: 8 }}>
      <View
        testID="workflow-freshness"
        accessible
        accessibilityLabel={`${name ? `${name}: ` : ''}${f.pc}. ${f.synced}.`}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: radius.lg,
          backgroundColor: c.card,
          borderWidth: 1,
          borderColor: c.border,
        }}
      >
        <Dot color={f.online ? c.success : c.mutedForeground} />
        <View style={{ flex: 1, minWidth: 0 }}>
          {name && (
            <T variant="captionMedium" tone="muted" numberOfLines={1}>
              {name}
            </T>
          )}
          <Roll text={f.pc} variant="smallMedium" tone={f.online ? 'success' : 'default'} />
        </View>
        <T variant="caption" tone="muted" numberOfLines={1}>
          {f.synced}
        </T>
      </View>
      {device && !device.supportsWorkflows && !device.removed && (
        <Notice tone="warning">Update Pocket Agent on this PC to run workflows.</Notice>
      )}
    </View>
  );
}

/** Under actions that act on execution: why they are off. */
export function NeedsPcOnline({ online }: { online: boolean }) {
  if (online) return null;
  return (
    <T variant="caption" tone="muted" testID="needs-pc-online">
      {NEEDS_PC_ONLINE}
    </T>
  );
}

/** A section of a workflow screen: a small heading, then its content. */
export function Section({
  title,
  right,
  children,
  index = 0,
  testID,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
  index?: number;
  testID?: string;
}) {
  return (
    <Animated.View entering={enter.rise(index)} style={{ gap: 8 }} testID={testID}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 4,
        }}
      >
        <T variant="overline" tone="muted" accessibilityRole="header">
          {title.toUpperCase()}
        </T>
        {right}
      </View>
      {children}
    </Animated.View>
  );
}

/** A label and its value on one line of a card. */
export function InfoRow({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
      <T variant="small" tone="muted" style={{ width: 96 }}>
        {label}
      </T>
      {typeof value === 'string' ? (
        <T variant={mono ? 'mono' : 'small'} selectable style={{ flex: 1 }}>
          {value}
        </T>
      ) : (
        <View style={{ flex: 1 }}>{value}</View>
      )}
    </View>
  );
}

/** The agent that runs a workflow: its logo and its name ("No AI" for a workflow without one). */
export function AgentLabel({ agentId, extra }: { agentId: string | null | undefined; extra?: string }) {
  if (!agentId)
    return (
      <T variant="small" style={{ flex: 1 }}>
        {workflowAgentLabel(agentId, agentName)}
      </T>
    );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <AgentLogo provider={agentId as ProviderId} size={18} />
      <T variant="small" selectable style={{ flexShrink: 1 }}>
        {agentName(agentId)}
        {extra ? ` · ${extra}` : ''}
      </T>
    </View>
  );
}

/** Pretty JSON in a code block (definitions, step outputs, log data). */
export function JsonBlock({ value, maxHeight = 260 }: { value: unknown; maxHeight?: number }) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? 'null');
  // JSON is coloured like code in the chat; a plain sentence (an AI's answer) stays plain.
  const coloured = useHighlighted(text, typeof value === 'string' && !looksLikeJson(value) ? null : 'json');
  return (
    <CodeBlock text={text} maxHeight={maxHeight}>
      {coloured}
    </CodeBlock>
  );
}

const looksLikeJson = (s: string) => {
  const t = s.trim();
  if (!/^[[{]/.test(t)) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
};

export const runTone = (status: string): Tone =>
  status === 'succeeded'
    ? 'success'
    : status === 'failed' || status === 'timed_out' || status === 'blocked'
      ? 'danger'
      : status === 'waiting_approval' || status === 'retry_wait'
        ? 'warning'
        : status === 'cancelled'
          ? 'muted'
          : 'primary';

export const revisionTone = (status: RevisionStatus | undefined): Tone =>
  status === 'active'
    ? 'success'
    : status === 'pending'
      ? 'warning'
      : status === 'rejected'
        ? 'danger'
        : 'muted';

export const draftTone = (status: DraftStatus): Tone =>
  status === 'accepted'
    ? 'success'
    : status === 'rejected'
      ? 'danger'
      : status === 'conflict' || status === 'orphaned'
        ? 'warning'
        : status === 'pending' || status === 'claimed'
          ? 'primary'
          : 'muted';

/** "3:04 PM" today, "Yesterday, 3:04 PM", "Fri, Nov 20, 3:04 PM". */
export function stamp(iso: string | null): string {
  if (!iso) return '—';
  return daysAgo(iso) === 0 ? clockTime(iso) : `${dayLabel(iso)}, ${clockTime(iso)}`;
}

/** A card holding rows, with an optional accent edge (the eligible revision). */
export function RowCard({
  children,
  accent,
  first = true,
  last = true,
  testID,
}: {
  children: ReactNode;
  accent?: boolean;
  /** In a grouped list (as on the MCP page): round only at the group's two ends. Alone: round all round. */
  first?: boolean;
  last?: boolean;
  testID?: string;
}) {
  const { c } = useTheme();
  return (
    <View testID={testID}>
      <GroupTile
        first={first}
        last={last}
        style={[{ padding: 14, gap: 8 }, accent && { borderWidth: 1.5, borderColor: c.primary }]}
      >
        {children}
      </GroupTile>
    </View>
  );
}

/** A draft's proposed name (its definition is untrusted until the PC checks it). */
export function draftName(d: WorkflowDraftView): string {
  const def = d.body.definition;
  const name = def && typeof def === 'object' ? (def as { name?: unknown }).name : null;
  return typeof name === 'string' && name.trim() ? name : 'Untitled workflow';
}

// ───────────── Plain words (packages/core workflow-words) ─────────────

/** Text written with `**key parts**` (from the shared words), shown as plain text. */
export function Hi({
  text,
  variant = 'small',
  tone = 'default',
  style,
  ...lines
}: {
  text: Rich;
  variant?: TextVariant;
  tone?: Tone;
  style?: StyleProp<TextStyle>;
} & Pick<TextProps, 'numberOfLines' | 'onTextLayout'>) {
  // Plain text: the key parts are no longer marked (owner, 2026-12-18).
  return (
    <T variant={variant} tone={tone} style={style} {...lines}>
      {/* Web addresses in it are tappable, in the link blue. */}
      <Linked
        text={splitRich(text)
          .map((p) => p.text)
          .join('')}
      />
    </T>
  );
}

// ───────────── The PC's apps (names and logos, never ids) ─────────────

/** The PC's connected apps, to name them ("Gmail · you@gmail.com") and show their logos. */
export function useWorkflowApps(deviceId: string): { mirrors: IntegrationMirror[]; apps: WorkflowApps } {
  const mirrors = useIntegrations(deviceId).state.data?.integrations ?? [];
  return { mirrors, apps: workflowApps(mirrors) };
}

/** An app's logo by its integration id; a generic plug when the PC doesn't know it (any more). */
export function AppIcon({
  id,
  mirrors,
  size = 22,
}: {
  id: string;
  mirrors: readonly IntegrationMirror[];
  size?: number;
}) {
  const m = mirrors.find((x) => x.id === id);
  return <ConnectorIcon integration={m ?? {}} alias={m ? undefined : connectorHandleName(id)} size={size} />;
}

function ToneTag({ tone, label }: { tone: 'allow' | 'ask' | 'deny'; label?: string }) {
  return (
    <Badge
      label={label ?? (tone === 'allow' ? 'Without asking' : tone === 'ask' ? 'Asks you first' : 'Refused')}
      tone={tone === 'allow' ? 'success' : tone === 'ask' ? 'warning' : 'muted'}
    />
  );
}

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <T variant="captionMedium" tone="muted">
        {label}
      </T>
      {children}
    </View>
  );
}

/**
 * A workflow in plain words: when it runs, what it does step by step, and what it may do. Shown on
 * the workflow's screen, in the editor and when approving (never JSON).
 */
export function WorkflowOverview({
  definition,
  deviceId,
}: {
  definition: WorkflowDefinition;
  /** The PC it runs on: its apps name the steps and permissions. */
  deviceId: string;
}) {
  const { mirrors, apps } = useWorkflowApps(deviceId);
  const o = workflowOverview(definition, definition.agent ? agentName(definition.agent.id) : null, apps);
  return (
    <View style={{ gap: 16 }} testID="workflow-overview">
      <Block label="When it runs">
        <Hi text={o.schedule} variant="body" />
        {o.zone && (
          <T variant="caption" tone="muted">
            {o.zone}
          </T>
        )}
      </Block>
      <Divider />
      <Block label="What it does">
        {o.steps.length === 0 && (
          <T variant="small" tone="muted">
            No steps yet.
          </T>
        )}
        {o.steps.map((s, i) => {
          return (
            <View key={s.id} style={{ flexDirection: 'row', gap: 10 }}>
              {/* An app's own logo says what the step uses; other steps need no picture. */}
              {s.integration ? <AppIcon id={s.integration} mirrors={mirrors} size={26} /> : null}
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                {s.prompt !== undefined ? (
                  // An AI step: its heading, then its instructions as written (Markdown: headings, lists,
                  // bold), folded when long (Show more).
                  <View style={{ gap: 6 }}>
                    <T variant="smallMedium">
                      {i + 1}. {s.head}
                    </T>
                    <FoldBox>
                      <Markdown text={s.prompt} contained />
                    </FoldBox>
                  </View>
                ) : s.full ? (
                  <Fold render={(fold) => <Hi text={`${i + 1}. ${s.full}`} {...fold} />} />
                ) : (
                  <Hi text={`${i + 1}. ${s.title}`} />
                )}
                {s.detail && (
                  <T variant="caption" tone="muted">
                    {s.detail}
                  </T>
                )}
              </View>
            </View>
          );
        })}
      </Block>
      <Divider />
      <Block label="What it may do">
        {o.permissions.map((p, i) => (
          <View key={i} style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
            {p.integration ? (
              <AppIcon id={p.integration} mirrors={mirrors} size={22} />
            ) : (
              <View style={{ width: 22 }} />
            )}
            <T variant="small" style={{ flex: 1, minWidth: 0 }}>
              <Hi text={p.text} />
              <T
                variant="small"
                tone={p.tone === 'allow' ? 'success' : p.tone === 'ask' ? 'warning' : 'muted'}
              >
                {` — ${PERMISSION_TONE_WORDS[p.tone]}`}
              </T>
            </T>
          </View>
        ))}
        {o.folders.map((f) => (
          <View key={f} style={{ gap: 4, alignItems: 'flex-start' }}>
            <Badge label="Folder" tone="muted" />
            <T variant="mono" selectable>
              {f}
            </T>
          </View>
        ))}
        {o.permissions.length === 0 && o.folders.length === 0 && (
          <T variant="small" tone="muted">
            No apps, files or commands.
          </T>
        )}
        <View style={{ gap: 4, alignItems: 'flex-start' }} testID="sensitive-tools">
          <ToneTag
            tone={o.sensitive.tone}
            label={o.sensitive.tone === 'ask' ? 'Asks with a preview' : 'Refused'}
          />
          <Hi text={o.sensitive.text} />
          <T variant="caption" tone="muted">
            {o.sensitive.detail}
          </T>
        </View>
      </Block>
      <Divider />
      <Block label="Good to know">
        {o.notes.map((n) => (
          <Hi key={n} text={n} tone="muted" />
        ))}
      </Block>
    </View>
  );
}

/** Anything raw (hashes, JSON) stays out of the way until asked for. */
export function Technical({
  label = 'Technical details',
  children,
  testID,
}: {
  label?: string;
  children: ReactNode;
  testID?: string;
}) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 10 }}>
      <Press
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID={testID}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6 }}
      >
        <ChevronRight
          size={16}
          color={c.mutedForeground}
          style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}
        />
        <T variant="small" tone="muted">
          {label}
        </T>
      </Press>
      {open && <View style={{ gap: 10 }}>{children}</View>}
    </View>
  );
}
