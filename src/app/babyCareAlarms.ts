import type { AlarmHooks, AlarmRequest } from "../domain/baby-care/types";

/** Keeps alarms local and best-effort while the PWA is open. */
export function createBrowserAlarmHooks(): AlarmHooks {
  const timers = new Map<string, number>();
  const cancel = (reminderId: string) => {
    const timer = timers.get(reminderId);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.delete(reminderId);
  };
  const schedule = (request: AlarmRequest) => {
    cancel(request.reminderId);
    const delay = Math.max(0, request.triggerAt - Date.now());
    const timer = window.setTimeout(() => {
      timers.delete(request.reminderId);
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification(request.title, { body: request.body, tag: request.reminderId });
      }
    }, delay);
    timers.set(request.reminderId, timer);
  };
  return { schedule, cancel };
}

export async function requestAlarmPermission(): Promise<boolean> {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}
