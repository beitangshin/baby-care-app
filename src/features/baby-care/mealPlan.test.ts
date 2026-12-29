import { describe, expect, it } from "vitest";
import { MEAL_PLAN_ANCHOR_DATE, MEAL_PLAN_DAYS, MEAL_PLAN_NOTES, mealPlanDayForDate } from "./mealPlan";

describe("mealPlanDayForDate", () => {
  it("anchor date is day 1", () => {
    expect(MEAL_PLAN_ANCHOR_DATE).toBe("2026-12-30");
    expect(mealPlanDayForDate("2026-12-30")).toBe(1);
  });

  it("advances daily and wraps after 14 days", () => {
    expect(mealPlanDayForDate("2026-12-31")).toBe(2);
    expect(mealPlanDayForDate("2027-01-12")).toBe(14); // anchor + 13
    expect(mealPlanDayForDate("2027-01-13")).toBe(1); // anchor + 14
    expect(mealPlanDayForDate("2027-01-26")).toBe(14); // anchor + 27
  });

  it("dates before the anchor wrap backwards without crashing", () => {
    expect(mealPlanDayForDate("2026-12-29")).toBe(14);
    expect(mealPlanDayForDate("2026-12-16")).toBe(1);
    expect(mealPlanDayForDate("2026-01-01")).toBeGreaterThanOrEqual(1);
    expect(mealPlanDayForDate("2026-01-01")).toBeLessThanOrEqual(14);
  });

  it("invalid dates fall back to day 1", () => {
    expect(mealPlanDayForDate("not-a-date")).toBe(1);
  });
});

describe("meal plan data", () => {
  it("has 14 days, each with six meals and recipes", () => {
    expect(MEAL_PLAN_DAYS).toHaveLength(14);
    expect(MEAL_PLAN_DAYS.map((day) => day.day)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    for (const day of MEAL_PLAN_DAYS) {
      expect(day.meals.map((meal) => meal.label)).toEqual(["早餐", "上午加餐", "午餐", "下午加餐", "晚餐", "晚加餐"]);
      for (const meal of day.meals) {
        expect(meal.parts.length).toBeGreaterThan(0);
        for (const part of meal.parts) expect(part.text.length).toBeGreaterThan(0);
      }
      expect(day.recipes.length).toBeGreaterThanOrEqual(8);
      for (const recipe of day.recipes) {
        expect(recipe.name.length).toBeGreaterThan(0);
        expect(recipe.text.length).toBeGreaterThan(10);
      }
    }
  });

  it("keeps the gas-producing-items note", () => {
    expect(MEAL_PLAN_NOTES.some((note) => note.includes("产气项"))).toBe(true);
  });
});
