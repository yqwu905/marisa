export type PickerVariant = "field" | "composer";

export interface PickerAnchorRect {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

export interface PickerViewportSize {
  width: number;
  height: number;
}

export interface PickerMenuPosition {
  width: string;
  maxHeight: string;
  left: string;
  top: string;
  bottom: string;
}

export function computePickerMenuPosition({
  anchor,
  viewport,
  variant,
  minMenuWidth = 140,
}: {
  anchor: PickerAnchorRect;
  viewport: PickerViewportSize;
  variant: PickerVariant;
  minMenuWidth?: number;
}): PickerMenuPosition {
  const width = Math.max(
    0,
    Math.min(viewport.width - 16, Math.max(anchor.width, minMenuWidth))
  );
  const below = viewport.height - anchor.bottom - 12;
  const above = anchor.top - 12;
  const maxLeft = Math.max(8, viewport.width - width - 8);
  const left = `${Math.min(Math.max(8, anchor.left), maxLeft)}px`;

  if (above <= 0 && below <= 0) {
    const margin = Math.max(0, Math.min(8, Math.floor(viewport.height / 2)));
    return {
      width: `${width}px`,
      maxHeight: `${Math.min(340, Math.max(0, viewport.height - margin * 2))}px`,
      left,
      top: `${margin}px`,
      bottom: "auto",
    };
  }

  const upwards =
    variant === "composer"
      ? above > 140 || above > below
      : below < 190 && above > below;
  const availableHeight = Math.max(0, upwards ? above : below);

  return {
    width: `${width}px`,
    maxHeight: `${Math.min(340, availableHeight)}px`,
    left,
    top: upwards ? "auto" : `${anchor.bottom + 4}px`,
    bottom: upwards ? `${viewport.height - anchor.top + 4}px` : "auto",
  };
}

export function getNextOptionIndex(
  key: string,
  currentIndex: number,
  count: number
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return currentIndex < 0 ? 0 : Math.min(count - 1, currentIndex + 1);
    case "ArrowUp":
      return currentIndex < 0 ? count - 1 : Math.max(0, currentIndex - 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function effortLabel(level: string): string {
  switch (level) {
    case "off":
      return "Off";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    default:
      return level;
  }
}

export function resolveSelectedThinkingLevel(
  levels: readonly string[],
  currentThinking: string,
  defaultThinking: string
): string {
  if (levels.includes(currentThinking)) return currentThinking;
  if (levels.includes(defaultThinking)) return defaultThinking;
  return levels[0] ?? defaultThinking;
}
