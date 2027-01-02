// The two timing tiers of the real-process e2e suites. Every deliberate wait a suite makes (an
// outage it keeps up, a "stays stopped" window, the Guardian's test-timing.json) comes from here,
// so no suite hardcodes a number and the two tiers are easy to compare.
//
//   E2E_TIMING=fast   (default) short waits: a routine regression run. Every assertion is the same;
//                     the proofs are shorter (an outage of 20 s instead of 70 s, and so on).
//   E2E_TIMING=real   the design's waits: what the suites did before the switch existed, for the
//                     final run before a release. GUARDIAN_E2E_PRODUCTION=1 implies it (and keeps
//                     its own meaning in guardian-e2e: the Guardian's production waits, no test file).
//
// Timeouts (how long a suite waits for something that must happen) are not here: they are
// maximums, the same in both tiers, except the few that follow a wait from this table.
export type Tier = 'fast' | 'real';

const requested = process.env['E2E_TIMING'];
if (requested !== undefined && requested !== 'fast' && requested !== 'real')
  throw new Error(`E2E_TIMING must be "fast" or "real" (got "${requested}")`);
export const TIER: Tier =
  requested === 'real' || process.env['GUARDIAN_E2E_PRODUCTION'] === '1' ? 'real' : 'fast';

/** The Guardian's <home>/guardian/test-timing.json (any of the brain's TIMING fields + tickMs). */
export interface GuardianTestTiming {
  tickMs?: number;
  stableMs?: number;
  supervisorGraceMs?: number;
  taskRunEveryMs?: number;
  taskRegisterEveryMs?: number;
  agentDownMs?: number;
  crashWindowMs?: number;
  crashLivedMs?: number;
  interruptedMs?: number;
  rollbackEveryMs?: number;
  /** Go Guardian only: the least time between two `node --version` probes of guardian.json's node. */
  nodeProbeMs?: number;
}

type Pair<T> = { fast: T; real: T };
const ms = (fast: number, real: number): Pair<number> => ({ fast, real });

/** Every wait, fast and real side by side (milliseconds unless the name says otherwise). */
export const TABLE = {
  reliability: {
    /** After `stop`: how long the agent is watched to stay stopped. */
    stoppedStays: ms(8_000, 15_000),
    /** After the supervisor was killed and came back: the agent must still not be started. */
    stoppedAfterSupervisorRestart: ms(5_000, 8_000),
    /** The fake backend answers 401 this long. */
    authRejectFor: ms(20_000, 40_000),
    /** How far into the rejections the agent is checked to be alive. */
    authRejectObserve: ms(15_000, 35_000),
    /** The fake backend is down this long. */
    backendDown: ms(10_000, 20_000),
    /** After revocation made the agent exit: nothing may start it in this window. */
    revokedStays: ms(8_000, 15_000),
  },
  guardian: {
    /** The Guardian's test-timing.json for guardian-e2e (real = the suite's values before the tiers). */
    timing: {
      fast: {
        tickMs: 5_000,
        stableMs: 30_000,
        supervisorGraceMs: 10_000,
        taskRunEveryMs: 15_000,
        taskRegisterEveryMs: 10_000,
        agentDownMs: 15_000,
        crashWindowMs: 90_000,
        interruptedMs: 15_000,
        rollbackEveryMs: 0,
      },
      real: {
        tickMs: 5_000,
        stableMs: 60_000,
        supervisorGraceMs: 20_000,
        taskRunEveryMs: 30_000,
        taskRegisterEveryMs: 20_000,
        agentDownMs: 45_000,
        crashWindowMs: 5 * 60_000,
        interruptedMs: 30_000,
        rollbackEveryMs: 0,
      },
    } as Pair<GuardianTestTiming>,
    /** Timeout for "last known good recorded" (follows stableMs). */
    lkgRecorded: ms(90_000, 150_000),
    /** Seconds the idle Guardian is sampled for CPU/memory with the test ticks. */
    idleSampleSec: ms(20, 60),
    /** The fake backend is down this long (must outlast every Guardian wait that could roll back). */
    outage: ms(20_000, 70_000),
    /** Then it answers 401 this long... */
    rejectFor: ms(20_000, 70_000),
    /** ...and the suite waits this long before expecting the agent back online. */
    rejectObserve: ms(25_000, 75_000),
    /** After `stop`: the agent is watched to stay stopped (longer than every Guardian wait). */
    stoppedStays: ms(30_000, 90_000),
    /** After `autostart disable`: the supervisor task must not come back. */
    autostartOffStays: ms(30_000, 90_000),
    /** After `guardian off`: the Guardian must not come back (the supervisor checks its task every 60 s). */
    guardianOffStays: ms(65_000, 100_000),
    /** Settle after restarting the Guardian with the design's own ticks, then the sample length (s). */
    designIdleSettle: ms(10_000, 10_000),
    designIdleSampleSec: ms(60, 180),
    /** After revocation: nothing may come back in this window. */
    revokedStays: ms(20_000, 60_000),
  },
  guardianApi: {
    /** The Guardian's test-timing.json for guardian-api-e2e. */
    timing: {
      fast: { tickMs: 5_000, supervisorGraceMs: 10_000, taskRunEveryMs: 15_000, taskRegisterEveryMs: 10_000 },
      real: { tickMs: 5_000, supervisorGraceMs: 20_000, taskRunEveryMs: 30_000, taskRegisterEveryMs: 20_000 },
    } as Pair<GuardianTestTiming>,
    /** Heartbeats refused (unknown key) this long before local recovery is exercised. */
    refusedHeartbeats: ms(45_000, 150_000),
    /** After the Guardian was turned off from the app and the runtime restarted: settle before reading the view. */
    revokedViewSettle: ms(10_000, 20_000),
    /** After the device was revoked with no runtime: nothing may start in this window. */
    revokedStays: ms(25_000, 70_000),
  },
  guardianActions: {
    /** The Guardian's test-timing.json for guardian-actions-e2e. */
    timing: {
      fast: { tickMs: 5_000, supervisorGraceMs: 10_000 },
      real: { tickMs: 5_000, supervisorGraceMs: 20_000 },
    } as Pair<GuardianTestTiming>,
    /** After a remote stop: the agent is watched to stay stopped. */
    stoppedStays: ms(10_000, 30_000),
    /**
     * The API allows one restart/stop a minute. real: wait it out. fast (0): the suite ages the
     * earlier actions in its own test database instead, so the API's rule is exercised unchanged.
     */
    restartStopGapSleep: ms(0, 61_000),
  },
  guardianRepairs: {
    /**
     * The Guardian's test-timing.json for guardian-repairs-e2e. stableMs must outlast the gap
     * between "update to a good version" and "roll back" (else the new version is the last known
     * good and there is nothing to roll back to): with real's 61 s restart gap and two rollbacks
     * after one update (the damaged-backup case), 240 s. interruptedMs: how long starts stay paused
     * with no update running before the Guardian treats an update as cut short.
     */
    timing: {
      fast: { tickMs: 5_000, supervisorGraceMs: 10_000, stableMs: 60_000, interruptedMs: 15_000 },
      real: { tickMs: 5_000, supervisorGraceMs: 20_000, stableMs: 240_000, interruptedMs: 30_000 },
    } as Pair<GuardianTestTiming>,
    /** Timeout for a "last known good recorded" (follows stableMs). */
    lkgRecorded: ms(150_000, 360_000),
    /**
     * The API allows one restart-class action (restart, stop, rollback, reinstall, update) a
     * minute. real: wait it out. fast (0): the suite ages its own earlier actions in its own test
     * database instead. The ten-an-hour budget is aged in both tiers (the suite sends ~25).
     */
    restartGapSleep: ms(0, 61_000),
    /** An expired step-up. fast (0): the token's Redis key is expired; real: the 5-minute TTL is waited out. */
    stepUpExpiry: ms(0, 305_000),
    /** After actions signed with the wrong key were delivered: the agent is watched to stay running. */
    forgedStays: ms(15_000, 45_000),
    /** Unsigned / forged 401 revocations answered this long (the latch needs two a minute apart). */
    forgedRevocationFor: ms(150_000, 300_000),
  },
  sessionHost: {
    /**
     * session-host-e2e --stop-cycle: how long a "stop" that keeps chats lasts with turns running in
     * session hosts (a Claude Code and a Codex stand-in, also hosts of an older version).
     */
    stoppedFor: ms(60_000, 300_000),
    /**
     * The hosts' idle-orphan rule in that mode (POCKET_AGENT_HOST_IDLE_MS; 30 min in production):
     * shorter than stoppedFor, so the stop outlasts it. An idle host must end by it; busy ones not.
     */
    hostIdleMs: ms(20_000, 60_000),
  },
  guardianNodeMissing: {
    /**
     * The Go Guardian's test-timing.json for guardian-node-missing-e2e: it provisions after three
     * failed probes of guardian.json's node, nodeProbeMs apart (2 min in production).
     */
    timing: {
      fast: { tickMs: 3_000, supervisorGraceMs: 10_000, nodeProbeMs: 5_000 },
      real: { tickMs: 5_000, supervisorGraceMs: 20_000, nodeProbeMs: 120_000 },
    } as Pair<GuardianTestTiming>,
    /** Node gone → an automatic provisioning attempt has ended (3 probes, then the download). */
    attempt: ms(180_000, 600_000),
  },
  rehearsal: {
    /** After a rollback turned the Guardian off: it must not come back in this window. */
    guardianOffStays: ms(25_000, 70_000),
  },
} as const;

type Resolved<S> = S extends Pair<infer V> ? V : { [K in keyof S]: Resolved<S[K]> };
function resolve<S>(section: S, tier: Tier): Resolved<S> {
  if (section && typeof section === 'object' && 'fast' in section && 'real' in section)
    return (section as unknown as Pair<unknown>)[tier] as Resolved<S>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(section as Record<string, unknown>)) out[k] = resolve(v, tier);
  return out as Resolved<S>;
}

/** The waits of the current tier. */
export const T = resolve(TABLE, TIER);

/** One line for a suite's log. */
export const describeTiming = (): string =>
  `timing ${TIER}${process.env['GUARDIAN_E2E_PRODUCTION'] === '1' ? ' (GUARDIAN_E2E_PRODUCTION)' : ''}`;
