// Not compiled by the React Compiler: the widget library calls these components as plain
// functions, outside React, so the compiler's memo hooks would crash and the widget stay blank.
'use no memo';

import { chatListTime } from '@pocket-agent/core';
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
 * The home-screen chats widget, laid out like a messenger's: your chats with any agent that are
 * still going, what needs you first (a request waiting for your OK, with its count), then what is
 * working, then what waits for your next message. Tapping a chat opens it.
 */

const HEADING = 'Chats';

/** What a chat's second line says, and in which colour: its state while it needs you or works, else its last message. */
function line(c: ActivityChat, p: Palette): { text: string; color: Palette['fg'] } {
  if (c.status === 'WaitingForPermission') return { text: 'needs your OK', color: p.warning };
  if (c.status === 'Running') return { text: 'working…', color: p.primary };
  if (c.status === 'Starting') return { text: 'starting…', color: p.primary };
  if (c.status === 'Disconnected') return { text: 'PC offline', color: p.muted };
  return { text: c.task || c.text || 'Waiting for your next message', color: p.muted };
}

/** One chat, as a messenger lists it: the agent's mark, the chat's name and time, its last line and a count. */
function Row({ c, p, now, last }: { c: ActivityChat; p: Palette; now: number; last: boolean }) {
  const l = line(c, p);
  const waiting = c.waiting ?? 0;
  return (
    <FlexWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri: `pocketagent://chat/${c.id}` }}
      accessibilityLabel={`${c.project}, ${c.agent}: ${l.text}.${waiting ? ` ${waiting} waiting for your OK.` : ''} Opens the chat.`}
      style={{ width: 'match_parent', flexDirection: 'row', alignItems: 'center', height: 58 }}
    >
      <AgentIcon provider={c.provider} dark={p.dark} size={42} />
      <FlexWidget style={{ flex: 1, height: 58, flexDirection: 'column', marginLeft: 12 }}>
        <FlexWidget
          style={{ flex: 1, width: 'match_parent', flexDirection: 'column', justifyContent: 'center' }}
        >
          <FlexWidget style={{ width: 'match_parent', flexDirection: 'row', alignItems: 'center' }}>
            <FlexWidget style={{ flex: 1 }}>
              <TextWidget
                text={c.project}
                style={{ fontSize: 15, fontFamily: SEMIBOLD, color: p.fg }}
                maxLines={1}
                truncate="END"
              />
            </FlexWidget>
            <TextWidget
              text={chatListTime(c.at, now)}
              style={{
                fontSize: 12,
                fontFamily: REGULAR,
                color: waiting ? p.warning : p.muted,
                marginLeft: 8,
              }}
              maxLines={1}
            />
          </FlexWidget>
          <FlexWidget
            style={{ width: 'match_parent', flexDirection: 'row', alignItems: 'center', marginTop: 3 }}
          >
            <FlexWidget style={{ flex: 1 }}>
              <TextWidget
                text={l.text}
                style={{ fontSize: 13, fontFamily: REGULAR, color: l.color }}
                maxLines={1}
                truncate="END"
              />
            </FlexWidget>
            {waiting > 0 ? (
              <FlexWidget
                style={{
                  height: 20,
                  paddingHorizontal: 7,
                  borderRadius: 10,
                  backgroundColor: p.warning,
                  justifyContent: 'center',
                  alignItems: 'center',
                  marginLeft: 8,
                }}
              >
                <TextWidget
                  text={String(waiting)}
                  style={{ fontSize: 11, fontFamily: SEMIBOLD, color: '#000000' }}
                  maxLines={1}
                />
              </FlexWidget>
            ) : null}
          </FlexWidget>
        </FlexWidget>
        {/* A hairline under the text, as between a messenger's chats (not under the last). */}
        <FlexWidget
          style={{ width: 'match_parent', height: 1, backgroundColor: last ? '#00000000' : p.track }}
        />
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
  const room = Math.max(2, Math.min(a.chats.length, Math.floor(((height || 210) - 76) / 58)));
  return (
    <Frame p={p} label={HEADING}>
      <Header p={p} refreshing={refreshing} title={HEADING} />
      {a.chats.length ? (
        <FlexWidget style={{ width: 'match_parent', flexDirection: 'column', marginTop: 4 }}>
          {a.chats.slice(0, room).map((c, i) => (
            <Row key={c.id} c={c} p={p} now={now} last={i === Math.min(room, a.chats.length) - 1} />
          ))}
        </FlexWidget>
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
