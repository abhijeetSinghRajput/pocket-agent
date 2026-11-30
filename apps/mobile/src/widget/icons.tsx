// Not compiled by the React Compiler: the widget library calls these components as plain
// functions, outside React, so the compiler's memo hooks would crash and the widget stay blank.
'use no memo';

import type { ProviderId } from '@pocket-agent/protocol';
import { FlexWidget, ImageWidget, SvgWidget } from 'react-native-android-widget';
import { AGENT_LOGOS } from '@/features/sessions/badges';

/**
 * The agents' own marks for the home-screen widgets: the same logos as the app's (AGENT_LOGOS),
 * written out as SVG text, which is what a widget can draw. Antigravity's is a picture.
 */

const esc = (s: string) => s.replace(/"/g, '&quot;');

/** The colour a one-colour mark is drawn in (its light ink on dark, or on its own tile). */
function ink(provider: ProviderId, dark: boolean): string {
  const l = AGENT_LOGOS[provider];
  return (dark || l.tile) && l.darkHex ? l.darkHex : l.hex;
}

/** An agent's mark as SVG text, `size` pixels square. */
export function agentIconSvg(provider: ProviderId, dark: boolean, size: number): string {
  const l = AGENT_LOGOS[provider];
  const box = l.viewBox ?? '0 0 24 24';
  const rule = l.evenOdd ? 'evenodd' : 'nonzero';
  let defs = '';
  let body: string;
  if (l.layers) {
    const parts = l.path.split(/(?=M)/);
    defs = l.layers
      .map(
        (layer, i) =>
          `<linearGradient id="g${i}" x1="0" y1="${layer.y1}" x2="0" y2="${layer.y2}" gradientUnits="userSpaceOnUse">${layer.stops
            .map(([at, c]) => `<stop offset="${at}" stop-color="${c}"/>`)
            .join('')}</linearGradient>`,
      )
      .join('');
    body = l.layers
      .map((layer, i) => {
        const d = typeof layer.part === 'number' ? parts[layer.part] : layer.part;
        return `<path d="${esc(d ?? '')}" fill="url(#g${i})" fill-rule="${layer.evenOdd ? 'evenodd' : 'nonzero'}"/>`;
      })
      .join('');
  } else if (l.gradient) {
    defs = `<linearGradient id="g" x1="12" y1="0" x2="12" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${l.gradient[0]}"/><stop offset="0.5" stop-color="${l.gradient[1]}"/><stop offset="1" stop-color="${l.gradient[2]}"/></linearGradient>`;
    body = `<path d="${esc(l.path)}" fill="url(#g)" fill-rule="${rule}"/>`;
  } else {
    body = `<path d="${esc(l.path)}" fill="${ink(provider, dark)}" fill-rule="${rule}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${box}">${defs ? `<defs>${defs}</defs>` : ''}${body}</svg>`;
}

/** "#D97757" → its colour at 14%, as the app's avatars tint it. */
function tint(hex: string): `rgba(${number}, ${number}, ${number}, ${number})` {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.14)`;
}

/**
 * An agent's mark on its round backdrop, as in the app's chat list: its own tile (Cursor's black),
 * or a light tint of its colour.
 */
export function AgentIcon({
  provider,
  dark,
  size = 26,
}: {
  provider: ProviderId;
  dark: boolean;
  size?: number;
}) {
  const l = AGENT_LOGOS[provider];
  const mark = Math.round(size * 0.6);
  const backdrop = l.tile ? (l.tile as `#${string}`) : tint(ink(provider, dark));
  return (
    <FlexWidget
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: backdrop,
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      {l.image !== undefined ? (
        <ImageWidget image={l.image as never} imageWidth={mark} imageHeight={mark} />
      ) : (
        <SvgWidget svg={agentIconSvg(provider, dark, mark)} style={{ width: mark, height: mark }} />
      )}
    </FlexWidget>
  );
}
