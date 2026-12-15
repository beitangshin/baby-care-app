import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");
const screen = readFileSync(new URL("./BabyCareScreen.tsx", import.meta.url), "utf8");

describe("day-detail sheet scrolling", () => {
  it("keeps touch scrolling inside the sheet instead of the calendar behind it", () => {
    expect(css).toContain("overscroll-behavior: contain");
    expect(css).toContain("-webkit-overflow-scrolling: touch");
    expect(css).toContain("touch-action: pan-y");
    expect(css).toContain("max-height: calc(100dvh - 1rem)");
  });

  it("locks the page scroll while a sheet is open", () => {
    expect(screen).toContain("const sheetOpen =");
    expect(screen).toContain('body.style.overflow = "hidden"');
  });
});
