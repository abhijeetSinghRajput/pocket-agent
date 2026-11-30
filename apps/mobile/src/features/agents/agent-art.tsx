import type { ProviderId } from '@pocket-agent/protocol';
import { View } from 'react-native';
import { Circle, Ellipse, G, Line, Path, Rect, Svg } from 'react-native-svg';
import { AgentLogo } from '@/features/sessions/badges';
import { useTheme } from '@/lib/theme';

/**
 * The Agents tab's empty states, drawn (sharp at any size, light and dark): Finished is a calendar
 * with a check and a clock; Sub-agents a resting laptop with the agents around it. The same
 * drawings are in the web app (apps/web/src/components/agents/agent-art.tsx).
 */

const W = 360;
const H = 240;

function usePalette() {
  const { c, dark } = useTheme();
  return dark
    ? {
        shadow: '#17171a',
        blob: '#1f1f23',
        body: '#3d3e45',
        band: '#55575f',
        ring: '#6b6d75',
        rim: '#2b2c31',
        face: '#e9e9ec',
        hand: '#26272c',
        mark: '#f4f4f5',
        screen: '#141417',
        laptop: '#4a4c54',
        base: '#5d5f67',
        faceInk: '#9fa1a8',
        tile: '#232327',
        dash: '#3a3b40',
        spark: '#8a8c93',
        accent: c.primary,
      }
    : {
        shadow: '#e1e2e6',
        blob: '#d7d9de',
        body: '#9a9ea7',
        band: '#7f838c',
        ring: '#6b6f78',
        rim: '#7f838c',
        face: '#ffffff',
        hand: '#3a3c42',
        mark: '#ffffff',
        screen: '#2a2b30',
        laptop: '#8d919a',
        base: '#a7aab2',
        faceInk: '#a6a8af',
        tile: '#ffffff',
        dash: '#c4c6cc',
        spark: '#a7aab2',
        accent: c.primary,
      };
}

/** A four-pointed sparkle centred on (x, y). */
const sparkle = (x: number, y: number, s: number) =>
  `M${x} ${y - s}Q${x} ${y} ${x + s} ${y}Q${x} ${y} ${x} ${y + s}Q${x} ${y} ${x - s} ${y}Q${x} ${y} ${x} ${y - s}Z`;

/** Finished: a calendar with a check, and a clock. */
export function FinishedArt({ width = 260 }: { width?: number }) {
  const p = usePalette();
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const a = (i * Math.PI) / 6;
    return {
      x1: 262 + Math.sin(a) * 30,
      y1: 178 - Math.cos(a) * 30,
      x2: 262 + Math.sin(a) * 34,
      y2: 178 - Math.cos(a) * 34,
    };
  });
  return (
    <Svg width={width} height={(width * H) / W} viewBox={`0 0 ${W} ${H}`} accessible={false}>
      <Ellipse cx={185} cy={214} rx={140} ry={16} fill={p.shadow} />
      <Path d="M62 178C48 150 78 128 108 138L120 204C92 208 72 198 62 178Z" fill={p.blob} />
      <G rotation={-8} origin="178, 132">
        <Rect x={96} y={66} width={166} height={136} rx={18} fill={p.body} />
        <Rect x={96} y={66} width={166} height={36} rx={18} fill={p.band} />
        <Rect x={96} y={86} width={166} height={16} fill={p.band} />
        <Rect x={128} y={50} width={14} height={34} rx={7} fill={p.ring} />
        <Rect x={216} y={50} width={14} height={34} rx={7} fill={p.ring} />
        <Path
          d="M144 146L164 166L208 120"
          fill="none"
          stroke={p.mark}
          strokeWidth={13}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </G>
      <Circle cx={262} cy={178} r={46} fill={p.rim} />
      <Circle cx={262} cy={178} r={38} fill={p.face} />
      {ticks.map((t, i) => (
        <Line key={i} {...t} stroke={p.hand} strokeWidth={i % 3 ? 1.6 : 3} strokeLinecap="round" />
      ))}
      <Line x1={262} y1={178} x2={262} y2={152} stroke={p.hand} strokeWidth={5} strokeLinecap="round" />
      <Line x1={262} y1={178} x2={281} y2={189} stroke={p.hand} strokeWidth={5} strokeLinecap="round" />
      <Circle cx={262} cy={178} r={4} fill={p.hand} />
      <Path d={sparkle(80, 58, 13)} fill={p.spark} />
      <Path d={sparkle(62, 100, 7)} fill={p.accent} />
      <G stroke={p.accent} strokeWidth={6} strokeLinecap="round">
        <Line x1={284} y1={50} x2={291} y2={36} />
        <Line x1={299} y1={66} x2={315} y2={56} />
        <Line x1={304} y1={86} x2={322} y2={86} />
      </G>
    </Svg>
  );
}

/** Where each agent sits around the laptop (its tile's centre, in the drawing's units). */
const AROUND: { provider: ProviderId; x: number; y: number }[] = [
  { provider: 'claude-code', x: 96, y: 58 },
  { provider: 'codex', x: 206, y: 34 },
  { provider: 'copilot', x: 290, y: 92 },
  { provider: 'antigravity', x: 74, y: 150 },
];
const TILE = 46;

/** Sub-agents: a resting laptop, the agents around it. */
export function SubagentsArt({ width = 260 }: { width?: number }) {
  const p = usePalette();
  const k = width / W;
  return (
    <View style={{ width, height: H * k }}>
      <Svg width={width} height={H * k} viewBox={`0 0 ${W} ${H}`} accessible={false}>
        <Ellipse cx={180} cy={212} rx={128} ry={16} fill={p.shadow} />
        <G fill="none" stroke={p.dash} strokeWidth={2.5} strokeDasharray="5 7" strokeLinecap="round">
          <Path d="M112 44C140 22 170 20 186 26" />
          <Path d="M228 36C262 40 284 60 290 70" />
          <Path d="M292 116C302 140 298 164 282 182" />
          <Path d="M62 128C56 104 66 84 80 74" />
          <Path d="M88 172C96 190 108 198 120 202" />
        </G>
        {AROUND.map((a) => (
          <Rect
            key={a.provider}
            x={a.x - TILE / 2}
            y={a.y - TILE / 2}
            width={TILE}
            height={TILE}
            rx={13}
            fill={p.tile}
          />
        ))}
        <Rect x={120} y={86} width={130} height={96} rx={12} fill={p.laptop} />
        <Rect x={130} y={96} width={110} height={74} rx={6} fill={p.screen} />
        <G fill="none" stroke={p.faceInk} strokeWidth={4} strokeLinecap="round">
          <Path d="M157 126Q166 135 175 126" />
          <Path d="M195 126Q204 135 213 126" />
          <Path d="M176 146Q185 154 194 146" />
        </G>
        <Path d="M104 182H266L259 195Q258 197 255 197H115Q112 197 111 195Z" fill={p.base} />
        <Path d={sparkle(118, 92, 6)} fill={p.spark} />
        <Path d={sparkle(258, 52, 6)} fill={p.spark} />
        <Path d={sparkle(312, 148, 7)} fill={p.spark} />
        <G stroke={p.accent} strokeWidth={6} strokeLinecap="round">
          <Line x1={268} y1={172} x2={274} y2={158} />
          <Line x1={278} y1={186} x2={292} y2={178} />
        </G>
      </Svg>
      {AROUND.map((a) => (
        <View
          key={a.provider}
          style={{
            position: 'absolute',
            left: (a.x - TILE / 2) * k,
            top: (a.y - TILE / 2) * k,
            width: TILE * k,
            height: TILE * k,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <AgentLogo provider={a.provider} size={Math.round(26 * k)} />
        </View>
      ))}
    </View>
  );
}
