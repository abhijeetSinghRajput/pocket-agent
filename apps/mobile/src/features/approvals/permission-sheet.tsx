import { agentName, requestTarget } from '@pocket-agent/core';
import type { ApprovalDto } from '@pocket-agent/protocol';
import { ChevronUp, ShieldAlert } from 'lucide-react-native';
import { useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { CountBubble, T, tap } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { CodeBlock } from '@/ui/code-block';
import { Pip } from '@/ui/pip';
import { IntegrationDetails, IntegrationMark, IntegrationTitle } from './integration-details';
import { CountdownInline, PermissionDecision } from './parts';
import { FoldingFrame } from './question-sheet';
import {
  describeRequest,
  readableInput,
  requestPurpose,
  timeoutText,
  useCountdown,
  useDecision,
} from './shared';

/**
 * A permission request, docked at the bottom of the chat in place of the message box (like
 * Claude's questions): what the agent wants to do, exactly what will run, then Deny or Allow.
 */
export function PermissionSheet({
  approval,
  more,
  onDone,
  onCollapse,
}: {
  approval: ApprovalDto;
  /** How many other requests wait after this one. */
  more: number;
  onDone: () => void;
  /** Folded down into its bar (true) or opened again (false), so the chat can pad for it. */
  onCollapse?: (collapsed: boolean) => void;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  // Like a question, the request folds down into a bar where the message box sits, so what the
  // agent said before asking can be read first. It keeps waiting (and counting down) meanwhile.
  const [collapsed, setCollapsed] = useState(false);
  const fold = (to: boolean) => {
    tap();
    setCollapsed(to);
    onCollapse?.(to);
  };
  const { height } = useWindowDimensions();
  const left = useCountdown(approval.expiresAt);
  const expired = left <= 0;
  const decision = useDecision(approval, onDone);
  const what = describeRequest(approval.toolName, approval.preview);
  const shown = requestTarget(approval.toolName, approval.input) || readableInput(approval.input);
  const purpose = requestPurpose(approval.input);

  const name = agentName(approval.provider);
  const asks = approval.preview ? `${name} wants to use ${approval.toolName}` : `${name} wants to ${what.verb}`;
  return (
    <FoldingFrame
      testID="permission-sheet"
      kind="permission"
      collapsed={collapsed}
      onFold={fold}
      barLabel={`${asks}. Show the request`}
      bar={
        <>
          <ShieldAlert size={20} color={c.warning} strokeWidth={2.2} />
          <T variant="small" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            <T variant="smallMedium" tone="warning">
              Permission:{' '}
            </T>
            {asks}
          </T>
          {more > 0 && <CountBubble count={more + 1} />}
          <CountdownInline left={left} accent="warning" />
          <ChevronUp size={20} color={c.mutedForeground} strokeWidth={2.2} />
        </>
      }
    >
      {/* The fold handle above gives the top its room. */}
      <View style={{ paddingHorizontal: 16, paddingTop: 2, paddingBottom: 8, gap: 2 }}>
        <View
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
        >
          {/* Pip turns into a "!" for each new request, then waits with a shy face. */}
          <View key={approval.id} style={{ marginVertical: -3, marginLeft: -6, marginRight: -8 }}>
            <Pip size={32} state="alert" face="shy" />
          </View>
          <T
            variant="overline"
            tone="warning"
            numberOfLines={1}
            style={{ flex: 1, fontSize: 11.5, letterSpacing: 0.8, textTransform: 'uppercase' }}
          >
            Permission needed{more > 0 ? ` · ${more} more waiting` : ''}
          </T>
          <CountdownInline left={left} accent="warning" />
        </View>
        {approval.preview ? (
          // An MCP tool: the MCP's logo, then what it wants to use, from which MCP.
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 10 }}>
            <IntegrationMark approval={approval} size={40} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <IntegrationTitle approval={approval} />
            </View>
          </View>
        ) : (
          <>
            <T variant="heading" style={{ marginTop: 6 }}>
              {name} wants to {what.verb}
            </T>
            <T variant="small" tone="muted">
              {what.label} · {approval.toolName}
            </T>
          </>
        )}
        {purpose && (
          <T variant="small" numberOfLines={4} style={{ marginTop: 8 }}>
            {purpose}
          </T>
        )}
        {approval.preview ? (
          <View style={{ marginTop: 12 }}>
            <IntegrationDetails
              preview={approval.preview}
              remember={approval.remember}
              maxHeight={Math.round(height * 0.3)}
            />
          </View>
        ) : (
          // Exactly what will run: the decision applies to this, unchanged.
          <CodeBlock
            text={shown}
            shell={what.shell}
            maxHeight={Math.round(height * 0.3)}
            style={{ marginTop: 12 }}
          />
        )}
      </View>
      <Animated.View
        layout={layout}
        style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 + insets.bottom, gap: 12 }}
      >
        <T variant="caption" tone="muted">
          {timeoutText(approval.sessionMode)}
        </T>
        {decision.error && <Notice>{decision.error}</Notice>}
        <PermissionDecision approval={approval} decision={decision} expired={expired} />
      </Animated.View>
    </FoldingFrame>
  );
}
