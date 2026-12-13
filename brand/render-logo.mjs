#!/usr/bin/env node
// Renders every Pocket Agent logo file (app, web, API) from brand/pa-logo.svg, so the mark is the same everywhere.
//
//   node brand/render-logo.mjs
//
// From the one SVG it makes four variants:
// - full: the whole tile (its rounded shape, the glowing frame and the mark), on transparent
// - background: the tile's warm gradient alone, full-bleed (Android adaptive icon, maskable icons)
// - mark: the white "P" and its orange play triangle, centred with room around it (adaptive foreground)
// - silhouette: the mark in plain white (Android notification and themed icons)
// Needs sharp (in the repo's pnpm store: `pnpm install` at the root).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const store = path.join(root, 'node_modules', '.pnpm');
const sharpDir = readdirSync(store).find((d) => d.startsWith('sharp@'));
if (!sharpDir) throw new Error('sharp not found: run pnpm install at the repo root');
const sharp = require(path.join(store, sharpDir, 'node_modules', 'sharp'));

const source = readFileSync(path.join(root, 'brand', 'pa-logo.svg'), 'utf8')
  // The provenance manifest is not drawing.
  .replace(/<metadata>[\s\S]*?<\/metadata>/, '');
const defs = /<defs>[\s\S]*<\/defs>/.exec(source)[0];
const tile = /<g clip-path="url\(#c\)">[\s\S]*?<\/g>(?=<use href="#pw")/.exec(source)[0];
const mark = source.slice(source.indexOf('<use href="#pw"'), source.lastIndexOf('</svg>'));

const svg = (viewBox, body, extra = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${extra}>${defs}${body}</svg>`;

// The tile is 504 x 496: a square viewBox keeps it centred. The mark spans x 150-414, y 109-400.
const MARK_CX = 282;
const MARK_CY = 254.5;
const markIn = (share) => {
  const side = 291 / share;
  return `${MARK_CX - side / 2} ${MARK_CY - side / 2} ${side} ${side}`;
};

const variants = {
  full: svg('-2 -6 508 508', tile + mark),
  // The tile's own inside (inset past its rounded corners), stretched to a full-bleed square.
  background: svg('44 44 416 408', tile, ' preserveAspectRatio="none"'),
  // Android's adaptive icon: a launcher may cut it to any shape inside the middle 66 dp circle of its 108 dp, so
  // the mark (its corners too) stays inside that circle: 42 % of the icon's height.
  mark: svg(markIn(0.42), mark),
  markWhite: svg(markIn(0.42), '<use href="#pw" fill="#fff"/><use href="#pt" fill="#fff"/>'),
  silhouette: svg(markIn(0.62), '<use href="#pw" fill="#fff"/><use href="#pt" fill="#fff"/>'),
};

async function png(variant, size, out) {
  await sharp(Buffer.from(variants[variant]), { density: 600 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toFile(path.join(root, out));
  console.log(`${out} (${size}px, ${variant})`);
}

/** The mark on the full-bleed background, opaque (maskable and apple-touch icons). */
async function onBackground(size, share, out) {
  const bg = await sharp(Buffer.from(variants.background), { density: 600 })
    .resize(size, size, { fit: 'fill' })
    .png()
    .toBuffer();
  const fg = await sharp(Buffer.from(svg(markIn(share), mark)), { density: 600 })
    .resize(size, size)
    .png()
    .toBuffer();
  await sharp(bg)
    .composite([{ input: fg }])
    .flatten({ background: '#000000' })
    .png()
    .toFile(path.join(root, out));
  console.log(`${out} (${size}px, mark on background)`);
}

const m = 'apps/mobile/assets/images';
// The app (launcher icon, adaptive icon, splash, notifications, in the app).
await png('full', 1024, `${m}/icon.png`);
await png('mark', 1024, `${m}/adaptive-foreground.png`);
await sharp(Buffer.from(variants.background), { density: 600 })
  .resize(1024, 1024, { fit: 'fill' })
  .png()
  .toFile(path.join(root, `${m}/adaptive-background.png`));
console.log(`${m}/adaptive-background.png (1024px, background)`);
await png('markWhite', 1024, `${m}/adaptive-monochrome.png`);
await png('full', 384, `${m}/splash-icon.png`);
await png('silhouette', 96, `${m}/notification-icon.png`);
await png('full', 384, `${m}/logo.png`);
await png('full', 48, `${m}/favicon.png`);
// The website.
const w = 'apps/web/public/icons';
await png('full', 16, `${w}/favicon-16.png`);
await png('full', 32, `${w}/favicon-32.png`);
await png('full', 64, `${w}/logo-64.png`);
// The home page's hero (the agents' lines meet at it).
await png('full', 512, `${w}/hero-pocket-agent.png`);
await png('full', 192, `${w}/icon-192.png`);
await png('full', 512, `${w}/icon-512.png`);
await onBackground(512, 0.5, `${w}/icon-maskable-512.png`);
await onBackground(180, 0.62, `${w}/apple-touch-icon.png`);
// The API (the logo MCP servers show when Pocket Agent signs in to them).
await png('full', 256, 'apps/api/assets/pocket-agent-logo.png');
writeFileSync(path.join(root, 'brand', 'pa-logo.full.svg'), variants.full);
console.log('brand/pa-logo.full.svg (the full tile, without the provenance manifest)');
