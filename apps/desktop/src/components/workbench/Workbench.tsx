import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  CalendarClock,
  Network,
  Search,
  X,
  FilePen,
  Bot,
  GitBranch,
  Terminal,
  Package,
  MessagesSquare,
} from "lucide-react";
import { type Context } from "./shared";
import { SessionSearch, MemorySearch } from "./Search";
import { Schedules } from "./Schedules";
import { Activity } from "./Activity";
import { Roles } from "./Roles";
import { Git } from "./Git";
import { Topology } from "./Topology";
import { Background } from "./Background";
import { Artifacts } from "./Artifacts";
import { Channels } from "./Channels";
import "./workbench.css";

const tabs = [
  ["search", "会话搜索", Search],
  ["topology", "协作拓扑", Network],
  ["roles", "Agent 角色", Bot],
  ["git", "Git", GitBranch],
  ["writes", "文件写入", FilePen],
  ["memory", "记忆检索", BookOpen],
  ["background", "后台任务", Terminal],
  ["artifacts", "产物", Package],
  ["channels", "IM 通道", MessagesSquare],
  ["schedules", "定时任务", CalendarClock],
] as const;
export type WorkbenchPage = (typeof tabs)[number][0];

export default function Workbench({
  ctx,
  initial,
  query,
  jobId,
  artifact,
  close,
}: {
  ctx: Context;
  jobId?: string;
  artifact?: { id: string; version: number };
  initial: WorkbenchPage;
  query: string;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<WorkbenchPage>(initial);
  const [dirty, dirtyChanged] = useState(false);
  const [pending, setPending] = useState<"close" | WorkbenchPage | null>(null);
  const navigate = (to: "close" | WorkbenchPage, discard = false) => {
    if (to === page) return;
    if (dirty && !discard) {
      setPending(to);
      return;
    }
    setPending(null);
    dirtyChanged(false);
    if (to === "close") close();
    else setPage(to);
  };
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    dialog.current
      ?.querySelector('nav [aria-current="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [page]);
  return (
    <dialog
      ref={dialog}
      className="wb"
      aria-label="工作台"
      onCancel={(e) => {
        e.preventDefault();
        if (pending) setPending(null);
        else navigate("close");
      }}
    >
      <header>
        <b>工作台</b>
        <span className="wb-fill truncate wb-sub">{ctx.project?.name}</span>
        <button
          className="orca-icon-btn h-7 w-7"
          aria-label="关闭工作台"
          onClick={() => navigate("close")}
        >
          <X size={16} />
        </button>
      </header>
      <div className="wb-layout">
        {pending && (
          <div role="alertdialog" className="absolute inset-0 z-20 grid place-content-center bg-black/20">
            <div className="wb-card wb-stack">
              <b>尚未保存</b>
              <div className="wb-row">
                <button className="wb-btn" onClick={() => setPending(null)}>
                  取消
                </button>
                <button className="wb-btn danger" onClick={() => navigate(pending, true)}>
                  放弃更改
                </button>
              </div>
            </div>
          </div>
        )}
        <nav className="wb-nav">
          {tabs.map(([key, title, Icon]) => (
            <button
              className="wb-row"
              key={key}
              aria-current={key === page}
              onClick={() => navigate(key)}
            >
              <Icon size={16} />
              {title}
            </button>
          ))}
        </nav>
        <section className="wb-content" key={page}>
          {page === "search" ? (
            <SessionSearch ctx={ctx} initial={query} />
          ) : !ctx.project ? (
            <div className="wb-empty">请选择项目</div>
          ) : page === "roles" ? (
            <Roles ctx={ctx} dirtyChanged={dirtyChanged} />
          ) : page === "git" ? (
            <Git ctx={ctx} />
          ) : page === "writes" ? (
            <Activity ctx={ctx} />
          ) : page === "memory" ? (
            <MemorySearch ctx={ctx} dirtyChanged={dirtyChanged} />
          ) : page === "topology" ? (
            <Topology ctx={ctx} />
          ) : page === "background" ? (
            <Background ctx={ctx} initial={jobId} />
          ) : page === "artifacts" ? (
            <Artifacts ctx={ctx} initial={artifact} dirtyChanged={dirtyChanged} />
          ) : page === "channels" ? (
            <Channels ctx={ctx} />
          ) : page === "schedules" ? (
            <Schedules ctx={ctx} />
          ) : null}
        </section>
      </div>
    </dialog>
  );
}
