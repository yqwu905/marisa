import { describe, expect, it } from "vitest";
import { invokeCmd } from "../tauri";
import {
  buildGlobalStatsQuery,
  computeZonedTimeBucket,
  estimateTokensFromText,
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenSpeed,
  parseStrictRfc3339Ms,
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

    await expect(
      invokeCmd("get_global_token_stats", {
        query: { from: "2026-07-01" },
      })
    ).rejects.toThrow(/Invalid from time/);

    await expect(
      invokeCmd("get_global_token_stats", {
        query: { from: "2026-02-30T00:00:00Z" },
      })
    ).rejects.toThrow(/Invalid from time/);

    expect(parseStrictRfc3339Ms("2026-07-01T00:30:00-07:00", "from")).toBe(
      Date.parse("2026-07-01T07:30:00.000Z")
    );
  });

  it("buckets IANA timezones accurately across DST, half-hour offsets, and sub-hour fall-back", () => {
    // America/Los_Angeles summer midnight -> 07:00:00.000Z
    const laSummerMs = Date.parse("2026-07-01T07:30:00.000Z"); // 2026-07-01 00:30 PDT
    const laDay = computeZonedTimeBucket(laSummerMs, "day", "America/Los_Angeles");
    expect(laDay.baseLabel).toBe("2026-07-01");
    expect(laDay.bucketStartIso).toBe("2026-07-01T07:00:00.000Z");

    const laMonth = computeZonedTimeBucket(laSummerMs, "month", "America/Los_Angeles");
    expect(laMonth.baseLabel).toBe("2026-07");
    expect(laMonth.bucketStartIso).toBe("2026-07-01T07:00:00.000Z");

    // America/Los_Angeles fall-back repeated 01:00 hour (PDT -07:00 vs PST -08:00)
    const laPdt = computeZonedTimeBucket(
      Date.parse("2026-11-01T08:30:00.000Z"),
      "hour",
      "America/Los_Angeles"
    );
    const laPst = computeZonedTimeBucket(
      Date.parse("2026-11-01T09:30:00.000Z"),
      "hour",
      "America/Los_Angeles"
    );
    expect(laPdt.bucketStartIso).toBe("2026-11-01T08:00:00.000Z");
    expect(laPst.bucketStartIso).toBe("2026-11-01T09:00:00.000Z");
    expect(laPdt.offsetLabel).toBe("-07:00");
    expect(laPst.offsetLabel).toBe("-08:00");

    // Asia/Kolkata (+05:30) distinct consecutive local hours have :30Z UTC starts
    const kol1 = computeZonedTimeBucket(
      Date.parse("2026-07-01T05:15:00.000Z"), // 10:45 IST
      "hour",
      "Asia/Kolkata"
    );
    const kol2 = computeZonedTimeBucket(
      Date.parse("2026-07-01T05:45:00.000Z"), // 11:15 IST
      "hour",
      "Asia/Kolkata"
    );
    expect(kol1.baseLabel).toBe("2026-07-01 10:00");
    expect(kol1.bucketStartIso).toBe("2026-07-01T04:30:00.000Z");
    expect(kol2.baseLabel).toBe("2026-07-01 11:00");
    expect(kol2.bucketStartIso).toBe("2026-07-01T05:30:00.000Z");

    // Australia/Lord_Howe 30-min DST fall-back (2026-04-05 02:00+11:00 -> 01:30+10:30)
    const lhBefore = computeZonedTimeBucket(
      Date.parse("2026-04-04T14:15:00.000Z"), // 2026-04-05 01:15+11:00
      "hour",
      "Australia/Lord_Howe"
    );
    expect(lhBefore.bucketStartIso).toBe("2026-04-04T14:00:00.000Z");
    expect(lhBefore.offsetLabel).toBe("+11:00");

    // Every instant in the repeated 30-min window [15:00:00Z, 15:29:59Z] must map to 15:00:00.000Z
    for (const iso of [
      "2026-04-04T15:00:00.000Z",
      "2026-04-04T15:00:23.000Z",
      "2026-04-04T15:15:00.000Z",
      "2026-04-04T15:16:42.000Z",
      "2026-04-04T15:29:59.000Z",
    ]) {
      const lhAfter = computeZonedTimeBucket(
        Date.parse(iso),
        "hour",
        "Australia/Lord_Howe"
      );
      expect(lhAfter.bucketStartIso).toBe("2026-04-04T15:00:00.000Z");
      expect(lhAfter.offsetLabel).toBe("+10:30");
    }
  });
});
