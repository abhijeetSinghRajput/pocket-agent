import { useColorScheme } from 'react-native';
import { useThemePreference } from '@/lib/appearance';

/**
 * Design tokens, the same ones as the web app (apps/web/src/app/globals.css) converted to sRGB:
 * neutral surfaces, one accent, semantic status colours.
 */
const light = {
  background: '#eff0f3',
  /** Behind a conversation. */
  chatBackground: '#eff0f3',
  /** A card in a conversation (questions, code, the message box). */
  chatCard: '#ffffff',
  foreground: '#151619',
  card: '#ffffff',
  popover: '#ffffff',
  primary: '#c64200',
  primaryForeground: '#fcfcfc',
  secondary: '#eaebee',
  secondaryForeground: '#202225',
  muted: '#eaebee',
  /** Behind `inline code` in chat text. */
  codeInline: '#e3e4e8',
  mutedForeground: '#616369',
  accent: '#ffeee2',
  accentForeground: '#6f2a00',
  destructive: '#d02b31',
  border: '#e2e3e6',
  input: '#e2e3e6',
  success: '#1c985a',
  warning: '#da950b',
  bar: '#f9fafb',
  // Your own messages: a soft tint of the brand, not the full orange.
  bubbleOut: '#fdf1eb',
  bubbleOutForeground: '#1c1917',
  bubbleOutLink: '#9a3d0a',
  bubbleMeta: '#645048',
  toolLink: '#0465af',
  /** Links in text (chat replies, reports): blue in both themes, like the web. */
  link: '#0969da',
  /** Pip, the mascot: the brand orange (its clay light and shade are derived from it). */
  mascot: '#ee6a1b',
  code: '#f6f7f9',
  /** Behind a sheet: dim enough that the screen under it reads as out of play. */
  overlay: 'rgba(10, 10, 12, 0.66)',
  hlKeyword: '#cf222e',
  hlString: '#0a3069',
  hlTitle: '#8250df',
  hlNumber: '#0550ae',
  hlComment: '#6e7781',
  hlBuiltin: '#953800',
  hlAdd: '#116329',
  hlDel: '#82071e',
};

const dark: typeof light = {
  // The phone's own dark settings look: pure black, flat #202020 cards, grey secondary text.
  background: '#000000',
  // The conversation itself sits on a softer dark: pure black under long text was too harsh.
  chatBackground: '#1a1a19',
  // A step lighter than the softer chat background, so cards still stand out on it.
  chatCard: '#2a2a28',
  foreground: '#f2f2f2',
  card: '#202020',
  popover: '#262626',
  primary: '#f67f2f',
  primaryForeground: '#0a0a0a',
  secondary: '#2e2e2e',
  secondaryForeground: '#e6e6e6',
  muted: '#2e2e2e',
  codeInline: '#2c2c2e',
  mutedForeground: '#a6a6a6',
  accent: '#573b2e',
  accentForeground: '#f9d6bf',
  destructive: '#ed5350',
  border: '#333333',
  input: '#3a3a3a',
  success: '#43c07a',
  warning: '#edb345',
  bar: '#121212',
  bubbleOut: '#45200f',
  bubbleOutForeground: '#fefbf8',
  bubbleOutLink: '#f6b48c',
  bubbleMeta: '#d3c0b1',
  toolLink: '#68b5f5',
  link: '#4493f8',
  mascot: '#f67f2f',
  code: '#141414',
  overlay: 'rgba(0, 0, 0, 0.78)',
  hlKeyword: '#ff7b72',
  hlString: '#a5d6ff',
  hlTitle: '#d2a8ff',
  hlNumber: '#79c0ff',
  hlComment: '#8b949e',
  hlBuiltin: '#ffa657',
  hlAdd: '#aff5b4',
  hlDel: '#ffdcd7',
};

export type Colors = typeof light;
export const palettes = { light, dark };

export const fonts = {
  regular: 'Geist_400Regular',
  medium: 'Geist_500Medium',
  semibold: 'Geist_600SemiBold',
  bold: 'Geist_700Bold',
  mono: 'GeistMono_400Regular',
  monoMedium: 'GeistMono_500Medium',
} as const;

export const radius = { sm: 8, md: 10, lg: 14, xl: 18, xxl: 24, full: 999 } as const;
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40 } as const;

export interface Theme {
  dark: boolean;
  c: Colors;
}

/**
 * The colours to draw with. A light/dark choice made in the app is read from its own store, so
 * every screen switches in the same render (the system appearance event arrives late and one
 * component at a time); "System" follows the phone.
 */
export function useTheme(): Theme {
  const pref = useThemePreference();
  const system = useColorScheme();
  const isDark = pref === 'system' ? system === 'dark' : pref === 'dark';
  return { dark: isDark, c: isDark ? dark : light };
}

/**
 * `color` at `a` over `base`, as one opaque `#rrggbb`: a tint that looks the same as `alpha()` on
 * that base, but hides whatever scrolls under it (for things that float over content).
 */
export function tint(color: string, a: number, base: string): string {
  const f = Number.parseInt(color.slice(1), 16);
  const b = Number.parseInt(base.slice(1), 16);
  const ch = (s: number) => Math.round(((f >> s) & 255) * a + ((b >> s) & 255) * (1 - a));
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')}`;
}

/** `#rrggbb` + alpha (0..1) as an rgba() string. Also usable inside animations (a worklet). */
export function alpha(hex: string, a: number): string {
  'worklet';
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
