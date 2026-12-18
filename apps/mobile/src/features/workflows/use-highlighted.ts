import { useEffect, useState, type ReactNode } from 'react';
import { renderSpans } from '@/features/chat/code-block';
import { cachedHighlight, highlight, type Span } from '@/features/chat/highlight';
import { useTheme } from '@/lib/theme';

/**
 * Code coloured like the chat's code blocks, for a workflow's JSON: the coloured text runs, or the
 * plain code until colouring is done (it runs after the paint, and is cached). `lang` null: plain.
 */
export function useHighlighted(code: string, lang: string | null): ReactNode {
  const { c } = useTheme();
  const cached = lang === null ? null : cachedHighlight(code, lang);
  const key = `${lang ?? ''}\u0000${code}`;
  const [done, setDone] = useState<{ key: string; spans: Span[] | null } | null>(null);
  useEffect(() => {
    if (lang === null || cached !== undefined) return;
    let live = true;
    const task = setTimeout(() => {
      const spans = highlight(code, lang);
      if (live) setDone({ key, spans });
    }, 0);
    return () => {
      live = false;
      clearTimeout(task);
    };
  }, [code, lang, key, cached]);
  const spans = cached !== undefined ? cached : done?.key === key ? done.spans : null;
  return spans ? renderSpans(spans, c, '') : code;
}
