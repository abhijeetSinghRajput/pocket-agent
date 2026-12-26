// Prints the fingerprint and version of an installed runtime folder (read-only).
import { packageFingerprint, packageVersion } from '../../src/guardian/fingerprint.js';
const dir = process.argv[2]!;
console.log(packageVersion(dir), packageFingerprint(dir)?.slice(0, 16));
