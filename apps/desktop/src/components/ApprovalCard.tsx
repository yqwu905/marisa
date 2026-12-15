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

  return (
    <div className="rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-card)]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--warning-text)]" />
          <span className="shrink-0 text-[13px] font-medium text-[var(--warning-text)]">
            待审批
          </span>
          <span className="font-mono-code truncate rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11.5px] text-[var(--fg)]">
            {request.toolName}
          </span>
        </div>

        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--fg-3)]">
          {request.nodeHost === "local" ? (
            <Terminal className="h-3.5 w-3.5 text-[var(--success)]" />
          ) : (
            <Server className="h-3.5 w-3.5 text-[var(--info)]" />
          )}
          <span className="truncate">{request.nodeHost === "local" ? "local" : serverName || request.nodeHost}</span>
          <span>·</span>
          <span className="font-mono-code max-w-[260px] truncate" title={request.cwd}>
            {request.cwd}
          </span>
        </div>
      </div>

      {request.intent && (
        <p className="mt-2.5 whitespace-pre-wrap break-words text-[13px] text-[var(--fg)]">
          {request.intent}
        </p>
      )}

      {request.riskSummary && (
        <div className="mt-2.5 rounded-[7px] bg-[var(--warning-bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--warning-text)]">
          {request.riskSummary}
        </div>
      )}

      <pre className="font-mono-code mt-2.5 max-h-40 overflow-auto rounded-[7px] border border-[var(--border)] bg-[var(--code-bg)] p-2.5 text-[12px] text-[var(--fg-2)]">
        {JSON.stringify(request.args, null, 2)}
      </pre>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="备注"
          className="orca-input h-8 min-w-0 flex-[1_1_180px] px-2.5 text-[12.5px]"
        />
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handle(false)}
            className="orca-btn-ghost h-8 px-3 text-[12.5px]"
          >
            <X className="h-3.5 w-3.5" />
            拒绝
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handle(true)}
            className="orca-btn-primary h-8 px-3.5 text-[12.5px]"
          >
            <Check className="h-3.5 w-3.5" />
            允许
          </button>
        </div>
      </div>
    </div>
  );
};
