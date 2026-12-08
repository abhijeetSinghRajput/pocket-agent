import type { ShellOwner } from '@pocket-agent/protocol';

export const SHELL_OWNER_ENV = 'POCKET_AGENT_SHELL_OWNER';

/** A daemon or shared provider server may itself have been started inside a different chat. */
export function shellOwnerEnv(owner?: ShellOwner): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[SHELL_OWNER_ENV];
  delete env['CODEX_THREAD_ID'];
  delete env['CODEX_SESSION_ID'];
  if (owner) env[SHELL_OWNER_ENV] = JSON.stringify(owner);
  return env;
}

/** An explicit, malformed Pocket Agent identity must never fall back to an inherited Codex ID. */
export function shellOwnerClaim(env: NodeJS.ProcessEnv): unknown {
  const owner = env[SHELL_OWNER_ENV];
  const sessionId = env['CODEX_THREAD_ID'];
  if (owner !== undefined) {
    try {
      const parsed = JSON.parse(owner) as Partial<ShellOwner> | null;
      return sessionId && (parsed?.providerId !== 'codex' || parsed.sessionId !== sessionId) ? null : parsed;
    } catch {
      return null;
    }
  }
  return sessionId ? { providerId: 'codex', sessionId } : undefined;
}
