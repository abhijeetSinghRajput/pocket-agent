import { brandPathsFor, connectorFor, type BrandPath } from './connectors.js';

/**
 * Connector icons (docs/mcp-integrations-m6-plan.md §3, §11): the registry's brand mark for verified
 * hosts/templates, else the server's own `serverInfo.icons` (validated on the PC, served by our API by hash),
 * else the generic MCP icon. Pure functions, shared by the PC (choosing and checking) and the clients (drawing).
 */

/** An entry of MCP `serverInfo.icons` (MCP 2025-11-25+): `{ src, mimeType?, sizes?, theme? }`. */
export interface McpIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: 'light' | 'dark';
}

export const ICON_MIME_TYPES = ['image/png', 'image/webp', 'image/jpeg'] as const;
export type IconMime = (typeof ICON_MIME_TYPES)[number];
export const ICON_MAX_BYTES = 128 * 1024;
export const ICON_MAX_SIDE = 1024;

/** How an icon may be loaded: https (fetched by the PC through its network guard) or an inline raster data URI. */
export function iconSourceKind(src: string): 'https' | 'data' | null {
  if (/^https:\/\//i.test(src)) {
    try {
      const u = new URL(src);
      return u.username || u.password ? null : 'https';
    } catch {
      return null;
    }
  }
  const m = /^data:([a-z/+.-]+);base64,[A-Za-z0-9+/=]+$/i.exec(src);
  if (m && (ICON_MIME_TYPES as readonly string[]).includes(m[1]!.toLowerCase())) return 'data';
  return null; // http:, svg in any form, javascript:, file:, blob:, relative paths …
}

const largestSide = (sizes?: string[]) =>
  Math.max(
    0,
    ...(sizes ?? []).map((s) => {
      const m = /^(\d+)x(\d+)$/i.exec(s.trim());
      return m ? Math.min(Number(m[1]), Number(m[2])) : s.trim() === 'any' ? 4096 : 0;
    }),
  );

/**
 * The server icons worth fetching: at most one per theme (plus one without a theme), loadable kinds only,
 * raster types only, preferring a size ≥ `want` px, then PNG over WebP over JPEG.
 */
export function chooseServerIcons(icons: readonly McpIcon[] | undefined, want = 96): McpIcon[] {
  const usable = (icons ?? []).filter((i) => {
    if (!iconSourceKind(i.src)) return false;
    const type = (i.mimeType ?? '').toLowerCase();
    return !type || (ICON_MIME_TYPES as readonly string[]).includes(type);
  });
  const rank = (i: McpIcon) => {
    const side = largestSide(i.sizes);
    const sizeScore = side === 0 ? 1 : side >= want ? 3 - side / 10000 : 2 + side / 10000;
    const typeScore =
      3 -
      Math.max(0, (ICON_MIME_TYPES as readonly string[]).indexOf((i.mimeType ?? 'image/png').toLowerCase()));
    return sizeScore * 10 + typeScore;
  };
  const out: McpIcon[] = [];
  for (const theme of ['light', 'dark', undefined] as const) {
    const best = usable.filter((i) => i.theme === theme).sort((a, b) => rank(b) - rank(a))[0];
    if (best) out.push(best);
  }
  return out;
}

/** Reads the real type and size of image bytes (PNG, WebP, JPEG); null for anything else. */
export function sniffImage(bytes: Uint8Array): { mimeType: IconMime; width: number; height: number } | null {
  const b = bytes;
  const u32 = (o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
  const u16le = (o: number) => b[o]! | (b[o + 1]! << 8);
  if (
    b.length >= 24 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    u32(12) === 0x49484452
  ) {
    return { mimeType: 'image/png', width: u32(16), height: u32(20) };
  }
  if (
    b.length >= 30 &&
    String.fromCharCode(...b.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...b.slice(8, 12)) === 'WEBP'
  ) {
    const chunk = String.fromCharCode(...b.slice(12, 16));
    if (chunk === 'VP8X')
      return {
        mimeType: 'image/webp',
        width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)),
        height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)),
      };
    if (chunk === 'VP8 ')
      return { mimeType: 'image/webp', width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null;
      const marker = b[o + 1]!;
      const len = (b[o + 2]! << 8) | b[o + 3]!;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return {
          mimeType: 'image/jpeg',
          height: (b[o + 5]! << 8) | b[o + 6]!,
          width: (b[o + 7]! << 8) | b[o + 8]!,
        };
      }
      o += 2 + len;
    }
  }
  return null;
}

/** Accepts icon bytes only if they really are a small raster image of the declared type. */
export function checkIconBytes(
  bytes: Uint8Array,
  declared?: string,
): { ok: true; mimeType: IconMime; width: number; height: number } | { ok: false; reason: string } {
  if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) return { ok: false, reason: 'size' };
  const s = sniffImage(bytes);
  if (!s) return { ok: false, reason: 'not_an_image' };
  if (declared && declared.toLowerCase() !== s.mimeType) return { ok: false, reason: 'type_mismatch' };
  if (!s.width || !s.height || s.width > ICON_MAX_SIDE || s.height > ICON_MAX_SIDE)
    return { ok: false, reason: 'dimensions' };
  return { ok: true, ...s };
}

/** What the mirror carries for a validated server icon (never its source URL). */
export interface IconRef {
  sha256: string;
  mimeType: IconMime;
  theme?: 'light' | 'dark';
  size: number;
}

export type ConnectorIconView =
  | { kind: 'brand'; connectorId: string; name: string; viewBox: string; paths: BrandPath[] }
  | { kind: 'server'; sha256: string; mimeType: IconMime; onTile: boolean }
  | { kind: 'generic' };

/**
 * The icon to draw: brand (verified template/host only) → the server's icon for this theme (or the other theme's
 * on a neutral tile) → generic.
 */
export function connectorIcon(
  i: { template?: string | null; url?: string | null; icons?: readonly IconRef[] | null },
  theme: 'light' | 'dark',
): ConnectorIconView {
  const c = connectorFor(i);
  if (c?.icon)
    return {
      kind: 'brand',
      connectorId: c.id,
      name: c.name,
      viewBox: c.icon.viewBox,
      paths: brandPathsFor(c.icon, theme),
    };
  const icons = i.icons ?? [];
  const exact = icons.find((x) => x.theme === theme) ?? icons.find((x) => !x.theme);
  if (exact) return { kind: 'server', sha256: exact.sha256, mimeType: exact.mimeType, onTile: false };
  const other = icons[0];
  if (other) return { kind: 'server', sha256: other.sha256, mimeType: other.mimeType, onTile: true };
  return { kind: 'generic' };
}
