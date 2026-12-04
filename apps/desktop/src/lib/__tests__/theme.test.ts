import { describe, expect, it } from "vitest";
import { invokeCmd } from "../tauri";
import { resolveTheme } from "../theme";

describe("theme and UI preference settings", () => {
  it("resolves explicit dark and light modes directly", () => {
    expect(resolveTheme("dark")).toBe("dark");
    expect(resolveTheme("light")).toBe("light");
  });

  it("defaults to dark and persists themeMode & sidebarProjectMode in preview mock", async () => {
    const initial = await invokeCmd("get_settings", {});
    expect(initial.themeMode).toBe("dark");
    expect(initial.sidebarProjectMode).toBe("all");

    const updated = await invokeCmd("update_settings", {
      settings: {
        themeMode: "light",
        sidebarProjectMode: "single",
      },
    });
    expect(updated.themeMode).toBe("light");
    expect(updated.sidebarProjectMode).toBe("single");

    // Restore defaults for other tests
    await invokeCmd("update_settings", {
      settings: {
        themeMode: "dark",
        sidebarProjectMode: "all",
      },
    });
  });
});
