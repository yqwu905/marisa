import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  Brain,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownLeft,
  Laptop,
  Loader2,
  Send,
  Server,
  Shield,
  Sparkles,
  Square,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  ChatMessageView,
  ProjectFolder,
  ProjectTask,
  SessionTokenStats,
  SshServer,
} from "@marisa/shared";
import type {
  LiveStreamingSpeed,
  SubagentRunSummary,
} from "../state/useMarisaStore";
import {
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  formatTokenExact,
  formatTokenSpeed,
} from "../lib/tokenFormat";
import { DiffViewer, LightweightMarkdown } from "../lib/markdown";
import { ApprovalCard } from "./ApprovalCard";
import { SubagentCard } from "./SubagentCard";
import { ModelPicker } from "./ModelPicker";
import type { ModelOption } from "../lib/modelOptions";

interface ChatPaneProps {
  session: AgentSessionRecord | null;
  messages: ChatMessageView[];
  messagesBySession: Record<string, ChatMessageView[]>;
  sessionStats: SessionTokenStats | null;
  sessionStatsLoading: boolean;
  sessionStatsError: string | null;
  liveSpeed: LiveStreamingSpeed | null;
  subagentRuns: SubagentRunSummary[];
  pendingApprovals: ApprovalRequest[];
  folders: ProjectFolder[];
  servers: SshServer[];
  tasks: ProjectTask[];
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  projectModel: string | null;
  onSendPrompt: (
    sessionId: string,
    text: string,
    streamingBehavior?: "steer" | "followUp"
  ) => Promise<void>;
  onAbort: (sessionId: string) => Promise<void>;
  onUpdateConfig: (
    sessionId: string,
    patch: {
      model?: string | null;
      thinkingLevel?: string | null;
      approvalMode?: ApprovalMode;
    }
  ) => Promise<void>;
  onRespondApproval: (decision: ApprovalDecision) => Promise<void>;
  onLoadSessionMessages: (sessionId: string) => Promise<void>;
  onRetrySessionStats: (sessionId: string) => void;
  onCreateQuickProjectSession: () => void;
  onFocusTask: (taskId: string) => void;
  onOpenGlobalTokenStats: (projectId?: string | null) => void;
}

const THINKING_LEVELS = ["off", "low", "medium", "high"];

export const ChatPane: React.FC<ChatPaneProps> = ({
  session,
  messages,
  messagesBySession,
  sessionStats,
  sessionStatsLoading,
  sessionStatsError,
  liveSpeed,
  subagentRuns,
  pendingApprovals,
  folders,
  servers,
  tasks,
  models,
  modelCatalog,
  projectModel,
  onSendPrompt,
  onAbort,
  onUpdateConfig,
  onRespondApproval,
  onLoadSessionMessages,
  onRetrySessionStats,
  onCreateQuickProjectSession,
  onFocusTask,
  onOpenGlobalTokenStats,
}) => {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [openThinkingIds, setOpenThinkingIds] = useState<Record<string, boolean>>({});
  const [statsExpanded, setStatsExpanded] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setStatsExpanded(false);
  }, [session?.id]);

  const serverMap = React.useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );
  const folderMap = React.useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, subagentRuns.length, pendingApprovals.length]);

  if (!session) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/20 to-violet-600/20 text-indigo-400 ring-1 ring-indigo-500/30">
          <Sparkles className="h-7 w-7" />
        </div>
        <div className="max-w-md space-y-2">
          <h2 className="text-[18px] font-semibold text-zinc-100">
            Marisa 多主机 Pi Agent 工作台
          </h2>
          <p className="text-[13.5px] leading-relaxed text-zinc-400">
            选择左侧已有会话，或新建<strong className="text-zinc-200">项目协调会话</strong>（跨本机与多台无外网 SSH
            服务器编排子 Agent），也可以在任意单个目录上发起原生 Pi 会话。
          </p>
        </div>
        <button
          type="button"
          onClick={onCreateQuickProjectSession}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-[13.5px] font-medium text-white transition hover:bg-indigo-500"
        >
          <Sparkles className="h-4 w-4" />
          新建项目协调会话
        </button>
      </div>
    );
  }

  const currentModel = session.model ? modelCatalog.get(session.model) : undefined;
  const inheritedModel = projectModel ? modelCatalog.get(projectModel) : undefined;
  const customModel = (currentModel ?? (!session.model ? inheritedModel : undefined))?.custom;
  const levels = customModel?.thinkingLevels ?? THINKING_LEVELS;
  const defaultThinking = customModel?.defaultThinkingLevel ?? "medium";
  const currentThinking = session.thinkingLevel ?? defaultThinking;

  const isRunning =
    session.status === "running" ||
    session.status === "starting" ||
    session.status === "waiting_approval";
  const folder = session.folderId ? folderMap.get(session.folderId) : undefined;
  const sshServer =
    session.nodeHost !== "local" ? serverMap.get(session.nodeHost) : undefined;
  const linkedTask = session.linkedTaskId
    ? tasks.find((t) => t.id === session.linkedTaskId)
    : undefined;

  const sessionApprovals = pendingApprovals.filter(
    (a) => a.sessionId === session.id || a.rootSessionId === session.id
  );

  const handleSubmit = async (streamingBehavior?: "steer" | "followUp") => {
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setInput("");
    try {
      await onSendPrompt(session.id, text, streamingBehavior);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-zinc-950">
      {/* Session Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-zinc-800/80 bg-[#0d0d10]/90 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="truncate text-[14.5px] font-semibold text-zinc-100">
            {session.title}
          </span>
          {session.scope === "project" ? (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500/15 px-2.5 py-0.5 text-[12px] font-medium text-indigo-300 ring-1 ring-indigo-500/25">
              <Sparkles className="h-3.5 w-3.5" />
              项目主协调
            </span>
          ) : session.nodeHost === "local" ? (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500/15 px-2.5 py-0.5 text-[12px] font-medium text-emerald-300">
              <Laptop className="h-3.5 w-3.5" />
              {folder?.alias ?? "本机目录"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-sky-500/15 px-2.5 py-0.5 text-[12px] font-medium text-sky-300">
              <Server className="h-3.5 w-3.5" />
              {sshServer?.name ?? session.nodeHost} · {folder?.alias ?? "SSH"}
            </span>
          )}

          {linkedTask && (
            <button
              type="button"
              onClick={() => onFocusTask(linkedTask.id)}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 text-[12px] font-medium text-zinc-200 hover:border-indigo-500/50 hover:text-indigo-200"
            >
              <CheckSquare className="h-3.5 w-3.5 text-indigo-400" />
              {linkedTask.key}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <ModelPicker
            models={models}
            current={currentModel}
            value={session.model ?? ""}
            defaultLabel={projectModel ? "项目默认模型" : "默认 Pi 模型"}
            label="切换会话模型"
            className="max-w-[220px] text-[12.5px]"
            onChange={value => {
              void onUpdateConfig(session.id, { model: value || null, thinkingLevel: null }).catch(() => {});
            }}
          />

          <select
            aria-label="思考等级"
            value={levels.includes(currentThinking) ? currentThinking : defaultThinking}
            onChange={event => {
              void onUpdateConfig(session.id, { thinkingLevel: event.target.value }).catch(() => {});
            }}
            className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[12.5px] text-zinc-200 outline-none focus:border-indigo-500/60"
            title="思考深度"
          >
            {levels.map(level => (
              <option key={level} value={level}>思考 · {level}</option>
            ))}
          </select>

          {/* Approval Mode */}
          <div className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5">
            <Shield className="h-4 w-4 text-amber-400" />
            <select
              value={session.approvalMode}
              onChange={(e) =>
                void onUpdateConfig(session.id, {
                  approvalMode: e.target.value as ApprovalMode,
                })
              }
              className="bg-transparent text-[12.5px] text-zinc-200 outline-none"
              title="工具安全审批策略"
            >
              <option value="smart">模型智能审批</option>
              <option value="auto">自动执行</option>
              <option value="ask">人工逐条审批</option>
            </select>
          </div>
        </div>
      </div>

      {/* Session Token Telemetry Strip */}
      <div className="border-b border-zinc-800/70 bg-[#0b0b0e] px-4 py-1.5 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-400">
            {sessionStatsError && !sessionStats ? (
              <button
                type="button"
                onClick={() => onRetrySessionStats(session.id)}
                title={sessionStatsError}
                className="inline-flex items-center gap-1.5 rounded bg-rose-500/15 px-2 py-0.5 text-rose-300 transition hover:bg-rose-500/25"
              >
                <Activity className="h-3 w-3" />
                <span>Token 统计加载失败（点击重试）</span>
              </button>
            ) : sessionStatsLoading && !sessionStats ? (
              <span className="inline-flex items-center gap-1.5 text-zinc-500">
                <Loader2 className="h-3 w-3 animate-spin text-indigo-400" />
                <span>Token 统计加载中...</span>
              </span>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setStatsExpanded((v) => !v)}
                  title="展开或收起本会话 Token 与输出速度明细"
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-zinc-300 transition hover:bg-zinc-800/80 hover:text-zinc-100"
                >
                  {statsExpanded ? (
                    <ChevronDown className="h-3 w-3 text-zinc-500" />
                  ) : (
                    <ChevronRight className="h-3 w-3 text-zinc-500" />
                  )}
                  <Activity className="h-3 w-3 text-indigo-400" />
                  <span
                    className="font-mono-code font-medium text-zinc-100"
                    title={
                      sessionStats
                        ? `总计 ${formatTokenExact(sessionStats.total.totalTokens)} tokens`
                        : "暂无 Token 记录"
                    }
                  >
                    {formatTokenCount(sessionStats?.total.totalTokens ?? 0)} tokens
                  </span>
                </button>

                <span
                  className="font-mono-code text-zinc-400"
                  title={`输入 ${formatTokenExact(sessionStats?.total.inputTokens ?? 0)} / 输出 ${formatTokenExact(sessionStats?.total.outputTokens ?? 0)}`}
                >
                  输入{" "}
                  <span className="text-indigo-300">
                    {formatTokenCount(sessionStats?.total.inputTokens ?? 0)}
                  </span>
                  {" · "}输出{" "}
                  <span className="text-emerald-300">
                    {formatTokenCount(sessionStats?.total.outputTokens ?? 0)}
                  </span>
                </span>
              </>
            )}

            {sessionStatsError && sessionStats && (
              <button
                type="button"
                onClick={() => onRetrySessionStats(session.id)}
                title={sessionStatsError}
                className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10.5px] text-rose-300 hover:bg-rose-500/25"
              >
                刷新失败，点击重试
              </button>
            )}

            {sessionStats &&
              (sessionStats.total.cacheReadTokens > 0 ||
                sessionStats.total.cacheWriteTokens > 0) && (
                <span
                  className="font-mono-code text-zinc-500"
                  title={`缓存读 ${formatTokenExact(sessionStats.total.cacheReadTokens)} / 缓存写 ${formatTokenExact(sessionStats.total.cacheWriteTokens)}`}
                >
                  缓存{" "}
                  <span className="text-sky-300">
                    {formatTokenCount(sessionStats.total.cacheReadTokens)}
                  </span>
                  {sessionStats.total.cacheWriteTokens > 0 && (
                    <>
                      {" / "}
                      <span className="text-amber-300">
                        {formatTokenCount(sessionStats.total.cacheWriteTokens)}
                      </span>
                    </>
                  )}
                </span>
              )}

            {sessionStats && sessionStats.total.reasoningTokens > 0 && (
              <span
                className="font-mono-code text-violet-300/90"
                title={`思考 Token（已计入输出）：${formatTokenExact(sessionStats.total.reasoningTokens)}`}
              >
                思考 {formatTokenCount(sessionStats.total.reasoningTokens)}
              </span>
            )}

            {sessionStats && sessionStats.subagents.totalTokens > 0 && (
              <span
                className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono-code text-[10.5px] text-indigo-300"
                title={`本会话直接消耗 ${formatTokenExact(sessionStats.direct.totalTokens)}，子 Agent 消耗 ${formatTokenExact(sessionStats.subagents.totalTokens)}`}
              >
                含子 Agent +{formatTokenCount(sessionStats.subagents.totalTokens)}
              </span>
            )}

            {/* Live or historical output speed */}
            {liveSpeed && liveSpeed.outputTokensPerSec != null ? (
              <span
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 font-mono-code font-medium text-emerald-300 ring-1 ring-emerald-500/25"
                title={
                  liveSpeed.estimated
                    ? "实时流式输出估算速度，响应结束后更新为模型精确回报"
                    : "模型实时流式输出速度"
                }
              >
                <Zap className="h-3 w-3 animate-pulse" />
                {formatTokenSpeed(liveSpeed.outputTokensPerSec, liveSpeed.estimated)}
              </span>
            ) : sessionStats?.avgOutputTokensPerSec != null ? (
              <span
                className="inline-flex items-center gap-1 font-mono-code text-emerald-300"
                title={[
                  `加权平均输出速度：${formatTokenSpeed(sessionStats.avgOutputTokensPerSec)}`,
                  sessionStats.lastOutputTokensPerSec != null
                    ? `最近响应：${formatTokenSpeed(sessionStats.lastOutputTokensPerSec)}`
                    : null,
                  sessionStats.peakOutputTokensPerSec != null
                    ? `峰值速度：${formatTokenSpeed(sessionStats.peakOutputTokensPerSec)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" | ")}
              >
                <Zap className="h-3 w-3" />
                <span>{formatTokenSpeed(sessionStats.avgOutputTokensPerSec)}</span>
                {sessionStats.lastOutputTokensPerSec != null &&
                  sessionStats.directResponseCount > 1 && (
                    <span className="text-zinc-500">
                      (最近 {formatTokenSpeed(sessionStats.lastOutputTokensPerSec)})
                    </span>
                  )}
              </span>
            ) : null}

            {sessionStats?.avgTtftMs != null && (
              <span
                className="inline-flex items-center gap-1 font-mono-code text-zinc-500"
                title="平均首字延迟 (TTFT)"
              >
                <Clock className="h-2.5 w-2.5" />
                首字 {formatDurationMs(sessionStats.avgTtftMs)}
              </span>
            )}

            {sessionStats && sessionStats.total.costUsd > 0 && (
              <span className="font-mono-code text-zinc-400">
                {formatCostUsd(sessionStats.total.costUsd)}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => onOpenGlobalTokenStats(session.projectId)}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-indigo-300"
            title="打开全局 Token 统计面板"
          >
            <BarChart3 className="h-3 w-3" />
            <span>全局统计</span>
          </button>
        </div>

        {/* Expanded Per-Session Telemetry Details */}
        {statsExpanded && (
          <div className="mt-2 space-y-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2.5 text-[11px]">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-md bg-zinc-950/60 px-2.5 py-1.5">
                <div className="text-[10px] text-zinc-500">本会话响应 / 总响应</div>
                <div className="mt-0.5 font-mono-code font-medium text-zinc-200">
                  {sessionStats?.directResponseCount ?? 0} /{" "}
                  {sessionStats?.totalResponseCount ?? 0} 次
                </div>
              </div>
              <div className="rounded-md bg-zinc-950/60 px-2.5 py-1.5">
                <div className="text-[10px] text-zinc-500">平均 / 最近 / 峰值速度</div>
                <div className="mt-0.5 font-mono-code font-medium text-emerald-300">
                  {formatTokenSpeed(sessionStats?.avgOutputTokensPerSec)} ·{" "}
                  {formatTokenSpeed(sessionStats?.lastOutputTokensPerSec)} ·{" "}
                  {formatTokenSpeed(sessionStats?.peakOutputTokensPerSec)}
                </div>
              </div>
              <div className="rounded-md bg-zinc-950/60 px-2.5 py-1.5">
                <div className="text-[10px] text-zinc-500">本会话直接 / 子 Agent</div>
                <div className="mt-0.5 font-mono-code font-medium text-zinc-200">
                  {formatTokenCount(sessionStats?.direct.totalTokens ?? 0)} /{" "}
                  {formatTokenCount(sessionStats?.subagents.totalTokens ?? 0)}
                </div>
              </div>
              <div className="rounded-md bg-zinc-950/60 px-2.5 py-1.5">
                <div className="text-[10px] text-zinc-500">累计生成耗时 / 估算费用</div>
                <div className="mt-0.5 font-mono-code font-medium text-zinc-200">
                  {formatDurationMs(sessionStats?.totalDurationMs ?? 0)}
                  {sessionStats && sessionStats.total.costUsd > 0
                    ? ` · ${formatCostUsd(sessionStats.total.costUsd)}`
                    : ""}
                </div>
              </div>
            </div>

            {sessionStats && sessionStats.byModel.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] font-medium text-zinc-500">
                  本会话模型消耗分布
                </div>
                <div className="divide-y divide-zinc-800/60 rounded-md border border-zinc-800/70 bg-zinc-950/50">
                  {sessionStats.byModel.map((m) => (
                    <div
                      key={m.key}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 font-mono-code text-[11px]"
                    >
                      <span className="text-zinc-200">{m.label}</span>
                      <div className="flex flex-wrap items-center gap-3 text-zinc-400">
                        <span>总计 {formatTokenCount(m.totalTokens)}</span>
                        <span className="text-indigo-300">
                          入 {formatTokenCount(m.inputTokens)}
                        </span>
                        <span className="text-emerald-300">
                          出 {formatTokenCount(m.outputTokens)}
                        </span>
                        {m.avgOutputTokensPerSec != null && (
                          <span className="text-emerald-300">
                            {formatTokenSpeed(m.avgOutputTokensPerSec)}
                          </span>
                        )}
                        <span className="text-zinc-500">{m.sharePercent.toFixed(1)}%</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Messages & Subagents Stream */}
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {messages.length === 0 && (
          <div className="rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-4 text-[13.5px] text-zinc-300">
            {session.scope === "project" ? (
              <p>
                这是<strong>项目主协调会话</strong>：可读取项目 Memory、创建/更新项目任务，并并行委派给本机与各
                SSH 服务器上的文件夹子 Agent 协同完成跨目录开发。
              </p>
            ) : (
              <p>
                当前会话绑定至{" "}
                <span className="font-mono-code text-zinc-100">
                  {folder?.path ?? "目标目录"}
                </span>
                ，直接运行原生 Pi Agent Loop，并共享项目级任务与 Memory。
              </p>
            )}
          </div>
        )}

        {messages.map((msg) => {
          const isUser = msg.role === "user";
          const isSystem = msg.role === "system";
          const showThinking = Boolean(openThinkingIds[msg.id]);

          return (
            <div
              key={msg.id}
              className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
            >
              <div
                className={`max-w-[88%] rounded-xl px-4 py-3 ${
                  isUser
                    ? "bg-indigo-600/25 text-zinc-100 ring-1 ring-indigo-500/35"
                    : isSystem
                    ? "border border-rose-500/30 bg-rose-950/30 text-rose-200"
                    : "w-full max-w-full border border-zinc-800/80 bg-zinc-900/55 text-zinc-200"
                }`}
              >
                {msg.thinking && (
                  <div className="mb-2">
                    <button
                      type="button"
                      onClick={() =>
                        setOpenThinkingIds((prev) => ({
                          ...prev,
                          [msg.id]: !prev[msg.id],
                        }))
                      }
                      className="inline-flex items-center gap-1.5 text-[12px] font-medium text-zinc-400 hover:text-zinc-200"
                    >
                      {showThinking ? (
                        <ChevronDown className="h-4 w-4" />
                      ) : (
                        <ChevronRight className="h-4 w-4" />
                      )}
                      <Brain className="h-4 w-4 text-violet-400" />
                      思考过程
                    </button>
                    {showThinking && (
                      <pre className="mt-1.5 whitespace-pre-wrap rounded-lg border border-zinc-800/70 bg-zinc-950/70 p-3 text-[12.5px] text-zinc-400">
                        {msg.thinking}
                      </pre>
                    )}
                  </div>
                )}

                {msg.content && <LightweightMarkdown content={msg.content} />}

                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div className="mt-3 space-y-2">
                    {msg.toolCalls.map((tc) => (
                      <div
                        key={tc.toolCallId}
                        className="rounded-lg border border-zinc-800 bg-zinc-950/80 p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-[12.5px]">
                          <span className="inline-flex items-center gap-2 font-mono-code font-medium text-zinc-200">
                            <Wrench className="h-4 w-4 text-indigo-400" />
                            {tc.toolName}
                          </span>
                          <span
                            className={`text-[12px] font-medium ${
                              tc.status === "running"
                                ? "text-amber-400"
                                : tc.isError
                                ? "text-rose-400"
                                : "text-emerald-400"
                            }`}
                          >
                            {tc.status === "running"
                              ? "运行中..."
                              : tc.isError
                              ? "执行失败"
                              : "已完成"}
                          </span>
                        </div>

                        {tc.args && Object.keys(tc.args).length > 0 && (
                          <pre className="font-mono-code mt-2 max-h-24 overflow-auto rounded bg-zinc-900/80 px-2.5 py-1.5 text-[12px] text-zinc-400">
                            {JSON.stringify(tc.args)}
                          </pre>
                        )}

                        {tc.diff && (
                          <div className="mt-2">
                            <DiffViewer diff={tc.diff} />
                          </div>
                        )}

                        {!tc.diff && tc.output && (
                          <pre className="font-mono-code mt-2 max-h-48 overflow-auto rounded bg-zinc-900/70 p-2.5 text-[12px] text-zinc-300">
                            {tc.output}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {!isUser && !isSystem && msg.usage && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-zinc-800/70 pt-1.5 font-mono-code text-[10.5px] text-zinc-500">
                    {msg.usage.model && (
                      <span className="text-zinc-400">{msg.usage.model}</span>
                    )}
                    <span
                      title={`输入 ${formatTokenExact(msg.usage.inputTokens)} / 输出 ${formatTokenExact(msg.usage.outputTokens)} / 总计 ${formatTokenExact(msg.usage.totalTokens)}`}
                    >
                      入 {formatTokenCount(msg.usage.inputTokens)} · 出{" "}
                      {formatTokenCount(msg.usage.outputTokens)}
                    </span>
                    {msg.usage.cacheReadTokens > 0 && (
                      <span className="text-sky-400/80">
                        缓存读 {formatTokenCount(msg.usage.cacheReadTokens)}
                      </span>
                    )}
                    {msg.usage.cacheWriteTokens > 0 && (
                      <span className="text-amber-400/80">
                        缓存写 {formatTokenCount(msg.usage.cacheWriteTokens)}
                      </span>
                    )}
                    {msg.usage.outputTokensPerSec != null && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-400/90">
                        <Zap className="h-2.5 w-2.5" />
                        {formatTokenSpeed(msg.usage.outputTokensPerSec)}
                      </span>
                    )}
                    {msg.usage.durationMs != null && (
                      <span>耗时 {formatDurationMs(msg.usage.durationMs)}</span>
                    )}
                    {msg.usage.ttftMs != null && (
                      <span>首字 {formatDurationMs(msg.usage.ttftMs)}</span>
                    )}
                    {msg.usage.costUsd > 0 && (
                      <span>{formatCostUsd(msg.usage.costUsd)}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* Reusable Inspectable Folder Subagent Runs (Project Coordinator Sessions) */}
        {session.scope === "project" && subagentRuns.length > 0 && (
          <div className="space-y-2 pt-1">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-zinc-400">
              已委派的目录子 Agent ({subagentRuns.length})
            </div>
            {subagentRuns.map((run) => (
              <SubagentCard
                key={run.subSession.id}
                run={run}
                messages={messagesBySession[run.subSession.id] ?? []}
                serverName={
                  run.subSession.nodeHost !== "local"
                    ? serverMap.get(run.subSession.nodeHost)?.name
                    : undefined
                }
                onLoadMessages={onLoadSessionMessages}
              />
            ))}
          </div>
        )}

        {/* Escalated / Ask Approval Cards (including bubbled subagent approvals!) */}
        {sessionApprovals.length > 0 && (
          <div className="space-y-2.5">
            {sessionApprovals.map((req) => (
              <ApprovalCard
                key={req.id}
                request={req}
                serverName={
                  req.nodeHost !== "local" ? serverMap.get(req.nodeHost)?.name : undefined
                }
                onDecide={onRespondApproval}
              />
            ))}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Composer */}
      <div className="border-t border-zinc-800/80 bg-[#0d0d10] p-3.5">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/75 p-2.5 focus-within:border-indigo-500/60">
          <textarea
            rows={3}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit(isRunning ? "steer" : undefined);
              }
            }}
            placeholder={
              isRunning
                ? "Agent 正在运行：输入新指令按 Enter 插队引导 (Steer)，或点击下方追加..."
                : "输入任务或提问（Enter 发送，Shift+Enter 换行）..."
            }
            className="w-full resize-none bg-transparent px-2 py-1 text-[14px] text-zinc-100 placeholder-zinc-500 outline-none"
          />

          <div className="mt-2 flex items-center justify-between px-1">
            <div className="flex items-center gap-2 text-[12px] text-zinc-400">
              {session.status === "waiting_approval" ? (
                <span className="inline-flex items-center gap-1.5 text-amber-300">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  等待审批确认（仍可停止或插队引导）
                </span>
              ) : isRunning ? (
                <span className="inline-flex items-center gap-1.5 text-indigo-300">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Pi Agent 运行中</span>
                  {liveSpeed && liveSpeed.outputTokensPerSec != null && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono-code text-[11px] text-emerald-300">
                      <Zap className="h-3 w-3" />
                      {formatTokenSpeed(liveSpeed.outputTokensPerSec, liveSpeed.estimated)}
                    </span>
                  )}
                </span>
              ) : (
                <span>就绪 · Enter 发送</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isRunning ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleSubmit("steer")}
                    disabled={!input.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600/85 px-3 py-1.5 text-[12.5px] font-medium text-white hover:bg-amber-500 disabled:opacity-40"
                  >
                    <CornerDownLeft className="h-4 w-4" />
                    插队引导
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSubmit("followUp")}
                    disabled={!input.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-700 px-3 py-1.5 text-[12.5px] font-medium text-zinc-100 hover:bg-zinc-600 disabled:opacity-40"
                  >
                    排队追问
                  </button>
                  <button
                    type="button"
                    onClick={() => void onAbort(session.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12.5px] font-medium text-rose-200 hover:bg-rose-500/25"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    停止
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={!input.trim() || sending}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-[13px] font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
                >
                  <Send className="h-4 w-4" />
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
