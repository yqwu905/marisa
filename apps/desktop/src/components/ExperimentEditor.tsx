import { useMemo, useState } from "react";
import { ArrowUpRight, FlaskConical, GitBranchPlus, Plus, Trash2, X } from "lucide-react";
import type { ExperimentStatus, ProjectExperiment, UpdateExperimentInput } from "@marisa/shared";
import { experimentStatus, mergeMetricEdits, metricDelta, parseMetrics } from "../lib/experiments";
import { possibleParents } from "../lib/experimentLayout";
import { invokeCmd } from "../lib/tauri";

export type EditorTarget = { row: ProjectExperiment } | { parentId: string | null };

interface Props {
  target: EditorTarget;
  projectId: string;
  experiments: ProjectExperiment[];
  machines: string[];
  onClose: () => void;
  onBranch: (id: string) => void;
  onSaved: (row: ProjectExperiment | null) => void;
}

const field = "orca-input h-9 w-full min-w-0 px-2.5 text-[12.5px]";
const selectField = "orca-input h-9 w-full min-w-0 pl-2.5 pr-7 text-[12.5px]";
const label = "flex min-w-0 flex-col gap-1.5 text-[12px] text-[var(--fg-2)]";

type Metrics = ProjectExperiment["metrics"];
function metricEntries(metrics: Metrics): [string, string][] {
  return Object.entries(metrics).map(([k, v]) => [k, String(v)]);
}

export function ExperimentEditor({ target, projectId, experiments, machines, onClose, onBranch, onSaved }: Props) {
  const row = "row" in target ? experiments.find(e => e.id === target.row.id) : undefined;
  const [draft, setDraft] = useState<UpdateExperimentInput>({});
  const [metrics, setMetrics] = useState<{ base: Metrics; entries: [string, string][] }>();
  const [conflict, setConflict] = useState<ReturnType<typeof mergeMetricEdits>>();
  const entries = metrics?.entries ?? metricEntries(row?.metrics ?? {});
  function setEntries(entries: [string, string][]) {
    setMetrics({ base: metrics?.base ?? row?.metrics ?? {}, entries });
    setConflict(undefined);
  }
  function resolveMetrics(choice: "mine" | "theirs") {
    if (!conflict) return;
    setMetrics({ base: conflict.latest, entries: metricEntries(conflict[choice]) });
    setConflict(undefined);
  }
  const { name = "", status = "planned", machine = "", swanLabUrl = "", conclusion = "",
    parentId = "parentId" in target ? target.parentId : null } = { ...row, ...draft };
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const parents = useMemo(() => possibleParents(experiments, row?.id), [experiments, row?.id]);
  const parent = parents.find(e => e.id === parentId);

  async function submit(remove = false) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (remove && row) {
        await invokeCmd("delete_experiment", { projectId, experimentIdOrKey: row.id });
        onSaved(null);
        return;
      }
      const patch = { ...draft };
      if (patch.name !== undefined) patch.name = name.trim();
      if (patch.machine !== undefined) patch.machine = machine.trim();
      if (patch.swanLabUrl !== undefined) patch.swanLabUrl = swanLabUrl.trim();
      if (metrics) {
        const merged = mergeMetricEdits(metrics.base, parseMetrics(entries, metrics.base), row?.metrics ?? {});
        if (merged.conflicts.length) return setConflict(merged);
        if (merged.mine !== merged.latest) patch.metrics = merged.mine;
        setConflict(undefined);
      }
      if (!name.trim()) throw new Error("请输入实验名称");
      if (patch.swanLabUrl && !/^https?:\/\//i.test(patch.swanLabUrl)) throw new Error("无效的 SwanLab 链接");
      if (row) {
        // Untouched fields follow live agent updates and stay out of the patch.
        if (!Object.keys(patch).length) return onClose();
        onSaved(await invokeCmd("update_experiment", { projectId, experimentIdOrKey: row.id, patch }));
      } else if ("parentId" in target) {
        onSaved(await invokeCmd("create_experiment", { input: { ...patch, projectId, parentId, name: name.trim() } }));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  if ("row" in target && !row) return null;
  return (
    <form className="experiment-editor flex min-h-0 flex-col border-l bg-[var(--surface)]"
      aria-label={row ? "编辑实验" : "新建实验"}
      onSubmit={e => { e.preventDefault(); void submit(); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || busy) return;
        if (e.key === "Escape") deleting ? setDeleting(false) : onClose();
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.requestSubmit();
        }
      }}>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        <FlaskConical size={16} className="text-[var(--fg-3)]" />
        <h3 className="flex-1 text-[13px] font-medium">{row?.key ?? (parentId ? "新建子实验" : "新建实验")}</h3>
        {row && <button type="button" onClick={() => onBranch(row.id)} disabled={busy}
          className="orca-icon-btn h-7 gap-1 px-2 text-[12px]"><GitBranchPlus size={14} />新建分支</button>}
        <button type="button" className="orca-icon-btn size-7" aria-label="关闭实验详情" disabled={busy} onClick={onClose}><X size={16} /></button>
      </header>
      <fieldset disabled={busy} className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto p-4">
        <label className={label}>实验名称
          <input className={field} value={name} autoFocus={!row} required onChange={e => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <div className="grid grid-cols-[2fr_3fr] gap-3">
          <label className={label}>状态
            <select aria-label="状态" className={selectField} value={status} onChange={e => setDraft({ ...draft, status: e.target.value as ExperimentStatus })}>
              {Object.entries(experimentStatus).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
            </select>
          </label>
          <label className={label}>父实验
            <select aria-label="父实验" className={selectField} value={parentId ?? ""} onChange={e => setDraft({ ...draft, parentId: e.target.value || null })}>
              <option value="">无</option>
              {parents.map(p => <option key={p.id} value={p.id}>{p.key} · {p.name}</option>)}
            </select>
          </label>
        </div>
        <label className={label}>机器
          <input aria-label="机器" list="experiment-machines" value={machine} className={field} onChange={e => setDraft({ ...draft, machine: e.target.value })} />
          <datalist id="experiment-machines">{machines.map(m => <option key={m} value={m} />)}</datalist>
        </label>
        <label className={label}>SwanLab 链接
          <span className="flex items-center gap-1">
            <input aria-label="SwanLab 链接" className={field} type="url" spellCheck={false} value={swanLabUrl} onChange={e => setDraft({ ...draft, swanLabUrl: e.target.value })} />
            {/^https?:\/\//i.test(swanLabUrl) && (
              <button type="button" className="orca-icon-btn size-8 shrink-0" title="打开 SwanLab"
                onClick={() => void invokeCmd("open_external_url", { url: swanLabUrl }).catch(e => setError(String(e)))}>
                <ArrowUpRight size={16} />
              </button>
            )}
          </span>
        </label>
        <section className="space-y-2">
          <div className="flex items-center justify-between text-[12px] text-[var(--fg-2)]">
            指标
            <button type="button" className="orca-icon-btn h-6 gap-1 px-1.5 text-[11.5px]"
              onClick={() => setEntries([...entries, ["", ""]])}><Plus size={13} />添加指标</button>
          </div>
          {entries.map(([k, v], i) => {
            const baseline = parent?.metrics[k.trim()];
            const delta = metricDelta(v, baseline);
            return (
              <div key={i} className="flex items-center gap-2">
                <input className={field} aria-label="指标名称" placeholder="名称" value={k} autoFocus={!k}
                  onChange={e => setEntries(entries.map((pair, j) => i === j ? [e.target.value, v] : pair))} />
                <input className={field + " font-mono-code"} aria-label="指标值" placeholder="数值" value={v}
                  onChange={e => setEntries(entries.map((pair, j) => i === j ? [k, e.target.value] : pair))} />
                {delta && (
                  <span className="font-mono-code max-w-[26%] shrink-0 truncate text-[11px] text-[var(--info)]"
                    title={`${parent?.key} · ${baseline} → ${v} (${delta})`}>{delta}</span>
                )}
                <button type="button" className="orca-icon-btn size-6 shrink-0" aria-label="移除指标"
                  onClick={() => setEntries(entries.filter((_, j) => j !== i))}><X size={13} /></button>
              </div>
            );
          })}
        </section>
        <label className={label}>结论
          <textarea rows={5} className="orca-input w-full resize-y px-2.5 py-2 text-[12.5px] leading-relaxed"
            value={conclusion} onChange={e => setDraft({ ...draft, conclusion: e.target.value })} />
        </label>
      </fieldset>
      {conflict && !deleting && (
        <div role="alert" className="flex items-center gap-1 px-4 pb-3 text-[12px]">
          <span className="flex-1 truncate text-[var(--warning-text)]" title={conflict.conflicts.join("、")}>
            指标冲突 · {conflict.conflicts.join("、")}
          </span>
          <button type="button" className="orca-btn-ghost h-7 px-2" onClick={() => resolveMetrics("mine")}>保留修改</button>
          <button type="button" className="orca-btn-ghost h-7 px-2" onClick={() => resolveMetrics("theirs")}>载入新值</button>
        </div>
      )}
      {error && <p role="alert" className="break-words px-4 pb-3 text-[12px] text-[var(--danger)]">{error}</p>}
      <footer className="flex shrink-0 items-center gap-2 border-t p-4">
        {deleting ? (
          <>
            <span className="flex-1 text-[12px]">删除 {row?.key}？</span>
            <button type="button" className="orca-btn-ghost h-8 px-3" disabled={busy} onClick={() => setDeleting(false)}>取消</button>
            <button type="button" className="h-8 rounded-[7px] bg-[var(--danger)] px-3 text-white" disabled={busy}
              onClick={() => void submit(true)}>确认删除</button>
          </>
        ) : (
          <>
            {row && <button type="button" className="orca-icon-btn size-8 hover:text-[var(--danger)]" title="删除实验"
              disabled={busy} onClick={() => setDeleting(true)}><Trash2 size={15} /></button>}
            <button type="button" className="orca-btn-ghost ml-auto h-8 px-3 text-[12px]" disabled={busy} onClick={onClose}>取消</button>
            <button className="orca-btn-primary h-8 px-4 text-[12px]" disabled={busy || !name.trim()}>{row ? "保存" : "创建"}</button>
          </>
        )}
      </footer>
    </form>
  );
}
