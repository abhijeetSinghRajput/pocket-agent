import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { callLocalAgent } from '../local-client.js';
import { agentHome } from '../paths.js';
import { ask, bold, dim, green, interactive, line, red, yellow } from '../ui.js';
import { TEMPLATES } from './catalog.js';
import { IntegrationId, type IntegrationInput, type ToolPolicy } from './config.js';
import { McpGateway, type ApprovalRequest, type Approver } from './gateway.js';
import {
  buildAuthUrl,
  exchangeCode,
  parseRedirect,
  signInScopes,
  waitForLoopbackCode,
} from './google-oauth.js';
import { ensurePcKey, rotatePcKey } from './pc-key.js';
import { loadConfig } from '../config.js';
import { IntegrationStore } from './store.js';
import { Vault } from './vault.js';

/**
 * `pocket-agent mcp …`: manage this PC's MCP integrations. Configuration changes are written to
 * integrations.json / the vault and the running agent is told to reload. `tools`, `test` and
 * `call` use a gateway in this process, so they work whether or not the agent is running.
 *
 * Secrets are never taken from the command line (other programs can read it): they are read
 * from stdin, or typed at a hidden prompt.
 */

function fail(msg: string): never {
  console.error(red(msg));
  process.exit(1);
}

async function reloadAgent(home: string): Promise<void> {
  await callLocalAgent(home, 'POST', '/integrations/reload').catch(() => undefined);
}

/** A secret from stdin when piped, else a prompt that doesn't echo. */
export async function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of input) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let value = '';
    input.setRawMode(true);
    input.resume();
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          input.setRawMode(false);
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on('data', onData);
  });
}

function parsePairs(list: string[] | undefined, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of list ?? []) {
    const at = item.indexOf('=');
    if (at <= 0) fail(`${what} must be NAME=value: ${item}`);
    out[item.slice(0, at)] = item.slice(at + 1);
  }
  return out;
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

/** Asks in this terminal (for `mcp call`); not a terminal means deny. */
export const terminalApprover: Approver = {
  async decide(req: ApprovalRequest) {
    if (!interactive()) return null;
    console.log('');
    console.log(
      bold(
        `${req.integrationName}: ${req.kind === 'tool' ? `run ${req.tool}?` : 'the server asks for confirmation'}`,
      ),
    );
    if (req.message) console.log(req.message);
    if (req.args && req.kind === 'tool') console.log(dim(JSON.stringify(req.args, null, 2).slice(0, 2000)));
    if (req.sensitive) console.log(yellow('This is a sensitive action.'));
    req.choices.forEach((c, i) => console.log(`  ${i + 1}) ${c.label}`));
    const answer = await ask('Choice', String(req.choices.length));
    return req.choices[Number(answer) - 1]?.value ?? null;
  },
};

function localGateway(home: string, approver?: Approver): McpGateway {
  return new McpGateway({
    store: IntegrationStore.inHome(home),
    vault: Vault.inHome(home),
    ...(approver ? { approver } : {}),
    log: (level, msg) => {
      if (level === 'warn') console.error(dim(msg));
    },
  });
}

const STATE_MARK = {
  ready: 'ok',
  idle: 'info',
  connecting: 'info',
  disabled: 'info',
  needs_auth: 'warn',
  error: 'fail',
} as const;

export function registerMcpCommands(program: Command): void {
  const mcp = program.command('mcp').description('MCP integrations on this PC (tools any agent can use)');

  mcp
    .command('list')
    .description('Integrations on this PC and their state')
    .action(async () => {
      const home = agentHome();
      // The running agent knows live connection states; otherwise show the configuration.
      const live = await callLocalAgent(home, 'GET', '/integrations').catch(() => null);
      const g = localGateway(home);
      await g.reload();
      const views =
        live?.status === 200 && Array.isArray(live.body)
          ? (live.body as Awaited<ReturnType<McpGateway['list']>>)
          : await g.list();
      if (!views.length)
        return console.log('No integrations. Add one with: pocket-agent mcp add-template gmail');
      for (const v of views) {
        const missing = v.secrets.filter((s) => !s.set).map((s) => s.name);
        const detail = [
          v.enabled ? v.status.state : 'off',
          v.transport,
          v.target,
          v.agents === 'all' ? 'all agents' : v.agents.join(', '),
          v.signedIn === false ? 'not signed in' : '',
          missing.length ? `missing secret: ${missing.join(', ')}` : '',
          v.status.error ? `— ${v.status.error}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        line(v.enabled ? STATE_MARK[v.status.state] : 'info', `${v.id} (${v.name})`, detail);
      }
    });

  mcp
    .command('catalog')
    .description('Ready-made integrations')
    .action(() => {
      for (const t of Object.values(TEMPLATES)) console.log(`${bold(t.id.padEnd(12))} ${t.description}`);
    });

  mcp
    .command('add-template')
    .description('Add a ready-made integration (gmail, github, filesystem)')
    .argument('<template>')
    .option('--id <id>', 'integration id (default: the template name)')
    .option('--folder <path>', 'filesystem: a folder it may access (repeat for more)', collect)
    .action(async (template: string, o: { id?: string; folder?: string[] }) => {
      const t = TEMPLATES[template];
      if (!t) fail(`Unknown template "${template}". See: pocket-agent mcp catalog`);
      const home = agentHome();
      let input: IntegrationInput;
      try {
        input = t.build({ ...(o.id ? { id: o.id } : {}), ...(o.folder ? { folders: o.folder } : {}) });
      } catch (err) {
        fail((err as Error).message);
      }
      const added = await IntegrationStore.inHome(home)
        .add(input)
        .catch((err: Error) => fail(err.message));
      line('ok', 'Added', `${added.id} (${added.name})`);
      if (t.needs === 'google-sign-in') {
        console.log(
          `Next: ${bold('pocket-agent mcp google client --file <client_secret.json>')} (once per PC), then ${bold(`pocket-agent mcp google login ${added.id}`)}`,
        );
      }
      if (t.needs === 'secret') {
        for (const s of added.secrets)
          console.log(`Next: ${bold(`pocket-agent mcp secret set ${added.id} ${s.name}`)}`);
      }
      await reloadAgent(home);
    });

  mcp
    .command('add')
    .description('Add any MCP server: --command (stdio) or --url (Streamable HTTP; --sse for legacy SSE)')
    .argument('<id>', 'short id, also the server name agents see (lowercase, digits, _)')
    .option('--name <name>', 'display name')
    .option('--command <command>', 'stdio: program to run')
    .option('--arg <value>', 'stdio: an argument (repeat for more)', collect)
    .option('--env <NAME=value>', 'stdio: a non-secret environment variable (repeat)', collect)
    .option('--secret-env <NAME>', 'stdio: an environment variable stored as a secret (repeat)', collect)
    .option('--url <url>', 'HTTP: server address (https, or http://localhost)')
    .option('--sse', 'HTTP: use the legacy SSE transport')
    .option('--header <Name=value>', 'HTTP: a non-secret header (repeat)', collect)
    .option(
      '--secret-header <Name[:prefix]>',
      'HTTP: a header stored as a secret, e.g. Authorization:Bearer (repeat)',
      collect,
    )
    .option(
      '--agents <list>',
      'all, or a comma list: claude-code,codex,antigravity,opencode,copilot,cursor',
      'all',
    )
    .option(
      '--allow-private',
      'HTTP: let it reach private / local network addresses (a server on this PC or LAN)',
    )
    .action(async (id: string, o: Record<string, string | string[] | boolean | undefined>) => {
      if (!IntegrationId.safeParse(id).success)
        fail('The id must be 2-32 lowercase letters, digits or _, starting with a letter.');
      if (Boolean(o['command']) === Boolean(o['url'])) fail('Give either --command (stdio) or --url (HTTP).');
      const agents =
        String(o['agents']) === 'all'
          ? 'all'
          : String(o['agents'])
              .split(',')
              .map((s) => s.trim());
      const input: IntegrationInput = o['command']
        ? {
            id,
            name: (o['name'] as string) ?? id,
            transport: {
              type: 'stdio',
              command: o['command'] as string,
              args: (o['arg'] as string[]) ?? [],
              env: parsePairs(o['env'] as string[], '--env'),
            },
            secrets: ((o['secretEnv'] as string[]) ?? []).map((name) => ({ name, target: 'env' as const })),
            agents: agents as IntegrationInput['agents'],
          }
        : {
            id,
            name: (o['name'] as string) ?? id,
            transport: {
              type: o['sse'] ? 'sse' : 'http',
              url: o['url'] as string,
              headers: parsePairs(o['header'] as string[], '--header'),
            },
            secrets: ((o['secretHeader'] as string[]) ?? []).map((spec) => {
              const [name, prefix] = spec.split(':', 2);
              return { name: name!, target: 'header' as const, ...(prefix ? { prefix: `${prefix} ` } : {}) };
            }),
            agents: agents as IntegrationInput['agents'],
            // A server on this PC (http://localhost) needs it; anything else only when asked.
            allowPrivateNetwork:
              Boolean(o['allowPrivate']) ||
              /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(o['url'] as string),
          };
      if (input.transport.type !== 'stdio' && input.allowPrivateNetwork) {
        console.log(yellow('This server may reach private and local network addresses (CLI only).'));
      }
      const home = agentHome();
      const added = await IntegrationStore.inHome(home)
        .add(input)
        .catch((err: Error) => fail(err.message));
      line('ok', 'Added', `${added.id} (${added.transport.type})`);
      for (const s of added.secrets)
        console.log(`Next: ${bold(`pocket-agent mcp secret set ${added.id} ${s.name}`)}`);
      await reloadAgent(home);
    });

  mcp
    .command('remove')
    .argument('<id>')
    .description('Remove an integration and forget its secrets and sign-in')
    .action(async (id: string) => {
      const home = agentHome();
      if (!(await IntegrationStore.inHome(home).remove(id))) fail(`No integration "${id}".`);
      await Vault.inHome(home).removeIntegration(id);
      line('ok', 'Removed', id);
      await reloadAgent(home);
    });

  for (const [name, on] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    mcp
      .command(name)
      .argument('<id>')
      .description(on ? 'Turn an integration on' : 'Turn an integration off (agents stop seeing it)')
      .action(async (id: string) => {
        const home = agentHome();
        await IntegrationStore.inHome(home)
          .setEnabled(id, on)
          .catch((err: Error) => fail(err.message));
        line('ok', on ? 'On' : 'Off', id);
        await reloadAgent(home);
      });
  }

  mcp
    .command('agents')
    .argument('<id>')
    .argument('<agents>', 'all, or a comma list of agent ids')
    .description('Which agents may use an integration')
    .action(async (id: string, list: string) => {
      const home = agentHome();
      const agents = list === 'all' ? 'all' : list.split(',').map((s) => s.trim());
      await IntegrationStore.inHome(home)
        .update(id, (c) => {
          c.agents = agents as typeof c.agents;
        })
        .then((c) => line('ok', id, c.agents === 'all' ? 'all agents' : c.agents.join(', ')))
        .catch((err: Error) => fail(err.message));
      await reloadAgent(home);
    });

  const secret = mcp.command('secret').description('Secrets of an integration (stored encrypted on this PC)');
  secret
    .command('set')
    .argument('<id>')
    .argument('<name>', 'the secret env var or header name')
    .description('Store a secret: typed at a hidden prompt, or piped on stdin')
    .action(async (id: string, name: string) => {
      const home = agentHome();
      const config = await IntegrationStore.inHome(home)
        .require(id)
        .catch((err: Error) => fail(err.message));
      if (!config.secrets.some((s) => s.name === name)) {
        fail(
          `${id} has no secret "${name}" (it has: ${config.secrets.map((s) => s.name).join(', ') || 'none'})`,
        );
      }
      const value = await readSecret(`${name}: `);
      if (!value) fail('Nothing entered.');
      await Vault.inHome(home).setSecret(id, name, value);
      line('ok', 'Stored', `${id} ${name} (encrypted on this PC)`);
      await reloadAgent(home);
    });

  mcp
    .command('tools')
    .argument('<id>')
    .option('--refresh', 'ask the server again')
    .description("An integration's tools and the policy each runs under")
    .action(async (id: string, o: { refresh?: boolean }) => {
      const g = localGateway(agentHome());
      await g.reload();
      try {
        const tools = await g.tools(id, Boolean(o.refresh));
        for (const t of tools) {
          const tag =
            t.policy === 'allow' ? green('allow') : t.policy === 'ask' ? yellow('ask  ') : dim('off  ');
          console.log(
            `${tag} ${t.name}${t.sensitive ? red(' (sensitive)') : ''}${t.readOnly ? dim(' (read-only)') : ''}`,
          );
        }
      } catch (err) {
        fail((err as Error).message);
      } finally {
        await g.close();
      }
    });

  mcp
    .command('policy')
    .argument('<id>')
    .argument('<tool>')
    .argument('<policy>', 'allow | ask | off')
    .description('Set one tool to allow, ask or off (sensitive tools: ask or off only)')
    .action(async (id: string, tool: string, policy: string) => {
      if (!['allow', 'ask', 'off'].includes(policy)) fail('The policy is allow, ask or off.');
      const home = agentHome();
      const g = localGateway(home);
      await g.reload();
      try {
        const known = (await g.tools(id)).find((t) => t.name === tool);
        if (!known) fail(`${id} has no tool "${tool}".`);
        // Annotations come from the server's live list, so a sensitive tool is recognised.
        const live = await g.rawTool(id, tool);
        await IntegrationStore.inHome(home).setToolPolicy(id, live ?? { name: tool }, policy as ToolPolicy);
        line('ok', `${id}/${tool}`, policy);
      } catch (err) {
        fail((err as Error).message);
      } finally {
        await g.close();
      }
      await reloadAgent(home);
    });

  mcp
    .command('test')
    .argument('<id>')
    .description('Connect and list the tools')
    .action(async (id: string) => {
      const g = localGateway(agentHome());
      await g.reload();
      try {
        const s = await g.test(id);
        if (s.state === 'ready') {
          line(
            'ok',
            id,
            `connected${s.server ? ` to ${s.server.name} ${s.server.version}` : ''} · MCP ${s.protocolVersion ?? '?'} · ${s.tools?.length ?? 0} tools`,
          );
        } else {
          line(s.state === 'needs_auth' ? 'warn' : 'fail', id, `${s.state}${s.error ? `: ${s.error}` : ''}`);
          process.exitCode = 1;
        }
      } finally {
        await g.close();
      }
    });

  mcp
    .command('call')
    .argument('<id>')
    .argument('<tool>')
    .argument('[json]', 'arguments as JSON', '{}')
    .description('Run one tool from this terminal (for testing; approvals are asked here)')
    .action(async (id: string, tool: string, json: string) => {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(json) as Record<string, unknown>;
      } catch {
        fail('The arguments must be JSON, for example {"query":"in:inbox"}');
      }
      const g = localGateway(agentHome(), terminalApprover);
      await g.reload();
      try {
        // The terminal user decides any approval here (terminalApprover).
        const r = await g.callToolFromTerminal(id, tool, args);
        for (const c of r.content) console.log(c.type === 'text' ? c.text : `[${c.type}]`);
        if (r.isError) process.exitCode = 1;
      } finally {
        await g.close();
      }
    });

  const google = mcp.command('google').description('Google sign-in for Google integrations (Gmail)');
  google
    .command('client')
    .option('--file <path>', 'the client JSON downloaded from Google Cloud (else read from stdin)')
    .option('--redirect-uri <uri>', 'a loopback redirect URI registered on the client')
    .description("Store this PC's Google OAuth client (personal mode, Web application)")
    .action(async (o: { file?: string; redirectUri?: string }) => {
      const raw = o.file
        ? await readFile(o.file, 'utf8').catch(() => fail(`Cannot read ${o.file}`))
        : await readSecret('Paste the client JSON: ');
      let parsed: { web?: Record<string, unknown>; installed?: Record<string, unknown> } & Record<
        string,
        unknown
      >;
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        fail('That is not the client JSON from Google Cloud.');
      }
      const c = parsed.web ?? parsed.installed ?? parsed;
      const clientId = c['client_id'];
      const clientSecret = c['client_secret'];
      const registered = Array.isArray(c['redirect_uris']) ? (c['redirect_uris'] as string[]) : [];
      if (typeof clientId !== 'string' || typeof clientSecret !== 'string')
        fail('The JSON has no client_id / client_secret.');
      const redirectUri =
        o.redirectUri ?? registered.find((u) => /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(u));
      await Vault.inHome(agentHome()).setGoogleClient({
        clientId,
        clientSecret,
        ...(redirectUri ? { redirectUri } : {}),
      });
      line('ok', 'Google client stored', `${clientId.slice(0, 16)}… (encrypted on this PC)`);
      const config = await loadConfig(agentHome()).catch(() => null);
      if (config) {
        console.log(
          `To sign in from the phone, add this redirect URI to the client in Google Cloud (once):
  ${bold(new URL('/integrations/google/callback', config.apiUrl).toString())}`,
        );
      }
      if (!redirectUri)
        console.log(
          yellow('No loopback redirect URI found: sign-in will ask you to paste the address instead.'),
        );
      if (o.file) console.log(dim(`You can now delete ${o.file}.`));
    });

  google
    .command('login')
    .argument('<id>')
    .option('--paste', "don't listen on this PC; paste the address Google opens instead")
    .description('Sign in to Google for an integration (consent in any browser)')
    .action(async (id: string, o: { paste?: boolean }) => {
      const home = agentHome();
      const config = await IntegrationStore.inHome(home)
        .require(id)
        .catch((err: Error) => fail(err.message));
      if (config.auth.kind !== 'google') fail(`${id} does not use Google sign-in.`);
      const vault = Vault.inHome(home);
      const client = await vault.getGoogleClient();
      if (!client)
        fail('No Google client on this PC yet: pocket-agent mcp google client --file <client_secret.json>');
      const pending = buildAuthUrl(client, signInScopes(config.auth.scopes));
      console.log(`Open this address and approve:\n\n${pending.url}\n`);
      let code: string;
      if (!o.paste && /^http:\/\/(localhost|127\.0\.0\.1)/.test(pending.redirectUri)) {
        console.log(
          dim(
            `Waiting for Google on ${pending.redirectUri} … (signing in on another device? Run again with --paste)`,
          ),
        );
        const loop = waitForLoopbackCode(pending);
        code = await loop.code.catch((err: Error) => fail(err.message));
      } else {
        const back = await ask('Paste the full address of the page Google opened');
        try {
          code = parseRedirect(back, pending.state);
        } catch (err) {
          fail((err as Error).message);
        }
      }
      const tokens = await exchangeCode(client, pending, code).catch((err: Error) => fail(err.message));
      await vault.setGoogleTokens(id, tokens);
      line('ok', 'Signed in', `${id} (tokens encrypted on this PC; refreshed directly with Google)`);
      await reloadAgent(home);
    });

  google
    .command('logout')
    .argument('<id>')
    .description('Forget the Google sign-in of an integration on this PC')
    .action(async (id: string) => {
      const home = agentHome();
      await Vault.inHome(home).setGoogleTokens(id, undefined);
      line(
        'ok',
        'Signed out',
        `${id} (to revoke it at Google too: Google Account → Security → Third-party connections)`,
      );
      await reloadAgent(home);
    });

  const key = mcp
    .command('key')
    .description("This PC's integration key fingerprint: compare it with the one the app shows")
    .action(async () => {
      const k = await ensurePcKey(Vault.inHome(agentHome()));
      console.log(`Integration key of this PC:

  ${bold(k.fingerprint)}

The app shows the same code under Integrations → Verify this PC. Only confirm there if they match exactly.`);
    });
  key
    .command('rotate')
    .description('Replace the integration key (the app must verify the new one before sending secrets)')
    .action(async () => {
      if (interactive()) {
        const answer = await ask(
          'Replace the key? Secrets already on this PC stay; the app must verify the new key (yes/no)',
          'no',
        );
        if (answer.trim().toLowerCase() !== 'yes') return void console.log('Nothing changed.');
      }
      const k = await rotatePcKey(Vault.inHome(agentHome()));
      line('ok', 'New key', k.fingerprint);
      console.log(
        'Verify it in the app (Integrations → Verify this PC) before setting secrets from the phone.',
      );
      await reloadAgent(agentHome());
    });

  mcp
    .command('phone-changes')
    .argument('<state>', 'enable | disable | status')
    .description('Allow or refuse integration changes from the app (default: allowed)')
    .action(async (state: string) => {
      const store = IntegrationStore.inHome(agentHome());
      if (state === 'status') {
        return void console.log(
          (await store.read()).phoneChanges
            ? 'Changes from the app: allowed'
            : 'Changes from the app: refused',
        );
      }
      if (state !== 'enable' && state !== 'disable') fail('Use enable, disable or status.');
      await store.setPhoneChanges(state === 'enable');
      line('ok', 'Changes from the app', state === 'enable' ? 'allowed' : 'refused');
      await reloadAgent(agentHome());
    });

  mcp
    .command('reset-vault')
    .description('Delete every stored integration secret and sign-in on this PC')
    .action(async () => {
      await Vault.inHome(agentHome()).reset();
      line(
        'ok',
        'Vault deleted',
        'integrations keep their settings; secrets and sign-ins must be entered again',
      );
    });
}
