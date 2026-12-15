import { useState } from "react";
import { Plug, RefreshCw, Send, Unplug } from "lucide-react";
import type { ChannelInput, ChannelMode, ChannelView } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction, useQuery } from "./shared";

const state = { connected: "已连接", connecting: "连接中", stopped: "已断开", error: "异常" };
const modes = { fixed: "固定会话", project: "项目内切换", global: "跨项目切换" };

interface SettingsProps {
  ctx: Context;
  sessionsByProject: Record<string, Context["sessions"]>;
  foldersByProject: Record<string, Context["folders"]>;
}

function Connection({
  ctx,
  sessionsByProject,
  foldersByProject,
  channel,
  view,
  reload,
}: SettingsProps & {
  channel: string;
  view?: ChannelView;
  reload: () => Promise<void>;
}) {
  const [mode, setMode] = useState<ChannelMode>(view?.mode ?? "fixed");
  const [selected, select] = useState(view?.projectId ?? ctx.project?.id);
  const project = ctx.projects.find((p) => p.id === selected) ?? ctx.projects[0];
  const projectId = project?.id;
  const projectSessions = (id: string) =>
    id === ctx.project?.id ? ctx.sessions : (sessionsByProject[id] ?? []);
  const sessions = (projectId ? projectSessions(projectId) : []).filter(
    (s) => !s.parentSessionId && !s.archivedAt && s.status !== "closed" && s.sessionKind !== "side_chat"
  );
  const [session, setSession] = useState(view?.sessionId ?? ctx.session?.id);
  const sessionId = sessions.find((s) => s.id === session)?.id ?? sessions[0]?.id;
  const [names, setNames] = useState(view?.senders.join(", ") ?? "");
  const [recipient, to] = useState("");
  const [text, compose] = useState("");
  const action = useAction();
  const active = view?.state === "connected" || view?.state === "connecting";
  const senders = [
    ...new Set(
      names
        .split(/[,，\n]/)
        .map((n) => n.trim())
        .filter(Boolean)
    ),
  ];
  const change = (input: ChannelInput) =>
    action.run(async () => {
      await invokeCmd("im_channels", { input: { ...input, channel } });
      if (input.action === "send") compose("");
      await reload();
    });
  const start = () =>
    change({
      action: "start",
      mode,
      senders,
      projectId: mode === "global" ? undefined : projectId,
      sessionId: mode === "fixed" ? sessionId : undefined,
    });
  const ready = mode === "global" || (projectId && (mode === "project" || sessionId));
  const peers = view?.senders ?? [];
  const target = peers.includes(recipient) ? recipient : peers[0];
  function destination(id: string, sid: string | null, folderId?: string | null) {
    const projectName = ctx.projects.find((p) => p.id === id)?.name;
    const row = projectSessions(id).find((s) => s.id === sid);
    const folders = id === ctx.project?.id ? ctx.folders : foldersByProject[id];
    const folder = folders?.find((f) => f.id === (folderId ?? row?.folderId));
    const server = folder?.sshServerId
      ? ctx.servers.find((s) => s.id === folder.sshServerId)?.name
      : undefined;
    const label = [projectName, server, folder?.alias, row?.title ?? sid].filter(Boolean).join(" · ");
    return sid ? (
      <button className="pane-sub truncate hover:underline" onClick={() => ctx.openSession(id, sid)}>
        {label}
      </button>
    ) : (
      <span className="pane-sub truncate">{label}</span>
    );
  }

  return (
    <div className="pane-stack pane-card">
      <div className="pane-row">
        <Plug size={15} className="hidden sm:block" />
        <b className="pane-fill">{channel}</b>
        <span className="pane-tag">{view ? state[view.state] : "未连接"}</span>
        {active ? (
          <button
            className="pane-btn"
            disabled={action.busy}
            onClick={() => change({ action: "stop", projectId: view.projectId ?? undefined })}
          >
            <Unplug size={14} />
            断开
          </button>
        ) : (
          <button
            className="pane-btn primary"
            disabled={action.busy || !senders.length || !ready}
            onClick={start}
          >
            连接
          </button>
        )}
      </div>
      {active ? (
        <>
          <div className="pane-row flex-wrap">
            <span className="pane-tag">{modes[view.mode]}</span>
            {view.projectId && destination(view.projectId, view.sessionId)}
            {view.sessionId && peers.map((name) => (
              <span className="pane-tag" key={name}>{name}</span>
            ))}
          </div>
          {!view.sessionId && peers.map((name) => {
            const route = view.routes[name];
            return (
              <div className="pane-row" key={name}>
                <span className="pane-tag truncate">{name}</span>
                {route?.projectId && destination(route.projectId, route.sessionId, route.folderId)}
              </div>
            );
          })}
        </>
      ) : (
        <>
          <div className="pane-row flex-wrap">
            <select
              className="pane-input pr-7 grow basis-32"
              aria-label="通道范围"
              value={mode}
              onChange={(e) => setMode(e.target.value as ChannelMode)}
            >
              {Object.entries(modes).map(([value, title]) => (
                <option key={value} value={value}>{title}</option>
              ))}
            </select>
            {mode !== "global" && (
              <select
                className="pane-input pr-7 grow basis-36"
                aria-label="通道项目"
                value={projectId ?? ""}
                onChange={(e) => select(e.target.value)}
              >
                {!project && <option value="">暂无项目</option>}
                {ctx.projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            {mode === "fixed" && (
              <select
                className="pane-input pr-7 grow basis-36"
                aria-label="绑定会话"
                value={sessionId ?? ""}
                onChange={(e) => setSession(e.target.value)}
              >
                {!sessions.length && <option value="">暂无会话</option>}
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>{s.title}</option>
                ))}
              </select>
            )}
          </div>
          <input
            className="pane-input w-full"
            aria-label="允许的联系人"
            placeholder="联系人 ID，逗号分隔"
            value={names}
            onChange={(e) => setNames(e.target.value)}
          />
        </>
      )}
      <Notice error={action.error || view?.error || ""} />
      {view?.state === "connected" && (
        <form
          className="pane-row flex-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (target && text.trim())
              void change({
                action: "send",
                projectId: view.projectId ?? undefined,
                sessionId: view.sessionId ?? undefined,
                recipient: target,
                text,
              });
          }}
        >
          <select
            className="pane-input pr-7 max-w-36"
            aria-label="收件人"
            value={target}
            onChange={(e) => to(e.target.value)}
          >
            {peers.map((peer) => (
              <option key={peer}>{peer}</option>
            ))}
          </select>
          <input
            className="pane-input pane-fill"
            aria-label="IM 消息"
            placeholder="输入消息"
            value={text}
            onChange={(e) => compose(e.target.value)}
          />
          <button className="pane-btn primary" disabled={action.busy || !target || !text.trim()}>
            <Send size={13} />
            发送
          </button>
        </form>
      )}
      {!!view?.events.length && (
        <div className="pane-list max-h-60 overflow-auto">
          {view.events.map((ev, index) => (
            <div className="pane-row flex-wrap items-baseline" key={ev.time + index}>
              <small>{new Date(ev.time).toLocaleTimeString()}</small>
              <span className="pane-tag">
                {ev.direction === "in" ? "收到" : "发出"} · {ev.peer}
              </span>
              <span className="min-w-0 grow basis-36 whitespace-pre-wrap select-text">{ev.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ChannelSettings(props: SettingsProps) {
  const plugins = useQuery(() => invokeCmd("get_plugins", {}), "plugins");
  const q = useQuery(() => invokeCmd("im_channels", { input: { action: "list" } }), "channels", 0, 1600);
  const channels = new Set(
    plugins.data?.plugins
      .filter((p) => p.enabled && !p.error)
      .flatMap((p) => (p.imChannels ?? []).map((n) => p.id + "/" + n))
  );
  for (const row of q.data ?? []) channels.add(row.channel);
  return (
    <div className="pane-stack mx-auto max-w-2xl">
      <div className="pane-row">
        <h2 className="pane-fill whitespace-nowrap text-base font-semibold">IM 通道</h2>
        <button
          className="orca-icon-btn h-7 w-7 shrink-0"
          aria-label="刷新通道"
          title="刷新通道"
          onClick={() => {
            void plugins.reload();
            void q.reload();
          }}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <Notice loading={q.loading || plugins.loading} error={q.error || plugins.error} />
      {!channels.size && !plugins.loading && <div className="pane-empty">暂无已启用的 IM 插件</div>}
      {[...channels].map((channel) => {
        const view = q.data?.find((v) => v.channel === channel);
        return (
          <Connection
            {...props}
            key={JSON.stringify([channel, view?.mode, view?.projectId, view?.sessionId, view?.senders])}
            channel={channel}
            view={view}
            reload={q.reload}
          />
        );
      })}
    </div>
  );
}
