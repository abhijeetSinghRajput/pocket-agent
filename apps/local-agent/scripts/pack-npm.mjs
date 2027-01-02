// Builds the publishable npm package for the Local Agent into apps/local-agent/npm/.
// The workspace packages (protocol) and small deps are bundled; the Claude Agent SDK stays a real
// dependency (it ships a platform-specific Claude Code binary).
//
//   node scripts/pack-npm.mjs [--name <npm-package-name>]
//   cd npm && npm pack            # inspect the tarball
//   cd npm && npm publish --access public
import { build } from 'esbuild';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'npm');
const args = process.argv.slice(2);
const nameArg = args.indexOf('--name');
const name =
  nameArg >= 0 ? args[nameArg + 1] : (process.env.POCKET_AGENT_NPM_NAME ?? '@mrcodium/pocket-agent');

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const SDK = '@anthropic-ai/claude-agent-sdk';

// Empty the folder rather than delete it: a terminal open inside it would lock it (EBUSY on Windows).
await mkdir(out, { recursive: true });
for (const entry of await readdir(out)) await rm(path.join(out, entry), { recursive: true, force: true });
await mkdir(path.join(out, 'dist'), { recursive: true });

await build({
  entryPoints: {
    cli: path.join(root, 'src/cli.ts'),
    'hook-relay': path.join(root, 'src/hook-relay.ts'),
    // What agents launch as the MCP server for an integration (Node built-ins only).
    'mcp-bridge': path.join(root, 'src/mcp-bridge.ts'),
    // The supervisor (Node built-ins only): copied out of the package, so updates never remove it.
    supervisor: path.join(root, 'src/supervisor-main.ts'),
    // Session hosts (Phase 4a): keep an agent process running across runtime restarts.
    'session-host': path.join(root, 'src/session-host/host-main.ts'),
    // The Guardian (Node built-ins only): copied out of the package into its own folder.
    guardian: path.join(root, 'src/guardian/main.ts'),
  },
  outdir: path.join(out, 'dist'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: [SDK],
  // CommonJS deps (ws, commander) call require() for Node built-ins; give the ESM bundle one.
  banner: {
    js: "import { createRequire as __pocketAgentRequire } from 'node:module';\nconst require = __pocketAgentRequire(import.meta.url);",
  },
  legalComments: 'linked',
  logLevel: 'warning',
});

/** The license shipped with the package (the same as the repository's LICENSE). */
const MIT = `MIT License

Copyright (c) 2026 Abhijeet Singh Rajput

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const published = {
  name,
  version: pkg.version,
  description:
    'Pocket Agent for your PC: chat with Claude Code, Codex, Copilot CLI, Cursor CLI, OpenCode and Antigravity CLI on your PC from your phone.',
  type: 'module',
  bin: { 'pocket-agent': 'dist/cli.js' },
  files: ['dist', 'README.md', 'LICENSE'],
  engines: { node: pkg.engines?.node ?? '>=24.7' },
  os: ['win32', 'darwin', 'linux'],
  dependencies: { [SDK]: pkg.dependencies[SDK] },
  keywords: [
    'pocket-agent',
    'claude-code',
    'codex',
    'copilot',
    'cursor',
    'opencode',
    'antigravity',
    'coding-agent',
    'remote',
    'mobile',
  ],
  repository: {
    type: 'git',
    url: 'git+https://github.com/abhijeetSinghRajput/pocket-agent.git',
    directory: 'apps/local-agent',
  },
  homepage: 'https://github.com/abhijeetSinghRajput/pocket-agent#readme',
  bugs: { url: 'https://github.com/abhijeetSinghRajput/pocket-agent/issues' },
  license: 'MIT',
};
await writeFile(path.join(out, 'package.json'), JSON.stringify(published, null, 2) + '\n');
await writeFile(
  path.join(out, 'README.md'),
  `# Pocket Agent for your PC

Chat with the coding agents on your PC from your phone: start a chat in any project, follow every
step live, answer permission requests, send photos and files, and get a notification when an agent
needs you. The agents run on your PC, with your files and sign-ins; the app is the remote.

**Works with:** Claude Code · Codex · GitHub Copilot CLI · Cursor CLI · OpenCode · Antigravity CLI

## Get started

\`\`\`bash
npm install -g ${name}
pocket-agent connect
\`\`\`

\`connect\` shows a QR code: scan it with the Pocket Agent app (**Devices → Add device**). Or type
the code the app shows: \`pocket-agent connect <CODE>\`. It pairs this PC, links Claude Code, runs
Pocket Agent in the background and (on Windows) at every sign-in, then checks the PC is really
online. It is safe to run again: finished steps are skipped.

Pocket Agent finds the agents already on your PC by itself. One missing? Install it from the app
(**Agents → Install**): this PC runs that agent's own installer, then the agent shows up ready to
sign in.

## Commands

| Command | |
| --- | --- |
| \`pocket-agent connect [code]\` | Set up, or repair, the connection |
| \`pocket-agent status\` | Is this PC online, and what is set up |
| \`pocket-agent doctor [--fix]\` | Find (and fix) what is wrong, agent by agent |
| \`pocket-agent projects add <folder>\` | Allow new chats in a folder (\`list\`, \`remove\`) |
| \`pocket-agent approvals enable\` | Answer permission requests from your phone |
| \`pocket-agent instructions enable\` | Message chats you started yourself on the PC |
| \`pocket-agent update\` | Update and restart |
| \`pocket-agent disconnect\` | Disconnect this PC |
| \`pocket-agent uninstall\` | Remove everything |

## Safe by default

- Each agent runs with its own sign-in and its own permission rules; Pocket Agent never weakens them.
- New chats start only in folders you allow on this PC.
- Approving from the phone, and messages to chats you started yourself, are **off** until you turn
  them on here.
- The PC checks every request itself: the server can't make it do anything you haven't allowed.

Requires Node.js ${published.engines.node}. Self-hosting? Add \`--api <YOUR-API-URL>\` to \`connect\`.

## License

MIT
`,
);
await writeFile(path.join(out, 'LICENSE'), MIT);
console.log(`Built ${name}@${pkg.version} in ${path.relative(process.cwd(), out) || '.'}`);
