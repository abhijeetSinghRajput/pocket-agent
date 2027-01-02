// Interop check on Linux: the Go platform layer (internal/platform/...) against the Node runtime's
// own modules (not copies): main's instance-lock.ts, proc.ts, secret-store.ts, guardian/identity.ts
// and xplat-supervision's instance-lock.ts (realpath names, private runtime folder) and keepers/*.
// Run through posix-run.sh, which stages those sources next to this file. Throwaway homes under
// /tmp; one uniquely named systemd --user unit and one uniquely marked crontab line, removed at the
// end (the crontab is restored as it was); linger is never asked for (loginctl is faked).
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'linux') {
  console.log('skipped: Linux only');
  process.exit(0);
}

const stage = path.dirname(fileURLToPath(import.meta.url));
type LockMod = typeof import('../../../../local-agent/src/instance-lock.js');
type ProcMod = typeof import('../../../../local-agent/src/proc.js');
type StoreMod = typeof import('../../../../local-agent/src/secret-store.js');
type IdMod = typeof import('../../../../local-agent/src/guardian/identity.js');
const lockMain = (await import(`${stage}/main/instance-lock.ts`)) as LockMod;
const lockX = (await import(`${stage}/xplat/instance-lock.ts`)) as LockMod & {
  canonicalHome(h: string): string;
  lockRuntimeDir(uid?: number, base?: string): string;
  onDrvFs(h: string): boolean;
};
const procMain = (await import(`${stage}/main/proc.ts`)) as ProcMod;
const storeMain = (await import(`${stage}/main/secret-store.ts`)) as StoreMod;
const idMain = (await import(`${stage}/main/guardian/identity.ts`)) as IdMod;
/* eslint-disable @typescript-eslint/no-explicit-any */
const keepers: any = await import(`${stage}/xplat/keepers/index.ts`);
const systemdK: any = await import(`${stage}/xplat/keepers/systemd.ts`);
const cronK: any = await import(`${stage}/xplat/keepers/cron.ts`);
const launchdK: any = await import(`${stage}/xplat/keepers/launchd.ts`);

const moduleRoot = process.env['PA_GO_MODULE']!;
const tmp = mkdtempSync('/tmp/pa-go-posix-');
const probe = path.join(tmp, 'probe');
execFileSync('go', ['build', '-o', probe, './internal/platform/interop/probe'], { cwd: moduleRoot, stdio: 'inherit' });

let failed = 0;
let passed = 0;
const check = (what: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${extra ? `  ${extra}` : ''}`);
  if (ok) passed++;
  else failed++;
};
type Ran = { code: number; out: string; err: string };
const run = (args: string[], input?: string, env?: NodeJS.ProcessEnv): Ran => {
  try {
    return {
      code: 0,
      out: execFileSync(probe, args, { encoding: 'utf8', input: input ?? '', maxBuffer: 64 << 20, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] }),
      err: '',
    };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: String(err.stdout ?? ''), err: String(err.stderr ?? '') };
  }
};
const json = (args: string[], input?: string, env?: NodeJS.ProcessEnv) => JSON.parse(run(args, input, env).out || 'null');
const arun = (args: string[]) =>
  new Promise<Ran>((resolve) => {
    execFile(probe, args, { encoding: 'utf8', maxBuffer: 64 << 20 }, (e, out, err) =>
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: String(out ?? ''), err: String(err ?? '') }),
    );
  });
const ajson = async (args: string[]) => JSON.parse((await arun(args)).out || 'null');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitLine = (child: ChildProcess) =>
  new Promise<string>((res) => child.stdout!.once('data', (d) => res(String(d).trim())));
const exited = (child: ChildProcess) => new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
const roles = ['guardian', 'update', 'agent', 'supervisor'] as const;

/** A Node InstanceLock holder in its own process (so it can be SIGKILLed and leave its socket). */
function nodeHolder(which: 'main' | 'xplat', home: string, role: string) {
  const mod = `${stage}/${which}/instance-lock.ts`;
  const code = `const m = await import(${JSON.stringify(mod)}); const r = await m.InstanceLock.acquire(${JSON.stringify(home)}, ${JSON.stringify(role)}, 'node-child'); console.log('lock' in r ? 'ready' : 'held'); setInterval(() => {}, 1000);`;
  return spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', code], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

async function lockChecks() {
  const short = mkdtempSync(path.join(tmp, 'lk-'));
  const long = path.join(short, 'x'.repeat(60), 'y'.repeat(30));
  mkdirSync(long, { recursive: true });
  const variants: Array<[string, LockMod, string, 'main' | 'xplat']> = [
    ['main short', lockMain, short, 'main'],
    ['main long', lockMain, long, 'main'],
    ['xplat short', lockX, short, 'xplat'],
    ['xplat long', lockX, long, 'xplat'],
  ];
  for (const [v, L, home, which] of variants) {
    for (const role of roles) {
      const addr = L.lockAddress(home, role);
      const tag = `lock[${v} ${role}]`;
      if (role === 'guardian')
        check(`${tag}: address ${home === long ? 'falls back outside the home' : 'is <home>/.<role>.sock'}`,
          home === long ? !addr.startsWith(home) && Buffer.byteLength(addr) < 108 : addr === path.join(home, `.${role}.sock`), addr);
      check(`${tag}: free for Go before anyone holds it`, (await ajson(['lock-query', addr, '1000']))?.state === 'free');

      // Go holds; Node looks.
      const holder = spawn(probe, ['lock-hold-home', home, addr, role, 'go-test', '30'], { stdio: ['ignore', 'pipe', 'inherit'] });
      check(`${tag}: Go holder ready`, (await waitLine(holder)) === 'ready');
      const seen = await L.queryLock(home, role);
      check(`${tag}: Node queryLock sees the Go holder`,
        seen.state === 'held' && seen.info.pid === holder.pid && seen.info.role === role && seen.info.version === 'go-test' &&
          Number.isInteger(seen.info.since) && Math.abs(Date.now() - seen.info.since) < 30_000, JSON.stringify(seen));
      const many = await Promise.all(Array.from({ length: 8 }, () => L.queryLock(home, role)));
      check(`${tag}: 8 concurrent Node queries all answered`, many.every((s) => s.state === 'held'));
      const idle = net.connect(addr);
      idle.on('error', () => undefined);
      await sleep(100);
      check(`${tag}: a silent client does not block others`, (await L.queryLock(home, role)).state === 'held');
      const got = await L.InstanceLock.acquire(home, role, 'node-test');
      check(`${tag}: Node acquire refused while Go holds it`, !('lock' in got) && got.held.state === 'held' && got.held.info.pid === holder.pid);
      idle.destroy();
      holder.kill('SIGKILL');
      await exited(holder);
      check(`${tag}: a SIGKILLed Go holder leaves its socket file`, existsSync(addr) && lstatSync(addr).isSocket());
      check(`${tag}: Node sees the dead Go holder's socket as free (ECONNREFUSED)`, (await L.queryLock(home, role)).state === 'free');
      check(`${tag}: Go sees it as free too`, (await ajson(['lock-query', addr, '1000']))?.state === 'free');
      const mine = await L.InstanceLock.acquire(home, role, 'node-test');
      check(`${tag}: Node takes over the stale Go socket`, 'lock' in mine);
      check(`${tag}: Go HeldAt true for the Node holder`, (await ajson(['pipe-held', addr, '1000'])) === true);
      const q = await ajson(['lock-query', addr, '2000']);
      check(`${tag}: Go query sees the Node holder`,
        q?.state === 'held' && q.info.pid === process.pid && q.info.version === 'node-test' && q.info.role === role, JSON.stringify(q));
      const refused = await arun(['lock-hold-home', home, addr, role, 'go-test', '1']);
      check(`${tag}: Go refuses while Node holds it (and reports the holder)`, refused.code === 3 && JSON.parse(refused.out).info?.pid === process.pid);
      if ('lock' in mine) mine.lock.release();
      await sleep(50);
      check(`${tag}: Node release removes the socket; free for Go`, !existsSync(addr) && (await ajson(['lock-query', addr, '1000']))?.state === 'free');

      // A Node holder in another process, SIGKILLed: Go takes over its stale socket.
      const nh = nodeHolder(which, home, role);
      check(`${tag}: Node child holder ready`, (await waitLine(nh)) === 'ready');
      const q2 = await ajson(['lock-query', addr, '2000']);
      check(`${tag}: Go sees the Node child`, q2?.state === 'held' && q2.info.pid === nh.pid);
      nh.kill('SIGKILL');
      await exited(nh);
      check(`${tag}: the dead Node holder left its socket`, existsSync(addr));
      const goTake = spawn(probe, ['lock-hold-home', home, addr, role, 'go-test', '2'], { stdio: ['ignore', 'pipe', 'inherit'] });
      check(`${tag}: Go takes over the stale Node socket`, (await waitLine(goTake)) === 'ready');
      check(`${tag}: and Node sees Go`, (await L.queryLock(home, role)).state === 'held');
      await exited(goTake);
      check(`${tag}: Go release removes the socket`, !existsSync(addr) && (await L.queryLock(home, role)).state === 'free');
    }
  }

  // Unresponsive cases: Go and Node classify the same socket the same way.
  const bad: Array<[string, (c: net.Socket) => void]> = [
    ['silent holder', () => undefined],
    ['closes without a line', (c) => c.end()],
    ['not JSON', (c) => c.end('hello\n')],
    ['pid not an integer', (c) => c.end('{"role":"agent","pid":1.5,"version":"x","since":1}\n')],
    ['pid a string', (c) => c.end('{"role":"agent","pid":"5","version":"x","since":1}\n')],
    ['JSON null', (c) => c.end('null\n')],
    ['no newline', (c) => c.end('{"pid":5}')],
    ['two chunks', (c) => { c.write('{"role":"agent","pi'); setTimeout(() => c.end('d":7,"version":"v","since":3}\n'), 50); }],
    ['odd fields kept', (c) => c.end('{"pid":9,"role":42,"extra":true}\n')],
    ['destroyed at once', (c) => c.destroy()],
  ];
  for (const [name, behave] of bad) {
    const home = mkdtempSync(path.join(tmp, 'bad-'));
    const addr = lockMain.lockAddress(home, 'agent');
    const conns: net.Socket[] = [];
    const server = net.createServer((c) => { conns.push(c); c.on('error', () => undefined); behave(c); });
    await new Promise<void>((r) => server.listen(addr, r));
    const nodeQ = await lockMain.queryLock(home, 'agent', 500);
    const goQ = await ajson(['lock-query', addr, '500']);
    check(`lock: '${name}' classified alike (${nodeQ.state})`,
      goQ?.state === nodeQ.state && (nodeQ.state !== 'held' || goQ.info.pid === nodeQ.info.pid), JSON.stringify(goQ));
    for (const c of conns) c.destroy();
    await new Promise((r) => server.close(r));
  }
  // Things at the address that are not a live socket.
  const odd = mkdtempSync(path.join(tmp, 'odd-'));
  const fileAddr = path.join(odd, '.agent.sock');
  writeFileSync(fileAddr, 'x');
  check('lock: a regular file at the address is free for both',
    (await lockMain.queryLock(odd, 'agent')).state === 'free' && (await ajson(['lock-query', fileAddr, '500']))?.state === 'free');
  const takeFile = await arun(['lock-hold-home', odd, fileAddr, 'agent', 'go', '0']);
  check('lock: Go replaces a regular file at the address, as Node does (rmSync)', takeFile.code === 0 && takeFile.out.startsWith('ready'));
  const dirHome = mkdtempSync(path.join(tmp, 'dir-'));
  mkdirSync(path.join(dirHome, '.agent.sock'));
  const nodeDir = await lockMain.InstanceLock.acquire(dirHome, 'agent', 'n').catch((e) => ({ error: (e as Error).message }));
  const goDir = await arun(['lock-hold-home', dirHome, path.join(dirHome, '.agent.sock'), 'agent', 'go', '0']);
  check('lock: a folder at the address: neither takes it nor removes it',
    !('lock' in (nodeDir as object)) && goDir.code !== 0 && statSync(path.join(dirHome, '.agent.sock')).isDirectory(), `${JSON.stringify(nodeDir)} / go exit ${goDir.code}`);

  // The xplat helpers.
  const base = mkdtempSync(path.join(tmp, 'rt-'));
  const nodeDirRt = lockX.lockRuntimeDir(process.getuid!(), base);
  const goRt = json(['runtime-dir', base]);
  check('lock: PrivateRuntimeDir = lockRuntimeDir (same path, 0700)', goRt?.ok && goRt.dir === nodeDirRt && (statSync(nodeDirRt).mode & 0o777) === 0o700);
  chmodSync(nodeDirRt, 0o755);
  let nodeRefused = false;
  try { lockX.lockRuntimeDir(process.getuid!(), base); } catch { nodeRefused = true; }
  check('lock: both refuse a runtime folder open to others', nodeRefused && json(['runtime-dir', base])?.ok === false);
  for (const h of ['/mnt/c/Users/x', '/mnt/d/', '/MNT/C/x', '/mnt/cc/x', '/tmp', '/mnt/wsl/x'])
    check(`lock: onDrvFs(${h}) alike`, json(['on-drvfs', h]) === lockX.onDrvFs(h));
  if (existsSync('/mnt/c/Windows')) check('lock: a real DrvFs path is DrvFs for both', json(['on-drvfs', '/mnt/c/Windows']) === true && lockX.onDrvFs('/mnt/c/Windows'));
}

async function procChecks() {
  const tag = `pa-go-proc-${randomBytes(4).toString('hex')}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)', tag, 'with space', 'q"uote', 'ünï'], { stdio: 'ignore' });
  await sleep(300);
  const nodeRows = await procMain.processTable();
  const go = json(['proc-table']) as { ms: number; rows: Array<{ pid: number; ppid: number; cmd: string }> };
  const byPid = new Map(go.rows.map((r) => [r.pid, r]));
  let common = 0, ppidSame = 0, cmdSame = 0;
  const diffs: string[] = [];
  for (const r of nodeRows) {
    const g = byPid.get(r.pid);
    if (!g) continue;
    common++;
    if (g.ppid === r.ppid) ppidSame++;
    if (g.cmd === r.cmd) cmdSame++;
    else if (diffs.length < 3) diffs.push(`${r.pid}: node=${JSON.stringify(r.cmd.slice(0, 60))} go=${JSON.stringify(g.cmd.slice(0, 60))}`);
  }
  check(`proc: same processes (${common} of ${nodeRows.length} Node rows in ${go.rows.length} Go rows)`, common >= nodeRows.length - 3);
  check(`proc: parents identical (${ppidSame}/${common})`, ppidSame >= common - 1);
  check(`proc: command lines identical (${cmdSame}/${common})`, cmdSame >= common - 2, diffs.join(' | '));
  const n = nodeRows.find((r) => r.pid === child.pid);
  const g = byPid.get(child.pid!);
  check('proc: a child with spaces, quotes and non-ASCII reads the same', !!n && n.cmd === g?.cmd && g.cmd.includes('ünï') && g.ppid === process.pid, g?.cmd);
  console.log(`      timing: Go ${go.ms.toFixed(1)} ms`);
  check('proc: alive(this process)', json(['alive', String(process.pid)]) === true);
  check('proc: alive(1) (EPERM counts)', json(['alive', '1']) === procMain.isAlive(1));
  child.kill();
  await exited(child);
  await sleep(100);
  check('proc: not alive after exit, as Node', json(['alive', String(child.pid)]) === false && !procMain.isAlive(child.pid!));
}

function diskChecks() {
  for (const p of [tmp, '/', moduleRoot]) {
    const f = statfsSync(p);
    const g = json(['disk', p]);
    check(`disk[${p.slice(0, 30)}]: bsize and blocks identical to statfsSync`, g?.bsize === f.bsize && g.blocks === f.blocks, JSON.stringify(g));
    check(`disk[${p.slice(0, 30)}]: MB as Node computes them`,
      Math.abs(g?.freeMb - Math.round((f.bavail * f.bsize) / 1048576)) <= 64 && g.totalMb === Math.round((f.blocks * f.bsize) / 1048576));
  }
}

async function httpChecks() {
  const max = 1000;
  const routes: Record<string, (res: http.ServerResponse) => void> = {
    small: (res) => res.end(JSON.stringify({ a: 1, b: [true, null, 'x'] })),
    exact: (res) => res.end(Buffer.alloc(max, 0x61)),
    over: (res) => res.end(Buffer.alloc(max + 1, 0x61)),
    chunkedOver: (res) => { res.write(Buffer.alloc(600, 0x20)); setTimeout(() => res.end(Buffer.alloc(600, 0x20)), 20); },
    chunkedExact: (res) => { res.write('['); res.end(`${' '.repeat(max - 2)}]`); },
    empty: (res) => res.end(),
    notJson: (res) => res.end('{nope'),
    bom: (res) => res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')])),
    trailing: (res) => res.end('{"a":1} x'),
    status500: (res) => { res.statusCode = 500; res.end('{"error":"x"}'); },
  };
  const server = http.createServer((req, res) => routes[req.url!.slice(1)]!(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    for (const name of Object.keys(routes)) {
      const nb = await idMain.readBodyCapped(await fetch(`${base}/${name}`), max);
      const gb = await ajson(['http-capped', `${base}/${name}`, String(max)]);
      check(`http: readBodyCapped '${name}' alike`, gb?.ok === (nb !== undefined) && (nb === undefined || Buffer.from(gb.body, 'base64').equals(nb)));
      const nj = await idMain.readJsonCapped(await fetch(`${base}/${name}`), max);
      const gj = await ajson(['http-json', `${base}/${name}`, String(max)]);
      check(`http: readJsonCapped '${name}' alike`, gj?.ok === (nj !== undefined) && (nj === undefined || JSON.stringify(gj.value) === JSON.stringify(nj)));
    }
  } finally {
    server.close();
  }
}

async function storeChecks() {
  // Device credential: secret-store.ts' POSIX file both ways.
  const h = mkdtempSync(path.join(tmp, 'cred-'));
  const s1 = `dsk_${randomBytes(24).toString('base64url')}`;
  await storeMain.createSecretStore(h, 'linux').save(s1);
  const g1 = json(['store-load', 'file', h]);
  check('store: Node save -> Go load (file)', g1?.value === s1 && g1.exists === true);
  const s2 = `dsk_${randomBytes(24).toString('base64url')}`;
  run(['store-save', 'file', h], s2);
  check('store: Go save -> Node load (file)', (await storeMain.createSecretStore(h, 'linux').load()) === s2);
  check('store: the file stays 0600', (statSync(path.join(h, 'credentials')).mode & 0o777) === 0o600);
  writeFileSync(path.join(h, 'credentials'), '  \n');
  check('store: a blank file is no secret for both', (await storeMain.createSecretStore(h, 'linux').load()) === null && json(['store-load', 'file', h])?.found === false);
  check('store: Go load with no file', json(['store-load', 'file', mkdtempSync(path.join(tmp, 'none-'))])?.exists === false);

  // Guardian key with the file backend: identity.ts with a pass-through protect/unprotect pair.
  const same = async (t: string) => t;
  const k1 = mkdtempSync(path.join(tmp, 'gk-node-'));
  const pub1 = await idMain.ensureGuardianKey(k1, same);
  const msgFile = path.join(k1, 'msg.json');
  const text = JSON.stringify({ deviceId: 'd', ts: new Date().toISOString(), note: 'héllo ✓' });
  writeFileSync(msgFile, text);
  const sg = json(['gkey-sign', k1, msgFile]);
  const pk1 = createPublicKey({ key: Buffer.from(pub1, 'base64'), format: 'der', type: 'spki' });
  check('gkey: Go loads a Node file-backend key.dpapi (backend file)', sg?.publicKey === pub1 && sg.backend === 'file');
  check('gkey: Go signature verifies in Node', !!sg?.signature && verify(null, Buffer.from(text), pk1, Buffer.from(sg.signature, 'base64')));
  const nk = await idMain.loadGuardianKey(k1, same);
  check('gkey: identical Ed25519 signatures', !!nk && sign(null, Buffer.from(text), nk).toString('base64') === sg?.signature);
  const k2 = mkdtempSync(path.join(tmp, 'gk-go-'));
  const pub2 = run(['gkey-ensure', k2, 'file']).out;
  const nk2 = await idMain.loadGuardianKey(k2, same);
  check('gkey: Node loads a Go file-backend key', !!nk2);
  check('gkey: key.dpapi 0600, key.pub 44-byte SPKI', (statSync(idMain.guardianKeyFile(k2)).mode & 0o777) === 0o600 &&
    Buffer.from(pub2, 'base64').length === 44 && readFileSync(idMain.guardianPublicKeyFile(k2), 'utf8') === pub2);
  if (nk2) {
    const pk2 = createPublicKey({ key: Buffer.from(pub2, 'base64'), format: 'der', type: 'spki' });
    check('gkey: Node signature with the Go key verifies with Go key.pub', verify(null, Buffer.from(text), pk2, sign(null, Buffer.from(text), nk2)));
  }
  check('gkey: Node ensureGuardianKey keeps the Go pair', (await idMain.ensureGuardianKey(k2, same)) === pub2);
  check("gkey: Node's default (DPAPI) unprotect can't read it off Windows: null, as today", (await idMain.loadGuardianKey(k2)) === null);
}

// ---- keepers ----

/** A fake loginctl (Linger=yes), so neither side ever turns linger on. */
const nodeRun = async (cmd: string, args: string[], opts: { input?: string } = {}) => {
  if (cmd === 'loginctl') return { code: 0, stdout: 'yes\n', stderr: '' };
  return keepers.posixRun(cmd, args, opts);
};

const specs = (home: string) => [
  {
    command: '/bin/sleep',
    args: ['300'],
    env: { PATH: '/usr/bin:/bin', POCKET_AGENT_HOME: home, POCKET_AGENT_KEEPER: 'systemd' },
    description: 'Pocket Agent interop test: delete me',
    workingDirectory: home,
  },
  {
    command: '/opt/a b/node',
    args: ['/x/100%/s.js', '--home', "/it's \"q\" $HOME", 'ünï', '', 'a\\b'],
    env: { A_B: '1', AB: '2', a: '3', A1: '4', Path: 'x', PATH: '/p q:%h', _X: '"$"', ODD: 'a&b<c>"d"' },
    description: 'Desc 100% & <x>',
    workingDirectory: '/w d/x',
    logFile: '/l/o g.log',
  },
];

async function keeperChecks() {
  const home = mkdtempSync(path.join(tmp, 'kp-'));
  const linkHome = path.join(tmp, `kp-link-${randomBytes(3).toString('hex')}`);
  symlinkSync(home, linkHome);
  const def = path.join(os.homedir(), '.config', 'pocket-agent');
  for (const b of ['systemd', 'launchd', 'cron'])
    for (const r of ['supervisor', 'guardian']) {
      const n = keepers.keeperName(b, r, home, def);
      check(`keeper: name ${b}/${r} alike (${n})`, run(['keeper-name', b, r, home, def]).out === n);
      check(`keeper: name ${b}/${r} through a symlinked home alike (realpath)`, run(['keeper-name', b, r, linkHome, def]).out === keepers.keeperName(b, r, linkHome, def) && keepers.keeperName(b, r, linkHome, def) === n);
      check(`keeper: default home ${b}/${r} alike`, run(['keeper-name', b, r, def, def]).out === keepers.keeperName(b, r, def, def));
    }

  // Byte-identical renders.
  for (const [i, sp] of specs(home).entries()) {
    const input = JSON.stringify(sp);
    check(`keeper: systemd unit #${i} byte-identical`, run(['keeper-render', 'systemd', 'x.service'], input).out === systemdK.renderUnit(sp));
    check(`keeper: cron line #${i} byte-identical`, run(['keeper-render', 'cron', 'pocket-agent-supervisor-t'], input).out === cronK.renderCronLine('pocket-agent-supervisor-t', sp));
    check(`keeper: launchd plist #${i} byte-identical`, run(['keeper-render', 'launchd', 'com.mrcodium.pocket-agent.supervisor'], input).out === launchdK.renderPlist('com.mrcodium.pocket-agent.supervisor', sp));
  }
  const evil = { ...specs(home)[0], args: ['a\nExecStartPre=/bin/evil'] };
  let nodeErr = '';
  try { systemdK.renderUnit(evil); } catch (e) { nodeErr = (e as Error).message; }
  const goErr = run(['keeper-render', 'systemd', 'x.service'], JSON.stringify(evil));
  check('keeper: a line break is refused by both, same message', goErr.code === 2 && goErr.err.trim() === nodeErr, goErr.err.trim());

  await systemdChecks(home, def);
  await cronChecks(home, def);
  await launchdChecks(home);
}

async function systemdChecks(home: string, def: string) {
  if (!keepers.posixKeeperBackend('linux', { ...process.env, POCKET_AGENT_SUPERVISION: '' }) || !systemdK.systemdUserAvailable()) {
    check('systemd: a user manager answers (skipping the real unit checks)', false);
    return;
  }
  const name = keepers.keeperName('systemd', 'guardian', home, def);
  const sp = specs(home)[0];
  const input = JSON.stringify(sp);
  const node = new systemdK.SystemdUserService(name, nodeRun);
  const sctl = (...a: string[]) => { try { return execFileSync('systemctl', ['--user', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return String((e as { stdout?: string }).stdout ?? ''); } };
  try {
    const notes = json(['keeper-install', 'systemd', name], input);
    check(`systemd: Go installs ${name}`, Array.isArray(notes), JSON.stringify(notes));
    check('systemd: the unit is in the user unit folder, as Node would write it', readFileSync(node.file, 'utf8') === systemdK.renderUnit(sp));
    await sleep(500);
    const ns = await node.status();
    const gs = json(['keeper-status', 'systemd', name]);
    check('systemd: Node and Go status agree (active/running, pid, command)', ns.installed && gs.installed && ns.status === 'active/running' && gs.status === ns.status && gs.pid === ns.pid && gs.command === ns.command && !gs.disabled, `${JSON.stringify(ns)} / ${JSON.stringify(gs)}`);
    check('systemd: Node isCurrent for the Go-installed unit', (await node.isCurrent(sp)) === true && json(['keeper-current', 'systemd', name], input) === true);
    check('systemd: the kept process runs with the spec', !!gs.pid && readFileSync(`/proc/${gs.pid}/cmdline`, 'utf8') === '/bin/sleep\u0000300\u0000');
    const oldPid = gs.pid;
    run(['keeper-end', 'systemd', name]);
    await sleep(6500); // RestartSec=5
    const after = json(['keeper-status', 'systemd', name]);
    check('systemd: Go end (SIGTERM to main): Restart=always brings it back with a new pid', after.status === 'active/running' && after.pid && after.pid !== oldPid, JSON.stringify(after));
    sctl('stop', name);
    check('systemd: stopped: Go status inactive/dead', json(['keeper-status', 'systemd', name])?.status === 'inactive/dead');
    check('systemd: Go runNow starts it', json(['keeper-run', 'systemd', name]) === true && (await node.status()).status === 'active/running');
    sctl('disable', name);
    check('systemd: the user disables it: both report disabled', json(['keeper-status', 'systemd', name])?.disabled === true && (await node.status()).disabled === true);
    check('systemd: and neither calls it current', json(['keeper-current', 'systemd', name], input) === false && (await node.isCurrent(sp)) === false);
    sctl('stop', name);
    rmSync(node.file);
    sctl('daemon-reload');
    sctl('mask', name);
    check('systemd: masked: both report disabled', json(['keeper-status', 'systemd', name])?.disabled === true && (await node.status()).disabled === true);
    const refused = run(['keeper-install', 'systemd', name], input);
    check('systemd: Go install refuses the user\'s mask (not explicit)', refused.code === 2 && /masked \(turned off by you\)/.test(refused.err), refused.err.trim());
    check('systemd: Go explicit install unmasks and installs', run(['keeper-install', 'systemd', name, 'explicit'], input).code === 0 && json(['keeper-current', 'systemd', name], input) === true);
    check('systemd: Node remove of the Go unit', (await node.remove()) === true && !existsSync(node.file));
    check('systemd: Go sees it gone; remove again is false', json(['keeper-status', 'systemd', name])?.installed === false && json(['keeper-remove', 'systemd', name]) === false);
    await node.install(sp);
    check('systemd: Node install, Go current + status', json(['keeper-current', 'systemd', name], input) === true && json(['keeper-status', 'systemd', name])?.status === 'active/running');
    check('systemd: Go remove of the Node unit', json(['keeper-remove', 'systemd', name]) === true && !existsSync(node.file) && (await node.status()).installed === false);
  } finally {
    sctl('disable', '--now', name);
    sctl('unmask', name);
    rmSync(node.file, { force: true });
    sctl('daemon-reload');
    sctl('reset-failed', name);
  }
}

async function cronChecks(home: string, def: string) {
  let before: string | null = null;
  try { before = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { before = null; }
  const marker = `${keepers.keeperName('cron', 'guardian', home, def)}-t${randomBytes(3).toString('hex')}`;
  const sp = { ...specs(home)[0], command: '/bin/sleep', args: ['1'] };
  const input = JSON.stringify(sp);
  const node = new cronK.CrontabEntry(marker, nodeRun, async () => true);
  try {
    check('cron: Go install', run(['keeper-install', 'cron', marker], input).code === 0);
    const tab = execFileSync('crontab', ['-l'], { encoding: 'utf8' });
    check('cron: the crontab keeps what was there and ends with our line', tab === `${before ? `${before.replace(/\n+$/, '')}\n` : ''}${cronK.renderCronLine(marker, sp)}\n`);
    check('cron: Node isCurrent for the Go line', (await node.isCurrent(sp)) === true);
    const ns = await node.status();
    const gs = json(['keeper-status', 'cron', marker]);
    check('cron: status alike', gs.installed && gs.status === ns.status && gs.command === ns.command && !gs.disabled, `${JSON.stringify(ns)} / ${JSON.stringify(gs)}`);
    const t2 = tab.replace(new RegExp(`^(\\* \\* \\* \\* \\* .*# ${marker})$`, 'm'), '#$1');
    execFileSync('crontab', ['-'], { input: t2 });
    check('cron: commented out by the user: both disabled', json(['keeper-status', 'cron', marker])?.disabled === true && (await node.status()).disabled === true);
    check('cron: Go runNow refuses a commented line', json(['keeper-run', 'cron', marker]) === false);
    const refused = run(['keeper-install', 'cron', marker], input);
    check('cron: Go install refuses it (not explicit)', refused.code === 2 && /commented out/.test(refused.err));
    check('cron: Node remove of the Go line', (await node.remove()) === true && json(['keeper-status', 'cron', marker])?.installed === false);
    await node.install(sp);
    check('cron: Node install, Go current', json(['keeper-current', 'cron', marker], input) === true);
    check('cron: Go remove of the Node line', json(['keeper-remove', 'cron', marker]) === true && (await node.status()).installed === false);
  } finally {
    const now = (() => { try { return execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } })();
    const cleaned = cronK.withoutLine(now, marker);
    if (before === null && !cleaned.trim()) execFileSync('crontab', ['-r'], { stdio: 'ignore' });
    else execFileSync('crontab', ['-'], { input: cleaned });
    let after: string | null = null;
    try { after = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { after = null; }
    check('cron: the crontab is back as it was', after === before || (before === null && after === null), JSON.stringify(after));
  }
}

/**
 * launchd on Linux: a fake `launchctl` on PATH with a little state (loaded / disabled / pid), used
 * by both sides, so the Go and Node LaunchAgents can be compared call by call.
 */
async function launchdChecks(home: string) {
  const bin = mkdtempSync(path.join(tmp, 'lbin-'));
  const state = path.join(bin, 'state');
  const log = path.join(bin, 'log');
  writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh
echo "$*" >> ${log}
S=${state}
case "$1" in
  print) [ -f $S.loaded ] && { printf '\\tstate = running\\n\\tpid = 4242\\n'; exit 0; }; exit 113 ;;
  print-disabled) [ -f $S.disabled ] && printf '\\t"%s" => disabled\\n' "$LABEL"; exit 0 ;;
  bootstrap) touch $S.loaded ;;
  bootout) rm -f $S.loaded ;;
  enable) rm -f $S.disabled ;;
esac
exit 0
`, { mode: 0o755 });
  const fakeHome = mkdtempSync(path.join(tmp, 'lhome-'));
  const label = 'com.mrcodium.pocket-agent.guardian.test';
  const env = { ...process.env, PATH: `${bin}:${process.env['PATH']}`, HOME: fakeHome, LABEL: label };
  const sp = specs(home)[1];
  const input = JSON.stringify(sp);
  const uid = process.getuid!();
  const nodeRunL = async (cmd: string, args: string[]) => {
    try { return { code: 0, stdout: execFileSync(path.join(bin, cmd), args, { encoding: 'utf8', env }), stderr: '' }; } catch (e) { const x = e as { status: number; stdout: string }; return { code: x.status, stdout: String(x.stdout ?? ''), stderr: '' }; }
  };
  const node = new launchdK.LaunchAgent(label, nodeRunL, path.join(fakeHome, 'Library', 'LaunchAgents'), uid);
  const reset = () => { for (const f of [log, `${state}.loaded`, `${state}.disabled`]) rmSync(f, { force: true }); rmSync(node.file, { force: true }); };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const g = (verb: string, extra: string[] = [], inp = '') => run([`keeper-${verb}`, 'launchd', label, ...extra], inp, env);
  const steps: Array<[string, () => Promise<unknown>, () => unknown]> = [
    ['install (fresh)', () => node.install(sp), () => g('install', [], input)],
    ['install (loaded: bootout, bootstrap)', () => node.install(sp), () => g('install', [], input)],
    ['status', () => node.status(), () => g('status')],
    ['runNow (loaded: kickstart)', () => node.runNow(), () => g('run')],
    ['end', () => node.end(), () => g('end')],
    ['remove', () => node.remove(), () => g('remove')],
    ['runNow (nothing)', () => node.runNow(), () => g('run')],
  ];
  const snap = () => ({
    loaded: existsSync(`${state}.loaded`),
    disabled: existsSync(`${state}.disabled`),
    plist: existsSync(node.file) ? readFileSync(node.file, 'utf8') : null,
  });
  const restore = (x: ReturnType<typeof snap>) => {
    reset();
    if (x.loaded) writeFileSync(`${state}.loaded`, '');
    if (x.disabled) writeFileSync(`${state}.disabled`, '');
    if (x.plist !== null) { mkdirSync(path.dirname(node.file), { recursive: true }); writeFileSync(node.file, x.plist); }
  };
  reset();
  for (const [what, n, gofn] of steps) {
    // Each step from the same starting state: Node first, then Go; calls and end states compared.
    const start = snap();
    rmSync(log, { force: true });
    await n();
    const nc = calls();
    const nodeEnd = snap();
    restore(start);
    gofn();
    const gc = calls();
    const goEnd = snap();
    check(`launchd: ${what}: same launchctl calls`, nc === gc, `node=${JSON.stringify(nc)} go=${JSON.stringify(gc)}`);
    check(`launchd: ${what}: same plist and launchd state after`, JSON.stringify(nodeEnd) === JSON.stringify(goEnd));
  }
  // A user disable (print-disabled lists it): both refuse an automatic install, both report it.
  reset();
  await node.install(sp);
  writeFileSync(`${state}.disabled`, '');
  const ns = await node.status();
  const gs = JSON.parse(g('status').out);
  check('launchd: a user disable is reported by both', ns.disabled === true && gs.disabled === true && gs.pid === ns.pid && gs.command === ns.command, `${JSON.stringify(ns)} / ${JSON.stringify(gs)}`);
  const refused = g('install', [], input);
  check('launchd: Go install refuses the user disable (not explicit)', refused.code === 2 && /disabled in launchd/.test(refused.err));
  rmSync(log, { force: true });
  g('install', ['explicit'], input);
  check('launchd: explicit install enables, boots out, bootstraps', /^enable gui\/\d+\/.*\n(print.*\n)*bootout .*\nbootstrap gui\/\d+ /m.test(calls()), calls());
  reset();
}

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const want = (n: string) => !only || only.includes(n);
try {
  if (want('lock')) await lockChecks();
  if (want('proc')) await procChecks();
  if (want('disk')) diskChecks();
  if (want('http')) await httpChecks();
  if (want('store')) await storeChecks();
  if (want('keeper')) await keeperChecks();
} catch (e) {
  check(`no exception: ${(e as Error).stack}`, false);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed, ${passed} passed` : `all ${passed} passed`);
process.exit(failed ? 1 : 0);
