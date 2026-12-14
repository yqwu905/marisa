import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArchiveRestore, Download, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import type { ArtifactInput, ArtifactKind, ArtifactSummary } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { LightweightMarkdown } from "../../lib/markdown";
import { HtmlPreview } from "../HtmlPreview";
import { readImages } from "../ImageAttachments";
import { type Context, useAction, useQuery, Notice } from "./shared";

const CodeEditor = lazy(() => import("../CodeEditor"));
const kinds: Record<ArtifactKind, string> = {
  html: "HTML",
  markdown: "Markdown",
  code: "代码",
  text: "文本",
  json: "JSON",
  svg: "SVG",
  image: "图片",
};
const suffix: Record<ArtifactKind, string> = {
  html: ".html",
  markdown: ".md",
  code: ".txt",
  text: ".txt",
  json: ".json",
  svg: ".svg",
  image: ".png",
};
const request = (input: ArtifactInput) => invokeCmd("manage_artifacts", { input });
type Item = {
  title: string;
  kind: ArtifactKind;
  content: string;
  sessionId?: string | null;
  id?: string;
  version?: number;
};
export type ArtifactDraft = { original: Item; draft: Item; history: ArtifactSummary[] };
const blank: Item = { title: "", kind: "html", content: "" };
function fileName(item: Item) {
  const base = item.title.trim().replace(/[\\/:*?"<>|]/g, "_") || "artifact";
  const ext = item.kind === "image" ? "." + item.content.split(";")[0].slice(11) : suffix[item.kind];
  return /\.[A-Za-z0-9_-]{1,10}$/.test(base) ? base : base + ext;
}
function download(item: Item) {
  const link = document.createElement("a");
  link.href =
    item.kind === "image"
      ? item.content
      : URL.createObjectURL(new Blob([item.content], { type: "application/octet-stream" }));
  link.download = fileName(item);
  link.click();
  if (item.kind !== "image") window.setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}
function Preview({ item }: { item: Item }) {
  if (item.kind === "html") return <HtmlPreview content={item.content} />;
  if (item.kind === "image" || item.kind === "svg")
    return (
      <img
        alt={item.title}
        className="min-h-0 max-w-full flex-1 object-contain"
        src={
          item.kind === "image"
            ? item.content
            : "data:image/svg+xml;charset=utf-8," + encodeURIComponent(item.content)
        }
      />
    );
  return (
    <div className="pane-card pane-fill overflow-auto select-text">
      {item.kind === "markdown" ? (
        <LightweightMarkdown content={item.content} />
      ) : (
        <pre className="font-mono-code whitespace-pre-wrap">{item.content}</pre>
      )}
    </div>
  );
}
export function Artifacts({
  ctx,
  dirtyChanged,
  initial,
}: {
  ctx: Context;
  initial?: { id: string; version: number };
  dirtyChanged?: (dirty: boolean) => void;
}) {
  const projectId = ctx.project!.id;
  const q = useQuery(async () => (await request({ action: "list", projectId })).items ?? [], projectId);
  const restored = ctx.drafts.artifacts.get(projectId);
  const [original, setOriginal] = useState<Item>(restored?.original ?? blank);
  const [draft, set] = useState<Item>(restored?.draft ?? blank);
  const [preview, show] = useState(false);
  const [query, filter] = useState("");
  const [confirm, ask] = useState(false);
  const [revision, reset] = useState(0);
  const [history, setHistory] = useState<ArtifactSummary[]>(restored?.history ?? []);
  const [switchTo, plan] = useState<(() => void) | null>(null);
  const a = useAction();
  const picker = useRef<HTMLInputElement>(null);
  const latest = history[0]?.version;
  const old = !!draft.id && latest !== draft.version;
  const dirty =
    original.title !== draft.title || original.content !== draft.content || original.kind !== draft.kind;
  useEffect(() => {
    dirtyChanged?.(dirty);
    return () => dirtyChanged?.(false);
  }, [dirty, dirtyChanged]);
  useEffect(() => {
    if (dirty) ctx.drafts.artifacts.set(projectId, { original, draft, history });
    else ctx.drafts.artifacts.delete(projectId);
  }, [ctx.drafts, projectId, dirty, original, draft, history]);
  const choose = (fn: () => void) => {
    if (dirty) plan(() => fn);
    else fn();
  };
  const select = (next: Item, versions: ArtifactSummary[] = [], imported = false) => {
    set(next);
    setOriginal(imported ? blank : next);
    setHistory(versions);
    show(next.kind === "image" || next.kind === "markdown" || next.kind === "svg");
    reset((x) => x + 1);
    ask(false);
    plan(null);
    a.setError("");
  };
  const open = (id: string, version?: number) =>
    choose(
      () =>
        void a.run(async () => {
          const [content, versions] = await Promise.all([
            request({ projectId, action: "read", id, version }),
            request({ projectId, action: "history", id }),
          ]);
          if (content.item) select(content.item, versions.items);
        })
    );
  useEffect(() => {
    if (initial) open(initial.id, initial.version);
  }, [initial]);
  const save = () =>
    a.run(async () => {
      if (!draft.title.trim() || (!dirty && !old)) return;
      const { item } = await request({
        projectId,
        sessionId: draft.sessionId ?? ctx.session?.id,
        action: draft.id ? "update" : "create",
        id: draft.id,
        version: old ? latest : draft.version,
        title: draft.title,
        content: draft.content,
        kind: draft.kind,
      });
      if (item) {
        select(item, [item, ...history]);
        await q.reload();
      }
    });
  const shown = q.data?.filter((i) => i.title.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="pane-split artifacts-split h-full">
      <div className="pane-stack min-h-0">
        <div className="pane-row flex-wrap">
          <button className="pane-btn" disabled={a.busy} onClick={() => choose(() => select(blank))}>
            <Plus size={14} />
            新建
          </button>
          <button className="pane-btn" disabled={a.busy} onClick={() => picker.current?.click()}>
            <Upload size={14} />
            导入
          </button>
          <button className="orca-icon-btn h-6 w-6" aria-label="刷新产物" onClick={q.reload}>
            <RefreshCw size={13} />
          </button>
          <input
            type="file"
            hidden
            ref={picker}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              choose(
                () =>
                  void a.run(async () => {
                    if (f.size > 2 * 1024 * 1024) throw new Error("产物超过 2 MiB");
                    const kind: ArtifactKind = /\.svg$/i.test(f.name)
                      ? "svg"
                      : f.type.startsWith("image/")
                        ? "image"
                        : /\.html?$/i.test(f.name)
                          ? "html"
                          : /\.md$/i.test(f.name)
                            ? "markdown"
                            : /\.json$/i.test(f.name)
                              ? "json"
                              : "code";
                    const content =
                      kind === "image"
                        ? "data:" + f.type + ";base64," + (await readImages([f], []))[0].data
                        : await f.text();
                    select({ title: f.name, kind, content }, [], true);
                  })
              );
            }}
          />
        </div>
        <input
          className="pane-input"
          placeholder="搜索产物"
          aria-label="搜索产物"
          value={query}
          onChange={(e) => filter(e.target.value)}
        />
        <div className="pane-list overflow-auto">
          <Notice {...q} empty={!shown?.length} />
          {shown?.map((item) => (
            <button
              disabled={a.busy}
              key={item.id}
              onClick={() => open(item.id)}
              aria-pressed={item.id === draft.id}
              className="pane-card"
            >
              <div className="truncate">{item.title}</div>
              <small>
                {kinds[item.kind]} · v{item.version} · {(item.size / 1024).toFixed(1)} KiB
              </small>
            </button>
          ))}
        </div>
      </div>
      <section className="pane-stack min-h-0">
        <div className="pane-row flex-wrap">
          <input
            className="pane-input pane-fill artifact-name"
            placeholder="产物名称"
            aria-label="产物名称"
            value={draft.title}
            disabled={a.busy || old}
            onChange={(e) => set({ ...draft, title: e.target.value })}
          />
          <select
            className="pane-input pr-7"
            aria-label="产物类型"
            value={draft.kind}
            disabled={old || draft.kind === "image" || a.busy}
            onChange={(e) => set({ ...draft, kind: e.target.value as ArtifactKind })}
          >
            {Object.entries(kinds).map(([k, v]) => (
              <option disabled={k === "image"} key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {draft.id && (
            <select
              aria-label="产物版本"
              className="pane-input pr-7"
              value={draft.version}
              disabled={a.busy}
              onChange={(e) => open(draft.id!, Number(e.target.value))}
            >
              {history.map((h) => (
                <option key={h.version} value={h.version}>
                  v{h.version}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="pane-row flex-wrap">
          {draft.kind !== "image" && (
            <button className="pane-btn" onClick={() => show(!preview)}>
              {preview ? "源码" : "预览"}
            </button>
          )}
          <button
            className="pane-btn primary"
            disabled={!draft.title.trim() || a.busy || (!dirty && !old)}
            onClick={save}
          >
            {old ? (
              <>
                <ArchiveRestore size={14} />
                恢复此版
              </>
            ) : dirty ? (
              "保存 *"
            ) : (
              "保存"
            )}
          </button>
          <button className="pane-btn" onClick={() => download(draft)} disabled={!draft.content}>
            <Download size={14} />
            导出
          </button>
          <span className="pane-fill" />
          {draft.id && !old && (
            <button className="pane-btn danger" disabled={a.busy} onClick={() => ask(!confirm)}>
              <Trash2 size={13} />
              删除
            </button>
          )}
        </div>
        {draft.sessionId && (
          <button
            className="pane-sub text-left truncate hover:underline"
            onClick={() => choose(() => ctx.openSession(projectId, draft.sessionId!))}
          >
            {ctx.sessions.find((s) => s.id === draft.sessionId)?.title ?? draft.sessionId} ·{" "}
            {history.find((h) => h.version === draft.version)?.createdAt &&
              new Date(history.find((h) => h.version === draft.version)!.createdAt).toLocaleString()}
          </button>
        )}
        {switchTo && (
          <div className="pane-row">
            <span className="pane-fill">尚未保存</span>
            <button className="pane-btn" onClick={() => plan(null)}>
              取消
            </button>
            <button
              className="pane-btn danger"
              onClick={() => {
                plan(null);
                switchTo();
              }}
            >
              放弃更改
            </button>
          </div>
        )}
        {confirm && (
          <div className="pane-row">
            <span className="pane-fill">删除所有版本？</span>
            <button className="pane-btn" onClick={() => ask(false)}>
              取消
            </button>
            <button
              className="pane-btn danger"
              disabled={a.busy}
              onClick={() =>
                a.run(async () => {
                  await request({ projectId, action: "delete", id: draft.id, version: draft.version });
                  select(blank);
                  await q.reload();
                })
              }
            >
              确认删除
            </button>
          </div>
        )}
        <Notice error={a.error} />
        {preview ? (
          <Preview item={draft} />
        ) : old ? (
          <pre className="pane-fill pane-card overflow-auto whitespace-pre-wrap select-text">
            {draft.content}
          </pre>
        ) : (
          <Suspense fallback={null}>
            <CodeEditor
              key={revision + draft.kind}
              path={fileName(draft)}
              initial={draft.content}
              save={() => void save()}
              onChange={(content) => set((prev) => ({ ...prev, content }))}
            />
          </Suspense>
        )}
      </section>
    </div>
  );
}
