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

const CATEGORIES: CareEventCategory[] = ["feeding", "pumping", "sleep", "diaper", "medicine", "vitaminD", "probiotic", "waist", "bloodPressure", "note"];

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

/** Handoff cards the user may show/hide; feeding and pumping always show. */
export type OptionalHandoffKey = "sleep" | "diaper" | "medicine" | "vitaminD" | "probiotic" | "bloodPressure" | "waist";

export const OPTIONAL_HANDOFF_OPTIONS: Array<{ key: OptionalHandoffKey; label: string }> = [
  { key: "sleep", label: "睡眠" },
  { key: "diaper", label: "换尿布" },
  { key: "medicine", label: "用药" },
  { key: "vitaminD", label: "维生素D" },
  { key: "probiotic", label: "益生菌" },
  { key: "bloodPressure", label: "血压" },
  { key: "waist", label: "腰围" },
];

/** Only feeding and pumping cards show until the user turns others on. */
export const DEFAULT_VISIBLE_HANDOFF_CARDS: OptionalHandoffKey[] = [];

export const HANDOFF_CARDS_STORAGE_KEY = "baby-care-visible-handoff-cards";

/** Parse a stored selection; anything unusable falls back to the defaults.
 * An empty array is a valid stored choice (only feeding/pumping show). */
export function parseVisibleHandoffCards(raw: string | null): OptionalHandoffKey[] {
  if (raw == null) return [...DEFAULT_VISIBLE_HANDOFF_CARDS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_VISIBLE_HANDOFF_CARDS];
    return OPTIONAL_HANDOFF_OPTIONS.map((option) => option.key).filter((key) => parsed.includes(key));
  } catch {
    return [...DEFAULT_VISIBLE_HANDOFF_CARDS];
  }
}

export function toggleHandoffCard(visible: readonly OptionalHandoffKey[], key: OptionalHandoffKey): OptionalHandoffKey[] {
  const next = new Set(visible);
  if (next.has(key)) next.delete(key); else next.add(key);
  return OPTIONAL_HANDOFF_OPTIONS.map((option) => option.key).filter((item) => next.has(item));
}

export interface FeedingInterval { minHours: number; maxHours: number }

/**
 * Typical bottle/formula feeding interval by age (AAP/KidsHealth/CDC
 * ranges), measured from the start of the previous feed. Reference only:
 * feed on hunger cues, not by the clock. Null from 12 months on.
 */
export function feedingIntervalForAgeDays(ageDays: number): FeedingInterval | null {
  if (ageDays < 0) return null;
  if (ageDays <= 7) return { minHours: 2, maxHours: 3 };
  if (ageDays <= 28) return { minHours: 2, maxHours: 3.5 };
  if (ageDays < 61) return { minHours: 3, maxHours: 4 };
  if (ageDays < 122) return { minHours: 3, maxHours: 4.5 };
  if (ageDays < 183) return { minHours: 3.5, maxHours: 5 };
  if (ageDays < 365) return { minHours: 4, maxHours: 5 };
  return null;
}

export interface NextFeedingWindow {
  startsAt: number;
  endsAt: number;
  status: "before" | "in" | "after";
  /** Minutes until the window opens (before) or since it closed (after). */
  deltaMinutes: number;
}

export function nextFeedingWindow(lastFeedingStartsAt: number, ageDays: number, now: number): NextFeedingWindow | null {
  const interval = feedingIntervalForAgeDays(ageDays);
  if (!interval) return null;
  const startsAt = lastFeedingStartsAt + interval.minHours * 3_600_000;
  const endsAt = lastFeedingStartsAt + interval.maxHours * 3_600_000;
  if (now < startsAt) return { startsAt, endsAt, status: "before", deltaMinutes: Math.ceil((startsAt - now) / 60_000) };
  if (now <= endsAt) return { startsAt, endsAt, status: "in", deltaMinutes: 0 };
  return { startsAt, endsAt, status: "after", deltaMinutes: Math.floor((now - endsAt) / 60_000) };
}

/** "45 分钟" / "1 小时 20 分钟" / "2 小时" for window status copy. */
export function formatDurationMinutes(minutes: number): string {
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

export interface FormulaReference { perFeedMl: [number, number]; perDayMl: [number, number] }

/**
 * Typical formula amounts by age, mainly Semper BabySemp's portion table
 * (the brand this family uses) with AAP ranges as a cross-check. Reference
 * only, never a cap or alarm: feed on hunger cues. Null from 12 months on.
 */
export function formulaReferenceForAgeDays(ageDays: number): FormulaReference | null {
  if (ageDays < 0) return null;
  if (ageDays < 7) return { perFeedMl: [30, 60], perDayMl: [200, 450] };
  if (ageDays < 14) return { perFeedMl: [65, 100], perDayMl: [400, 650] };
  if (ageDays < 28) return { perFeedMl: [80, 150], perDayMl: [450, 750] };
  if (ageDays < 61) return { perFeedMl: [100, 160], perDayMl: [600, 800] };
  if (ageDays < 122) return { perFeedMl: [140, 200], perDayMl: [700, 1000] };
  if (ageDays < 183) return { perFeedMl: [140, 250], perDayMl: [700, 1000] };
  if (ageDays < 365) return { perFeedMl: [180, 235], perDayMl: [500, 800] };
  return null;
}
