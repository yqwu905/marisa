import type { ChatMessageView } from "@marisa/shared";
import { stripMessageDecorationsForTitle } from "./composer";

export interface UserTurnNavItem {
  messageId: string;
  index: number;
  number: number;
  label: string;
  timestamp: string;
}

export interface UserTurnPosition {
  messageId: string;
  top: number;
}

export interface ScrollViewportMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export const DEFAULT_TURN_PREVIEW_MAX_LENGTH = 120;
export const DEFAULT_TURN_SCROLL_PADDING = 20;

export function formatUserTurnPreview(
  content: string,
  turnNumber: number,
  maxLength = DEFAULT_TURN_PREVIEW_MAX_LENGTH
): string {
  const cleaned = stripMessageDecorationsForTitle(content)
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return `#${turnNumber}`;
  }
  const limit = Math.max(8, maxLength);
  if (cleaned.length <= limit) {
    return cleaned;
  }
  return `${cleaned.slice(0, limit - 1).trimEnd()}…`;
}

export function extractUserTurnNavItems(
  messages: readonly ChatMessageView[],
  maxLength = DEFAULT_TURN_PREVIEW_MAX_LENGTH
): UserTurnNavItem[] {
  const items: UserTurnNavItem[] = [];
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const index = items.length;
    const number = index + 1;
    items.push({
      messageId: msg.id,
      index,
      number,
      label: formatUserTurnPreview(msg.content, number, maxLength),
      timestamp: msg.timestamp,
    });
  }
  return items;
}

export function computeTurnScrollTop(
  targetTop: number,
  metrics: ScrollViewportMetrics,
  topPadding = DEFAULT_TURN_SCROLL_PADDING
): number {
  const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  const rawTarget = targetTop - topPadding;
  return Math.max(0, Math.min(maxScrollTop, rawTarget));
}

export function resolveActiveUserTurnId(
  positions: readonly UserTurnPosition[],
  metrics: ScrollViewportMetrics
): string | null {
  if (positions.length === 0) return null;
  if (positions.length === 1) return positions[0]!.messageId;

  const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  if (maxScrollTop <= 4 || metrics.scrollTop >= maxScrollTop - 8) {
    return positions[positions.length - 1]!.messageId;
  }

  const anchorOffset = Math.min(64, Math.max(28, metrics.clientHeight * 0.1));
  const anchorY = metrics.scrollTop + anchorOffset;

  let activeId = positions[0]!.messageId;
  for (const pos of positions) {
    if (pos.top <= anchorY) {
      activeId = pos.messageId;
    } else {
      break;
    }
  }
  return activeId;
}

export function getTurnRailRowHeightClass(turnCount: number): string {
  if (turnCount <= 16) return "h-3.5";
  if (turnCount <= 32) return "h-2.5";
  return "h-2";
}

export function getNextTurnIndex(
  key: string,
  currentIndex: number,
  count: number
): number | null {
  if (count <= 0) return null;
  const clamped = Math.max(0, Math.min(count - 1, currentIndex));
  switch (key) {
    case "ArrowDown":
      return clamped < count - 1 ? clamped + 1 : 0;
    case "ArrowUp":
      return clamped > 0 ? clamped - 1 : count - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
