import type { FastifyHelmetOptions } from '@fastify/helmet';

/**
 * For JSON endpoints that only programs call, many times a minute (Render's health check, every PC's
 * Guardian): the headers that tell a browser how to treat a page are left out, about 700 bytes of
 * each response. HSTS and nosniff stay.
 */
export const MACHINE_HEADERS = {
  helmet: {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    dnsPrefetchControl: false,
    frameguard: false,
    hidePoweredBy: false,
    ieNoOpen: false,
    originAgentCluster: false,
    permittedCrossDomainPolicies: false,
    referrerPolicy: false,
    xssFilter: false,
  },
} satisfies { helmet: FastifyHelmetOptions };
