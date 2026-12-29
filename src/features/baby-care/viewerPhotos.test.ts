import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const viewerScreen = readFileSync(new URL("./ViewerPhotosScreen.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../app/App.tsx", import.meta.url), "utf8");

describe("viewer photos-only screen", () => {
  it("shows baby profile, switching and photos, with no record entries", () => {
    expect(viewerScreen).toContain("宝宝资料");
    expect(viewerScreen).toContain("出生于");
    expect(viewerScreen).toContain("切换");
    expect(viewerScreen).toContain("<PhotoWall");
    expect(viewerScreen).toContain("readOnly");
    expect(viewerScreen).toContain("下载本月照片和视频 ZIP");
    expect(viewerScreen).toContain("下载全部照片和视频 ZIP");
    expect(viewerScreen).toContain("退出登录");
    for (const forbidden of ["今天 ·", "今日安排", "趋势", "添加护理", "记一笔", "排期工具", "宝宝管理", "喂养", "睡眠"]) {
      expect(viewerScreen).not.toContain(forbidden);
    }
  });

  it("never requests care records", () => {
    expect(viewerScreen).not.toContain("/api/baby-care");
    expect(viewerScreen).toContain("fetchViewerBabies");
  });

  it("routes viewers straight to the photos screen without loading records", () => {
    expect(app).toContain("<ViewerPhotosScreen");
    expect(app).toContain('if (status.role !== "viewer") await startService();');
    expect(app).toContain('if (result.role === "viewer") return;');
  });
});
