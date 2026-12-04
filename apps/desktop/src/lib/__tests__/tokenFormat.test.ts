import { describe, expect, it } from "vitest";
import { invokeCmd } from "../tauri";
import {
  buildGlobalStatsQuery,
  estimateTokensFromText,
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenSpeed,
} from "../tokenFormat";

describe("tokenFormat helpers", () => {
  it("formats token counts across ranges", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(842)).toBe("842");
    expect(formatTokenCount(12_430)).toBe("12.4K");
    expect(formatTokenCount(245_000)).toBe("245K");
    expect(formatTokenCount(1_820_000)).toBe("1.82M");
    expect(formatTokenCount(2_500_000_000)).toBe("2.50B");
  });

  it("formats speed, duration, and cost", () => {
    expect(formatTokenSpeed(null)).toBe("--");
    expect(formatTokenSpeed(0)).toBe("--");
    expect(formatTokenSpeed(64.24)).toBe("64.2 tok/s");
    expect(formatTokenSpeed(132.7, true)).toBe("~133 tok/s");

    expect(formatDurationMs(420)).toBe("420ms");
    expect(formatDurationMs(1850)).toBe("1.85s");
    expect(formatDurationMs(72_000)).toBe("1m 12s");

    expect(formatCostUsd(0.0042)).toBe("$0.0042");
    expect(formatCostUsd(0.184)).toBe("$0.184");
    expect(formatCostUsd(2.456)).toBe("$2.46");
  });

  it("estimates tokens for mixed CJK and Latin text", () => {
    expect(estimateTokensFromText("")).toBe(0);
    expect(estimateTokensFromText("hello world test")).toBeGreaterThan(0);
    expect(estimateTokensFromText("中文输出速度测试")).toBeGreaterThan(3);
  });

  it("builds global stats query with UTC bounds and auto granularity", () => {
    const allQuery = buildGlobalStatsQuery({
      preset: "all",
      fromDate: "2026-12-01",
      toDate: "2026-12-04",
      projectId: "proj-1",
      model: "anthropic/claude-sonnet-4-5",
      folderId: "",
      folderPath: "  /data/app ",
      granularity: "auto",
    });
    expect(allQuery.from).toBeNull();
    expect(allQuery.to).toBeNull();
    expect(allQuery.granularity).toBeNull();
    expect(allQuery.projectId).toBe("proj-1");
    expect(allQuery.folderPath).toBe("/data/app");

    const customQuery = buildGlobalStatsQuery({
      preset: "custom",
      fromDate: "2026-12-01",
      toDate: "2026-12-04",
      projectId: "",
      model: "",
      folderId: "fld-1",
      folderPath: "",
      granularity: "day",
    });
    expect(customQuery.from).toBeTruthy();
    expect(customQuery.to).toBeTruthy();
    expect(Date.parse(customQuery.from!)).toBeLessThan(Date.parse(customQuery.to!));
    expect(customQuery.granularity).toBe("day");
    expect(customQuery.folderId).toBe("fld-1");
    expect(typeof customQuery.timeZone === "string" || customQuery.timeZone === null).toBe(
      true
    );
  });

  it("rejects invalid and reversed date ranges in preview mock", async () => {
    await expect(
      invokeCmd("get_global_token_stats", {
        query: {
          from: "2026-12-05T00:00:00.000Z",
          to: "2026-12-04T00:00:00.000Z",
        },
      })
    ).rejects.toThrow(/from must be at or before to/);

    await expect(
      invokeCmd("get_global_token_stats", {
        query: { from: "not-a-date" },
      })
    ).rejects.toThrow(/Invalid from time/);
  });
});
