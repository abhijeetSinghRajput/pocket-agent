// Prints the pid holding each Pocket Agent lock of a state folder (read-only): agent supervisor guardian.
import { queryLock } from '../../src/instance-lock.js';
const home = process.argv[2]!;
const out: string[] = [];
for (const role of ['agent', 'supervisor', 'guardian'] as const) {
  const l = await queryLock(home, role);
  out.push(l.state === 'held' ? String(l.info.pid) : l.state);
}
console.log(out.join(' '));
