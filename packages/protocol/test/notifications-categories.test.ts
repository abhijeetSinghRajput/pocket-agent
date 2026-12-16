import { describe, expect, it } from 'vitest';
import {
  isAlwaysOn,
  isInAppOnly,
  NOTIFICATION_CATEGORIES,
  NotificationSettingsDto,
  SETTINGS_CATEGORIES,
} from '../src/notifications.js';
import { z } from 'zod';

describe('notification settings categories', () => {
  it('are exactly the categories that are neither in-app only nor always on', () => {
    const expected = Object.keys(NOTIFICATION_CATEGORIES).filter((c) => !isInAppOnly(c) && !isAlwaysOn(c));
    expect([...SETTINGS_CATEGORIES].sort()).toEqual(expected.sort());
    expect(isInAppOnly('integration_changed')).toBe(true);
  });

  it('a settings answer still parses with the schema of apps released before Milestone 4', () => {
    // App 2.6.0 / the deployed web: an exhaustive record over these five categories.
    const old = z.record(
      z.enum([
        'permission_required',
        'agent_failed',
        'device_disconnected',
        'task_completed',
        'agent_started',
      ]),
      z.boolean(),
    );
    const now = NotificationSettingsDto.parse({
      categories: Object.fromEntries(SETTINGS_CATEGORIES.map((c) => [c, true])),
      quietHours: null,
      push: { available: true, subscriptions: 1 },
    });
    expect(old.safeParse(now.categories).success).toBe(true);
  });
});
