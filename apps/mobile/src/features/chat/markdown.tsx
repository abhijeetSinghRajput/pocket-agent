import * as Linking from 'expo-linking';
import { Check } from 'lucide-react-native';
import { FADE_MARK_BASE, FADE_MARKS } from '@pocket-agent/core';
import { lexer, type Token, type Tokens } from 'marked';
import {
  createContext,
  Fragment,
  memo,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View, type TextStyle } from 'react-native';
import { useMark, type Mark } from '@/features/chat/search-mark';
import { CodeBlock } from '@/features/chat/code-block';
import { alpha, fonts, useTheme, type Colors } from '@/lib/theme';
import { tap } from '@/ui/core';

/**
 * Claude's replies as rich text, drawn with native Text and Views from marked's tokens (the same
 * GFM features the web app renders). Raw HTML is shown as text, never interpreted, and images are
 * not loaded: message text comes from the PC and should not make the phone fetch URLs.
 */

/** Reading size of a reply: a touch larger than UI text, like a chat app's. */
/** The longest piece of inline code drawn as one unbroken chip; longer words are cut so they can wrap. */
const INLINE_CHIP_MAX = 28;

/** Inline code as pieces a line can break between: words (with their space), long words in chunks. */
function codePieces(code: string): string[] {
  const pieces: string[] = [];
  for (const word of code.split(/(?<= )/)) {
    for (let i = 0; i < word.length; i += INLINE_CHIP_MAX) pieces.push(word.slice(i, i + INLINE_CHIP_MAX));
  }
  return pieces.length ? pieces : [code];
}

const BODY: TextStyle = { fontFamily: fonts.regular, fontSize: 16.5, lineHeight: 25.5 };
/** Space between blocks (exported so a reply streamed in blocks keeps the same rhythm). */
export const GAP = 8;

/** The running text colour (blockquotes read in the muted colour). */
const TextColor = createContext<string | null>(null);

function useTextColor(): string {
  const { c } = useTheme();
  return useContext(TextColor) ?? c.foreground;
}

const openLink = (href: string) => {
  tap();
  void Linking.openURL(unmark(href)).catch(() => undefined);
};

// ── Fading in (a reply being written) ─────────────────────────────────────────

const ANY_MARK = /[\ue000-\ue0ff]/;
const SPLIT_MARKS = /([\ue000-\ue0ff])/;
/** Without the fade marks a streaming reply's last block carries (see core `withFadeMarks`). */
const unmark = (s: string) => (ANY_MARK.test(s) ? s.replace(FADE_MARKS, '') : s);

/**
 * The alphas of the fade marks in the text being drawn (mark k → alphas[k]), and the alpha the
 * text reached so far in reading order: a newly revealed word may start in one token (` `) and go
 * on in the next (`**bold**`).
 */
const Fades = createContext<{ alphas: readonly number[]; carry: { a: number } } | null>(null);

/** `useMark`, drawing text after a fade mark at that mark's alpha. */
function useFadingMark(): Mark {
  const mark = useMark();
  const fades = useContext(Fades);
  const color = useTextColor();
  if (!fades) return mark;
  return (text, key = 'm') => {
    if (!ANY_MARK.test(text) && fades.carry.a >= 1) return mark(text, key);
    const out: ReactNode[] = [];
    text.split(SPLIT_MARKS).forEach((part, i) => {
      if (!part) return;
      const code = part.length === 1 ? part.charCodeAt(0) - FADE_MARK_BASE : -1;
      if (code >= 0 && code <= 0xff) {
        fades.carry.a = fades.alphas[code] ?? 1;
        return;
      }
      const k = `${key}f${i}`;
      const a = fades.carry.a;
      out.push(
        a >= 1 ? (
          <Fragment key={k}>{mark(part, k)}</Fragment>
        ) : (
          <Text key={k} style={{ color: alpha(color, a) }}>
            {mark(part, k)}
          </Text>
        ),
      );
    });
    return out;
  };
}

// ── Inline ───────────────────────────────────────────────────────────────────

function inline(tokens: Token[] | undefined, c: Colors, prefix: string, mark: Mark): ReactNode[] {
  if (!tokens) return [];
  const out: ReactNode[] = [];
  tokens.forEach((t, i) => {
    const key = `${prefix}${i}`;
    switch (t.type) {
      case 'text': {
        const tk = t as Tokens.Text;
        // A list item's text token holds inline children of its own.
        out.push(
          tk.tokens ? (
            <Fragment key={key}>{inline(tk.tokens, c, `${key}.`, mark)}</Fragment>
          ) : (
            <Fragment key={key}>{mark(tk.text, key)}</Fragment>
          ),
        );
        break;
      }
      case 'escape':
        out.push(<Fragment key={key}>{mark((t as Tokens.Escape).text, key)}</Fragment>);
        break;
      case 'strong':
        out.push(
          <Text key={key} style={{ fontFamily: fonts.semibold }}>
            {inline((t as Tokens.Strong).tokens, c, `${key}.`, mark)}
          </Text>,
        );
        break;
      case 'em':
        out.push(
          <Text key={key} style={{ fontStyle: 'italic' }}>
            {inline((t as Tokens.Em).tokens, c, `${key}.`, mark)}
          </Text>,
        );
        break;
      case 'del':
        out.push(
          <Text key={key} style={{ textDecorationLine: 'line-through' }}>
            {inline((t as Tokens.Del).tokens, c, `${key}.`, mark)}
          </Text>,
        );
        break;
      case 'codespan': {
        const code = (t as Tokens.Codespan).text;
        // Claude often writes a link as code (`https://…`): it still opens when tapped.
        const url = /^https?:\/\/\S+$/.test(code.trim()) ? code.trim() : null;
        // Code is a rounded chip sitting inside the line, shorter than the line so it never touches the
        // lines above and below. Long code is split into word pieces (each long word into chunks) that sit
        // edge to edge, so it can wrap and still looks like one chip, rounded only at its two ends.
        if (!url && !code.includes('\n')) {
          const pieces = codePieces(code);
          pieces.forEach((piece, n) => {
            const first = n === 0;
            const last = n === pieces.length - 1;
            out.push(
              <View
                key={`${key}.${n}`}
                style={{
                  backgroundColor: c.codeInline,
                  borderTopLeftRadius: first ? 6 : 0,
                  borderBottomLeftRadius: first ? 6 : 0,
                  borderTopRightRadius: last ? 6 : 0,
                  borderBottomRightRadius: last ? 6 : 0,
                  paddingLeft: first ? 5 : 0,
                  paddingRight: last ? 5 : 0,
                  // Inline views sit on the baseline; this drops the chip to the text's middle.
                  transform: [{ translateY: 4 }],
                }}
              >
                <Text style={{ fontFamily: fonts.mono, fontSize: 13, lineHeight: 19, color: c.foreground }}>
                  {mark(piece, `${key}.${n}`)}
                </Text>
              </View>,
            );
          });
          break;
        }
        out.push(
          <Text
            key={key}
            {...(url
              ? { accessibilityRole: 'link' as const, onPress: () => openLink(url), suppressHighlighting: false }
              : {})}
            style={{
              fontFamily: fonts.mono,
              fontSize: 13.5,
              backgroundColor: c.codeInline,
              color: url ? c.primary : c.foreground,
              borderRadius: 4,
              ...(url ? { textDecorationLine: 'underline' as const } : {}),
            }}
          >
            {mark(` ${code} `, key)}
          </Text>,
        );
        break;
      }
      case 'link': {
        const link = t as Tokens.Link;
        out.push(
          <Text
            key={key}
            accessibilityRole="link"
            onPress={() => openLink(link.href)}
            style={{ fontFamily: fonts.medium, color: c.primary, textDecorationLine: 'underline' }}
          >
            {inline(link.tokens, c, `${key}.`, mark)}
          </Text>,
        );
        break;
      }
      case 'image':
        out.push(
          <Text key={key} style={{ color: c.mutedForeground }}>
            [{(t as Tokens.Image).text || 'image'}]
          </Text>,
        );
        break;
      case 'br':
        out.push('\n');
        break;
      case 'html':
        out.push((t as Tokens.HTML).text);
        break;
      case 'checkbox':
        // Drawn by the list item, before its text.
        break;
      default: {
        const g = t as Tokens.Generic;
        out.push(
          <Fragment key={key}>
            {mark(typeof g['text'] === 'string' ? (g['text'] as string) : g.raw, key)}
          </Fragment>,
        );
      }
    }
  });
  return out;
}

// ── Blocks ───────────────────────────────────────────────────────────────────

function Para({ children, style }: { children: ReactNode; style?: TextStyle }) {
  const color = useTextColor();
  return <Text style={[BODY, { color }, style]}>{children}</Text>;
}

const HEADING: Record<number, TextStyle> = {
  1: { fontFamily: fonts.semibold, fontSize: 19, lineHeight: 26.5 },
  2: { fontFamily: fonts.semibold, fontSize: 18, lineHeight: 25.5 },
  3: { fontFamily: fonts.semibold, fontSize: 16.5, lineHeight: 25.5 },
};

function Heading({ depth, children }: { depth: number; children: ReactNode }) {
  const color = useTextColor();
  return (
    <Text
      accessibilityRole="header"
      style={[BODY, HEADING[Math.min(depth, 3)], { color, marginTop: depth <= 2 ? 8 : 4 }]}
    >
      {children}
    </Text>
  );
}

function Checkbox({ checked }: { checked: boolean }) {
  const { c } = useTheme();
  return (
    <View
      aria-hidden
      style={{
        width: 16,
        height: 16,
        borderRadius: 4,
        marginTop: 3.5,
        borderWidth: 1.5,
        borderColor: checked ? c.primary : alpha(c.mutedForeground, 0.5),
        backgroundColor: checked ? c.primary : 'transparent',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {checked && <Check size={11} color={c.primaryForeground} strokeWidth={3} />}
    </View>
  );
}

function List({ list, depth }: { list: Tokens.List; depth: number }) {
  const { c } = useTheme();
  const start = typeof list.start === 'number' ? list.start : 1;
  const task = list.items.some((i) => i.task);
  return (
    <View style={{ gap: 4, paddingLeft: task ? 0 : 4 }}>
      {list.items.map((item, i) => {
        const checkbox = item.tokens.find((t): t is Tokens.Checkbox => t.type === 'checkbox');
        return (
          <View key={i} style={{ flexDirection: 'row', gap: 8 }}>
            {checkbox || item.task ? (
              <Checkbox checked={checkbox?.checked ?? item.checked ?? false} />
            ) : (
              <Text
                aria-hidden
                style={[
                  BODY,
                  { color: c.mutedForeground, minWidth: list.ordered ? 20 : 12, textAlign: 'right' },
                ]}
              >
                {list.ordered ? `${start + i}.` : depth % 2 ? '◦' : '•'}
              </Text>
            )}
            <View style={{ flex: 1, gap: GAP / 2 }}>
              <Blocks tokens={item.tokens.filter((t) => t.type !== 'checkbox')} depth={depth + 1} />
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** A cell never grows past this; longer text wraps inside it. */
const CELL_MAX = 280;
const CELL_MIN = 48;
const CELL_PAD_X = 14;
const CELL_PAD_Y = 12;
/** Cells read like the message around them (same size and leading). */
const CELL_TEXT = BODY;

/** Measured column widths by table source, so a table scrolled back into view lays out at once. */
const widthCache = new Map<string, number[]>();

/** Whether tables may run to the screen's edges (the chat), or stay inside their box (a card). */
const BleedContext = createContext(true);

function cellStyle(header: boolean, align: Tokens.TableCell['align'], color: string): TextStyle {
  return {
    ...CELL_TEXT,
    color,
    fontFamily: header ? fonts.semibold : fonts.regular,
    textAlign: align ?? 'left',
    fontVariant: align === 'right' ? ['tabular-nums'] : undefined,
  };
}

/**
 * A GFM table, drawn like a document's: no box, a bold header, a hairline between rows. Every cell
 * of a column is as wide as the column's widest cell (measured once, off screen, up to CELL_MAX,
 * past which text wraps), and cells follow the column's `:--`/`:-:`/`--:` alignment.
 *
 * In the chat it uses the whole screen width: it starts in line with the message's text and
 * scrolls sideways out to both screen edges, over the chat's timeline line.
 */
function Table({ table }: { table: Tokens.Table }) {
  const { c } = useTheme();
  const mark = useFadingMark();
  const bleed = useContext(BleedContext);
  const { width: screen } = useWindowDimensions();
  const cols = table.header.length;
  const rows = [table.header, ...table.rows];
  // The column widths and the source they were measured for. While a reply streams in, the table
  // keeps its last widths (same columns) until the grown one has been measured.
  const [sized, setSized] = useState<{ raw: string; widths: number[] } | null>(() => {
    const cached = widthCache.get(table.raw);
    return cached ? { raw: table.raw, widths: cached } : null;
  });
  const widths = sized && sized.widths.length === cols ? sized.widths : null;
  const fresh = sized?.raw === table.raw;
  const measured = useRef<{ raw: string; cells: number[][] }>({ raw: '', cells: [] });
  // Where the message's text column sits on screen: the table reaches past it to both edges.
  const box = useRef<ComponentRef<typeof View>>(null);
  const [gutter, setGutter] = useState<{ left: number; right: number } | null>(null);

  const onCell = (r: number, i: number, w: number) => {
    if (measured.current.raw !== table.raw) measured.current = { raw: table.raw, cells: [] };
    const m = measured.current.cells;
    (m[r] ??= [])[i] = w;
    let done = 0;
    for (const row of m) if (row) done += row.filter((x) => x !== undefined).length;
    if (done < rows.length * cols) return;
    const next = Array.from({ length: cols }, (_, col) =>
      Math.ceil(Math.max(CELL_MIN, ...m.map((row) => row?.[col] ?? 0)) + 1),
    );
    if (widthCache.size > 100) widthCache.clear();
    widthCache.set(table.raw, next);
    setSized({ raw: table.raw, widths: next });
  };

  const onBox = () => {
    if (!bleed) return;
    box.current?.measureInWindow((x, _y, w) => {
      const left = Math.max(0, Math.round(x));
      const right = Math.max(0, Math.round(screen - x - w));
      setGutter((g) => (g && g.left === left && g.right === right ? g : { left, right }));
    });
  };

  const total = widths ? widths.reduce((a, b) => a + b, 0) : 0;
  // Cells line up with the text; their padding sits outside it, like a document's table.
  const inset = { left: (gutter?.left ?? 0) - CELL_PAD_X, right: (gutter?.right ?? 0) - CELL_PAD_X };

  return (
    <View ref={box} onLayout={onBox}>
      {/* Off-screen: every cell at its natural width (wrapping past the cap), to size the columns. */}
      {!fresh && (
        <View
          key={table.raw}
          aria-hidden
          pointerEvents="none"
          style={{ position: 'absolute', opacity: 0, left: 0, top: 0, width: 10_000 }}
        >
          {rows.map((cells, r) =>
            Array.from({ length: cols }, (_, i) => (
              <View key={`${r}.${i}`} style={{ flexDirection: 'row' }}>
                <Text
                  onLayout={(e) => onCell(r, i, e.nativeEvent.layout.width)}
                  style={[
                    cellStyle(r === 0, table.align[i] ?? null, c.foreground),
                    { maxWidth: CELL_MAX, paddingHorizontal: CELL_PAD_X },
                  ]}
                >
                  {cells[i] ? inline(cells[i].tokens, c, `m${r}.${i}.`, mark) : ''}
                </Text>
              </View>
            )),
          )}
        </View>
      )}
      {widths && (
        // Android's own sideways scroll view, nested in the chat's list: it takes a sideways drag
        // and leaves an upward one to the list. Opaque, so the chat's timeline line passes behind.
        <ScrollView
          horizontal
          nestedScrollEnabled
          directionalLockEnabled
          bounces={false}
          overScrollMode="never"
          showsHorizontalScrollIndicator={false}
          style={[
            { backgroundColor: c.chatBackground },
            bleed && gutter ? { marginLeft: -gutter.left, marginRight: -gutter.right } : null,
          ]}
          contentContainerStyle={
            bleed && gutter
              ? { paddingLeft: Math.max(0, inset.left), paddingRight: Math.max(0, inset.right) }
              : undefined
          }
        >
          <View accessibilityRole="grid" style={{ width: total }}>
            {rows.map((cells, r) => (
              <View
                key={r}
                accessibilityRole={r === 0 ? 'header' : undefined}
                style={{
                  flexDirection: 'row',
                  borderBottomWidth: r === rows.length - 1 ? 0 : StyleSheet.hairlineWidth,
                  borderBottomColor: r === 0 ? alpha(c.foreground, 0.28) : c.border,
                }}
              >
                {widths.map((w, i) => (
                  <Text
                    key={i}
                    style={[
                      cellStyle(r === 0, table.align[i] ?? null, c.foreground),
                      { width: w, paddingHorizontal: CELL_PAD_X, paddingVertical: CELL_PAD_Y },
                    ]}
                  >
                    {cells[i] ? inline(cells[i].tokens, c, `t${r}.${i}.`, mark) : ''}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function Blocks({ tokens, depth = 0 }: { tokens: Token[]; depth?: number }) {
  const { c } = useTheme();
  // Searching in the chat: the searched words are marked.
  const mark = useFadingMark();
  const out: ReactNode[] = [];
  tokens.forEach((t, i) => {
    switch (t.type) {
      case 'space':
      case 'def':
        return;
      case 'paragraph':
        out.push(<Para key={i}>{inline((t as Tokens.Paragraph).tokens, c, `${i}.`, mark)}</Para>);
        return;
      case 'text': {
        // Tight list items hold bare text tokens instead of paragraphs.
        const tk = t as Tokens.Text;
        out.push(
          <Para key={i}>{tk.tokens ? inline(tk.tokens, c, `${i}.`, mark) : mark(tk.text, `${i}`)}</Para>,
        );
        return;
      }
      case 'heading': {
        const h = t as Tokens.Heading;
        out.push(
          <Heading key={i} depth={h.depth}>
            {inline(h.tokens, c, `${i}.`, mark)}
          </Heading>,
        );
        return;
      }
      case 'code': {
        const code = t as Tokens.Code;
        const lang = code.lang?.trim().split(/\s+/)[0]?.toLowerCase();
        out.push(
          <CodeBlock
            key={i}
            code={unmark(code.text).replace(/\n$/, '')}
            lang={lang ? unmark(lang) : undefined}
          />,
        );
        return;
      }
      case 'blockquote':
        out.push(
          <View
            key={i}
            style={{ borderLeftWidth: 2, borderLeftColor: alpha(c.primary, 0.4), paddingLeft: 12, gap: GAP }}
          >
            <TextColor.Provider value={c.mutedForeground}>
              <Blocks tokens={(t as Tokens.Blockquote).tokens} depth={depth} />
            </TextColor.Provider>
          </View>,
        );
        return;
      case 'list':
        out.push(<List key={i} list={t as Tokens.List} depth={depth} />);
        return;
      case 'hr':
        out.push(
          <View
            key={i}
            style={{ height: StyleSheet.hairlineWidth, backgroundColor: c.border, marginVertical: 4 }}
          />,
        );
        return;
      case 'table':
        out.push(<Table key={i} table={t as Tokens.Table} />);
        return;
      case 'html':
        out.push(<Para key={i}>{(t as Tokens.HTML).text.replace(/\n$/, '')}</Para>);
        return;
      default:
        out.push(<Para key={i}>{(t as Tokens.Generic).raw}</Para>);
    }
  });
  return <>{out}</>;
}

/**
 * Markdown as the chat draws it. `contained` keeps wide content (tables) inside its box, for
 * Markdown shown in a card; in the chat a table uses the whole screen width.
 */
export const Markdown = memo(function Markdown({
  text,
  contained,
  fades,
}: {
  text: string;
  contained?: boolean;
  /** A streaming reply's last block: the alphas of the fade marks in `text` (its newest words). */
  fades?: readonly number[];
}) {
  const tokens = useMemo((): Token[] => {
    try {
      return lexer(text, { gfm: true, breaks: false });
    } catch {
      return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] }];
    }
  }, [text]);
  const blocks = (
    <View style={{ gap: GAP }}>
      <Blocks tokens={tokens} />
    </View>
  );
  return (
    <BleedContext.Provider value={!contained}>
      {fades ? <Fades.Provider value={{ alphas: fades, carry: { a: 1 } }}>{blocks}</Fades.Provider> : blocks}
    </BleedContext.Provider>
  );
});
