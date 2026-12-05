import React, { useMemo } from "react";

export interface UnifiedDiffLine {
  kind: "meta" | "hunk" | "add" | "del" | "context";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const STANDARD_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const COMBINED_HUNK_RE = /^(@@@+) (?:-(\d+)(?:,\d+)? )+\+(\d+)(?:,\d+)? \1/;

export function parseUnifiedDiff(diff: string): UnifiedDiffLine[] {
  const rawLines = diff.split("\n");
  const result: UnifiedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;
  let prefixCols = 1;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (i === rawLines.length - 1 && line === "") {
      continue;
    }
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      inHunk = false;
      prefixCols = 1;
      result.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }

    const stdHunk = STANDARD_HUNK_RE.exec(line);
    if (stdHunk) {
      oldNum = Number(stdHunk[1]);
      newNum = Number(stdHunk[2]);
      inHunk = true;
      prefixCols = 1;
      result.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }

    const combHunk = COMBINED_HUNK_RE.exec(line);
    if (combHunk) {
      oldNum = 0;
      newNum = Number(combHunk[3]);
      inHunk = true;
      prefixCols = Math.max(2, combHunk[1].length - 1);
      result.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (!inHunk) {
      result.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith("\\")) {
      result.push({ kind: "meta", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (prefixCols === 1) {
      const marker = line[0];
      if (marker === "+") {
        result.push({ kind: "add", oldLine: null, newLine: newNum++, text: line });
      } else if (marker === "-") {
        result.push({ kind: "del", oldLine: oldNum++, newLine: null, text: line });
      } else {
        result.push({
          kind: "context",
          oldLine: oldNum++,
          newLine: newNum++,
          text: line,
        });
      }
      continue;
    }

    // Combined diff (e.g. unmerged conflict patch with @@@ headers)
    const prefix = line.slice(0, prefixCols);
    const hasAdd = prefix.includes("+");
    const hasDel = prefix.includes("-");
    if (hasAdd && !hasDel) {
      result.push({ kind: "add", oldLine: null, newLine: newNum++, text: line });
    } else if (hasDel && !hasAdd) {
      result.push({ kind: "del", oldLine: null, newLine: null, text: line });
    } else if (hasAdd && hasDel) {
      result.push({ kind: "add", oldLine: null, newLine: newNum++, text: line });
    } else {
      result.push({
        kind: "context",
        oldLine: null,
        newLine: newNum++,
        text: line,
      });
    }
  }

  return result;
}

interface UnifiedDiffBlockProps {
  diff: string;
  compact?: boolean;
  className?: string;
}

export const UnifiedDiffBlock: React.FC<UnifiedDiffBlockProps> = React.memo(
  ({ diff, compact = false, className = "" }) => {
    const lines = useMemo(() => parseUnifiedDiff(diff), [diff]);

    return (
      <div
        className={`font-mono-code overflow-x-auto bg-[var(--code-bg)] ${
          compact ? "text-[11.5px] leading-[1.55]" : "text-[12.5px] leading-[1.65]"
        } ${className}`}
      >
        {lines.map((line, idx) => {
          const rowCls =
            line.kind === "add"
              ? "diff-line-add"
              : line.kind === "del"
              ? "diff-line-del"
              : line.kind === "hunk"
              ? "diff-line-hunk"
              : line.kind === "meta"
              ? "text-[var(--fg-3)]"
              : "text-[var(--fg-2)]";

          if (line.kind === "meta" && compact) {
            return null;
          }

          return (
            <div key={idx} className={`flex min-w-max pr-3 ${rowCls}`}>
              {!compact && (
                <span className="w-10 shrink-0 pr-2 text-right text-[10.5px] text-[var(--fg-4)] select-none">
                  {line.oldLine ?? ""}
                </span>
              )}
              <span
                className={`${
                  compact ? "w-8 pr-2" : "w-10 pr-2.5"
                } shrink-0 text-right text-[10.5px] text-[var(--fg-4)] select-none`}
              >
                {line.newLine ?? line.oldLine ?? ""}
              </span>
              <span className="whitespace-pre">{line.text || " "}</span>
            </div>
          );
        })}
      </div>
    );
  }
);

UnifiedDiffBlock.displayName = "UnifiedDiffBlock";
