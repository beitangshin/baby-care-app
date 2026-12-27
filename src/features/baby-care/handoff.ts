import type { CareEventCategory, DiaperKind, FeedSide, FeedingMethod } from "../../domain/baby-care/types";

export interface HandoffEvent {
  category: CareEventCategory;
  startsAt: number;
  localDate: string;
  localTime: string;
  note: string | null;
  feedingMethod?: FeedingMethod | null;
  side?: FeedSide | null;
  amountMl?: number | null;
  diaperKind?: DiaperKind | null;
  waistCm?: number | null;
  systolic?: number | null;
  diastolic?: number | null;
  pulse?: number | null;
  durationMinutes?: number | null;
  endedAt?: number | null;
  completed: boolean;
  deletedAt: number | null;
}

export interface BabyCareHandoff<T extends HandoffEvent> {
  latest: Record<CareEventCategory, T | null>;
  next: T | null;
  todayTotal: number;
  todayCompleted: number;
  todayFeedingCount: number;
  todayFeedingMl: number;
  /** Latest sleep with no wake-up recorded yet (within 18h), if any. */
  ongoingSleep: T | null;
}

const CATEGORIES: CareEventCategory[] = ["feeding", "pumping", "sleep", "diaper", "medicine", "waist", "bloodPressure", "note"];

/**
 * Summarize what a caregiver taking over needs first: the most recent entry
 * in each category, the next upcoming (not yet completed) item, and today's
 * progress. Future entries never count as "last time", and deleted entries
 * are ignored everywhere.
 */
export function buildHandoff<T extends HandoffEvent>(
  events: readonly T[],
  now: number,
  todayDate: string,
): BabyCareHandoff<T> {
  const active = events.filter((event) => event.deletedAt === null);
  const latest = Object.fromEntries(CATEGORIES.map((category) => [category, null])) as Record<
    CareEventCategory,
    T | null
  >;

  for (const event of active) {
    if (event.startsAt > now || !(event.category in latest)) continue;
    const current = latest[event.category];
    if (!current || event.startsAt > current.startsAt) latest[event.category] = event;
  }

  const next =
    active
      .filter((event) => event.startsAt > now && !event.completed)
      .sort((a, b) => a.startsAt - b.startsAt)[0] ?? null;

  const todayEvents = active.filter((event) => event.localDate === todayDate);

  const todayFeedings = todayEvents.filter((event) => event.category === "feeding");
  const ongoing = (category: CareEventCategory, windowMs: number): T | null => {
    const event = latest[category];
    return event && event.endedAt == null && event.durationMinutes == null &&
      now - event.startsAt < windowMs ? event : null;
  };
  return {
    latest,
    next,
    todayTotal: todayEvents.length,
    todayCompleted: todayEvents.filter((event) => event.completed).length,
    todayFeedingCount: todayFeedings.length,
    todayFeedingMl: todayFeedings.reduce((sum, event) => sum + (event.amountMl ?? 0), 0),
    ongoingSleep: ongoing("sleep", 18 * 60 * 60_000),
  };
}

export function formatElapsed(startsAt: number, now: number): string {
  const minutes = Math.floor((now - startsAt) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} 小时 ${rest} 分钟前` : `${hours} 小时前`;
  }
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export const FEEDING_METHOD_LABELS: Record<FeedingMethod, string> = {
  breast: "亲喂",
  bottle: "奶瓶",
  solid: "辅食",
};
export const FEED_SIDE_LABELS: Record<FeedSide, string> = {
  left: "左侧",
  right: "右侧",
  both: "双侧",
};
export const DIAPER_KIND_LABELS: Record<DiaperKind, string> = {
  wet: "湿",
  dirty: "便便",
  both: "都有",
};

/** One-line structured summary, e.g. "奶瓶 · 120 ml" or "亲喂 · 左侧 · 20 分钟". */
export function formatCareDetail(event: HandoffEvent): string {
  // Pumping is a plain start-time event; any side/amount/duration on legacy
  // records stays in storage but is not shown (details go in the note).
  if (event.category === "pumping") return "";
  const parts: string[] = [];
  if (event.feedingMethod) parts.push(FEEDING_METHOD_LABELS[event.feedingMethod]);
  if (event.side) parts.push(FEED_SIDE_LABELS[event.side]);
  if (event.amountMl != null) parts.push(`${event.amountMl} ml`);
  if (event.diaperKind) parts.push(DIAPER_KIND_LABELS[event.diaperKind]);
  if (event.waistCm != null) parts.push(`${event.waistCm} cm`);
  if (event.systolic != null && event.diastolic != null) parts.push(`${event.systolic}/${event.diastolic}`);
  if (event.pulse != null) parts.push(`脉搏 ${event.pulse}`);
  const minutes =
    event.durationMinutes ??
    (event.endedAt != null ? Math.round((event.endedAt - event.startsAt) / 60_000) : null);
  if (minutes != null && minutes > 0) {
    parts.push(minutes >= 60 ? `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}` : `${minutes} 分钟`);
  }
  return parts.join(" · ");
}
