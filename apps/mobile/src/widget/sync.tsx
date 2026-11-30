import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { requestPinWidget, requestWidgetUpdate } from 'react-native-android-widget';
import { useApprovals, useDevices, useSessions } from '@/lib/data';
import { activityWidget } from '@/widget/activity-widget';
import {
  ACTIVITY_WIDGET,
  pickActivity,
  pickUsage,
  saveWidgetActivity,
  saveWidgetUsage,
  USAGE_WIDGET,
  widgetAgent,
  type WidgetActivity,
  type WidgetUsage,
} from '@/widget/data';
import { usageWidget } from '@/widget/usage-widget';

async function pushUsage(usage: WidgetUsage): Promise<void> {
  await saveWidgetUsage(usage);
  if (Platform.OS !== 'android') return;
  const selected = await widgetAgent();
  await requestWidgetUpdate({
    widgetName: USAGE_WIDGET,
    renderWidget: (info) => usageWidget(usage, { height: info.height, selected }),
  }).catch(() => undefined);
}

async function pushActivity(a: WidgetActivity): Promise<void> {
  await saveWidgetActivity(a);
  if (Platform.OS !== 'android') return;
  await requestWidgetUpdate({
    widgetName: ACTIVITY_WIDGET,
    renderWidget: (info) => activityWidget(a, { height: info.height }),
  }).catch(() => undefined);
}

/** While the app is open, the home-screen widgets follow what the app shows. */
export function useWidgetSync(): void {
  const devices = useDevices().state.data;
  const sessions = useSessions('active').state.data;
  const approvals = useApprovals('pending').state.data;
  const lastUsage = useRef('');
  const lastActivity = useRef('');
  useEffect(() => {
    if (!devices) return;
    const usage = pickUsage(devices);
    const key = JSON.stringify(usage);
    if (key === lastUsage.current) return;
    lastUsage.current = key;
    void pushUsage(usage);
  }, [devices]);
  useEffect(() => {
    if (!sessions || !approvals) return;
    const a = pickActivity(sessions, approvals);
    // Its "updated" time alone doesn't count as a change.
    const key = JSON.stringify({ ...a, updatedAt: '' });
    if (key === lastActivity.current) return;
    lastActivity.current = key;
    void pushActivity(a);
  }, [sessions, approvals]);
}

/** After signing out the widgets say so instead of showing the last account's numbers. */
export const widgetSignedOut = () =>
  Promise.all([pushUsage({ state: 'signed-out' }), pushActivity({ state: 'signed-out' })]);

/** Home-screen widgets exist on Android only. */
export const widgetsSupported = Platform.OS === 'android';

/** Asks the launcher to place the usage widget (Android shows its own confirmation). */
export async function addUsageWidget(): Promise<boolean> {
  if (!widgetsSupported) return false;
  return requestPinWidget({ widgetName: USAGE_WIDGET }).catch(() => false);
}

/** Asks the launcher to place the activity widget. */
export async function addActivityWidget(): Promise<boolean> {
  if (!widgetsSupported) return false;
  return requestPinWidget({ widgetName: ACTIVITY_WIDGET }).catch(() => false);
}
