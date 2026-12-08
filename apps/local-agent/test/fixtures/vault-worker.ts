import { Vault, type GoogleTokens } from '../../src/integrations/vault.js';
import { GoogleTokenSource } from '../../src/integrations/google-oauth.js';
import { withVaultLock } from '../../src/integrations/vault-lock.js';
import type { ManagedGoogleResult } from '@pocket-agent/protocol';

// Runs only against a test-created temporary home. Real Windows DPAPI and real OS file locking.
const home = process.argv[2]!;
const vault = Vault.inHome(home);
const gates = new Map<string, () => void>();
type Message = {
  requestId: string;
  op: string;
  account?: string;
  tokens?: GoogleTokens;
  result?: ManagedGoogleResult;
  gate?: string;
};
const pending = (id: string) =>
  new Promise<void>((resolve) => {
    gates.set(id, resolve);
    process.send!({ pending: id });
  });
process.on('message', (input: Message) => {
  void (async () => {
    const { requestId, op, account = 'gmail' } = input;
    try {
      let result: unknown;
      if (op === 'set') await vault.setGoogleTokens(account, input.tokens);
      else if (op === 'remove') await vault.removeIntegration(account);
      else if (op === 'reset') await vault.reset();
      else if (op === 'read') result = await vault.getGoogleTokens(account);
      else if (op === 'refresh') {
        const source = new GoogleTokenSource(vault, account, fetch, Date.now, async () => {
          await pending(requestId);
          return input.result!;
        });
        result = await source.accessToken();
      } else if (op === 'invalidate') {
        const read = vault.getGoogleTokens.bind(vault);
        vault.getGoogleTokens = async (id) => {
          const old = await read(id);
          await pending(requestId);
          return old;
        };
        try {
          await new GoogleTokenSource(vault, account).invalidate();
        } finally {
          vault.getGoogleTokens = read;
        }
      } else if (op === 'release') {
        gates.get(input.gate!)?.();
        gates.delete(input.gate!);
      } else if (op === 'hold-lock') {
        await withVaultLock(vault.file, async () => pending(requestId));
      } else throw new Error('Unknown fixture operation');
      process.send!({ requestId, result });
    } catch (error) {
      process.send!({ requestId: input.requestId, error: (error as Error).message });
    }
  })();
});
process.on('disconnect', () => process.exit(0));
