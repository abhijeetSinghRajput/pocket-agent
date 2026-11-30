import { Circle, G, Path, Rect, Svg } from 'react-native-svg';
import { useTheme } from '@/lib/theme';

/**
 * The Archives empty state's picture: a list of chats, a dashed arrow, and the archive box they go
 * into. Drawn here (not a bitmap) so it is sharp at any size and follows light and dark. The same
 * drawing is in the web app (apps/web/src/components/agents/archive-art.tsx).
 */
export function ArchiveArt({ width = 260 }: { width?: number }) {
  const { c, dark } = useTheme();
  const p = dark
    ? { card: '#26272b', shape: '#46474d', back: '#2f3138', box: '#55575e', lid: '#6a6c73', icon: '#f4f4f5' }
    : { card: '#e3e4e8', shape: '#c8cad0', back: '#8e9199', box: '#a7aab2', lid: '#bbbec5', icon: '#ffffff' };
  return (
    <Svg width={width} height={(width * 421) / 775} viewBox="0 0 775 421" accessible={false}>
      {/* The chat list: two chats, each an avatar and two lines. */}
      <Rect x={32} y={73} width={396} height={275} rx={40} fill={p.card} />
      <Circle cx={117} cy={152} r={36} fill={p.shape} />
      <Rect x={182} y={120} width={186} height={22} rx={11} fill={p.shape} />
      <Rect x={182} y={163} width={151} height={22} rx={11} fill={p.shape} opacity={0.85} />
      <Circle cx={117} cy={270} r={36} fill={p.shape} />
      <Rect x={182} y={238} width={186} height={22} rx={11} fill={p.shape} />
      <Rect x={182} y={280} width={96} height={21} rx={10.5} fill={p.shape} opacity={0.85} />

      {/* Into the archive. */}
      <Path
        d="M428 128 C 478 106, 545 118, 569 178"
        fill="none"
        stroke={c.primary}
        strokeWidth={5}
        strokeLinecap="round"
        strokeDasharray="12 9"
      />
      <Path
        d="M556 177 L 571 191 L 580 172"
        fill="none"
        stroke={c.primary}
        strokeWidth={5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* The archive box, a chat (the blue card) going in. */}
      <Path d="M598 222 C 600 206, 612 198, 628 198 L 660 198 L 660 222 Z" fill={p.back} />
      <G rotation={20} origin="667, 196">
        <Rect x={631} y={170} width={72} height={52} rx={9} fill="#1c7fb0" />
        <Rect x={638} y={177} width={58} height={38} rx={6} fill="#13618a" opacity={0.55} />
      </G>
      <Rect x={567} y={220} width={174} height={138} rx={12} fill={p.box} />
      <Rect x={567} y={220} width={174} height={26} rx={12} fill={p.lid} />
      <Rect x={567} y={234} width={174} height={12} fill={p.lid} />

      {/* The archive mark on its front. */}
      <Rect x={625} y={268} width={57} height={62} rx={9} fill={p.icon} />
      <Rect x={625} y={283} width={57} height={3} fill={p.box} opacity={0.5} />
      <Path d="M653.5 296 V 316 M643.5 306 H 663.5" stroke="#2a2b30" strokeWidth={6} strokeLinecap="round" />
    </Svg>
  );
}
