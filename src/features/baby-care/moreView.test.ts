import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { babyAgeDays } from "./BabyCareScreen";

const screen = readFileSync(new URL("./BabyCareScreen.tsx", import.meta.url), "utf8");

describe("more view profile age", () => {
  it("counts the birth date as day 1", () => {
    expect(babyAgeDays("2026-12-14", "2026-12-14")).toBe(1);
    expect(babyAgeDays("2026-12-14", "2026-12-27")).toBe(14);
    expect(babyAgeDays("2026-12-31", "2027-01-01")).toBe(2);
  });
});

describe("more view grouping", () => {
  it("shows a profile card and grouped entries instead of a flat list", () => {
    expect(screen).toContain('className="profile-card"');
    expect(screen).toContain("主人账号");
    expect(screen).toContain("观看模式");
    for (const title of ["宝宝管理", "照片和视频", "家人观看", "排期工具", "账号"]) {
      expect(screen).toContain(title);
    }
    expect(screen).toContain("‹ 更多");
  });

  it("keeps write-only groups hidden in viewer mode", () => {
    expect(screen).toContain('!readOnly && username && <button className="action-card more-group-entry"');
    expect(screen).toContain('!readOnly && <button className="action-card more-group-entry"');
    expect(screen).toContain('moreSection === "viewer" && !readOnly && username');
    expect(screen).toContain('moreSection === "schedule" && !readOnly');
    expect(screen).toContain('!readOnly && onDeleteAccount && <button className="action-card is-danger"');
  });
});
