import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchedIntegrationPackage } from '../../../packages/core/src/connector-identity.ts';

const source = process.argv[2];
if (!source) throw new Error('Pass the mcp-lib checkout path.');
const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const icons = join(assets, 'connector-icons');
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));

const directory = await read(resolve(source, '.cache/directory-data.json'));
const servers = await read(resolve(source, 'lib/directory-servers.json'));
const plugins = await read(resolve(source, '.cache/plugin-servers.json'));
const { iconHosts } = await read(join(assets, 'connector-directory.json'));

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

function packageFromCommand(command) {
  if (typeof command !== 'string') return undefined;
  const [launcher, ...args] = command.trim().split(/\s+/);
  return launchedIntegrationPackage(launcher, args);
}

const rows = [];
const bySource = new Map();
for (const entry of directory) {
  const declared = servers[entry.id]?.servers ?? [];
  const detail = plugins[entry.id];
  const sourceId = decodeURIComponent(new URL(entry.url).pathname.split('/').at(-1));
  const iconSource = typeof entry.icon === 'string' && safeUrl(entry.icon) ? entry.icon : undefined;
  const urls = [
    ...new Set(
      declared
        .flatMap((server) => [
          server.url,
          ...(server.urlOptions ?? []).filter((option) => typeof option === 'string'),
        ])
        .map(safeUrl)
        .filter(Boolean),
    ),
  ];
  const packages = [...new Set(declared.map((server) => packageFromCommand(server.command)).filter(Boolean))];
  const aliases = [...new Set(declared.map((server) => server.name).filter(Boolean))];
  const iconFile = join(icons, entry.id + '.png');
  if (!existsSync(iconFile) && entry.localIcon) {
    const local = resolve(source, 'public/directory-icons', basename(entry.localIcon));
    if (existsSync(local)) await copyFile(local, iconFile);
  }
  const icon = existsSync(iconFile) ? entry.id : undefined;
  if (icon && iconSource && !bySource.has(iconSource)) bySource.set(iconSource, icon);
  rows.push({
    id: entry.id,
    sourceId,
    name: entry.name,
    publisher: entry.publisher,
    description: entry.description,
    kind: entry.kind,
    tags: entry.tags,
    sourceUrl: entry.url,
    docsUrl: safeUrl(servers[entry.id]?.docsUrl),
    providers: detail?.repo ? [detail.repo] : [],
    aliases,
    urls,
    officialHosts: Object.entries(iconHosts)
      .filter(([, id]) => id === entry.id)
      .map(([host]) => host),
    packages,
    iconSource,
    icon,
  });
}

for (const row of rows) {
  if (!row.icon && row.iconSource) row.icon = bySource.get(row.iconSource);
}

if (process.argv.includes('--download')) {
  const root = createRequire(import.meta.url);
  const next = root.resolve('next/package.json', {
    paths: [fileURLToPath(new URL('../../web/', import.meta.url))],
  });
  const sharp = createRequire(next)('sharp');
  const missing = new Map();
  for (const row of rows) {
    if (!row.icon && row.iconSource) {
      const group = missing.get(row.iconSource) ?? [];
      group.push(row);
      missing.set(row.iconSource, group);
    }
  }
  const queue = missing.entries();
  let completed = 0;
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const [url, group] of queue) {
        try {
          const signal = AbortSignal.timeout(12_000);
          let response = await fetch(url, { signal, redirect: 'manual' });
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) continue;
            const original = new URL(url);
            const next = new URL(location, original);
            // Google's favicon endpoint routinely redirects to its image CDN.
            const googleFavicon =
              original.hostname === 'www.google.com' &&
              original.pathname === '/s2/favicons' &&
              /^t[0-3]\.gstatic\.com$/.test(next.hostname) &&
              next.pathname === '/faviconV2';
            await response.body?.cancel();
            if (
              next.protocol !== 'https:' ||
              next.username ||
              next.password ||
              (next.origin !== original.origin && !googleFavicon)
            )
              continue;
            response = await fetch(next, { signal, redirect: 'error' });
          }
          if (!response.ok || !response.body) continue;
          const reader = response.body.getReader();
          const chunks = [];
          let size = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 512 * 1024) {
              await reader.cancel();
              break;
            }
            chunks.push(value);
          }
          if (!size || size > 512 * 1024) continue;
          let image = Buffer.concat(chunks);
          // Modern Windows icon containers may embed a complete PNG.
          if (image.length >= 4 && image.readUInt32LE(0) === 0x00010000) {
            const offset = image.indexOf(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
            if (offset === -1) continue;
            image = image.subarray(offset);
          }
          const id = group[0].id;
          await sharp(image, { limitInputPixels: 4_000_000 })
            .resize(96, 96, {
              fit: 'inside',
              withoutEnlargement: true,
            })
            .png()
            .toFile(join(icons, id + '.png'));
          for (const row of group) row.icon = id;
        } catch {
          // Keep the original reference when its publisher no longer serves a usable image.
        } finally {
          if (++completed % 50 === 0) console.log('Logo sources checked:', completed, '/', missing.size);
        }
      }
    }),
  );
}

await writeFile(
  join(assets, 'connector-identities.json'),
  '[\n' + rows.map((row) => '  ' + JSON.stringify(row)).join(',\n') + '\n]\n',
);
console.log({
  identities: rows.length,
  logoFiles: rows.filter((row) => row.icon).length,
  logoReferences: rows.filter((row) => row.iconSource).length,
});
