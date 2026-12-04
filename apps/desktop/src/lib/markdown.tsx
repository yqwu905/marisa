import React from "react";

interface Block {
  type: "code" | "text";
  lang?: string;
  content: string;
}

function splitCodeBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(markdown)) !== null) {
    if (match.index > lastIdx) {
      blocks.push({ type: "text", content: markdown.slice(lastIdx, match.index) });
    }
    blocks.push({ type: "code", lang: match[1] || undefined, content: match[2] });
    lastIdx = regex.lastIndex;
  }

  if (lastIdx < markdown.length) {
    blocks.push({ type: "text", content: markdown.slice(lastIdx) });
  }
  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      tokens.push(text.slice(last, match.index));
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      tokens.push(
        <code
          key={key++}
          className="font-mono-code rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[12.5px] text-[var(--fg)]"
        >
          {raw.slice(1, -1)}
        </code>
      );
    } else if (raw.startsWith("**")) {
      tokens.push(
        <strong key={key++} className="font-semibold text-[var(--fg)]">
          {raw.slice(2, -2)}
        </strong>
      );
    }
    last = pattern.lastIndex;
  }

  if (last < text.length) {
    tokens.push(text.slice(last));
  }
  return tokens;
}

export const LightweightMarkdown: React.FC<{ content: string; className?: string }> =
  React.memo(({ content, className = "" }) => {
    const blocks = React.useMemo(() => splitCodeBlocks(content), [content]);

    return (
      <div className={`space-y-2 break-words text-[13.5px] text-[var(--fg)] ${className}`}>
        {blocks.map((block, idx) => {
          if (block.type === "code") {
            return (
              <div
                key={idx}
                className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--code-bg)]"
              >
                {block.lang && (
                  <div className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[11px] font-medium uppercase tracking-wider text-[var(--fg-3)]">
                    {block.lang}
                  </div>
                )}
                <pre className="font-mono-code overflow-x-auto p-3 text-[12.5px] leading-relaxed text-[var(--fg)]">
                  <code>{block.content}</code>
                </pre>
              </div>
            );
          }

          const lines = block.content.split("\n");
          return (
            <div key={idx} className="space-y-1.5">
              {lines.map((line, lIdx) => {
                if (!line.trim()) {
                  return <div key={lIdx} className="h-1.5" />;
                }
                if (line.startsWith("### ")) {
                  return (
                    <h4 key={lIdx} className="pt-1 text-[14.5px] font-semibold text-[var(--fg)]">
                      {renderInline(line.slice(4))}
                    </h4>
                  );
                }
                if (line.startsWith("## ")) {
                  return (
                    <h3 key={lIdx} className="pt-1.5 text-[15.5px] font-semibold text-[var(--fg)]">
                      {renderInline(line.slice(3))}
                    </h3>
                  );
                }
                if (line.startsWith("# ")) {
                  return (
                    <h2 key={lIdx} className="pt-2 text-[16.5px] font-bold text-[var(--fg)]">
                      {renderInline(line.slice(2))}
                    </h2>
                  );
                }
                if (/^\s*[-*]\s+/.test(line)) {
                  const clean = line.replace(/^\s*[-*]\s+/, "");
                  return (
                    <div key={lIdx} className="flex gap-2 pl-1">
                      <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--fg-3)]" />
                      <span>{renderInline(clean)}</span>
                    </div>
                  );
                }
                return (
                  <p key={lIdx} className="leading-relaxed">
                    {renderInline(line)}
                  </p>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  });

LightweightMarkdown.displayName = "LightweightMarkdown";

export const DiffViewer: React.FC<{ diff: string }> = React.memo(({ diff }) => {
  const lines = React.useMemo(() => diff.split("\n"), [diff]);
  return (
    <pre className="font-mono-code max-h-80 overflow-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] p-2.5 text-[12px] leading-5">
      {lines.map((line, idx) => {
        let cls = "text-[var(--fg-2)]";
        if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-line-add";
        else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-line-del";
        else if (line.startsWith("@@")) cls = "diff-line-hunk";
        return (
          <div key={idx} className={`px-1.5 whitespace-pre ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
});

DiffViewer.displayName = "DiffViewer";
