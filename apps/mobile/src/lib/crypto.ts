import { checkedRandom, runSealSelfTest, type SelfTestResult } from '@pocket-agent/core/seal-guard';
import * as Crypto from 'expo-crypto';

/**
 * Secrets typed in the app are sealed to a PC's key on this phone (docs/mcp-integrations-m5-plan.md
 * §3). Randomness comes only from `expo-crypto` (Android SecureRandom), checked for exactly the
 * bytes asked for; there is no fallback.
 */
export const secureRandom = checkedRandom((n) => Crypto.getRandomBytes(n));

let cached: SelfTestResult | null = null;

/** The fixed v1 vectors and live checks on this phone's JavaScript engine, once per app run. */
export function sealSelfTest(fresh = false): SelfTestResult {
  if (!cached || fresh) cached = runSealSelfTest(secureRandom, () => performance.now());
  return cached;
}

/** Whether the app runs on Hermes (what release builds use). */
export const onHermes = () => typeof (globalThis as { HermesInternal?: unknown }).HermesInternal === 'object';
