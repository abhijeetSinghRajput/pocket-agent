import type { ProviderId } from '@pocket-agent/protocol';
import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { activityWidget } from '@/widget/activity-widget';
import {
  ACTIVITY_WIDGET,
  cachedWidgetActivity,
  cachedWidgetUsage,
  freshWidgetActivity,
  freshWidgetUsage,
  setWidgetAgent,
  setWidgetPicking,
  USAGE_WIDGET,
  widgetAgent,
  widgetPicking,
} from '@/widget/data';
import { AGENT_ACTION, PICK_ACTION, REFRESH_ACTION, usageWidget } from '@/widget/usage-widget';

/**
 * Android asks for a widget to be drawn: when it is added, resized, every 30 minutes, and when a
 * button on it is tapped (refresh; on the usage widget, the agent select and its list). This runs
 * without the app's UI (headless), so it loads the session and the numbers by itself.
 */
export async function widgetTaskHandler(props: WidgetTaskHandlerProps): Promise<void> {
  const { widgetName, height } = props.widgetInfo;
  const action = props.widgetAction;
  const click = action === 'WIDGET_CLICK' ? (props.clickAction ?? '') : '';

  if (widgetName === USAGE_WIDGET) {
    const draw = async (fresh: boolean, refreshing = false) =>
      props.renderWidget(
        usageWidget(fresh ? await freshWidgetUsage() : await cachedWidgetUsage(), {
          height,
          refreshing,
          selected: await widgetAgent(),
          picking: await widgetPicking(),
        }),
      );
    if (action === 'WIDGET_ADDED' || action === 'WIDGET_UPDATE' || action === 'WIDGET_RESIZED') {
      // A list left open closes by itself at the next redraw.
      if (action === 'WIDGET_UPDATE') await setWidgetPicking(false);
      return void (await draw(true));
    }
    if (click === PICK_ACTION) {
      // The select opens (or closes): the list of agents in place of the numbers.
      await setWidgetPicking(!(await widgetPicking()));
      return void (await draw(false));
    }
    if (click.startsWith(AGENT_ACTION)) {
      // Another agent picked: its numbers are already saved, so it switches at once.
      await setWidgetAgent(click.slice(AGENT_ACTION.length) as ProviderId);
      await setWidgetPicking(false);
      return void (await draw(false));
    }
    if (click === REFRESH_ACTION) {
      // At once: the last numbers, marked as updating; then the fresh ones.
      await draw(false, true);
      await draw(true);
    }
    return;
  }

  if (widgetName === ACTIVITY_WIDGET) {
    if (action === 'WIDGET_ADDED' || action === 'WIDGET_UPDATE' || action === 'WIDGET_RESIZED')
      return void props.renderWidget(activityWidget(await freshWidgetActivity(), { height }));
    if (click === REFRESH_ACTION) {
      props.renderWidget(activityWidget(await cachedWidgetActivity(), { height, refreshing: true }));
      props.renderWidget(activityWidget(await freshWidgetActivity(), { height }));
    }
  }
}
