import { z } from 'zod';
import { ProviderId } from './enums.js';

/**
 * Live shells: long-running commands on the PC whose output the phone watches as it is written.
 * The PC keeps the output; the backend only relays it (nothing is stored). Live chunks flow only
 * while a phone watches a shell (`shell.read` with `watch`, renewed while it is on screen).
 */

/** At most this many characters in one chunk or answer (well inside a frame, even escaped). */
export const SHELL_CHUNK_MAX = 32 * 1024;
export const SHELLS_MAX = 50;

export const ShellStatus = z.enum(['running', 'exited', 'stopped', 'lost']);
export type ShellStatus = z.infer<typeof ShellStatus>;

export const ShellOwner = z.object({ providerId: ProviderId, sessionId: z.string().min(1).max(200) });
export type ShellOwner = Readonly<z.infer<typeof ShellOwner>>;

export function sameShellOwner(a: ShellOwner | null | undefined, b: ShellOwner | null | undefined): boolean {
  return !!a && !!b && a.providerId === b.providerId && a.sessionId === b.sessionId;
}

export const ShellInfo = z.object({
  shellId: z.string().regex(/^sh_[A-Za-z0-9_-]{6,40}$/),
  /** The chat it belongs to (its externalSessionId), when known. */
  sessionId: z.string().max(200).nullable(),
  owner: ShellOwner.nullish(),
  /** `wrapper`: started with `pocket-agent shell`; `claude`: a Claude Code background command. */
  source: z.enum(['wrapper', 'claude']),
  command: z.string().max(2000),
  cwd: z.string().max(1024),
  status: ShellStatus,
  exitCode: z.number().int().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }).nullable(),
  canStop: z.boolean(),
  /** Characters written so far: output offsets count from the first one. */
  size: z.number().int().min(0),
});
export type ShellInfo = z.infer<typeof ShellInfo>;

export const ShellChunk = z.object({
  shellId: ShellInfo.shape.shellId,
  sessionId: z.string().max(200).nullable(),
  owner: ShellOwner.nullish(),
  /** Where `text` starts in the shell's whole output. */
  offset: z.number().int().min(0),
  text: z.string().max(SHELL_CHUNK_MAX),
});
export type ShellChunk = z.infer<typeof ShellChunk>;

/** The phone asks: a chat's shells (or one), and optionally one shell's output from `from` on. */
export const ShellReadRequest = z.object({
  requestId: z.uuid(),
  sessionId: z.string().max(200).optional(),
  owner: ShellOwner.optional(),
  shellId: ShellInfo.shape.shellId.optional(),
  from: z.number().int().min(0).optional(),
  /** Send this shell's new output live for a minute (renewed while it is on screen). */
  watch: z.boolean().optional(),
});

export const ShellOutput = z.object({
  offset: z.number().int().min(0),
  text: z.string().max(SHELL_CHUNK_MAX),
  /** The offset to ask from next. */
  next: z.number().int().min(0),
});
export type ShellOutput = z.infer<typeof ShellOutput>;

export const ShellReadResultPayload = z.object({
  requestId: z.uuid(),
  shells: z.array(ShellInfo).max(SHELLS_MAX).default([]),
  output: ShellOutput.optional(),
  /** Why it could not be read (shell_not_found). */
  error: z.string().max(100).optional(),
});

/** What the app gets back from GET /devices/:id/shells. */
export const ShellsResponse = z.object({
  shells: z.array(ShellInfo),
  output: ShellOutput.optional(),
});
export type ShellsResponse = z.infer<typeof ShellsResponse>;

/** First Local Agent version with live shells. */
export const SHELLS_MIN_AGENT_VERSION = '3.5.0';
