import { canSetPolicy, policyChoices } from '@pocket-agent/core';
import type {
  IntegrationMirror,
  IntegrationToolMirror,
  ToolPolicyValue,
} from '@pocket-agent/protocol';
import { Check, ChevronRight, Wrench, X } from 'lucide-react-native';
import { useState } from 'react';
import { ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { Chip } from '@/features/integrations/parts';
import { radius, useTheme } from '@/lib/theme';
import { Card, Divider, IconButton, Press, T } from '@/ui/core';
import { EmptyState } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';

const POLICIES = ['allow', 'ask', 'off'] as const;
const POLICY = {
  allow: { status: 'Always', title: 'Always allow', description: 'Run without asking each time.' },
  ask: { status: 'Ask', title: 'Needs approval', description: 'Ask for your approval before running.' },
  off: { status: 'Blocked', title: 'Blocked', description: 'Turn off access to this tool.' },
} satisfies Record<ToolPolicyValue, { status: string; title: string; description: string }>;

function toolTitle(tool: IntegrationToolMirror) {
  return tool.title || tool.name;
}

export function ToolPermissions({
  integration,
  disabled,
  onChange,
}: {
  integration: IntegrationMirror;
  disabled: boolean;
  onChange: (tools: Record<string, ToolPolicyValue>) => void;
}) {
  const { c } = useTheme();
  const { height } = useWindowDimensions();
  const [target, setTarget] = useState<{ kind: 'all' } | { kind: 'tool'; name: string } | null>(
    null,
  );
  const tools = [...integration.tools].sort((a, b) => toolTitle(a).localeCompare(toolTitle(b)));
  const selectedTool =
    target?.kind === 'tool' ? tools.find((tool) => tool.name === target.name) : undefined;

  if (!tools.length) {
    return (
      <EmptyState
        icon={Wrench}
        title="No tools listed yet"
        body="Open Connector details and test the connection to list its tools."
      />
    );
  }

  const firstPolicy = tools[0]?.policy;
  const allPolicy = tools.every((tool) => tool.policy === firstPolicy) ? firstPolicy : undefined;
  const bulk = target?.kind === 'all';
  const selectedPolicy = bulk ? allPolicy : selectedTool?.policy;
  const hasSensitiveTools = tools.some((tool) => tool.sensitive);
  const choices = selectedTool
    ? policyChoices(selectedTool)
    : POLICIES.filter((policy) => tools.some((tool) => canSetPolicy(tool, policy)));
  const close = () => setTarget(null);
  const change = (policy: ToolPolicyValue) => {
    const changes = Object.fromEntries(
      (selectedTool ? [selectedTool] : tools)
        .filter((tool) => tool.policy !== policy && canSetPolicy(tool, policy))
        .map((tool) => [tool.name, policy] as const),
    );
    if (Object.keys(changes).length) onChange(changes);
    close();
  };

  return (
    <View style={{ gap: 10 }}>
      <Card>
        <Press
          accessibilityRole="button"
          accessibilityLabel={`Set all tools, ${allPolicy ? POLICY[allPolicy].title : 'Custom'}`}
          disabled={disabled}
          onPress={() => setTarget({ kind: 'all' })}
          style={styles.row}
        >
          <T variant="bodyMedium" style={styles.label}>
            Set all tools
          </T>
          <T variant="smallMedium" tone={allPolicy ? 'primary' : 'muted'}>
            {allPolicy ? POLICY[allPolicy].status : 'Custom'}
          </T>
          <ChevronRight size={16} color={c.mutedForeground} />
        </Press>
      </Card>

      <Card style={{ overflow: 'hidden' }}>
        {tools.map((tool, index) => (
          <View key={tool.name}>
            {index > 0 && <Divider inset={54} />}
            <Press
              accessibilityRole="button"
              accessibilityLabel={`${toolTitle(tool)}, ${POLICY[tool.policy].title}`}
              disabled={disabled}
              testID="tool-row"
              onPress={() => setTarget({ kind: 'tool', name: tool.name })}
              style={styles.row}
            >
              <ConnectorIcon integration={integration} size={28} />
              <T variant="body" style={styles.label}>
                {toolTitle(tool)}
              </T>
              <T variant="smallMedium" tone="primary">
                {POLICY[tool.policy].status}
              </T>
              <ChevronRight size={16} color={c.primary} />
            </Press>
          </View>
        ))}
      </Card>

      <Sheet open={bulk || Boolean(selectedTool)} onClose={close}>
        <View style={styles.sheetHeader}>
          <ConnectorIcon integration={integration} size={34} />
          <T variant="heading" accessibilityRole="header" style={styles.label}>
            {selectedTool ? toolTitle(selectedTool) : 'Set all tools'}
          </T>
          <IconButton icon={X} label="Close tool permissions" filled onPress={close} />
        </View>
        <ScrollView style={{ maxHeight: height * 0.58 }} showsVerticalScrollIndicator>
          {selectedTool?.description && (
            <T tone="muted" style={styles.description}>
              {selectedTool.description}
            </T>
          )}
          {(selectedTool?.changed || selectedTool?.sensitive) && (
            <View style={styles.chips}>
              {selectedTool.changed && <Chip label="Changed — reset to Ask" tone="warning" />}
              {selectedTool.sensitive && <Chip label="Approval required for this tool" />}
            </View>
          )}
          {choices.map((policy) => {
            const selected = policy === selectedPolicy;
            const tone = selected ? 'primary' : 'default';
            return (
              <Press
                key={policy}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                disabled={disabled}
                onPress={() => change(policy)}
                style={[styles.choice, { backgroundColor: selected ? c.accent : c.popover }]}
              >
                <View style={styles.label}>
                  <T variant="bodyMedium" tone={tone}>
                    {POLICY[policy].title}
                  </T>
                  <T variant="small" tone="muted">
                    {bulk && policy === 'allow' && hasSensitiveTools
                      ? 'Applies to tools that can run without approval.'
                      : bulk && policy === 'off'
                        ? 'Turn off access to all tools.'
                        : POLICY[policy].description}
                  </T>
                </View>
                {selected && <Check size={20} color={c.primary} />}
              </Press>
            );
          })}
        </ScrollView>
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  label: { flex: 1, minWidth: 0 },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 6,
    marginBottom: 12,
  },
  description: { marginBottom: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 12 },
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: radius.lg,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 4,
  },
});
