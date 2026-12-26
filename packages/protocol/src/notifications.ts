import { z } from 'zod';
import { ProviderId } from './enums.js';

/** Notification categories (plan §6) with their priority and default. */
export const NOTIFICATION_CATEGORIES = {
  permission_required: {
    priority: 'critical',
    defaultEnabled: true,
    label: 'Permission needed',
    description: 'Claude is waiting for you to allow or deny an action.',
  },
  agent_failed: {
    priority: 'high',
    defaultEnabled: true,
    label: 'Agent failed',
    description: 'A turn ended with an error.',
  },
  device_disconnected: {
    priority: 'high',
    defaultEnabled: true,
    label: 'PC offline',
    description: 'A paired PC has been unreachable for 2 minutes.',
  },
  task_completed: {
    priority: 'normal',
    defaultEnabled: true,
    label: 'Claude finished',
    description:
      'Claude finished a task and is waiting for you (managed sessions, or any session in Away mode).',
  },
  agent_started: {
    priority: 'low',
    defaultEnabled: false,
    label: 'Session started',
    description: 'A new Claude Code session appeared on one of your PCs.',
  },
  integration_changed: {
    priority: 'low',
    defaultEnabled: true,
    label: 'Integration changes',
    description:
      'An integration on one of your PCs was changed, signed in or out, or needs its key verified (in the app only).',
    /** Shown in the app's notification list only: never pushed (owner decision, Milestone 4). */
    inAppOnly: true,
  },
  workflow_failed: {
    priority: 'high',
    defaultEnabled: true,
    label: 'Workflow failed',
    description: 'A scheduled workflow failed, was blocked or timed out on one of your PCs.',
    /** Not in the settings screen (apps before the scheduler know only the original five). */
    alwaysOn: true,
  },
  workflow_update: {
    priority: 'normal',
    defaultEnabled: true,
    label: 'Workflow messages',
    description: 'A scheduled workflow sent a message or finished (when it is set to tell you).',
    /** Each workflow decides what it tells; not switched in the settings screen. */
    alwaysOn: true,
  },
  pc_guardian: {
    priority: 'high',
    defaultEnabled: true,
    label: 'PC Guardian',
    description:
      'A remote action or repair was requested on one of your PCs from your account, or its Guardian was turned off.',
    /** Security-relevant: always told, on every device of the account (Guardian G2/G3). */
    alwaysOn: true,
  },
} as const;

/** Whether a category is never pushed (only listed in the app). */
export const isInAppOnly = (category: string): boolean =>
  Boolean((NOTIFICATION_CATEGORIES as Record<string, { inAppOnly?: boolean }>)[category]?.inAppOnly);

/** Whether a category is always on (pushed, but not switchable in the settings screen). */
export const isAlwaysOn = (category: string): boolean =>
  Boolean((NOTIFICATION_CATEGORIES as Record<string, { alwaysOn?: boolean }>)[category]?.alwaysOn);

export type NotificationCategory = keyof typeof NOTIFICATION_CATEGORIES;
export const NotificationCategory = z.enum(
  Object.keys(NOTIFICATION_CATEGORIES) as [NotificationCategory, ...NotificationCategory[]],
);
/**
 * Categories the user can switch in the notification settings: every category except the in-app-only
 * ones (always on). Kept to the set existing apps know, so their settings screen keeps working.
 */
export const SETTINGS_CATEGORIES = [
  'permission_required',
  'agent_failed',
  'device_disconnected',
  'task_completed',
  'agent_started',
] as const satisfies readonly NotificationCategory[];
export const SettingsCategory = z.enum(SETTINGS_CATEGORIES);
export type SettingsCategory = z.infer<typeof SettingsCategory>;

export const NotificationPriority = z.enum(['critical', 'high', 'normal', 'low']);
export type NotificationPriority = z.infer<typeof NotificationPriority>;

const iso = z.iso.datetime({ offset: true });

export const NotificationDto = z.object({
  id: z.string(),
  /** A category, or "test" for test notifications. */
  category: z.string(),
  priority: NotificationPriority,
  title: z.string(),
  body: z.string(),
  /** What it is about, shown small beside it (the chat's or the PC's name). */
  subtitle: z.string().nullable().default(null),
  /** Present for notifications about a coding-agent session. */
  provider: ProviderId.optional(),
  /** In-app path to open, e.g. /approvals or /agents/<id>. */
  link: z.string().nullable(),
  readAt: iso.nullable(),
  createdAt: iso,
  /** Whether a push was sent, and to how many browsers. */
  push: z.object({ sent: z.number(), skipped: z.string().nullable() }),
});
export type NotificationDto = z.infer<typeof NotificationDto>;

export const NotificationPage = z.object({
  notifications: z.array(NotificationDto),
  nextCursor: z.string().nullable(),
  unread: z.number(),
});
export type NotificationPage = z.infer<typeof NotificationPage>;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

export const QuietHours = z.object({
  start: time,
  end: time,
  /** IANA time zone, e.g. Asia/Kolkata. */
  timezone: z.string().min(1).max(64),
});
export type QuietHours = z.infer<typeof QuietHours>;

export const NotificationSettingsDto = z.object({
  categories: z.record(SettingsCategory, z.boolean()),
  quietHours: QuietHours.nullable(),
  push: z.object({
    /** The server can send push (Firebase configured). */
    available: z.boolean(),
    /** Browsers/devices registered for push. */
    subscriptions: z.number(),
  }),
});
export type NotificationSettingsDto = z.infer<typeof NotificationSettingsDto>;

export const UpdateNotificationSettings = z.object({
  categories: z.partialRecord(SettingsCategory, z.boolean()).optional(),
  quietHours: QuietHours.nullable().optional(),
});
export type UpdateNotificationSettings = z.infer<typeof UpdateNotificationSettings>;

/** `web`: a browser (FCM web push). `android`: the Android app (FCM device token). */
export const PushPlatform = z.enum(['web', 'android']);
export type PushPlatform = z.infer<typeof PushPlatform>;

export const RegisterPushRequest = z.object({
  token: z.string().min(20).max(4096),
  platform: PushPlatform,
  userAgent: z.string().max(300).optional(),
});
export type RegisterPushRequest = z.infer<typeof RegisterPushRequest>;

export const MarkReadRequest = z.object({
  ids: z.array(z.uuid()).max(200).optional(),
  /** Every notification that opens this in-app path (e.g. a chat, when it is opened). */
  link: z.string().startsWith('/').max(500).optional(),
});
export type MarkReadRequest = z.infer<typeof MarkReadRequest>;

/**
 * True if `at` falls in the quiet window [start, end) in the given time zone. Handles windows that
 * cross midnight (e.g. 22:00–07:00). An invalid time zone counts as "not quiet" (never hides alerts).
 */
export function isQuietTime(q: QuietHours | null, at: Date): boolean {
  if (!q || q.start === q.end) return false;
  let hhmm: string;
  try {
    hhmm = new Intl.DateTimeFormat('en-GB', {
      timeZone: q.timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(at);
  } catch {
    return false;
  }
  return q.start < q.end ? hhmm >= q.start && hhmm < q.end : hhmm >= q.start || hhmm < q.end;
}

/**
 * The Android app's Allow / Deny button set for a permission request's push: the server names it
 * in the push (`categoryId`), the app registers it under this name.
 */
export const PUSH_PERMISSION_CATEGORY = 'permission';
/** The same with a third button, "Allow for session", when the request offers it. */
export const PUSH_PERMISSION_SESSION_CATEGORY = 'permission-session';
