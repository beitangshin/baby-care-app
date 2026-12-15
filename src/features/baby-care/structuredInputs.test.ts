import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const screen = readFileSync(new URL("./BabyCareScreen.tsx", import.meta.url), "utf8");

describe("structured care inputs", () => {
  it("accepts small newborn amounts such as 5 ml and short durations", () => {
    expect(screen).toContain('step="1" value={amountMl}');
    expect(screen).toContain('step="1" value={durationMinutes}');
    expect(screen).not.toContain('step="10" value={amountMl}');
    expect(screen).not.toContain('step="5" value={durationMinutes}');
  });
});
