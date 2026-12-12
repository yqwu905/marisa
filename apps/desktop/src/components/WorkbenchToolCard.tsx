import { useMemo } from "react";
import { ArrowUpRight, Globe, Package, Terminal } from "lucide-react";
import type { ArtifactSummary, ChatToolCallView } from "@marisa/shared";

export function WebFetchCard({ toolCall: tc }: { toolCall: ChatToolCallView }) {
  const url = String(tc.details?.url || tc.args.url || "");
  const text = useMemo(() => {
    try {
      const parsed = JSON.parse(tc.output);
      if (typeof parsed?.untrustedPageText === "string") return parsed.untrustedPageText;
    } catch {
      /* During streaming the payload may be incomplete. */
    }
    return tc.output;
  }, [tc.output]);
  const status = tc.isError
    ? "读取失败"
    : tc.status === "running"
      ? "读取网页…"
      : tc.details?.jobId
        ? "后台读取"
        : "网页";
  return (
    <details className="overflow-hidden rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] text-xs">
      <summary className="cursor-pointer truncate p-2.5 hover:bg-[var(--surface-hover)]">
        <Globe size={14} className="mr-2 inline text-[var(--fg-3)]" />
        {status} · {String(tc.details?.title || url)}
      </summary>
      <div className="border-t border-[var(--border)] bg-[var(--code-bg)] p-2.5 select-text">
        <div className="mb-2 break-all text-[var(--fg-3)]">
          {url}
          {tc.details?.truncated === true && " · 已截断"}
        </div>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words">{text}</pre>
      </div>
    </details>
  );
}
export function ArtifactCard({ toolCall: tc }: { toolCall: ChatToolCallView }) {
  const item = tc.details?.item as ArtifactSummary | undefined;
  const items = (
    item ? [item] : Array.isArray(tc.details?.items) ? tc.details.items : []
  ) as ArtifactSummary[];
  const status = tc.isError
    ? "失败"
    : tc.status === "running"
      ? "处理中…"
      : tc.details?.deleted
        ? "已删除"
        : items.length + " 项";
  return (
    <div className="rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] text-xs">
      <div className="flex items-center gap-2 p-2.5">
        <Package size={14} className="text-[var(--fg-3)]" />
        <span className="min-w-0 flex-1 truncate">产物 · {String(tc.args.action || "")}</span>
        <span className={tc.isError ? "text-[var(--danger)]" : "text-[var(--fg-3)]"}>{status}</span>
      </div>
      {tc.isError && (
        <pre className="max-h-44 overflow-auto whitespace-pre-wrap p-2.5 select-text">{tc.output}</pre>
      )}
      {!!items.length && (
        <div className="max-h-52 overflow-auto">
          {items.map((i) => (
            <button
              type="button"
              key={i.id + "-" + i.version}
              className="flex w-full items-center gap-2 border-t border-[var(--border)] p-2.5 text-left hover:bg-[var(--surface-hover)]"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent("marisa:artifact", { detail: { id: i.id, version: i.version } })
                )
              }
            >
              <span className="min-w-0 flex-1 truncate">{i.title}</span>
              <span className="text-[var(--fg-3)]">
                {i.kind} · v{i.version}
              </span>
              <ArrowUpRight size={14} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function BackgroundCard({ toolCall: tc }: { toolCall: ChatToolCallView }) {
  const label = String(tc.args.command ?? tc.args.url ?? tc.args.query ?? tc.args.pattern ?? tc.toolName);
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent("marisa:job", { detail: tc.details?.jobId }))}
      className="flex w-full items-center gap-2 rounded-[9px] border border-[var(--border-card)] bg-[var(--surface)] p-2.5 text-left text-xs hover:bg-[var(--surface-hover)]"
    >
      <Terminal size={14} className="text-[var(--fg-3)]" />
      <span>后台任务 · {tc.toolName}</span>
      <span className="min-w-0 flex-1 truncate font-mono-code text-[var(--fg-3)]">{label}</span>
      <ArrowUpRight size={14} />
    </button>
  );
}
