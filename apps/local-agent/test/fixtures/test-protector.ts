import type { Protector } from '../../src/integrations/vault.js';

/** Reversible stand-in for DPAPI in tests: the file must not contain the plain text. */
export const testProtector: Protector = {
  protect: async (p) => `T1:${Buffer.from(p).reverse().toString('base64')}`,
  unprotect: async (b) => Buffer.from(b.slice(3), 'base64').reverse().toString(),
};
