import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, Circle, CircleDashed, CircleX, FlaskConical,
  GitFork, Maximize, Minus, Network, Plus, Search, Server, X,
} from "lucide-react";
import type { Project, ProjectExperiment } from "@marisa/shared";
import { experimentStatus } from "../lib/experiments";
import { branchPath, CARD_WIDTH, type ExperimentNode } from "../lib/experimentLayout";
import { useExperimentCanvas } from "../lib/useExperimentCanvas";
import { invokeCmd } from "../lib/tauri";
import { ExperimentEditor, type EditorTarget } from "./ExperimentEditor";
import "./experiments.css";

const statusIcons = { planned: Circle, running: CircleDashed, completed: CheckCircle2, failed: CircleX };

interface BoardProps {
  project: Project;
  experiments: ProjectExperiment[];
  focusId: string | null;
  refresh: (projectId: string) => Promise<void>;
}

function ExperimentCard({ node, active, collapsed, onToggle, onOpen, onBranch, onError }: {
  node: ExperimentNode;
  active: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onBranch: () => void;
  onError: (error: string) => void;
}) {
  const { experiment: row, x, y, height } = node;
  const { label, color } = experimentStatus[row.status];
  const Icon = statusIcons[row.status];
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  const metrics = Object.entries(row.metrics);
  return (
    <article className="experiment-card" data-active={active} style={{ left: x, top: y, width: CARD_WIDTH, height }}>
      <button type="button" data-experiment={row.id} onClick={onOpen} aria-label={row.key + " " + row.name}
        className="flex size-full cursor-pointer flex-col rounded-[12px] px-[15px] py-[14px] text-left active:cursor-grabbing">
        <span className="flex h-[18px] w-full items-center justify-between">
          <span className="font-mono-code text-[11px] font-medium text-[var(--fg-3)]" style={{ marginLeft: node.childCount ? 20 : 0 }}>{row.key}</span>
          <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color }}>
            <Icon size={13} strokeWidth={2.2} />{label}
          </span>
        </span>
        <span className="mt-[8px] w-full truncate text-[14px] font-semibold leading-[22px]" title={row.name}>{row.name}</span>
        {row.conclusion && <span className="mt-[5px] line-clamp-2 h-[39px] w-full break-words text-[12px] leading-[19px] text-[var(--fg-2)]">{row.conclusion}</span>}
        {!!metrics.length && (
          <span className="mt-[10px] flex h-[44px] w-full items-center rounded-[6px] bg-[var(--surface-2)] px-2.5">
            {metrics.slice(0, 3).map(([key, value]) => (
              <span key={key} className="min-w-0 flex-1 pr-1" title={key + " · " + value}>
                <span className="block truncate text-[10.5px] leading-4 text-[var(--fg-3)]">{key}</span>
                <span className="font-mono-code block truncate text-[12px] font-medium">{value}</span>
              </span>
            ))}
            {metrics.length > 3 && <span className="text-[11px] text-[var(--fg-3)]">+{metrics.length - 3}</span>}
          </span>
        )}
        {(row.machine || row.swanLabUrl) && (
          <span className="mt-auto flex h-[24px] w-full items-end gap-1.5 border-t text-[11px] text-[var(--fg-3)]">
            {row.machine && <>
              <Server className="mb-0.5 shrink-0" size={12} />
              <span className={row.swanLabUrl ? "max-w-[125px] truncate" : "truncate"} title={row.machine}>{row.machine}</span>
            </>}
          </span>
        )}
      </button>
      {node.childCount > 0 && (
        <button type="button" className="orca-icon-btn absolute top-[13px] left-[10px] size-[20px]"
          title={collapsed ? "展开分支" : "折叠分支"} aria-expanded={!collapsed}
          aria-label={`${collapsed ? "展开" : "折叠"} ${row.key} 的分支`} onClick={onToggle}>
          <Chevron size={14} />
        </button>
      )}
      {!!row.swanLabUrl && (
        <button type="button" title={row.swanLabUrl} className="absolute right-[14px] bottom-[12px] flex items-center gap-0.5 text-[11px] text-[var(--info)] hover:underline"
          onClick={() => void invokeCmd("open_external_url", { url: row.swanLabUrl }).catch(e => onError(String(e)))}>
          SwanLab<ArrowUpRight size={12} />
        </button>
      )}
      <button type="button" onClick={onBranch} title="新建子实验" aria-label={`从 ${row.key} 新建子实验`}
        className="experiment-branch"><Plus size={13} /></button>
    </article>
  );
}

function ExperimentSearch({ rows, open }: { rows: ProjectExperiment[]; open: (row: ProjectExperiment) => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [visible, setVisible] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const term = query.trim().toLowerCase();
  const results = useMemo(() => rows.filter(e => [e.key, e.name, e.machine, e.conclusion, ...Object.keys(e.metrics)]
    .some(s => s.toLowerCase().includes(term))), [rows, term]);
  useLayoutEffect(() => {
    if (visible) selected.current?.scrollIntoView({ block: "nearest" });
  }, [visible, index, query]);
  function select(row: ProjectExperiment) {
    open(row);
    setIndex(0);
    setVisible(false);
    setQuery("");
  }
  return (
    <div className="relative z-10 min-w-0 flex-1" onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget)) setVisible(false);
    }}>
      <div className="flex h-8 items-center gap-1.5 rounded-[7px] bg-[var(--surface-2)] px-2 text-[var(--fg-3)]">
        <Search size={14} className="shrink-0" />
        <input className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] outline-none"
          placeholder="搜索实验" aria-label="搜索实验" value={query}
          onFocus={() => setVisible(true)} onClick={() => setVisible(true)}
          onChange={e => { setQuery(e.target.value); setIndex(0); setVisible(true); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") e.currentTarget.blur();
            if (!results.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setVisible(true);
              setIndex((index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
            }
            if (e.key === "Enter" && results[index]) {
              e.currentTarget.blur();
              select(results[index]);
            }
          }} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => { setIndex(0); setQuery(""); }}><X size={12} /></button>}
      </div>
      {visible && (
        <div className="absolute top-full right-0 mt-1.5 max-h-[48vh] w-[260px] overflow-auto rounded-[9px] border bg-[var(--popover)] p-1 shadow-[var(--shadow-popover)]"
          role="listbox" aria-label="实验搜索结果">
          {!results.length && <div className="p-2 text-[12px] text-[var(--fg-3)]">无匹配结果</div>}
          {results.map((row, i) => (
            <button type="button" key={row.id} role="option" aria-selected={index === i} ref={index === i ? selected : null}
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-[12px] aria-selected:bg-[var(--surface-2)]"
              onMouseEnter={() => setIndex(i)} onMouseDown={e => e.preventDefault()} onClick={() => select(row)}>
              <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">{row.key}</span>
              <span className="truncate">{row.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ExperimentBoard({ project, experiments, focusId, refresh }: BoardProps) {
  const rows = useMemo(() => [...experiments].sort((a, b) => a.createdAt.localeCompare(b.createdAt)
    || a.key.localeCompare(b.key, "en", { numeric: true })), [experiments]);
  const [target, setTarget] = useState<EditorTarget | null>(() => {
    const row = rows.find(e => e.id === focusId);
    return row ? { row } : null;
  });
  const [error, setError] = useState("");
  const currentTarget = useRef(target);
  const { canvas, view, nodes, focus, handlers, zoom, resetLayout, toggleBranch, collapsed, revealChildren } =
    useExperimentCanvas(project.id, rows, focusId);
  const activeId = target && ("row" in target ? target.row.id : target.parentId);
  useLayoutEffect(() => {
    currentTarget.current = target;
    if (target && "row" in target && !rows.some(e => e.id === target.row.id)) setTarget(null);
  }, [target, rows]);
  function open(row: ProjectExperiment) {
    setTarget({ row });
    focus(row.id);
  }
  function branch(parentId: string | null) {
    revealChildren(parentId);
    setTarget({ parentId });
    focus(parentId);
  }
  const close = () => { setTarget(null); focus(null); };
  const list = [...nodes.values()];
  const machineNames = useMemo(() => [...new Set(rows.map(e => e.machine).filter(Boolean))], [rows]);

  return (
    <section aria-label="实验白板" className="experiment-board flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <GitFork size={16} className="shrink-0 rotate-90 text-[var(--fg-3)]" />
          <h2 className="truncate text-[13px] font-semibold">{project.name}</h2>
          <span className="font-mono-code text-[11.5px] text-[var(--fg-3)]">{rows.length}</span>
        </div>
        {!!rows.length && (
          <div className="flex w-[min(36%,230px)]">
            <ExperimentSearch rows={rows} open={open} />
          </div>
        )}
        <button type="button" className="orca-btn-primary h-8 shrink-0 px-3 text-[12px]" onClick={() => branch(null)}>
          <Plus size={14} />新建实验
        </button>
      </header>
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="relative min-w-0 flex-1">
          <div ref={canvas} {...handlers} className="experiment-canvas absolute inset-0 touch-none overflow-hidden select-none"
            style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${24 * Math.max(view.zoom, 0.5)}px ${24 * Math.max(view.zoom, 0.5)}px` }}>
            <div className="absolute top-0 left-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
              <svg width="1" height="1" className="pointer-events-none absolute overflow-visible" aria-hidden="true">
                {list.map(node => {
                  const parent = node.experiment.parentId && nodes.get(node.experiment.parentId);
                  if (!parent) return null;
                  const active = activeId === node.experiment.id || activeId === parent.experiment.id;
                  const stroke = active ? "var(--info)" : "var(--fg-4)";
                  return (
                    <g key={node.experiment.id} opacity={active ? 1 : 0.75}>
                      <path d={branchPath(parent, node)} stroke={stroke} strokeWidth={1.5} fill="none" />
                      <circle cx={node.x} cy={node.y + node.height / 2} r="3.5" fill={stroke} />
                    </g>
                  );
                })}
              </svg>
              {list.map(node => (
                <ExperimentCard key={node.experiment.id} node={node} active={activeId === node.experiment.id}
                  collapsed={collapsed.has(node.experiment.id)} onToggle={() => toggleBranch(node.experiment.id)}
                  onOpen={() => open(node.experiment)} onBranch={() => branch(node.experiment.id)} onError={setError} />
              ))}
            </div>
          </div>
          {!rows.length && !target && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-4">
              <div className="experiment-start" aria-hidden="true">
                <svg viewBox="0 0 176 92" className="absolute inset-0" fill="none" stroke="var(--border-strong)" strokeWidth={1.5}>
                  <path d="M38 46H118C135 46 123 16 140 16H152M118 46C135 46 123 76 140 76H152" />
                  <rect x="7" y="33" width="33" height="26" rx="7" fill="var(--surface)" />
                  <rect x="146" y="5" width="26" height="22" rx="6" fill="var(--surface)" />
                  <rect x="146" y="65" width="26" height="22" rx="6" fill="var(--surface)" />
                  <path d="M17 43h13m-13 6h8m130-33h8m-8 60h8" strokeLinecap="round" />
                </svg>
                <span className="relative grid size-[52px] place-items-center rounded-[15px] border bg-[var(--surface)] text-[var(--info)] shadow-[var(--shadow-card)]">
                  <FlaskConical size={25} strokeWidth={1.7} />
                </span>
              </div>
              <button type="button" className="orca-btn-ghost pointer-events-auto h-9 bg-[var(--surface)] px-4 text-[12.5px]" onClick={() => branch(null)}>
                <Plus size={15} />创建首个实验
              </button>
            </div>
          )}
          {!!rows.length && (
            <div role="group" aria-label="白板视图" className="absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-1 shadow-[var(--shadow-card)]">
              <button type="button" title="缩小" className="orca-icon-btn size-8" onClick={() => zoom(view.zoom / 1.2)}><Minus size={15} /></button>
              <button type="button" title="实际大小" className="orca-icon-btn font-mono-code h-8 w-12 text-[11px]" onClick={() => zoom(1)}>{view.zoom < 0.01 ? "<1" : Math.round(view.zoom * 100)}%</button>
              <button type="button" title="放大" className="orca-icon-btn size-8" onClick={() => zoom(view.zoom * 1.2)}><Plus size={15} /></button>
              <span className="mx-1 h-4 w-px bg-[var(--border)]" />
              <button type="button" title="适应画布" className="orca-icon-btn size-8" onClick={() => focus(null)}><Maximize size={14} /></button>
              <button type="button" title="自动布局" className="orca-icon-btn size-8" onClick={resetLayout}><Network size={15} className="-rotate-90" /></button>
            </div>
          )}
          {error && <button role="alert" className="absolute top-4 left-4 text-[var(--danger)]" onClick={() => setError("")}>{error}</button>}
        </div>
        {target && (
          <ExperimentEditor key={"row" in target ? target.row.id : "new-" + target.parentId} target={target}
            projectId={project.id} experiments={rows} machines={machineNames} onClose={close} onBranch={branch}
            onSaved={row => {
              if (currentTarget.current === target) {
                if (row) revealChildren(row.parentId);
                close();
              }
              void refresh(project.id).catch(e => setError(String(e)));
            }} />
        )}
      </div>
    </section>
  );
}
