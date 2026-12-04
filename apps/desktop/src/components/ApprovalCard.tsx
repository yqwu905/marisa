import React, { useState } from "react";
import { ShieldAlert, Check, X, Server, Terminal } from "lucide-react";
import type { ApprovalDecision, ApprovalRequest } from "@marisa/shared";

interface ApprovalCardProps {
  request: ApprovalRequest;
  serverName?: string;
  onDecide: (decision: ApprovalDecision) => Promise<void>;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = ({
  request,
  serverName,
  onDecide,
}) => {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handle = async (approved: boolean) => {
    setSubmitting(true);
    try {
      await onDecide({
        requestId: request.id,
        approved,
        reason: reason.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const isEscalated = request.source === "smart_escalated";

  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-950/25 p-3.5 shadow-lg shadow-black/30">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400">
            <ShieldAlert className="h-4 w-4" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-amber-200">
                {isEscalated ? "模型智能审批升级 · 需要人工确认" : "人工审批确认"}
              </span>
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono-code text-[11px] text-zinc-300">
                {request.toolName}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-zinc-400">
              <span className="inline-flex items-center gap-1">
                {request.nodeHost === "local" ? (
                  <Terminal className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Server className="h-3 w-3 text-sky-400" />
                )}
                {request.nodeHost === "local" ? "本机" : serverName || request.nodeHost}
              </span>
              <span className="text-zinc-600">•</span>
              <span className="font-mono-code truncate max-w-[360px]" title={request.cwd}>
                {request.cwd}
              </span>
            </div>
          </div>
        </div>
      </div>

      {request.riskSummary && (
        <div className="mt-2.5 rounded-lg border border-amber-500/25 bg-amber-950/40 px-2.5 py-1.5 text-[12px] text-amber-200/90">
          <span className="font-medium text-amber-300">风险评估：</span>
          {request.riskSummary}
        </div>
      )}

      <pre className="font-mono-code mt-2.5 max-h-40 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/90 p-2.5 text-[11.5px] text-zinc-200">
        {JSON.stringify(request.args, null, 2)}
      </pre>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="可选：填写批准或拒绝说明反馈给 Agent..."
          className="min-w-[200px] flex-1 rounded-lg border border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5 text-[12px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-amber-500/50"
        />
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handle(false)}
          className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12px] font-medium text-rose-200 transition hover:bg-rose-500/25 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
          拒绝
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handle(true)}
          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-[12px] font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
        >
          <Check className="h-3.5 w-3.5" />
          批准执行
        </button>
      </div>
    </div>
  );
};
