import { Wrench } from "lucide-react";
import type { ChatToolCallView, ProjectFolder, SshServer } from "@marisa/shared";
import { DiffViewer } from "../lib/markdown";
import { AskUserQuestionResultCard } from "./AskUserQuestionCard";
import { ScheduleTaskToolCallPill } from "./ScheduleTaskToolCallPill";
import { ServerBashToolCard } from "./ServerBashToolCard";
import { SubagentToolCallPill } from "./SubagentCard";
import { TodoToolCallPill } from "./TodoDock";
import { ToolCallIntent } from "./ToolCallIntent";
import { WebFetchCard, ArtifactCard, BackgroundCard } from "./WorkbenchToolCard";

export function CompactToolCalls({
  calls,
  knownSubagentIds,
  onSelectSubagent,
  serverMap,
  folderMap,
}: {
  calls: ChatToolCallView[];
  knownSubagentIds: ReadonlySet<string>;
  onSelectSubagent: (sessionId: string) => void;
  serverMap: ReadonlyMap<string, SshServer>;
  folderMap: ReadonlyMap<string, ProjectFolder>;
}) {
  return (
    <div className="space-y-1.5">
      {calls.map((tc) => {
        if (tc.toolName === "todo") {
          return (
            <TodoToolCallPill
              key={tc.toolCallId}
              toolCall={tc}
            />
          );
        }
        if (tc.toolName === "ask_user_question") {
          return (
            <AskUserQuestionResultCard
              key={tc.toolCallId}
              toolCall={tc}
            />
          );
        }
        if (tc.toolName === "subagent") {
          return (
            <SubagentToolCallPill
              key={tc.toolCallId}
              toolCall={tc}
              knownSubagentIds={knownSubagentIds}
              onSelectSubagent={onSelectSubagent}
            />
          );
        }
        if (
          tc.details?.jobId &&
          tc.details.tool === tc.toolName &&
          tc.details.state === "running"
        ) {
          return <BackgroundCard key={tc.toolCallId} toolCall={tc} />;
        }
        if (tc.toolName === "web_fetch") {
          return <WebFetchCard key={tc.toolCallId} toolCall={tc} />;
        }
        if (tc.toolName === "artifact") {
          return <ArtifactCard key={tc.toolCallId} toolCall={tc} />;
        }
        if (tc.toolName === "schedule_task") {
          return (
            <ScheduleTaskToolCallPill
              key={tc.toolCallId}
              toolCall={tc}
            />
          );
        }
        if (tc.toolName === "server_bash") {
          return (
            <ServerBashToolCard
              key={tc.toolCallId}
              toolCall={tc}
              serverMap={serverMap}
              folderMap={folderMap}
              compact
            />
          );
        }
        return (
          <div
            key={tc.toolCallId}
            className="rounded-[8px] border border-[var(--border-card)] bg-[var(--surface)] p-2"
          >
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono-code inline-flex shrink-0 items-center gap-1 font-medium text-[var(--fg)]">
                  <Wrench className="h-3 w-3 text-[var(--fg-3)]" />
                  {tc.toolName}
                </span>
                <ToolCallIntent intent={tc.intent} />
              </div>
              <span
                className={`shrink-0 text-[11px] font-medium ${
                  tc.status === "running"
                    ? "text-[var(--working)]"
                    : tc.isError
                    ? "text-[var(--danger)]"
                    : "text-[var(--success-text)]"
                }`}
              >
                {tc.status === "running"
                  ? "运行中"
                  : tc.isError
                  ? "失败"
                  : "完成"}
              </span>
            </div>

            {tc.args && Object.keys(tc.args).length > 0 && (
              <pre className="font-mono-code mt-1.5 max-h-20 overflow-auto rounded-[6px] bg-[var(--code-bg)] px-2 py-1 text-[11px] text-[var(--fg-3)]">
                {JSON.stringify(tc.args)}
              </pre>
            )}

            {tc.diff && (
              <div className="mt-1.5">
                <DiffViewer diff={tc.diff} />
              </div>
            )}

            {!tc.diff && tc.output && (
              <pre className="font-mono-code mt-1.5 max-h-36 overflow-auto rounded-[6px] bg-[var(--code-bg)] p-2 text-[11px] text-[var(--fg-2)]">
                {tc.output}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
}
