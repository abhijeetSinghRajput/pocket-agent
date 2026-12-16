// Serves a static single-page export (the phone app's web build) with an index.html fallback.
//   node serve-static.mjs <dir> <port>
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const [dir, port] = [path.resolve(process.argv[2]), Number(process.argv[3] ?? 8081)];
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
};
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const file = path.join(dir, decodeURIComponent(url.pathname));
  if (!file.startsWith(dir)) return res.writeHead(403).end();
  for (const f of [file, `${file}.html`, path.join(dir, 'index.html')]) {
    try {
      const body = await readFile(f);
      res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
      return res.end(body);
    } catch {
      /* next */
    }
  }
  res.writeHead(404).end();
}).listen(port, () => console.log(`serving ${dir} on ${port}`));
