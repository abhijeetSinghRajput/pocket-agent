import { NEW_TOOLS_ASK } from '../../src/integrations/policy.js';
import type { IntegrationStore } from '../../src/integrations/store.js';

/**
 * Makes connections behave like ones added before 3.7.0 (read-only tools run without asking), for tests about other
 * things (transports, confirmations, grants) that rely on that default. Milestone 9.1's own tests cover the new one.
 */
export async function asAddedBefore37(store: IntegrationStore): Promise<void> {
  await store.transact((file) => {
    for (const c of file.integrations) delete c.tools[NEW_TOOLS_ASK];
  });
}
