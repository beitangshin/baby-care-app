import { useState } from "react";
import { MEAL_PLAN_DAYS, MEAL_PLAN_NOTES, MEAL_PLAN_TITLE, mealPlanDayForDate } from "./mealPlan";

/** 每日菜单（主人侧静态内容，viewer 不渲染）。todayDate 为家庭时区本地日期 YYYY-MM-DD。 */
export function MealPlanScreen({ todayDate }: { todayDate: string }) {
  const todayPlanDay = mealPlanDayForDate(todayDate);
  const [selectedDay, setSelectedDay] = useState(todayPlanDay);
  const day = MEAL_PLAN_DAYS.find((item) => item.day === selectedDay) ?? MEAL_PLAN_DAYS[0];
  if (!day) return null;
  const step = (amount: number) => setSelectedDay(((selectedDay - 1 + amount + 14) % 14) + 1);

  return (
    <section className="focused-view meal-plan-view" aria-labelledby="meal-plan-title">
      <div className="view-heading">
        <div>
          <p className="eyebrow">每日菜单</p>
          <h2 id="meal-plan-title">
            第 {day.day} 天{day.day === todayPlanDay ? " · 今日推荐" : ""}
          </h2>
        </div>
        <div className="calendar-actions">
          <button className="button button-ghost" type="button" aria-label="上一天菜单" onClick={() => step(-1)}>‹</button>
          <button className="button button-ghost" type="button" onClick={() => setSelectedDay(todayPlanDay)}>今天</button>
          <button className="button button-ghost" type="button" aria-label="下一天菜单" onClick={() => step(1)}>›</button>
        </div>
      </div>
      <p className="muted-copy meal-plan-subtitle">{MEAL_PLAN_TITLE}</p>
      <div className="meal-plan-picker" role="group" aria-label="选择菜单天数">
        {MEAL_PLAN_DAYS.map((item) => (
          <button
            key={item.day}
            type="button"
            className={`${item.day === selectedDay ? "active" : ""}${item.day === todayPlanDay ? " is-today" : ""}`}
            aria-pressed={item.day === selectedDay}
            aria-label={`第 ${item.day} 天${item.day === todayPlanDay ? "（今日推荐）" : ""}`}
            onClick={() => setSelectedDay(item.day)}
          >
            {item.day}
            {item.day === todayPlanDay && <span className="meal-plan-today-dot" aria-hidden="true" />}
          </button>
        ))}
      </div>
      <ul className="meal-plan-meals">
        {day.meals.map((meal) => (
          <li className="meal-plan-meal" key={meal.label}>
            <strong className="meal-plan-meal-label">{meal.label}</strong>
            <div className="meal-plan-meal-parts">
              {meal.parts.map((part, index) => (
                <span key={index}>
                  {part.label && <span className="meal-plan-part-label">{part.label}：</span>}
                  {part.text}
                </span>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <h3 className="today-subtitle">做法（点开看）</h3>
      <div className="meal-plan-recipes">
        {day.recipes.map((recipe) => (
          <details className="meal-plan-recipe" key={recipe.name}>
            <summary>{recipe.name}</summary>
            <p>{recipe.text}</p>
          </details>
        ))}
      </div>
      {MEAL_PLAN_NOTES.map((note) => (
        <p className="muted-copy meal-plan-note" key={note}>{note}</p>
      ))}
    </section>
  );
}
