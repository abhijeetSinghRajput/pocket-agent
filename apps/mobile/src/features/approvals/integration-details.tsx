import type { IntegrationPreview } from '@pocket-agent/protocol';
import { ScrollView, StyleSheet, View } from 'react-native';
import { alpha, radius, useTheme } from '@/lib/theme';
import { Badge, T } from '@/ui/core';

/**
 * What an integration action does (an MCP tool through Pocket Agent's gateway): the server's own
 * question when it asked, and for email the To / Subject / start of the body. Integration
 * approvals are Allow once / Deny only.
 */
export function IntegrationDetails({
  preview,
  maxHeight,
}: {
  preview: IntegrationPreview;
  maxHeight?: number;
}) {
  const { c } = useTheme();
  return (
    <View testID="integration-details" style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
        <Badge label={preview.integrationName} />
        {preview.sensitive && <Badge label="Sensitive action" tone="warning" dot />}
      </View>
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
        Allow runs this once. Pocket Agent never remembers it for next time.
      </T>
    </View>
  );
}
