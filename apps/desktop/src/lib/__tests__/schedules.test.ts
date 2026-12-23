import { describe, expect, it } from "vitest";
import { nextHour, nextRunLabel, scheduleLabel, weeklyCron } from "../schedules";

describe("scheduled task editor", () => {
  it("encodes selected weekdays in host time, including Sunday", () => {
    expect(weeklyCron("08:05", [7, 1, 3])).toBe("5 8 * * 1,3,7");
    expect(weeklyCron("09:00", [1, 2, 3, 4, 5])).toBe("0 9 * * 1-5");
    expect(weeklyCron("00:00", [7, 6, 5, 4, 3, 2, 1])).toBe("0 0 * * *");
    expect(() => weeklyCron("00:00", [])).toThrow();
  });

  it("suggests the next local hour across midnight", () => {
    expect(nextHour(new Date(2026, 11, 31, 23, 55))).toBe("2027-01-01T00:00");
  });
});

describe("scheduled task labels", () => {
  it("summarizes fixed times and preserves advanced cron expressions", () => {
    expect(scheduleLabel({ cron: "0 9 * * 1-5" })).toBe("工作日 09:00");
    expect(scheduleLabel({ cron: "0 0 * * *" })).toBe("每天 00:00");
    expect(scheduleLabel({ cron: "5 8 * * 1,3,7" })).toBe("每周一、三、日 08:05");
    expect(scheduleLabel({ cron: "0 17 * * 0" })).toBe("每周日 17:00");
    expect(scheduleLabel({ cron: "0 9 15 * 1" })).toBe("0 9 15 * 1");
    expect(scheduleLabel({ cron: "*/20 * * * *" })).toBe("*/20 * * * *");
  });

  it("keeps intervals from agent tools exact", () => {
    expect(scheduleLabel({})).toBe("单次");
    expect(scheduleLabel({ intervalSeconds: 90 })).toBe("每 90 秒");
    expect(scheduleLabel({ intervalSeconds: 900 })).toBe("每 15 分钟");
    expect(scheduleLabel({ intervalSeconds: 3600 })).toBe("每小时");
    expect(scheduleLabel({ intervalSeconds: 172800 })).toBe("每 2 天");
  });

  it("distinguishes a due task from a future run", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(nextRunLabel("2025-12-31T23:59:59Z", now)).toBe("待投递");
    expect(nextRunLabel("2026-01-01T00:00:20Z", now)).toBe("1 分钟后");
    expect(nextRunLabel("2026-01-01T02:00:00Z", now)).toBe("2 小时后");
    expect(nextRunLabel("2026-01-01T02:08:00Z", now)).toBe("约 2 小时后");
    expect(nextRunLabel("2027-03-10T00:00:00Z", now)).toContain("2027");
  });
});
