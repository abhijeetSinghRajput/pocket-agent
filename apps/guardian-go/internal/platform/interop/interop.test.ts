// Interop check: the Go platform layer (internal/platform/...) against the Node runtime's own
// modules (not copies). Windows only. Run from the repo root:
//   pnpm exec tsx apps/guardian-go/internal/platform/interop/interop.test.ts
// It builds the probe with Go (GO env var, else %LOCALAPPDATA%\Programs\go\bin\go.exe, else `go`),
// uses throwaway homes under %TEMP% and one uniquely named test task that it deletes. It never
// touches the live home, the live tasks or the install.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureGuardianKey,
  guardianKeyFile,
  guardianPublicKeyFile,
  guardianRegisteredFile,
  loadGuardianKey,
  readBodyCapped,
  readJsonCapped,
} from '../../../../local-agent/src/guardian/identity.js';
import {
  InstanceLock,
  lockAddress,
  queryLock,
  type LockRole,
} from '../../../../local-agent/src/instance-lock.js';
import { processTable } from '../../../../local-agent/src/proc.js';
import {
  ScheduledTask,
  quoteArg,
  taskXml,
  type TaskSpec,
} from '../../../../local-agent/src/scheduled-task.js';
import { createSecretStore, dpapiProtect, dpapiUnprotect } from '../../../../local-agent/src/secret-store.js';

if (process.platform !== 'win32') {
  console.log('skipped: Windows only');
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleRoot = path.resolve(here, '..', '..', '..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'pa-go-platform-'));
const probe = path.join(tmp, 'probe.exe');
const goExe =
  process.env['GO'] ??
  [path.join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'go', 'bin', 'go.exe')].find(existsSync) ??
  'go';
execFileSync(goExe, ['build', '-o', probe, './internal/platform/interop/probe'], {
  cwd: moduleRoot,
  stdio: 'inherit',
});

let failed = 0;
let passed = 0;
const check = (what: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${extra ? `  ${extra}` : ''}`);
  if (ok) passed++;
  else failed++;
};
const run = (args: string[], input?: string) => {
  try {
    return {
      code: 0,
      out: execFileSync(probe, args, { encoding: 'utf8', input: input ?? '', maxBuffer: 64 << 20 }),
    };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: String(err.stdout ?? ''), err: String(err.stderr ?? '') };
  }
};
const json = (args: string[], input?: string) => JSON.parse(run(args, input).out || 'null');
// Async forms: needed whenever the probe talks to a server in this process (a sync exec would
// block the event loop that must answer it).
const arun = (args: string[]) =>
  new Promise<{ code: number; out: string; err?: string }>((resolve) => {
    execFile(probe, args, { encoding: 'utf8', maxBuffer: 64 << 20 }, (e, out, err) =>
      resolve({
        code: e ? ((e as { code?: number }).code ?? 1) : 0,
        out: String(out ?? ''),
        err: String(err ?? ''),
      }),
    );
  });
const ajson = async (args: string[]) => JSON.parse((await arun(args)).out || 'null');
const newHome = (tag: string) => mkdtempSync(path.join(tmp, `${tag}-`));

const taskNameForTest = `PA Go interop test ${randomBytes(4).toString('hex')}`;

async function dpapiChecks() {
  // dpapiProtect / dpapiUnprotect (PowerShell ProtectedData) <-> Go.
  for (const entropy of [
    'pocket-agent-guardian-key-v1',
    'Pocket Agent-device-secret-v1',
    'pa-integrations-test',
  ]) {
    const text = `secret-${randomBytes(12).toString('base64')}`;
    const nodeBlob = await dpapiProtect(text, entropy);
    check(
      `dpapi[${entropy}]: Node blob unprotected by Go`,
      run(['dpapi-unprotect', entropy], nodeBlob).out === text,
    );
    const goBlob = run(['dpapi-protect', entropy], text).out;
    check(`dpapi[${entropy}]: Go blob unprotected by Node`, (await dpapiUnprotect(goBlob, entropy)) === text);
    check(`dpapi[${entropy}]: Go blob is plain base64, no newline`, /^[A-Za-z0-9+/]+={0,2}$/.test(goBlob));
    check(
      `dpapi[${entropy}]: other entropy refused by Go`,
      run(['dpapi-unprotect', `${entropy}x`], nodeBlob).code === 2,
    );
  }

  // key.dpapi made by Node's ensureGuardianKey, used by Go.
  const h1 = newHome('key-node');
  const pub1 = await ensureGuardianKey(h1);
  const msgFile = path.join(h1, 'msg.json');
  const text = JSON.stringify({ deviceId: 'd', ts: new Date().toISOString(), note: 'héllo ✓' });
  writeFileSync(msgFile, text, 'utf8');
  const s1 = json(['key-sign', h1, msgFile]) as {
    signature?: string;
    publicKey?: string;
    unprotectMs?: number;
  };
  check('key: Go loads Node key.dpapi; its public key equals key.pub', s1?.publicKey === pub1);
  const k1 = createPublicKey({ key: Buffer.from(pub1, 'base64'), format: 'der', type: 'spki' });
  check(
    'key: Go signature verifies in Node with key.pub',
    !!s1?.signature && verify(null, Buffer.from(text, 'utf8'), k1, Buffer.from(s1.signature, 'base64')),
    `(Go CryptUnprotectData ${s1?.unprotectMs?.toFixed(2)} ms)`,
  );
  const nodeKey = await loadGuardianKey(h1);
  const nodeSig = nodeKey ? sign(null, Buffer.from(text, 'utf8'), nodeKey).toString('base64') : '';
  check('key: Ed25519 is deterministic: Go and Node signatures are identical', nodeSig === s1?.signature);
  check('key: Go key-ensure keeps an existing pair', run(['key-ensure', h1]).out === pub1);

  // key.dpapi made by Go, used by Node.
  const h2 = newHome('key-go');
  mkdirSync(path.dirname(guardianKeyFile(h2)), { recursive: true });
  writeFileSync(guardianRegisteredFile(h2), 'stale\n');
  const pub2 = run(['key-ensure', h2]).out;
  check(
    'key: Go writes key.pub as SPKI DER base64 (44 bytes), no newline',
    Buffer.from(pub2, 'base64').length === 44 && readFileSync(guardianPublicKeyFile(h2), 'utf8') === pub2,
  );
  check('key: Go removes key.registered when it makes a pair', !existsSync(guardianRegisteredFile(h2)));
  check(
    'key: no .tmp left',
    !existsSync(`${guardianKeyFile(h2)}.tmp`) && !existsSync(`${guardianPublicKeyFile(h2)}.tmp`),
  );
  const k2 = await loadGuardianKey(h2);
  check('key: Node loads Go key.dpapi', !!k2);
  if (k2) {
    const sig = sign(null, Buffer.from(text, 'utf8'), k2);
    const pk = createPublicKey({ key: Buffer.from(pub2, 'base64'), format: 'der', type: 'spki' });
    check(
      'key: Node signature with the Go key verifies with Go key.pub',
      verify(null, Buffer.from(text, 'utf8'), pk, sig),
    );
  }
  check('key: Node ensureGuardianKey keeps the Go pair', (await ensureGuardianKey(h2)) === pub2);
  check(
    'key: Go loads a missing key as an error',
    run(['key-sign', newHome('key-none'), msgFile]).code === 2,
  );

  // credentials.dpapi (secret-store.ts createSecretStore) both ways.
  const h3 = newHome('cred');
  const secret = `dsk_${randomBytes(24).toString('base64url')}`;
  await createSecretStore(h3, 'win32').save(secret);
  check('credentials: Node save -> Go load', run(['secret-load', h3]).out === secret);
  const secret2 = `dsk_${randomBytes(24).toString('base64url')}`;
  run(['secret-save', h3], secret2);
  check('credentials: Go save -> Node load', (await createSecretStore(h3, 'win32').load()) === secret2);
  check('credentials: Go load with no file is empty', run(['secret-load', newHome('cred-none')]).out === '');
}

const waitLine = (child: ReturnType<typeof spawn>) =>
  new Promise<string>((res) => child.stdout!.once('data', (d) => res(String(d).trim())));

async function lockChecks() {
  const home = newHome('lock');
  for (const role of ['guardian', 'update', 'agent', 'supervisor'] as LockRole[]) {
    const addr = lockAddress(home, role);
    check(
      `lock[${role}]: free for Go before anyone holds it`,
      (await ajson(['lock-query', addr, '1000']))?.state === 'free',
    );

    // Go holds; Node looks.
    const holder = spawn(probe, ['lock-hold', addr, role, 'go-test', '30'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    check(`lock[${role}]: Go holder ready`, (await waitLine(holder)) === 'ready');
    const seen = await queryLock(home, role);
    check(
      `lock[${role}]: Node queryLock sees the Go holder`,
      seen.state === 'held' &&
        seen.info.pid === holder.pid &&
        seen.info.role === role &&
        seen.info.version === 'go-test' &&
        Number.isInteger(seen.info.since) &&
        Math.abs(Date.now() - seen.info.since) < 30_000,
      JSON.stringify(seen),
    );
    const many = await Promise.all(Array.from({ length: 8 }, () => queryLock(home, role)));
    check(
      `lock[${role}]: 8 concurrent Node queries all answered`,
      many.every((s) => s.state === 'held'),
    );
    // A client that connects and never reads must not block the others.
    const idle = net.connect(addr);
    idle.on('error', () => undefined);
    await new Promise((r) => setTimeout(r, 100));
    check(
      `lock[${role}]: a silent client does not block others`,
      (await queryLock(home, role)).state === 'held',
    );
    const got = await InstanceLock.acquire(home, role, 'node-test');
    check(
      `lock[${role}]: Node InstanceLock.acquire refused while Go holds it`,
      !('lock' in got) && got.held.state === 'held' && got.held.info.pid === holder.pid,
    );
    check(
      `lock[${role}]: Go query sees its own holder`,
      (await ajson(['lock-query', addr, '2000']))?.info?.pid === holder.pid,
    );
    idle.destroy();
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
    check(
      `lock[${role}]: free for Node once the Go holder dies`,
      (await queryLock(home, role)).state === 'free',
    );

    // Node holds; Go looks.
    check(`lock[${role}]: Go pipeHeld false when free`, (await ajson(['pipe-held', addr, '500'])) === false);
    const mine = await InstanceLock.acquire(home, role, 'node-test');
    check(`lock[${role}]: Node takes it`, 'lock' in mine);
    check(
      `lock[${role}]: Go pipeHeld true for the Node holder`,
      (await ajson(['pipe-held', addr, '1000'])) === true,
    );
    const q = await ajson(['lock-query', addr, '2000']);
    check(
      `lock[${role}]: Go query sees the Node holder`,
      q?.state === 'held' &&
        q.info.pid === process.pid &&
        q.info.version === 'node-test' &&
        q.info.role === role,
      JSON.stringify(q),
    );
    const refused = await arun(['lock-hold', addr, role, 'go-test', '1']);
    check(
      `lock[${role}]: Go refuses to take it while Node holds it (and reports the holder)`,
      refused.code === 3 && JSON.parse(refused.out).info?.pid === process.pid,
    );
    if ('lock' in mine) mine.lock.release();
    await new Promise((r) => setTimeout(r, 50));
    check(
      `lock[${role}]: free for Go after Node releases`,
      (await ajson(['lock-query', addr, '1000']))?.state === 'free',
    );
  }

  // Unresponsive cases: Go and Node must classify the same pipe the same way.
  const bad: Array<[string, (c: net.Socket) => void]> = [
    ['silent holder', () => undefined],
    ['closes without a line', (c) => c.end()],
    ['not JSON', (c) => c.end('hello\n')],
    ['pid not an integer', (c) => c.end('{"role":"agent","pid":1.5,"version":"x","since":1}\n')],
    ['pid a string', (c) => c.end('{"role":"agent","pid":"5","version":"x","since":1}\n')],
    ['JSON null', (c) => c.end('null\n')],
    ['no newline', (c) => c.end('{"pid":5}')],
    [
      'two chunks',
      (c) => {
        c.write('{"role":"agent","pi');
        setTimeout(() => c.end('d":7,"version":"v","since":3}\n'), 50);
      },
    ],
    ['odd fields kept', (c) => c.end('{"pid":9,"role":42,"extra":true}\n')],
  ];
  for (const [name, behave] of bad) {
    const pipe = `\\\\.\\pipe\\pocket-agent-gointerop-${randomBytes(6).toString('hex')}`;
    const conns: net.Socket[] = [];
    const server = net.createServer((c) => {
      conns.push(c);
      c.on('error', () => undefined);
      behave(c);
    });
    await new Promise<void>((r) => server.listen(pipe, r));
    const nodeQ = await new Promise<Awaited<ReturnType<typeof queryLock>>>((resolve) => {
      // queryLock takes a home; query this raw pipe the same way by asking through a tiny shim.
      const sock = net.connect(pipe);
      let data = '';
      let done = false;
      const finish = (s: Awaited<ReturnType<typeof queryLock>>) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        sock.destroy();
        resolve(s);
      };
      const t = setTimeout(() => finish({ state: 'unresponsive' }), 500);
      sock.on('data', (c) => {
        data += c.toString();
        const nl = data.indexOf('\n');
        if (nl < 0) return;
        try {
          const info = JSON.parse(data.slice(0, nl));
          finish(Number.isInteger(info.pid) ? { state: 'held', info } : { state: 'unresponsive' });
        } catch {
          finish({ state: 'unresponsive' });
        }
      });
      sock.on('error', () => finish({ state: 'unresponsive' }));
      sock.on('end', () => finish({ state: 'unresponsive' }));
    });
    const goQ = await ajson(['lock-query', pipe, '500']);
    const same = goQ?.state === nodeQ.state && (nodeQ.state !== 'held' || goQ.info.pid === nodeQ.info.pid);
    check(`lock: '${name}' classified alike (${nodeQ.state})`, same, JSON.stringify(goQ));
    for (const c of conns) c.destroy();
    await new Promise((r) => server.close(r));
  }
  // The shim above mirrors queryLock exactly; prove it on a real lock.
  const sanity = await InstanceLock.acquire(home, 'agent', 'shim');
  check('lock: shim sanity (queryLock held)', (await queryLock(home, 'agent')).state === 'held');
  if ('lock' in sanity) sanity.lock.release();
}

async function taskChecks() {
  const marker = path.join(tmp, 'task-ran.txt');
  const specs: TaskSpec[] = [
    {
      userId: 'DOMAIN\\user & <co>',
      command: 'C:\\Windows\\System32\\conhost.exe',
      args: [
        '--headless',
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\a b\\guardian.js',
        '--home',
        'C:\\x\\',
      ],
      description: 'Pocket Agent Guardian: keeps Pocket Agent recoverable',
    },
    {
      userId: 'PC\\me',
      command: 'C:\\a"b.exe',
      args: ['', 'x"y', 'tail\\\\', 'tab\there', 'nb\u00a0sp', 'é'],
      workingDirectory: 'C:\\w d',
    },
  ];
  for (const [i, s] of specs.entries()) {
    const fromGo = run(['task-xml'], JSON.stringify(s)).out;
    check(`task: XML ${i} is byte-identical to taskXml()`, fromGo === taskXml(s));
    const start = new Date('2027-03-04T05:06:07.890Z');
    check(
      `task: XML ${i} with another start identical`,
      run(['task-xml', String(start.getTime())], JSON.stringify(s)).out === taskXml(s, start),
    );
  }
  const tricky = [
    '',
    'a',
    'a b',
    'a"b',
    'a\\',
    'a b\\',
    'a\\"b',
    'x\\\\"y z',
    '\t',
    'C:\\Program Files\\x\\',
    '"',
    'ü ö',
  ];
  check(
    'task: quoteArg identical',
    JSON.stringify(json(['quote-args', ...tricky])) === JSON.stringify(tricky.map(quoteArg)),
  );

  const user = execFileSync('whoami', { encoding: 'utf8' }).trim();
  const spec: TaskSpec = {
    userId: user,
    command: 'C:\\Windows\\System32\\conhost.exe',
    args: ['--headless', 'C:\\Windows\\System32\\cmd.exe', '/c', `type nul > ${marker}`],
    description: 'Pocket Agent Go interop test (safe to delete)',
  };
  const nodeTask = new ScheduledTask(taskNameForTest);
  try {
    check('task: not installed at first (Go)', json(['task-status', taskNameForTest])?.installed === false);
    const inst = run(['task-install', taskNameForTest], JSON.stringify(spec));
    check('task: Go registers it', inst.code === 0, inst.err ?? '');
    const nodeSt = await nodeTask.status();
    const goSt = json(['task-status', taskNameForTest]);
    check(
      'task: Node sees the Go task with the same command',
      nodeSt.installed && nodeSt.command === goSt?.command,
      `${nodeSt.command}`,
    );
    check('task: Go and Node report the same status', nodeSt.status === goSt?.status, `${nodeSt.status}`);
    check(
      'task: registered action is what was asked',
      goSt?.command === `${spec.command} ${spec.args.map(quoteArg).join(' ')}`,
    );
    rmSync(marker, { force: true });
    check('task: Go runs it now', json(['task-run', taskNameForTest]) === true);
    let ran = false;
    for (let i = 0; i < 50 && !ran; i++) {
      await new Promise((r) => setTimeout(r, 200));
      ran = existsSync(marker);
    }
    check('task: the run happened (marker written)', ran);

    // Node replaces it; Go reads it.
    const spec2 = { ...spec, args: [...spec.args.slice(0, 3), `type nul > ${marker}.2`] };
    await nodeTask.install(spec2);
    check(
      "task: Go sees Node's replacement",
      json(['task-status', taskNameForTest])?.command === (await nodeTask.status()).command,
    );

    execFileSync('schtasks.exe', ['/Change', '/TN', taskNameForTest, '/DISABLE'], { stdio: 'ignore' });
    const d = json(['task-status', taskNameForTest]);
    const nd = await nodeTask.status();
    check(
      'task: disabled seen alike',
      d?.disabled === true && /disabled/i.test(nd.status ?? '') && d.status === nd.status,
      `${d?.status}`,
    );
    check(
      'task: Go RunNow on a disabled task fails like Node',
      json(['task-run', taskNameForTest]) === (await nodeTask.runNow()),
    );
    execFileSync('schtasks.exe', ['/Change', '/TN', taskNameForTest, '/ENABLE'], { stdio: 'ignore' });
    check('task: enabled again', json(['task-status', taskNameForTest])?.disabled === false);

    check('task: Go removes it', json(['task-remove', taskNameForTest]) === true);
    check('task: Node sees it gone', !(await nodeTask.status()).installed);
    check('task: Go remove of a missing task is false', json(['task-remove', taskNameForTest]) === false);
    await nodeTask.install(spec);
    check('task: Node install, Go remove', json(['task-remove', taskNameForTest]) === true);
    const refused = run(
      ['task-install', taskNameForTest],
      JSON.stringify({ ...spec, userId: 'NOSUCHDOMAIN\\nobody' }),
    );
    check(
      "task: a refused registration is an error with schtasks' message",
      refused.code === 2 && /Task Scheduler refused the task: /.test(refused.err ?? ''),
      (refused.err ?? '').trim(),
    );
  } finally {
    try {
      execFileSync('schtasks.exe', ['/Delete', '/TN', taskNameForTest, '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
  }
}

/**
 * proc.ts reads WMI through PowerShell's stdout, which loses every non-ASCII character to the
 * console code page ('?' or U+FFFD, one per UTF-16 unit). Go reads UTF-16 directly: equal, or equal
 * but for those replaced characters.
 */
const sameButCodepage = (wmi: string, go: string) =>
  wmi === go ||
  (wmi.length === go.length &&
    wmi
      .split('')
      .every(
        (c, i) =>
          c === go[i] || ((c === '?' || c === String.fromCharCode(0xfffd)) && go.charCodeAt(i) > 0x7f),
      ));

async function procChecks() {
  const tag = `pa-go-proc-${randomBytes(4).toString('hex')}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)', tag, 'with space', 'q"uote'], {
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 300));
  const t0 = performance.now();
  const nodeRows = await processTable();
  const nodeMs = performance.now() - t0;
  const go = json(['proc-table']) as { ms: number; rows: Array<{ pid: number; ppid: number; cmd: string }> };
  const byPid = new Map(go.rows.map((r) => [r.pid, r]));
  let common = 0;
  let ppidSame = 0;
  let cmdSame = 0;
  let cmdMangled = 0;
  let cmdNode = 0;
  let goOnly = 0;
  const diffs: string[] = [];
  for (const r of nodeRows) {
    const g = byPid.get(r.pid);
    if (!g) continue;
    common++;
    if (g.ppid === r.ppid) ppidSame++;
    if (r.cmd) {
      cmdNode++;
      if (g.cmd === r.cmd) cmdSame++;
      else if (sameButCodepage(r.cmd, g.cmd)) cmdMangled++;
      else if (diffs.length < 3)
        diffs.push(
          `${r.pid}: wmi=${JSON.stringify(r.cmd.slice(0, 80))} go=${JSON.stringify(g.cmd.slice(0, 80))}`,
        );
    } else if (g.cmd) goOnly++;
  }
  check(
    `proc: same processes (${common} of ${nodeRows.length} Node rows found in ${go.rows.length} Go rows)`,
    common >= nodeRows.length * 0.95,
  ); // processes come and go during the 1-3 s PowerShell takes
  check(`proc: parents identical (${ppidSame}/${common})`, ppidSame === common);
  check(
    `proc: command lines identical where WMI has one (${cmdSame} exact + ${cmdMangled} where WMI lost non-ASCII / ${cmdNode}; Go has ${goOnly} WMI lacks)`,
    cmdSame + cmdMangled >= cmdNode - 2,
    diffs.join(' | '),
  );
  const nodeChild = nodeRows.find((r) => r.pid === child.pid);
  const goChild = byPid.get(child.pid!);
  check(
    'proc: a child with quoted args reads the same',
    !!nodeChild &&
      nodeChild.cmd === goChild?.cmd &&
      goChild.cmd.includes(tag) &&
      goChild.ppid === process.pid,
    goChild?.cmd,
  );
  console.log(`      timing: Go native ${go.ms.toFixed(1)} ms, Node/PowerShell ${nodeMs.toFixed(0)} ms`);
  check('proc: alive(this process)', json(['alive', String(process.pid)]) === true);
  child.kill();
  await new Promise((r) => child.once('exit', r));
  await new Promise((r) => setTimeout(r, 200));
  check('proc: not alive after exit', json(['alive', String(child.pid)]) === false);
  check('proc: not alive for an impossible PID', json(['alive', '4294967294']) === false);
}

function diskChecks() {
  const f = statfsSync(tmp);
  const g = json(['disk', tmp]);
  check(
    'disk: block size and total identical to statfsSync',
    g?.bsize === f.bsize && g.blocks === f.blocks,
    JSON.stringify(g),
  );
  check(
    'disk: free MB as Node computes it (within 64 MB: the disk is live)',
    Math.abs(g?.freeMb - Math.round((f.bavail * f.bsize) / 1048576)) <= 64 &&
      g.totalMb === Math.round((f.blocks * f.bsize) / 1048576),
  );
}

async function httpChecks() {
  const max = 1000;
  const routes: Record<string, (res: http.ServerResponse) => void> = {
    small: (res) => res.end(JSON.stringify({ a: 1, b: [true, null, 'x'] })),
    exact: (res) => res.end(Buffer.alloc(max, 0x61)),
    over: (res) => res.end(Buffer.alloc(max + 1, 0x61)),
    chunkedOver: (res) => {
      res.write(Buffer.alloc(600, 0x20));
      setTimeout(() => res.end(Buffer.alloc(600, 0x20)), 20);
    },
    chunkedExact: (res) => {
      res.write('[');
      res.end(`${' '.repeat(max - 2)}]`);
    },
    empty: (res) => res.end(),
    notJson: (res) => res.end('{nope'),
    bom: (res) => res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')])),
    trailing: (res) => res.end('{"a":1} x'),
    status500: (res) => {
      res.statusCode = 500;
      res.end('{"error":"x"}');
    },
  };
  const server = http.createServer((req, res) => routes[req.url!.slice(1)]!(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    for (const name of Object.keys(routes)) {
      const nb = await readBodyCapped(await fetch(`${base}/${name}`), max);
      const gb = await ajson(['http-capped', `${base}/${name}`, String(max)]);
      check(
        `http: readBodyCapped '${name}' alike (${nb === undefined ? 'refused' : `${nb.length} bytes`})`,
        gb?.ok === (nb !== undefined) && (nb === undefined || Buffer.from(gb.body, 'base64').equals(nb)),
      );
      const nj = await readJsonCapped(await fetch(`${base}/${name}`), max);
      const gj = await ajson(['http-json', `${base}/${name}`, String(max)]);
      check(
        `http: readJsonCapped '${name}' alike`,
        gj?.ok === (nj !== undefined) &&
          (nj === undefined || JSON.stringify(gj.value) === JSON.stringify(nj)),
      );
    }
  } finally {
    server.close();
  }
}

// --only=dpapi,lock,task,proc,disk,http runs a subset.
const only = process.argv
  .find((a) => a.startsWith('--only='))
  ?.slice(7)
  .split(',');
const want = (n: string) => !only || only.includes(n);
try {
  if (want('dpapi')) await dpapiChecks();
  if (want('lock')) await lockChecks();
  if (want('task')) await taskChecks();
  if (want('proc')) await procChecks();
  if (want('disk')) diskChecks();
  if (want('http')) await httpChecks();
} catch (e) {
  check(`no exception: ${(e as Error).stack}`, false);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed, ${passed} passed` : `all ${passed} passed`);
process.exit(failed ? 1 : 0);
