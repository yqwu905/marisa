import { useMemo, useState } from "react";
import { isMap, parseDocument } from "yaml";
import { Plus } from "lucide-react";

const groups = [
  ["文件", ["read", "grep", "find", "ls", "write", "edit"]],
  ["执行", ["bash", "server_bash", "background", "schedule_task"]],
  [
    "协作",
    ["subagent", "todo", "ask_user_question", "im_send", "artifact", "session_list", "session_read"],
  ],
  ["网络", ["web_search", "web_fetch", "browser"]],
  ["记忆", ["memory_search", "memory_list", "memory_read", "memory_write", "memory_edit"]],
  ["实验", ["experiment_list", "experiment_get", "experiment_create", "experiment_update"]],
  [
    "项目",
    [
      "marisa_docs",
      "project_get",
      "folder_list",
      "folder_get",
      "server_list",
      "server_get",
      "task_list",
      "task_get",
      "task_create",
      "task_update",
    ],
  ],
  ["MCP", ["tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]],
] as const;
const common = new Set<string>(groups.flatMap(([, tools]) => [...tools]));
const valid = /^[a-zA-Z0-9_.-]{1,256}$/;

function names(value: unknown): string[] | null {
  if (value == null) return null;
  const list = typeof value === "string" ? value.split(",").map((s) => s.trim()) : value;
  if (!Array.isArray(list) || list.some((s) => typeof s !== "string" || !valid.test(s)))
    throw new Error("工具列表格式错误");
  return list.map((s) => (s.startsWith("mcp__") ? s : s.toLowerCase()));
}

export function readPermissions(source: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  if (!match) throw new Error("缺少 YAML 文件头");
  const doc = parseDocument(match[1]);
  if (doc.errors.length) throw doc.errors[0];
  if (!isMap(doc.contents)) throw new Error("角色文件头格式错误");
  const fields = doc.toJS({ maxAliasCount: 20 });
  const allow = names(fields.tools),
    deny = names(fields.disallowedTools) ?? [];
  const update = (allowed: string[] | null, blocked: string[]) => {
    const next = doc.clone();
    if (allowed === null) next.delete("tools");
    else next.set("tools", [...new Set(allowed)]);
    if (!blocked.length) next.delete("disallowedTools");
    else next.set("disallowedTools", [...new Set(blocked)]);
    const header = "---\n" + next.toString({ lineWidth: 0 }) + "---\n";
    return (
      (source.startsWith("---\r") ? header.replaceAll("\n", "\r\n") : header) +
      source.slice(match[0].length)
    );
  };
  return { allow, deny, update };
}

export default function RolePermissions({
  source,
  onChange,
}: {
  source: string;
  onChange: (s: string) => void;
}) {
  const model = useMemo(() => {
    try {
      return readPermissions(source);
    } catch (e) {
      return String(e);
    }
  }, [source]);
  const [query, filter] = useState("");
  if (typeof model === "string")
    return (
      <div role="alert" className="pane-error">
        {model}
      </div>
    );
  const { allow, deny, update } = model;
  const extra = Array.from(new Set([...(allow ?? []), ...deny].filter((n) => !common.has(n))));
  const rows = [...groups, ["扩展", extra] as const];
  const save = (tools: string[] | null, disallowed: string[]) => onChange(update(tools, disallowed));
  const name = query.trim();
  const add = name.startsWith("mcp__") && valid.test(name) && !extra.includes(name);
  return (
    <section className="pane-stack pane-fill">
      <div className="pane-row">
        <select
          aria-label="工具策略"
          className="pane-input pr-7"
          value={allow ? "selected" : "all"}
          onChange={(e) => save(e.target.value === "selected" ? [] : null, deny)}
        >
          <option value="all">继承工具</option>
          <option value="selected">仅允许所选</option>
        </select>
        <input
          type="search"
          aria-label="筛选工具"
          className="pane-input pane-fill"
          value={query}
          onChange={(e) => filter(e.target.value)}
          placeholder="工具名"
        />
        {add && (
          <button
            className="pane-btn"
            onClick={() => (allow ? save([...allow, name], deny) : save(null, [...deny, name]))}
          >
            <Plus size={14} />
            {allow ? "允许" : "禁用"}
          </button>
        )}
      </div>
      <div className="pane-fill overflow-auto pane-card">
        <div className="pane-row pane-sub">
          <span className="pane-fill">工具</span>
          {allow && <span className="w-12 text-center">允许</span>}
          <span className="w-12 text-center">禁用</span>
        </div>
        {rows.map(([group, tools]) => {
          const filtered = tools.filter((n) => n.toLowerCase().includes(name.toLowerCase()));
          return (
            filtered.length > 0 && (
              <div key={group}>
                <div className="pane-sub my-2 border-b border-[var(--border)] pb-1">{group}</div>
                {filtered.map((n) => (
                  <div key={n} className="pane-row rounded px-0 py-1 hover:bg-[var(--surface-hover)]">
                    <span title={n} className="pane-fill truncate font-mono-code text-xs">
                      {n}
                    </span>
                    {allow && (
                      <label className="flex w-12 justify-center">
                        <input
                          type="checkbox"
                          aria-label={"允许 " + n}
                          checked={allow.includes(n) && !deny.includes(n)}
                          onChange={(e) =>
                            save(
                              e.target.checked ? [...allow, n] : allow.filter((s) => s !== n),
                              deny.filter((s) => s !== n)
                            )
                          }
                        />
                      </label>
                    )}
                    <label className="flex w-12 justify-center">
                      <input
                        type="checkbox"
                        aria-label={"禁用 " + n}
                        checked={deny.includes(n)}
                        onChange={(e) =>
                          save(
                            allow?.filter((s) => s !== n) ?? null,
                            e.target.checked ? [...deny, n] : deny.filter((s) => s !== n)
                          )
                        }
                      />
                    </label>
                  </div>
                ))}
              </div>
            )
          );
        })}
      </div>
    </section>
  );
}
