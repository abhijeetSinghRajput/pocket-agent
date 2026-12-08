#!/usr/bin/env node
// Claude Code → Pocket Agent hook relay. Claude Code runs this for each hook event (see
// `pocket-agent hooks install`). It forwards the hook JSON to the local agent on 127.0.0.1.
//
// Rules:
// - Node built-ins only, so it starts fast (it runs on every tool call).
// - Always exits 0. It prints something only when the agent returns hook output — which the agent
//   does only with the PC owner's consent: to deliver an instruction (PostToolUse while Claude works,
//   Stop at the end of a turn) or a permission decision made in Pocket Agent (Away mode). Otherwise
//   Claude Code's own behaviour is unchanged — and if the agent is down, nothing is printed at all.
// - Managed sessions (started by Pocket Agent) are skipped: they report through the SDK instead.
import { appendFileSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { SHELL_OWNER_ENV } from './shell-owner-env.js';

const MAX_BODY = 1024 * 1024;

function done(): never {
  process.exit(0);
}

if (process.env['POCKET_AGENT_MANAGED_SESSION']) done();

const homeIdx = process.argv.indexOf('--home');
const home = homeIdx > 0 ? process.argv[homeIdx + 1] : undefined;
if (!home) done();

let endpoint: { port: number; token: string };
try {
  endpoint = JSON.parse(readFileSync(path.join(home, 'ingest.json'), 'utf8')) as {
    port: number;
    token: string;
  };
  if (typeof endpoint.port !== 'number' || typeof endpoint.token !== 'string') done();
} catch {
  done(); // agent not running
}

const chunks: Buffer[] = [];
let size = 0;
process.stdin.on('data', (c: Buffer) => {
  size += c.length;
  if (size > MAX_BODY) done();
  chunks.push(c);
});
process.stdin.on('end', () => {
  const body = Buffer.concat(chunks);
  // A permission request may be held while the user decides on their phone (Away mode); everything
  // else is answered in milliseconds. The agent always answers before this.
  let waitMs = 3000;
  try {
    const h = JSON.parse(body.toString('utf8')) as {
      hook_event_name?: unknown;
      tool_name?: unknown;
      session_id?: unknown;
    };
    const envFile = process.env['CLAUDE_ENV_FILE'];
    if (
      h.hook_event_name === 'SessionStart' &&
      envFile &&
      typeof h.session_id === 'string' &&
      /^[\w-]{1,200}$/.test(h.session_id)
    ) {
      const owner = JSON.stringify({ providerId: 'claude-code', sessionId: h.session_id });
      try {
        appendFileSync(envFile, `\nexport ${SHELL_OWNER_ENV}='${owner}'\n`, 'utf8');
      } catch {
        // A missing or read-only environment file must not break Claude's native shell.
      }
    }
    // Also a question from Claude, which may wait for an answer from the phone.
    if (
      h.hook_event_name === 'PermissionRequest' ||
      (h.hook_event_name === 'PreToolUse' && h.tool_name === 'AskUserQuestion')
    ) {
      waitMs = 310_000;
    }
  } catch {
    /* not JSON: forward as is */
  }
  setTimeout(done, waitMs + 2000).unref();
  const req = request(
    {
      host: '127.0.0.1',
      port: endpoint.port,
      path: '/hook',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'x-pocket-agent-token': endpoint.token,
      },
      timeout: waitMs,
    },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        res.on('end', done);
        return;
      }
      const out: Buffer[] = [];
      res.on('data', (c: Buffer) => out.push(c));
      res.on('end', () => {
        const text = Buffer.concat(out).toString('utf8');
        try {
          const parsed = JSON.parse(text) as unknown;
          // Only a JSON object is valid hook output; anything else is dropped.
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            // Exit only after the output is flushed (pipe writes may be asynchronous).
            process.stdout.write(text, () => done());
            return;
          }
        } catch {
          /* not JSON: print nothing */
        }
        done();
      });
    },
  );
  req.on('error', done);
  req.on('timeout', () => {
    req.destroy();
    done();
  });
  req.end(body);
});
process.stdin.on('error', done);
setTimeout(done, 320_000).unref(); // absolute upper bound
