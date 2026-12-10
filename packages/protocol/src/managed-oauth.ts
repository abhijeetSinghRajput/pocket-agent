import { z } from 'zod';
import type { Platform } from './enums.js';

export const GoogleAccountIdentity = z.object({
  subject: z.string().min(1).max(255),
  email: z.string().max(200).nullable(),
  name: z.string().max(200).optional(),
  picture: z.string().max(2048).optional(),
});

/** Only sent over the authenticated PC HTTPS channel, never in a mirror or event. */
export const ManagedGoogleResult = z.object({
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number(),
  scope: z.string(),
  identity: GoogleAccountIdentity,
});
export type ManagedGoogleResult = z.infer<typeof ManagedGoogleResult>;

export const ManagedGoogleRequest = z.discriminatedUnion('grant', [
  z.object({
    grant: z.literal('code'),
    integrationId: z.string().min(1).max(32),
    pendingRequestId: z.uuid(),
    code: z.string().min(1).max(2048),
    verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  }),
  z.object({
    grant: z.literal('refresh'),
    integrationId: z.string().min(1).max(32),
    clientId: z.string().min(1).max(256),
    subject: z.string().min(1).max(255),
    refreshToken: z.string().min(1).max(8192),
  }),
]);
export type ManagedGoogleRequest = z.infer<typeof ManagedGoogleRequest>;

/** Managed sign-in apps Pocket Agent owns (M8): Google today. */
export const ManagedProvider = z.enum(['google']);
export type ManagedProvider = z.infer<typeof ManagedProvider>;

const managedTarget = {
  /** Absent: Google (requests from PCs before M8). */
  provider: ManagedProvider.optional(),
  /** The registry connector whose scopes apply (absent: Gmail, as before M8). */
  connector: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,39}$/)
    .optional(),
};

/**
 * A PC's request to the managed broker for any provider (M8). Every `ManagedGoogleRequest` is one, unchanged; the
 * server answers with `ManagedGoogleResult` (the same shape for every provider).
 */
export const ManagedOAuthRequest = z.discriminatedUnion('grant', [
  ManagedGoogleRequest.options[0].extend(managedTarget),
  ManagedGoogleRequest.options[1].extend(managedTarget),
]);
export type ManagedOAuthRequest = z.infer<typeof ManagedOAuthRequest>;

/**
 * Managed Google refresh tokens are only kept in OS-level secure storage on the PC. Its integration vault has
 * that on Windows (DPAPI) only; elsewhere it is a user-only file, so managed sign-in is not offered there yet.
 */
export const managedGoogleSupported = (platform: Platform): boolean => platform === 'windows';

/** The same rule for every managed provider (M8.1.2): OS-level secure storage on the PC; Windows only today. */
export const managedOAuthSupported = managedGoogleSupported;

export const MANAGED_GOOGLE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.modify',
];
