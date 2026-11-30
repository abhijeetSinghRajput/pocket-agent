// Not compiled by the React Compiler: the widget library calls these components as plain
// functions, outside React, so the compiler's memo hooks would crash and the widget stay blank.
'use no memo';

import { FlexWidget, TextWidget } from 'react-native-android-widget';
import type { ActivityChat, WidgetActivity } from '@/widget/data';
import { AgentIcon } from '@/widget/icons';
import {
  DARK,
  Frame,
  Header,
  LIGHT,
  MEDIUM,
  Message,
  REGULAR,
  SEMIBOLD,
  updatedText,
  type Palette,
} from '@/widget/usage-widget';

/**
 * The home-screen activity widget: your chats with any agent that are still going, what needs you
 * first (a request waiting for your OK), then what is working, then what waits for your next
 * message. Tapping a chat opens it; the approvals line opens Alerts.
 */

const HEADING = 'Activity';

/** The colour of a chat's state: needs you (warning), working (accent), waiting for you (success). */
function dot(c: ActivityChat, p: Palette) {
  if (c.status === 'WaitingForPermission') return p.warning;
  if (c.status === 'Running' || c.status === 'Starting') return p.primary;
  if (c.status === 'WaitingForInput') return p.success;
  return p.muted;
}

function Row({ c, p }: { c: ActivityChat; p: Palette }) {
  return (
    <FlexWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri: `pocketagent://chat/${c.id}` }}
      accessibilityLabel={`${c.agent} in ${c.project}: ${c.text}. Opens the chat.`}
      style={{ width: 'match_parent', flexDirection: 'row', alignItems: 'center', marginTop: 10 }}
    >
      <AgentIcon provider={c.provider} dark={p.dark} size={30} />
      <FlexWidget style={{ flex: 1, flexDirection: 'column', marginLeft: 10 }}>
        <TextWidget
          text={`${c.agent} · ${c.project}`}
          style={{ fontSize: 13, fontFamily: SEMIBOLD, color: p.fg }}
          maxLines={1}
          truncate="END"
        />
        <FlexWidget style={{ flexDirection: 'row', alignItems: 'center', marginTop: 1 }}>
          <FlexWidget
            style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: dot(c, p), marginRight: 6 }}
          />
          <TextWidget
            text={c.text}
            style={{ fontSize: 12, fontFamily: REGULAR, color: p.muted }}
            maxLines={1}
            truncate="END"
          />
        </FlexWidget>
      </FlexWidget>
    </FlexWidget>
  );
}

function Activity({
  a,
  p,
  now,
  refreshing,
  height,
}: {
  a: WidgetActivity | null;
  p: Palette;
  now: number;
  refreshing: boolean;
  height: number;
}) {
  if (!a) {
    return (
      <Message
        p={p}
        heading={HEADING}
        refreshing={refreshing}
        title="Loading…"
        body="Your chats show here."
      />
    );
  }
  if (a.state === 'signed-out') {
    return (
      <Message
        p={p}
        heading={HEADING}
        refreshing={refreshing}
        title="Not signed in"
        body="Open Pocket Agent and sign in."
      />
    );
  }
  // As many chats as the widget's height has room for.
  const room = Math.max(2, Math.min(a.chats.length, Math.floor(((height || 210) - 90) / 44)));
  return (
    <Frame p={p} label={HEADING}>
      <Header p={p} refreshing={refreshing} title={HEADING} />
      {a.approvals > 0 ? (
        <FlexWidget
          clickAction="OPEN_URI"
          clickActionData={{ uri: 'pocketagent://alerts' }}
          accessibilityLabel={`${a.approvals} waiting for your OK. Opens Alerts.`}
          style={{
            width: 'match_parent',
            marginTop: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 10,
            backgroundColor: p.track,
            flexDirection: 'row',
            alignItems: 'center',
          }}
        >
          <TextWidget
            text={`${a.approvals} waiting for your OK`}
            style={{ fontSize: 12, fontFamily: MEDIUM, color: p.warning }}
            maxLines={1}
          />
        </FlexWidget>
      ) : null}
      {a.chats.length ? (
        a.chats.slice(0, room).map((c) => <Row key={c.id} c={c} p={p} />)
      ) : (
        <FlexWidget style={{ width: 'match_parent', flexDirection: 'column', marginTop: 12 }}>
          <TextWidget
            text="Nothing running"
            style={{ fontSize: 14, fontFamily: SEMIBOLD, color: p.fg }}
            maxLines={1}
          />
          <TextWidget
            text="Chats with any agent show here while they work."
            style={{ fontSize: 12, fontFamily: REGULAR, color: p.muted, marginTop: 2 }}
            maxLines={2}
          />
        </FlexWidget>
      )}
      <FlexWidget style={{ flex: 1 }} />
      <FlexWidget style={{ width: 'match_parent', flexDirection: 'row', justifyContent: 'space-between' }}>
        <TextWidget
          text={a.chats.length > room ? `+${a.chats.length - room} more` : ''}
          style={{ fontSize: 11, fontFamily: REGULAR, color: p.muted }}
          maxLines={1}
        />
        <TextWidget
          text={refreshing ? 'Updating…' : updatedText(a.updatedAt, now)}
          style={{
            fontSize: 11,
            fontFamily: refreshing ? MEDIUM : REGULAR,
            color: refreshing ? p.primary : p.muted,
          }}
          maxLines={1}
        />
      </FlexWidget>
    </Frame>
  );
}

/** Light and dark versions; Android shows the one that matches the system theme. */
export function activityWidget(
  a: WidgetActivity | null,
  {
    height = 0,
    now = Date.now(),
    refreshing = false,
  }: { height?: number; now?: number; refreshing?: boolean } = {},
) {
  const props = { a, now, refreshing, height };
  return {
    light: <Activity {...props} p={LIGHT} />,
    dark: <Activity {...props} p={DARK} />,
  };
}
