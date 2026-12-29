import data from "./mealPlanData.json";

export type MealPart = { label: string; text: string };
export type Meal = { label: string; parts: MealPart[] };
export type Recipe = { name: string; text: string };
export type MealPlanDay = { day: number; meals: Meal[]; recipes: Recipe[] };

// 14 天轮换锚点：这一天是第 1 天，之后每天 +1，14 天循环。改起始日只改这里。
export const MEAL_PLAN_ANCHOR_DATE = "2026-12-30";
export const MEAL_PLAN_CYCLE_DAYS = 14;

export const MEAL_PLAN_TITLE: string = data.title;
export const MEAL_PLAN_DAYS: MealPlanDay[] = data.days;
export const MEAL_PLAN_NOTES: string[] = data.notes;

/** 某本地日期（YYYY-MM-DD）对应轮换的第几天（1–14）；锚点之前也按周期回推，无效日期回落第 1 天。 */
export function mealPlanDayForDate(date: string): number {
  const diff = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${MEAL_PLAN_ANCHOR_DATE}T00:00:00Z`)) / 86_400_000,
  );
  if (!Number.isFinite(diff)) return 1;
  return (((diff % MEAL_PLAN_CYCLE_DAYS) + MEAL_PLAN_CYCLE_DAYS) % MEAL_PLAN_CYCLE_DAYS) + 1;
}
