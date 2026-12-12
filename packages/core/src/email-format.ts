/**
 * An email written in Markdown (as agents draft them) turned into what Gmail sends: rich HTML for
 * `htmlBody`, and the same words as clean plain text for `body` (its plain-text alternative), so
 * the recipient never sees `**`, `#` or `- ` markers. Small on purpose: paragraphs, line breaks,
 * headings, bullet and numbered lists, quotes, bold, italic, inline code and links. Every piece of
 * text is HTML-escaped; only http(s) and mailto links become links.
 */

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const safeHref = (url: string) => /^(https?:\/\/|mailto:)/i.test(url.trim());

/** Inline Markdown in one line of escaped-later text, as HTML. */
function inlineHtml(text: string): string {
  // Code spans first: what is inside them is shown as is.
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      let out = escapeHtml(part);
      out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label: string, url: string) =>
        safeHref(url) ? `<a href="${url}">${label}</a>` : m,
      );
      out = out.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a?: string, b?: string) => `<b>${a ?? b}</b>`);
      out = out.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<i>$2</i>');
      out = out.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<i>$2</i>');
      return out;
    })
    .join('');
}

/** Inline Markdown removed: the words, with a link's address after its label. */
function inlinePlain(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) =>
      label.trim() === url.replace(/^mailto:/i, '').trim() ? label : `${label} (${url})`,
    )
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_m, a?: string, b?: string) => a ?? b ?? '')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1$2')
    .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, '$1$2');
}

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'h'; level: number; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] };

function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  // Typed through a cast: assigned inside `close`, so TypeScript would otherwise narrow it to null.
  let cur = null as Block | null;
  const close = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      close();
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (h) {
      close();
      out.push({ kind: 'h', level: h[1]!.length, text: h[2]! });
    } else if (ul) {
      if (cur?.kind !== 'ul') close();
      cur ??= { kind: 'ul', items: [] };
      (cur as Extract<Block, { kind: 'ul' }>).items.push(ul[1]!);
    } else if (ol) {
      if (cur?.kind !== 'ol') close();
      cur ??= { kind: 'ol', items: [] };
      (cur as Extract<Block, { kind: 'ol' }>).items.push(ol[1]!);
    } else if (q) {
      if (cur?.kind !== 'quote') close();
      cur ??= { kind: 'quote', lines: [] };
      (cur as Extract<Block, { kind: 'quote' }>).lines.push(q[1]!);
    } else {
      if (cur?.kind !== 'p') close();
      cur ??= { kind: 'p', lines: [] };
      (cur as Extract<Block, { kind: 'p' }>).lines.push(line.trim());
    }
  }
  close();
  return out;
}

/** The email as Gmail sends it: `htmlBody` (rich) and `body` (its plain-text alternative). */
export function emailBodies(markdown: string): { body: string; htmlBody: string } {
  const html: string[] = [];
  const plain: string[] = [];
  for (const b of blocks(markdown)) {
    switch (b.kind) {
      case 'p':
        html.push(`<p>${b.lines.map(inlineHtml).join('<br>')}</p>`);
        plain.push(b.lines.map(inlinePlain).join('\n'));
        break;
      case 'h': {
        const tag = `h${Math.min(3, b.level)}`;
        html.push(`<${tag}>${inlineHtml(b.text)}</${tag}>`);
        plain.push(inlinePlain(b.text));
        break;
      }
      case 'ul':
        html.push(`<ul>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ul>`);
        plain.push(b.items.map((i) => `• ${inlinePlain(i)}`).join('\n'));
        break;
      case 'ol':
        html.push(`<ol>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ol>`);
        plain.push(b.items.map((i, n) => `${n + 1}. ${inlinePlain(i)}`).join('\n'));
        break;
      case 'quote':
        html.push(`<blockquote>${b.lines.map(inlineHtml).join('<br>')}</blockquote>`);
        plain.push(b.lines.map((l) => `> ${inlinePlain(l)}`).join('\n'));
        break;
    }
  }
  return {
    body: plain.join('\n\n'),
    htmlBody: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${html.join('')}</div>`,
  };
}
