import { agentName } from '@pocket-agent/core';
import type { ApprovalDto, IntegrationPreview } from '@pocket-agent/protocol';
import { ChevronDown, ChevronUp, ShieldAlert } from 'lucide-react-native';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { useIntegrations } from '@/lib/integrations';
import { layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Press, T } from '@/ui/core';

/** "firecrawl_job_create" → "Firecrawl job create", for a tool without a title of its own. */
const humanize = (tool: string) => {
  const words = tool.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : tool;
};

/** The PC's connection the request goes through (its logo and its tools' titles), when this phone knows it. */
function useConnection(approval: ApprovalDto) {
  const view = useIntegrations(approval.deviceId).state.data;
  return view?.integrations.find((i) => i.id === approval.preview?.integration) ?? null;
}

/** The MCP's own logo (the connector's mark on this PC), for an integration request's header. */
export function IntegrationMark({ approval, size = 40 }: { approval: ApprovalDto; size?: number }) {
  const mirror = useConnection(approval);
  const preview = approval.preview;
  return (
    <ConnectorIcon integration={mirror ?? { template: preview?.integration ?? '', url: null }} size={size} />
  );
}

/** "Claude wants to use **Create database** from **Notion**": the tool by its title, and the MCP it belongs to. */
export function IntegrationTitle({ approval, inSheet = true }: { approval: ApprovalDto; inSheet?: boolean }) {
  const mirror = useConnection(approval);
  const preview = approval.preview!;
  const tool = mirror?.tools.find((t) => t.name === preview.tool)?.title ?? humanize(preview.tool);
  const variant = inSheet ? 'heading' : 'subheading';
  const size = inSheet ? null : { fontSize: 15, lineHeight: 20 };
  const bold = { fontFamily: fonts.semibold };
  return (
    <T
      variant={variant}
      accessibilityRole={inSheet ? 'header' : undefined}
      style={[{ fontFamily: fonts.regular }, size]}
    >
      {`${agentName(approval.provider)} wants to use `}
      <T variant={variant} style={[bold, size]}>
        {tool}
      </T>
      {' from '}
      <T variant={variant} style={[bold, size]}>
        {preview.integrationName}
      </T>
    </T>
  );
}

/**
 * What an integration action does (an MCP tool through Pocket Agent's gateway), under its title: a sensitive action
 * says so, the account that acts (from the PC, never from the agent), the server's own question, and behind
 * "Show details" exactly what it will be sent (open from the start for a sensitive action or a server's question,
 * so nothing that sends, deletes or shares is allowed unseen). Allow once / Deny, plus "For this chat" when the PC
 * offers a chat approval (PC 3.4.0+: one kind of work in this chat, at most an hour; never sending).
 */
export function IntegrationDetails({
  preview,
  maxHeight,
  remember,
}: {
  preview: IntegrationPreview;
  maxHeight?: number;
  /** What the PC's chat approval would cover, when offered. */
  remember?: string | null;
}) {
  const { c } = useTheme();
  const [open, setOpen] = useState(preview.sensitive || preview.kind === 'server');
  const account = preview.connection
    ? [preview.connection.label ?? 'Not named yet', preview.connection.identity].filter(Boolean).join(' · ')
    : null;
  const rows = [...preview.fields, { label: 'Tool', value: preview.tool }];
  return (
    <View testID="integration-details" style={{ gap: 10 }}>
      {preview.sensitive && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <ShieldAlert size={15} color={c.warning} />
          <T variant="captionMedium" style={{ color: c.warning }}>
            Sensitive: this can send, delete or share
          </T>
        </View>
      )}
      {account && (
        // Which account acts (Milestone 7): its name and verified address, from the PC.
        <T
          variant="small"
          tone="muted"
          testID="integration-account"
          accessibilityLabel={`Account: ${account}`}
          numberOfLines={1}
        >
          {`Account: ${account}${preview.connection?.isDefault ? ' (default)' : ''}`}
        </T>
      )}
      {preview.message ? (
        <T variant="small" style={{ color: alpha(c.foreground, 0.85) }} testID="integration-message">
          {preview.message}
        </T>
      ) : null}

      <Press
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={open ? 'Hide details' : 'Show details'}
        onPress={() => setOpen((o) => !o)}
        scale={1}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          alignSelf: 'flex-start',
          paddingVertical: 2,
        }}
        testID="integration-details-toggle"
      >
        <T variant="smallMedium" tone="muted">
          {open ? 'Hide details' : 'Show details'}
        </T>
        {open ? (
          <ChevronUp size={16} color={c.mutedForeground} />
        ) : (
          <ChevronDown size={16} color={c.mutedForeground} />
        )}
      </Press>

      {open && (
        <Animated.View layout={layout}>
          <ScrollView
            style={[
              { borderRadius: radius.lg, backgroundColor: alpha(c.muted, 0.6) },
              maxHeight ? { maxHeight } : null,
            ]}
            contentContainerStyle={{ paddingHorizontal: 14 }}
            showsVerticalScrollIndicator={false}
          >
            {rows.map((f, n) => (
              <View
                key={`${f.label}-${n}`}
                accessibilityLabel={`${f.label}: ${f.value}`}
                style={{
                  flexDirection: 'row',
                  gap: 12,
                  paddingVertical: 10,
                  borderTopWidth: n > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: c.border,
                }}
              >
                <T variant="small" tone="muted" style={{ width: '34%' }}>
                  {f.label}
                </T>
                <T
                  variant={f.label === 'Tool' ? 'mono' : 'small'}
                  selectable
                  style={[{ flex: 1 }, f.label === 'Tool' ? { fontSize: 12.5, lineHeight: 18 } : null]}
                >
                  {f.value}
                </T>
              </View>
            ))}
          </ScrollView>
        </Animated.View>
      )}

      <T variant="caption" tone="muted">
        {remember
          ? 'Allow once runs it this one time. “For this chat” allows only this kind of action, in this chat, for up to 1 hour.'
          : 'Allow once runs it this one time. Pocket Agent never remembers it for next time.'}
      </T>
    </View>
  );
}
