import { useState } from "react";
import type { AgentSessionRecord } from "@marisa/shared";
import { Bot, ChevronDown, ChevronRight, Network } from "lucide-react";
import { subagentStatusMeta } from "../../lib/subagents";
import { type Context, Notice } from "./shared";

export function teamForest(sessions: AgentSessionRecord[]) {
  const nodes = new Map(sessions.filter((s) => s.sessionKind !== "side_chat").map((s) => [s.id, s]));
  const edges = new Map<string, AgentSessionRecord[]>();
  for (const s of nodes.values()) {
    const parent = s.parentSessionId && nodes.has(s.parentSessionId) ? s.parentSessionId : "";
    const children = edges.get(parent) ?? [];
    children.push(s);
    edges.set(parent, children);
  }
  return edges;
}

export function Topology({ ctx }: { ctx: Context }) {
  const edges = teamForest(ctx.sessions);
  const [filter, setFilter] = useState(
    (edges.get("") ?? []).find((s) => s.id === ctx.session?.id)?.id ?? ""
  );
  const [collapsed, toggle] = useState<Set<string>>(new Set());
  const roots = (edges.get("") ?? []).filter((s) => !s.archivedAt || s.id === ctx.session?.id);
  const visible = roots.filter((s) => !filter || s.id === filter);
  const renderNode = (s: AgentSessionRecord): React.ReactNode => {
    const children = edges.get(s.id) ?? [];
    const status = subagentStatusMeta(s.status);
    const folder = ctx.folders.find((f) => f.id === s.folderId);
    const Icon = s.scope === "project" ? Network : Bot;
    return (
      <li key={s.id}>
        <div className="wb-row">
          <button
            className="wb-card"
            aria-current={ctx.session?.id === s.id}
            onClick={() => ctx.openSession(s.projectId, s.id)}
          >
            <div className="wb-row">
              <Icon size={15} />
              <strong className="wb-fill truncate">{s.title}</strong>
              <span className={"rounded px-1.5 text-xs " + status.badgeClass}>{status.label}</span>
            </div>
            <div className="wb-sub mt-1 truncate">
              {ctx.servers.find((server) => server.id === s.nodeHost)?.name ?? "本地"} ·{" "}
              {folder?.alias ?? "协调器"} · {s.role?.name && s.role.name + " · "}
              {s.model?.split("/").slice(1).join("/") || s.model || "默认模型"}
            </div>
          </button>
          {!!children.length && (
            <button
              className="wb-btn"
              aria-expanded={!collapsed.has(s.id)}
              onClick={() => {
                const next = new Set(collapsed);
                if (!next.delete(s.id)) next.add(s.id);
                toggle(next);
              }}
            >
              {collapsed.has(s.id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              {children.length}
            </button>
          )}
        </div>
        {!!children.length && !collapsed.has(s.id) && <ul>{children.map(renderNode)}</ul>}
      </li>
    );
  };
  return (
    <div className="wb-stack h-full">
      <div className="wb-row">
        <select
          className="wb-input pr-7 wb-fill"
          aria-label="团队"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="">全部团队</option>
          {roots.map((s) => (
            <option value={s.id} key={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <button className="wb-btn" onClick={() => toggle(new Set())}>
          全部展开
        </button>
      </div>
      <Notice empty={!visible.length} />
      <ol className="wb-tree wb-stack">{visible.map(renderNode)}</ol>
    </div>
  );
}
