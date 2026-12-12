import { useState, useEffect, lazy, Suspense } from "react";
import { Plus, Play, Save, Trash2 } from "lucide-react";
import type { RoleFile } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { useAction, useQuery, Notice, type Context } from "./shared";

const RolePermissions = lazy(() => import("./RolePermissions"));
const template =
  "---\nname: reviewer\ndescription: 代码审查\ntools: [read, grep, find, ls, memory_search, memory_read, project_get, folder_list]\ndisallowedTools: [bash, write, edit]\n---\n审查代码，按严重程度列出问题、证据与建议。";
export function Roles({ ctx, dirtyChanged }: { ctx: Context; dirtyChanged: (dirty: boolean) => void }) {
  const [file, select] = useState<RoleFile | null>(null);
  const [permissions, showPermissions] = useState(false);
  const [source, setSource] = useState(template);
  const [next, confirm] = useState<{ file: RoleFile | null } | null>(null);
  const dirty = source !== (file?.content ?? template);
  useEffect(() => {
    dirtyChanged(dirty);
    return () => dirtyChanged(false);
  }, [dirty, dirtyChanged]);
  const [folderId, setFolder] = useState(ctx.folder?.id ?? "");
  const [remove, setRemove] = useState(false);
  const [isolate, setIsolate] = useState(false);
  const q = useQuery(() => invokeCmd("manage_roles", { input: { action: "list" } }), "roles");
  const action = useAction();
  const load = (f: RoleFile | null) => {
    confirm(null);
    select(f);
    setSource(f?.content ?? template);
    setRemove(false);
    action.setError("");
  };
  const choose = (f: RoleFile | null) => {
    if (dirty) confirm({ file: f });
    else {
      load(f);
      showPermissions(false);
    }
  };
  const name = file?.name ?? /^name:\s*["']?([a-zA-Z0-9_-]+)/m.exec(source)?.[1] ?? "";
  const save = () =>
    action.run(async () => {
      const rows = await invokeCmd("manage_roles", {
        input: { action: "save", name, content: source, expected: file?.content },
      });
      load(rows.find((r) => r.name === name) ?? null);
      await q.reload();
    });
  const launch = () =>
    action.run(async () => {
      let target = folderId;
      if (isolate && folderId) {
        const branch = "marisa/" + name + "-" + Date.now();
        const reply = await invokeCmd("git_operation", {
          input: { action: "createIsolated", folderId, branch },
        });
        if (!reply.folderId) throw Error("工作树未关联");
        target = reply.folderId;
        await ctx.refresh();
      }
      const session = await ctx.createSession({
        projectId: ctx.project!.id,
        scope: target ? "folder" : "project",
        folderId: target || null,
        roleName: name,
        title: name,
      });
      ctx.openSession(session.projectId, session.id);
    });
  return (
    <div className="wb-stack h-full">
      <div className="wb-row">
        <span className="wb-fill font-mono-code text-xs">~/.marisa/agents/</span>
        <button className="wb-btn" disabled={action.busy} onClick={() => choose(null)}>
          <Plus size={15} />
          新建角色
        </button>
      </div>
      <Notice error={q.error || action.error} loading={q.loading} />
      {next && (
        <div className="wb-row">
          <span className="wb-fill">尚未保存</span>
          <button className="wb-btn" onClick={() => confirm(null)}>
            取消
          </button>
          <button className="wb-btn danger" onClick={() => load(next.file)}>
            放弃更改
          </button>
        </div>
      )}
      <div className="wb-split wb-fill">
        <div className="wb-list overflow-auto">
          {q.data?.map((f) => (
            <button
              className="wb-card"
              key={f.name}
              aria-pressed={file?.name === f.name}
              disabled={action.busy}
              onClick={() => choose(f)}
            >
              <strong>{f.name}</strong>
              <div className="wb-sub">{f.error || f.role?.description}</div>
            </button>
          ))}
        </div>
        <fieldset className="wb-stack min-h-0" disabled={action.busy}>
          <div className="wb-row flex-wrap">
            <span className="wb-fill font-mono-code truncate">{name}.md</span>
            <button className="wb-btn" onClick={() => showPermissions(!permissions)}>
              {permissions ? "角色源码" : "工具权限"}
            </button>
            {file && (
              <button
                className="wb-btn danger"
                title="删除角色"
                onClick={() =>
                  remove
                    ? action.run(async () => {
                        await invokeCmd("manage_roles", {
                          input: { action: "delete", name, expected: file.content },
                        });
                        load(null);
                        await q.reload();
                      })
                    : setRemove(true)
                }
              >
                <Trash2 size={14} />
                {remove && "确认删除"}
              </button>
            )}
            <button className="wb-btn" disabled={!name || source === file?.content} onClick={save}>
              <Save size={14} />
              保存
            </button>
          </div>
          {permissions ? (
            <Suspense fallback={<Notice loading />}>
              <RolePermissions source={source} onChange={setSource} />
            </Suspense>
          ) : (
            <textarea
              className="wb-input wb-fill font-mono-code resize-none"
              spellCheck={false}
              aria-label="角色文件"
              value={source}
              onChange={(e) => setSource(e.target.value)}
            />
          )}
          {!permissions && !dirty && file?.role && (
            <div className="wb-row flex-wrap max-h-24 overflow-auto">
              {file.role.tools?.length === 0 && <span className="wb-tag">无工具</span>}
              {[...new Set(file.role.tools ?? ["继承工具"])]
                .filter((t) => !file.role?.disallowedTools?.includes(t))
                .map((t) => (
                  <span className="wb-tag" key={t}>
                    {t}
                  </span>
                ))}
              {[...new Set(file.role.disallowedTools)].map((t) => (
                <span className="wb-tag line-through" key={"deny" + t}>
                  {t}
                </span>
              ))}
            </div>
          )}
          <div className="wb-row flex-wrap">
            <select
              aria-label="角色工作目录"
              className="wb-input pr-7 wb-fill"
              value={folderId}
              onChange={(e) => setFolder(e.target.value)}
            >
              <option value="">项目协调器</option>
              {ctx.folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.alias}
                </option>
              ))}
            </select>
            {folderId && (
              <label className="wb-row">
                <input type="checkbox" checked={isolate} onChange={(e) => setIsolate(e.target.checked)} />
                独立工作树
              </label>
            )}
            <button
              className="wb-btn primary"
              disabled={!file?.role || source !== file.content}
              onClick={launch}
            >
              <Play size={14} />
              新建会话
            </button>
          </div>
        </fieldset>
      </div>
    </div>
  );
}
