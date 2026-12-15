import { LinearGradient } from 'expo-linear-gradient';
import { useId } from 'react';
import { StyleSheet, View } from 'react-native';
import { Defs, RadialGradient, Rect, Stop, Svg } from 'react-native-svg';
import { alpha, useTheme } from '@/lib/theme';

/**
 * The glossy finish on a surface, as in the premium dark cards: light falling on its top half (a
 * sheen), a warm glow of the brand colour from above, and a thin lit edge along the top. It is a
 * layer that ignores touches, drawn behind the content; the surface around it must clip it
 * (`overflow: 'hidden'`) and give it its corner radius.
 *
 * - `sheen`: the light on the top half only (badges, avatars, list rows: cheap, no SVG).
 * - `glow`: adds the brand glow from the top (cards, sheets, menus).
 * - `edge`: adds the lit line along the top edge.
 */
export function Gloss({
  glow = false,
  edge = false,
  strength = 1,
  tint,
}: {
  glow?: boolean;
  edge?: boolean;
  /** 0–1.5: how strong the light is (a small chip wants less). */
  strength?: number;
  /** The glow's colour (the brand colour by default). */
  tint?: string;
}) {
  const { c, dark } = useTheme();
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const warm = tint ?? c.primary;
  // On a light surface white barely shows, so light mode leans on the warm glow and a softer sheen.
  const sheenTop = dark ? 0.05 * strength : 0.35 * strength;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {glow && (
        <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
          <Defs>
            <RadialGradient id={`g${id}`} cx="50%" cy="0%" rx="70%" ry="95%" fx="50%" fy="0%">
              <Stop offset="0" stopColor={warm} stopOpacity={(dark ? 0.14 : 0.07) * strength} />
              <Stop offset="0.55" stopColor={warm} stopOpacity={(dark ? 0.035 : 0.015) * strength} />
              <Stop offset="1" stopColor={warm} stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill={`url(#g${id})`} />
        </Svg>
      )}
      <LinearGradient
        colors={[`rgba(255,255,255,${sheenTop})`, 'rgba(255,255,255,0)']}
        start={{ x: 0.2, y: 0 }}
        end={{ x: 0.5, y: 0.6 }}
        style={StyleSheet.absoluteFill}
      />
      {edge && (
        <LinearGradient
          colors={[alpha(warm, 0), alpha(warm, dark ? 0.5 : 0.35), alpha(warm, 0)]}
          start={{ x: 0.12, y: 0 }}
          end={{ x: 0.88, y: 0 }}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 1.25 }}
        />
      )}
    </View>
  );
}

/** The thin bright rim around a glossy surface (lighter than the surface, as glass catches light). */
export function glossBorder(dark: boolean): { borderWidth: number; borderColor: string } {
  return {
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderColor: dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)',
  };
}
