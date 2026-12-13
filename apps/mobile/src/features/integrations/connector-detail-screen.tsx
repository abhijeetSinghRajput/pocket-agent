import type { ConnectorDetail } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ArrowLeft, BadgeCheck, Mail } from 'lucide-react-native';
import { useState } from 'react';
import { Linking, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Markdown } from '@/features/chat/markdown';
import { connectedTo, useConnectEntry } from '@/features/integrations/add-connector';
import { EntryIcon } from '@/features/integrations/browse-connectors-screen';
import { Group, Row } from '@/features/integrations/detail-rows';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Command } from '@/features/integrations/parts';
import { useConnectorDetail } from '@/lib/connector-directory';
import { useIntegrations } from '@/lib/integrations';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Badge, Button, IconButton, T, tap } from '@/ui/core';
import { CopyIconButton } from '@/ui/copy';
import { Notice, Skeleton } from '@/ui/feedback';
import { GroupTile } from '@/ui/group-tile';
import { Sheet } from '@/ui/sheet';

const SIGN_IN: Record<ConnectorDetail['signIn'], string> = {
  required: 'Required',
  optional: 'Optional',
  none: 'Not needed',
  unknown: 'Unknown',
};

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "2025-11-12" → "November 2025". */
const monthYear = (date: string) =>
  `${MONTHS[Number(date.slice(5, 7)) - 1] ?? ''} ${date.slice(0, 4)}`.trim();

/** Opens a publisher's link: only https pages and mailto addresses (the server sends no others). */
function openLink(url: string) {
  if (!/^(https:\/\/|mailto:)/i.test(url)) return;
  tap();
  void Linking.openURL(url).catch(() => undefined);
}

/**
 * A Browse entry's detail page (as in Claude's directory): what it is and does, who publishes it, how it signs in,
 * its address and tools, and the one button that connects it (or opens it when this PC already has it). The
 * publisher's words come from the public connector directory through our API; links open only when tapped.
 */
export function ConnectorDetailScreen({ deviceId, entryId }: { deviceId: string; entryId: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const query = useConnectorDetail(deviceId, entryId);
  const integrations = useIntegrations(deviceId);
  const view = integrations.state.data;
  const blocked = view ? changesBlocked(view) : null;
  const { connect, pending, error, pcOnly, closePcOnly } = useConnectEntry(deviceId, view, blocked);
  const [toolsOpen, setToolsOpen] = useState(false);

  const detail = query.data;
  const entry = detail?.entry;
  const connected = entry ? !!connectedTo(entry, view) : false;
  const url = entry?.remote?.url;

  const action = !entry
    ? null
    : connected
      ? 'Open'
      : entry.access === 'pc_only'
        ? 'Set up on the PC'
        : pending === entry.id
          ? 'Connecting…'
          : 'Connect';

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + 8,
          paddingHorizontal: 16,
          paddingBottom: insets.bottom + 104,
          gap: 16,
        }}
      >
        <View style={{ flexDirection: 'row' }}>
          <IconButton
            icon={ArrowLeft}
            label="Back"
            tone="default"
            filled
            size={40}
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          />
        </View>
        <T variant="title" accessibilityRole="header">
          Connector details
        </T>

        {query.isPending && (
          <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
            <Skeleton height={56} round={radius.xl} />
            <Skeleton height={160} round={radius.xl} />
            <Skeleton height={240} round={radius.xl} />
          </View>
        )}
        {query.isError && <Notice>{(query.error as Error).message}</Notice>}

        {detail && entry && (
          <>
            <View style={{ flexDirection: 'row', gap: 14 }}>
              <EntryIcon entry={entry} size={40} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <T variant="heading" style={{ flexShrink: 1, fontFamily: fonts.regular }}>
                    {entry.title}
                  </T>
                  {entry.source === 'verified' && (
                    <BadgeCheck
                      size={16}
                      color={c.mutedForeground}
                      accessibilityLabel="Verified by Pocket Agent"
                    />
                  )}
                  {connected && <Badge label="Connected" />}
                </View>
                {!!(detail.summary || entry.description) && (
                  <T variant="small" tone="muted">
                    {detail.summary || entry.description}
                  </T>
                )}
              </View>
            </View>

            {!!detail.about && (
              <GroupTile first last style={{ padding: 16 }}>
                <Markdown text={detail.about} contained />
              </GroupTile>
            )}

            <Group title="DETAILS">
              {entry.publisher || detail.publisherUrl ? (
                <Row
                  key="author"
                  title="Author"
                  right={
                    <T variant="body" tone="muted" numberOfLines={1} style={{ maxWidth: 180 }}>
                      {entry.publisher ?? 'Website'}
                    </T>
                  }
                  {...(detail.publisherUrl
                    ? { onPress: () => openLink(detail.publisherUrl!), link: true }
                    : {})}
                />
              ) : null}
              {detail.categories.length > 0 ? (
                <Row
                  key="categories"
                  title="Categories"
                  subtitle={detail.categories.map((x) => x.name).join(', ')}
                />
              ) : null}
              {entry.interactive ? (
                <Row
                  key="capabilities"
                  title="Capabilities"
                  right={
                    <T variant="body" tone="muted">
                      In-chat UI
                    </T>
                  }
                />
              ) : null}
              <Row
                key="sign-in"
                title="Sign-in"
                right={
                  <T variant="body" tone="muted">
                    {SIGN_IN[detail.signIn]}
                  </T>
                }
              />
              {url ? (
                <Row
                  key="url"
                  title="Connector URL"
                  subtitle={url}
                  mono
                  right={<CopyIconButton value={url} label="Copy connector URL" size={32} />}
                />
              ) : null}
              {detail.added ? (
                <Row
                  key="added"
                  title="Added"
                  right={
                    <T variant="body" tone="muted">
                      {monthYear(detail.added)}
                    </T>
                  }
                />
              ) : null}
              {detail.links.documentation ? (
                <Row
                  key="docs"
                  title="Documentation"
                  link
                  onPress={() => openLink(detail.links.documentation!)}
                />
              ) : null}
              {detail.links.support ? (
                detail.links.support.startsWith('mailto:') ? (
                  <Row
                    key="support"
                    title="Support"
                    plain
                    right={<Mail size={16} color={c.mutedForeground} />}
                    onPress={() => openLink(detail.links.support!)}
                  />
                ) : (
                  <Row key="support" title="Support" link onPress={() => openLink(detail.links.support!)} />
                )
              ) : null}
              {detail.links.privacy ? (
                <Row
                  key="privacy"
                  title="Privacy policy"
                  link
                  onPress={() => openLink(detail.links.privacy!)}
                />
              ) : null}
            </Group>

            {detail.tools.length > 0 && (
              <Group>
                <Row
                  key="tools"
                  title="Tools"
                  right={
                    <T variant="body" tone="muted">
                      {detail.tools.length}
                    </T>
                  }
                  onPress={() => setToolsOpen(true)}
                  testID="connector-tools"
                />
              </Group>
            )}
            {error && <Notice>{error}</Notice>}
          </>
        )}
      </ScrollView>

      {entry && action && (
        // The one action stays in reach at the bottom, as in Claude's page.
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: insets.bottom + 12,
            backgroundColor: c.background,
          }}
        >
          <Button
            label={action}
            full
            variant={connected ? 'secondary' : 'primary'}
            loading={pending === entry.id}
            disabled={!!pending}
            onPress={() => void connect(entry)}
            testID="connector-connect"
          />
        </View>
      )}

      <Sheet
        open={toolsOpen}
        onClose={() => setToolsOpen(false)}
        title={`Tools · ${detail?.tools.length ?? 0}`}
      >
        <ScrollView style={{ maxHeight: 460 }} contentContainerStyle={{ paddingBottom: 8 }}>
          <T variant="small" tone="muted" style={{ marginBottom: 8 }}>
            {connected
              ? 'Set what each tool may do on its connector screen.'
              : 'As the publisher lists them. Once connected, each tool asks before it acts until you allow it.'}
          </T>
          {detail?.tools.map((t) => (
            <T key={t} variant="mono" style={{ fontSize: 13, lineHeight: 26 }} selectable>
              {t}
            </T>
          ))}
        </ScrollView>
      </Sheet>

      <Sheet open={!!pcOnly} onClose={closePcOnly} title={pcOnly?.title}>
        {pcOnly?.pc && (
          <View style={{ gap: 8 }}>
            <T variant="small" tone="muted">{`${pcOnly.title} is set up on the PC itself. Run there:`}</T>
            <Command>{pcOnly.pc.command}</Command>
          </View>
        )}
      </Sheet>
    </View>
  );
}
