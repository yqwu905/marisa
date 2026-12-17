import { describe, expect, it } from "vitest";
import {
  editTaskText,
  parseTaskText,
  taskLink,
  updateTaskText,
} from "../taskText";

describe("task links", () => {
  it("round-trips duplicate labels and escaped characters with their own IDs", () => {
    const first = taskLink("session", "a)", "dev] \\ chat");
    const second = taskLink("session", "b", "dev] \\ chat");
    const parsed = parseTaskText(first + " " + second);
    expect(parsed.text).toBe("@dev] \\ chat @dev] \\ chat");
    expect(parsed.links.map((l) => l.id)).toEqual(["a)", "b"]);
    expect(
      updateTaskText(parsed, parsed.text.slice(parsed.links[1]!.start), 0)
    ).toBe(second);
  });

  it("preserves surrounding references while inserting and editing text", () => {
    const a = taskLink("task", "a", "TASK-1");
    const b = taskLink("server", "b", "Dev");
    const c = taskLink("session", "c", "chat");
    const parsed = parseTaskText(a + " @ch " + b);
    expect(editTaskText(parsed, 8, 11, c)).toBe(a + " " + c + " " + b);
    expect(updateTaskText(parsed, "@TASK-1 @ch @Test", 17)).toBe(
      a + " @ch @Test"
    );
  });

  it("keeps ordinary text and malformed links intact", () => {
    const text = "dev@example.com @[bad](server:%ZZ) @hello";
    expect(parseTaskText(text)).toEqual({ text, links: [] });
  });
});
