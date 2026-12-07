import type { IntegrationPreview } from '@pocket-agent/protocol';
import { ScrollView, StyleSheet, View } from 'react-native';
import { alpha, radius, useTheme } from '@/lib/theme';
import { Badge, T } from '@/ui/core';

/**
 * What an integration action does (an MCP tool through Pocket Agent's gateway): the server's own
 * question when it asked, and for email the To / Subject / start of the body. Integration
 * approvals are Allow once / Deny, plus "Allow for this session" when the PC offers a chat approval
 * (PC 3.4.0+: one kind of work in this chat, at most an hour; never sending).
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
  return (
    <View testID="integration-details" style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
        <Badge label={preview.integrationName} />
        {preview.sensitive && <Badge label="Sensitive action" tone="warning" dot />}
        {preview.connection?.isDefault && <Badge label="Default account" />}
      </View>
      {preview.connection && (
        // Which account acts (Milestone 7): its name and verified address, from the PC, never from the agent.
        <View
          testID="integration-account"
          accessibilityLabel={`Account: ${preview.connection.label ?? 'not named'}${preview.connection.identity ? `, ${preview.connection.identity}` : ''}`}
          style={{ gap: 2 }}
        >
          <T variant="captionMedium" tone="muted">
            Account
          </T>
          <T variant={preview.connection.providerConnections > 1 ? 'bodyMedium' : 'small'}>
            {[preview.connection.label ?? 'Not named yet', preview.connection.identity]
              .filter(Boolean)
              .join(' · ')}
          </T>
        </View>
      )}
      {preview.message ? (
        <T variant="small" style={{ color: alpha(c.foreground, 0.85) }} testID="integration-message">
          {preview.message}
        </T>
      ) : null}
      {preview.fields.length > 0 && (
        <ScrollView
          style={[
            {
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: c.border,
              backgroundColor: alpha(c.muted, 0.4),
            },
            maxHeight ? { maxHeight } : null,
          ]}
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10, gap: 8 }}
          showsVerticalScrollIndicator={false}
        >
          {preview.fields.map((f) => (
            <View key={f.label} accessibilityLabel={`${f.label}: ${f.value}`} style={{ gap: 2 }}>
              <T variant="captionMedium" tone="muted">
                {f.label}
              </T>
              <T variant="small" selectable>
                {f.value}
              </T>
            </View>
          ))}
        </ScrollView>
      )}
      <T variant="caption" tone="muted">
        {remember
          ? 'Allow runs this once. “Allow for this session” covers only what it names, in this chat, for up to 1 hour.'
          : 'Allow runs this once. Pocket Agent never remembers it for next time.'}
      </T>
    </View>
  );
}
