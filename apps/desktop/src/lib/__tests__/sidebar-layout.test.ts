import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIN_CENTER_WIDTH,
  SIDEBAR_STORAGE_KEYS,
  SIDEBAR_WIDTH_BOUNDS,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  getSidebarDragMax,
  readStoredSidebarWidth,
  readStoredSidebarWidths,
  resolveEffectiveSidebarWidths,
  writeStoredSidebarWidth,
} from "../sidebarLayout";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    snapshot() {
      return Object.fromEntries(store.entries());
    },
  };
}

describe("sidebar width clamping and persistence", () => {
  it("clamps left and right sidebar widths to their configured bounds", () => {
    expect(clampSidebarWidth("left", 100)).toBe(SIDEBAR_WIDTH_BOUNDS.left.min);
    expect(clampSidebarWidth("left", 999)).toBe(SIDEBAR_WIDTH_BOUNDS.left.max);
    expect(clampSidebarWidth("left", 312.6)).toBe(313);
    expect(clampSidebarWidth("left", Number.NaN)).toBe(
      SIDEBAR_WIDTH_BOUNDS.left.default
    );

    expect(clampSidebarWidth("right", 120)).toBe(SIDEBAR_WIDTH_BOUNDS.right.min);
    expect(clampSidebarWidth("right", 999)).toBe(SIDEBAR_WIDTH_BOUNDS.right.max);
    expect(clampSidebarWidth("right", 418.2)).toBe(418);
    expect(clampSidebarWidth("right", Number.POSITIVE_INFINITY)).toBe(
      SIDEBAR_WIDTH_BOUNDS.right.default
    );
  });

  it("reads defaults when storage is empty or invalid and clamps persisted values", () => {
    const empty = createMemoryStorage();
    expect(readStoredSidebarWidths(empty)).toEqual({
      left: SIDEBAR_WIDTH_BOUNDS.left.default,
      right: SIDEBAR_WIDTH_BOUNDS.right.default,
    });

    const malformed = createMemoryStorage({
      [SIDEBAR_STORAGE_KEYS.left]: "not-a-number",
      [SIDEBAR_STORAGE_KEYS.right]: "-50",
    });
    expect(readStoredSidebarWidths(malformed)).toEqual({
      left: SIDEBAR_WIDTH_BOUNDS.left.default,
      right: SIDEBAR_WIDTH_BOUNDS.right.default,
    });

    const outOfRange = createMemoryStorage({
      [SIDEBAR_STORAGE_KEYS.left]: "120",
      [SIDEBAR_STORAGE_KEYS.right]: "1200",
    });
    expect(readStoredSidebarWidths(outOfRange)).toEqual({
      left: SIDEBAR_WIDTH_BOUNDS.left.min,
      right: SIDEBAR_WIDTH_BOUNDS.right.max,
    });

    writeStoredSidebarWidth("left", 340, empty);
    writeStoredSidebarWidth("right", 420, empty);
    expect(readStoredSidebarWidth("left", empty)).toBe(340);
    expect(readStoredSidebarWidth("right", empty)).toBe(420);
    expect(empty.snapshot()).toEqual({
      [SIDEBAR_STORAGE_KEYS.left]: "340",
      [SIDEBAR_STORAGE_KEYS.right]: "420",
    });
  });

  it("handles throwing storage gracefully", () => {
    const broken = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
    };
    expect(readStoredSidebarWidth("left", broken)).toBe(
      SIDEBAR_WIDTH_BOUNDS.left.default
    );
    expect(() => writeStoredSidebarWidth("right", 380, broken)).not.toThrow();
  });
});

describe("sidebar drag calculations and viewport constraints", () => {
  it("computes dragged widths in the right direction for left and right sidebars", () => {
    // Dragging left handle right widens the left sidebar
    expect(
      computeDraggedSidebarWidth({
        side: "left",
        startWidth: 272,
        startX: 272,
        currentX: 352,
        otherEffectiveWidth: 320,
        viewportWidth: 1440,
        rightVisible: true,
      })
    ).toBe(352);

    // Dragging right handle left widens the right sidebar
    expect(
      computeDraggedSidebarWidth({
        side: "right",
        startWidth: 320,
        startX: 1120,
        currentX: 1000,
        otherEffectiveWidth: 272,
        viewportWidth: 1440,
        rightVisible: true,
      })
    ).toBe(440);

    // Dragging right handle right narrows the right sidebar down to min
    expect(
      computeDraggedSidebarWidth({
        side: "right",
        startWidth: 320,
        startX: 1120,
        currentX: 1320,
        otherEffectiveWidth: 272,
        viewportWidth: 1440,
        rightVisible: true,
      })
    ).toBe(SIDEBAR_WIDTH_BOUNDS.right.min);
  });

  it("caps drag max so the center pane preserves MIN_CENTER_WIDTH", () => {
    // Viewport 1280, MIN_CENTER_WIDTH 360 -> 920px budget for both sidebars
    expect(getSidebarDragMax("left", 500, 1280, true)).toBe(
      1280 - MIN_CENTER_WIDTH - 500
    );
    // When right sidebar is hidden, left can expand up to its static max
    expect(getSidebarDragMax("left", 500, 1280, false)).toBe(
      SIDEBAR_WIDTH_BOUNDS.left.max
    );
    // Right sidebar capped by left width + center minimum
    expect(getSidebarDragMax("right", 440, 1280, true)).toBe(
      1280 - MIN_CENTER_WIDTH - 440
    );
  });

  it("proportionally trims effective sidebar widths on narrow viewports without losing preferred widths", () => {
    const preferred = { left: 480, right: 560 };

    // Wide screen fits both sidebars verbatim
    expect(resolveEffectiveSidebarWidths(preferred, 1600, true)).toEqual({
      left: 480,
      right: 560,
    });

    // Narrower 1280px screen (budget 920) trims 120px proportionally across slack
    const shrunk = resolveEffectiveSidebarWidths(preferred, 1280, true);
    expect(shrunk.left + shrunk.right).toBe(1280 - MIN_CENTER_WIDTH);
    expect(shrunk.left).toBeGreaterThanOrEqual(SIDEBAR_WIDTH_BOUNDS.left.min);
    expect(shrunk.right).toBeGreaterThanOrEqual(SIDEBAR_WIDTH_BOUNDS.right.min);
    expect(shrunk).toEqual({ left: 424, right: 496 });

    // Very small viewport floors at minimum widths
    expect(resolveEffectiveSidebarWidths(preferred, 700, true)).toEqual({
      left: SIDEBAR_WIDTH_BOUNDS.left.min,
      right: SIDEBAR_WIDTH_BOUNDS.right.min,
    });

    // When right sidebar is hidden, left gets full remaining budget up to static max
    expect(resolveEffectiveSidebarWidths(preferred, 800, false)).toEqual({
      left: 800 - MIN_CENTER_WIDTH,
      right: 560,
    });
  });
});

describe("sidebar resize UI wiring", () => {
  const desktopSrc = path.resolve(import.meta.dirname, "../..");

  it("defines global col-resize drag styles in index.css", () => {
    const css = readFileSync(path.join(desktopSrc, "index.css"), "utf8");
    expect(css).toContain("html.is-resizing-col");
    expect(css).toContain("cursor: col-resize !important;");
    expect(css).toContain("user-select: none !important;");
  });

  it("wires left and right SidebarResizeHandle controls in App.tsx", () => {
    const appSource = readFileSync(path.join(desktopSrc, "App.tsx"), "utf8");
    expect(appSource).toContain("useSidebarWidths(showRightDrawer)");
    expect(appSource).toContain('side="left"');
    expect(appSource).toContain('side="right"');
    expect(appSource).toContain("width={sidebarLayout.widths.left}");
    expect(appSource).toContain("style={{ width: sidebarLayout.widths.right }}");
  });

  it("keeps pointerdown non-prevented so WebKit dblclick reset works reliably", () => {
    const handleSource = readFileSync(
      path.join(desktopSrc, "components/SidebarResizeHandle.tsx"),
      "utf8"
    );
    const pointerDownBlock =
      handleSource.match(
        /const handlePointerDown[\s\S]*?const handlePointerMove/
      )?.[0] ?? "";
    expect(pointerDownBlock).not.toContain("preventDefault");
    expect(handleSource).toContain("onDoubleClick");
  });
});
