import { useState } from "react";
import { Plug, RefreshCw, Send, Unplug } from "lucide-react";
import type { ChannelInput, ChannelView } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";
import { type Context, Notice, useAction, useQuery } from "./shared";

const state = { connected: "已连接", connecting: "连接中", stopped: "已断开", error: "异常" };
function Connection({
  ctx,
  channel,
  view,
  reload,
}: {
  ctx: Context;
  channel: string;
  view?: ChannelView;
  reload: () => Promise<void>;
}) {
  const sessions = ctx.sessions.filter(
    (s) => !s.parentSessionId && !s.archivedAt && s.status !== "closed" && s.sessionKind !== "side_chat"
  );
  const [sessionId, setSession] = useState(
    view?.sessionId ?? sessions.find((s) => s.id === ctx.session?.id)?.id ?? sessions[0]?.id ?? ""
  );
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
  const change = (input: Omit<ChannelInput, "projectId">) =>
    action.run(async () => {
      await invokeCmd("im_channels", { input: { ...input, channel, projectId: ctx.project!.id } });
      if (input.action === "send") compose("");
      await reload();
    });
  const peers = view?.senders ?? [];
  const target = peers.includes(recipient) ? recipient : peers[0];
  return (
    <div className="pane-stack pane-card">
      <div className="pane-row">
        <Plug size={15} />
        <b className="pane-fill">{channel}</b>
        <span className="pane-tag">{view ? state[view.state] : "未连接"}</span>
        {active ? (
          <button className="pane-btn" disabled={action.busy} onClick={() => change({ action: "stop" })}>
            <Unplug size={14} />
            断开
          </button>
        ) : (
          <button
            className="pane-btn primary"
            disabled={action.busy || !senders.length || !sessions.some((s) => s.id === sessionId)}
            onClick={() => change({ action: "start", sessionId, senders })}
          >
            连接
          </button>
        )}
      </div>
      {active ? (
        <div className="pane-row flex-wrap">
          <button
            className="pane-sub truncate hover:underline"
            onClick={() => ctx.openSession(ctx.project!.id, view.sessionId)}
          >
            {sessions.find((s) => s.id === view.sessionId)?.title ?? view.sessionId}
          </button>
          {peers.map((name) => (
            <span className="pane-tag" key={name}>
              {name}
            </span>
          ))}
        </div>
      ) : (
        <div className="pane-row flex-wrap">
          <select
            className="pane-input pr-7 pane-fill"
            aria-label="绑定会话"
            value={sessionId}
            onChange={(e) => setSession(e.target.value)}
          >
            {!sessions.length && <option value="">暂无会话</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
          <input
            className="pane-input pane-fill"
            style={{ flexBasis: 148 }}
            aria-label="允许的联系人"
            placeholder="联系人 ID，逗号分隔"
            value={names}
            onChange={(e) => setNames(e.target.value)}
          />
        </div>
      )}
      <Notice error={action.error || view?.error || ""} />
      {view?.state === "connected" && (
        <form
          className="pane-row flex-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (target && text.trim())
              void change({ action: "send", sessionId: view.sessionId, recipient: target, text });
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
            <div className="pane-row items-baseline" key={ev.time + index}>
              <small>{new Date(ev.time).toLocaleTimeString()}</small>
              <span className="pane-tag">
                {ev.direction === "in" ? "收到" : "发出"} · {ev.peer}
              </span>
              <span className="pane-fill whitespace-pre-wrap select-text">{ev.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
export function ChannelSettings({
  ctx,
  sessionsByProject,
}: {
  ctx: Context;
  sessionsByProject: Record<string, Context["sessions"]>;
}) {
  const [selected, select] = useState(ctx.project?.id);
  const project = ctx.projects.find((p) => p.id === selected) ?? ctx.projects[0];
  const sessions =
    project?.id === ctx.project?.id ? ctx.sessions : (sessionsByProject[project?.id] ?? []);
  if (!project) return <div className="pane-empty">暂无项目</div>;
  return <Channels key={project.id} ctx={{ ...ctx, project, sessions }} onSelectProject={select} />;
}

function Channels({ ctx, onSelectProject }: { ctx: Context; onSelectProject: (id: string) => void }) {
  const projectId = ctx.project!.id;
  const plugins = useQuery(() => invokeCmd("get_plugins", {}), projectId);
  const q = useQuery(
    () => invokeCmd("im_channels", { input: { projectId, action: "list" } }),
    projectId,
    0,
    1600
  );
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
        <select
          className="pane-input pr-7"
          aria-label="通道项目"
          value={projectId}
          onChange={(e) => onSelectProject(e.target.value)}
        >
          {ctx.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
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
      {[...channels].map((key) => (
        <Connection
          key={key + (q.data?.find((v) => v.channel === key)?.sessionId ?? "")}
          channel={key}
          ctx={ctx}
          view={q.data?.find((v) => v.channel === key)}
          reload={q.reload}
        />
      ))}
    </div>
  );
}
