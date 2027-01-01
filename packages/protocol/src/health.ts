import { z } from 'zod';

export const DependencyHealth = z.object({
  status: z.enum(['up', 'down']),
  latencyMs: z.number().nonnegative().optional(),
  error: z.string().optional(),
});
export type DependencyHealth = z.infer<typeof DependencyHealth>;

/** Response body of `GET /health` on the API. */
export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.literal('pocket-agent-api'),
  version: z.string(),
  /** The git commit this server was built from (when the host says), to check what is deployed. */
  commit: z.string().max(64).optional(),
  uptimeSeconds: z.number().nonnegative(),
  checks: z.object({
    database: DependencyHealth,
    redis: DependencyHealth,
    /** Redis pub/sub between API instances: subscribed to every channel and receiving (newer APIs). */
    bus: DependencyHealth.extend({
      subscriber: z.string(),
      channels: z.number().int().nonnegative(),
      subscribed: z.number().int().nonnegative(),
      probeAgeMs: z.number().nonnegative().nullable(),
    }).optional(),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
