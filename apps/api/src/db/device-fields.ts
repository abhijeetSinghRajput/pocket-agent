import type { Device, Prisma } from '../generated/prisma/client.js';

/**
 * A PC's row is mostly what the PC reports about itself: its MCP integrations mirror alone reaches
 * 120 KB. Pass one of these as `omit` unless the query's result really uses those fields; the type
 * then says they aren't there.
 */
export const NO_MIRROR = { integrations: true } as const satisfies Prisma.DeviceOmit;
export type DeviceNoMirror = Omit<Device, keyof typeof NO_MIRROR>;

/** For checking who a PC is (every Guardian poll and heartbeat, every connect): none of its reports. */
export const NO_REPORTS = {
  integrations: true,
  projects: true,
  models: true,
  usage: true,
  health: true,
  agents: true,
  guardianHealth: true,
} as const satisfies Prisma.DeviceOmit;
export type DeviceNoReports = Omit<Device, keyof typeof NO_REPORTS>;
