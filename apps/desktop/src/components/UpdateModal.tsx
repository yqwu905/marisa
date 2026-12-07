import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { UpdateState } from "@marisa/shared";
import { LightweightMarkdown } from "../lib/markdown";
import { formatBytes, installActionLabel } from "./UpdateBanner";

export interface BlockedActiveWorkState {
  count: number;
  tagName: string;
  sha256: string | null;
}

interface UpdateModalProps {
  updateState: UpdateState;
  activeSessionCount: number;
  blockedActiveWork: BlockedActiveWorkState | null;
  blockedByOtherInstance: boolean;
  onClose: () => void;
  onCheckForUpdates: () => Promise<void>;
  onDownloadOnly: () => Promise<void>;
  onDownloadAndInstall: () => Promise<void>;
  onCancelDownload: () => Promise<void>;
  onInstall: (options?: {
    force?: boolean;
    expectedTag?: string;
    expectedSha256?: string;
  }) => Promise<void>;
  onOpenReleasePage: () => Promise<void>;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function shortHash(hash: string): string {
  if (hash.length <= 18) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  updateState,
  activeSessionCount,
  blockedActiveWork,
  blockedByOtherInstance,
  onClose,
  onCheckForUpdates,
  onDownloadOnly,
  onDownloadAndInstall,
  onCancelDownload,
  onInstall,
  onOpenReleasePage,
}) => {
  const {
    status,
    currentVersion,
    lastCheckedAt,
    release,
    progress,
    sha256Verified,
    canAutoInstall,
    error,
  } = updateState;

  const confirmedActiveWorkCount =
    blockedActiveWork &&
    release &&
    blockedActiveWork.tagName === release.tagName &&
    (blockedActiveWork.sha256 ?? "").toLowerCase() ===
      (release.asset?.sha256 ?? "").toLowerCase()
      ? blockedActiveWork.count
      : null;

  const percent =
    progress?.percent !== null && progress?.percent !== undefined
      ? Math.max(0, Math.min(100, Math.round(progress.percent)))
      : null;

  const isBusy =
    status === "checking" ||
    status === "downloading" ||
    status === "verifying" ||
    status === "installing";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--popover)] shadow-[var(--shadow-popover)]">
        <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            {status === "ready" || status === "up_to_date" ? (
              <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
            ) : status === "error" ? (
              <AlertTriangle className="h-4 w-4 text-[var(--danger)]" />
            ) : (
              <ArrowUpCircle className="h-4 w-4 text-[var(--info)]" />
            )}
            <h2 className="text-[15px] font-semibold text-[var(--fg)]">软件更新</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭软件更新"
            className="orca-icon-btn h-7 w-7"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <span className="font-mono-code rounded-[5px] bg-[var(--surface-2)] px-2 py-0.5 text-[12px] text-[var(--fg)]">
                v{currentVersion}
              </span>
              {release && (
                <>
                  <ArrowRight className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                  <span className="font-mono-code rounded-[5px] bg-[var(--info-bg)] px-2 py-0.5 text-[12px] font-semibold text-[var(--info)]">
                    {release.tagName}
                  </span>
                  {release.prerelease && (
                    <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warning-text)]">
                      Pre-release
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="font-mono-code text-[11.5px] text-[var(--fg-3)]">
              {formatDateTime(lastCheckedAt)}
            </div>
          </div>

          {!release && status === "checking" && (
            <div className="flex items-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-[var(--fg-2)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              检查中…
            </div>
          )}

          {!release && status === "up_to_date" && (
            <div className="flex items-center gap-2 rounded-[10px] bg-[var(--success-bg)] px-4 py-3.5 text-[var(--success-text)]">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span className="font-medium">已是最新版本</span>
            </div>
          )}

          {status === "error" && error && (
            <div className="flex items-start gap-2 rounded-[10px] bg-[var(--danger-bg)] px-3.5 py-3 text-[12.5px] text-[var(--danger)]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 break-words">{error}</div>
            </div>
          )}

          {release && (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[12.5px] font-semibold text-[var(--fg)]">
                    {release.name || release.tagName}
                  </span>
                  {release.publishedAt && (
                    <span className="font-mono-code text-[11.5px] text-[var(--fg-3)]">
                      {formatDateTime(release.publishedAt)}
                    </span>
                  )}
                </div>
                {release.notes?.trim() && (
                  <div className="max-h-56 overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)] p-3.5 text-[12.5px]">
                    <LightweightMarkdown content={release.notes.trim()} />
                  </div>
                )}
              </div>

              {release.asset && (
                <div className="space-y-1.5 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] p-3 text-[12.5px]">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="font-mono-code truncate text-[var(--fg)]"
                      title={release.asset.name}
                    >
                      {release.asset.name}
                    </span>
                    <span className="font-mono-code shrink-0 text-[11.5px] text-[var(--fg-3)]">
                      {formatBytes(release.asset.sizeBytes)}
                    </span>
                  </div>
                  {release.asset.sha256 && (
                    <div
                      className={`inline-flex items-center gap-1.5 text-[11.5px] ${
                        sha256Verified
                          ? "text-[var(--success-text)]"
                          : "text-[var(--fg-3)]"
                      }`}
                      title={release.asset.sha256}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span>SHA-256</span>
                      <span className="font-mono-code">
                        {shortHash(release.asset.sha256)}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {(status === "downloading" ||
            status === "verifying" ||
            status === "installing") && (
            <div className="space-y-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="inline-flex items-center gap-2 font-medium text-[var(--fg)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {status === "downloading" && "下载中…"}
                  {status === "verifying" && "校验中…"}
                  {status === "installing" && "安装中…"}
                </span>
                {status === "downloading" && progress && (
                  <span className="font-mono-code text-[11.5px] text-[var(--fg-3)]">
                    {progress.totalBytes
                      ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}${percent !== null ? ` (${percent}%)` : ""}`
                      : formatBytes(progress.downloadedBytes)}
                  </span>
                )}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
                <div
                  className={`h-full rounded-full bg-[var(--primary)] transition-all duration-150 ${
                    status !== "downloading" || percent === null
                      ? "w-2/3 animate-pulse"
                      : ""
                  }`}
                  style={
                    status === "downloading" && percent !== null
                      ? { width: `${percent}%` }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {blockedByOtherInstance && status === "ready" && (
            <div className="flex items-center gap-2 rounded-[9px] bg-[var(--danger-bg)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>存在其他运行中的 Marisa 实例</span>
            </div>
          )}

          {!blockedByOtherInstance &&
            (activeSessionCount > 0 ||
              (confirmedActiveWorkCount !== null && confirmedActiveWorkCount > 0)) &&
            release &&
            canAutoInstall &&
            (status === "available" || status === "ready") && (
              <div className="flex items-center gap-2 rounded-[9px] bg-[var(--warning-bg)] px-3 py-2 text-[12.5px] text-[var(--warning-text)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  活跃任务：
                  {confirmedActiveWorkCount ?? activeSessionCount}
                </span>
              </div>
            )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-5 py-3 text-[12.5px]">
          <button
            type="button"
            onClick={() => void onOpenReleasePage()}
            className="orca-btn-ghost h-8 px-3"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            GitHub
          </button>

          <div className="flex items-center gap-2">
            {(status === "idle" || status === "up_to_date") && (
              <>
                <button
                  type="button"
                  onClick={() => void onCheckForUpdates()}
                  className="orca-btn-primary h-8 px-3.5"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  检查更新
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭软件更新"
                  className="orca-btn-ghost h-8 px-3"
                >
                  关闭
                </button>
              </>
            )}

            {status === "checking" && (
              <button
                type="button"
                disabled
                className="orca-btn-ghost h-8 px-3.5"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                检查中
              </button>
            )}

            {status === "available" &&
              (canAutoInstall ? (
                activeSessionCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => void onDownloadOnly()}
                    className="orca-btn-primary h-8 px-3.5"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void onDownloadOnly()}
                      className="orca-btn-ghost h-8 px-3"
                    >
                      仅下载
                    </button>
                    <button
                      type="button"
                      onClick={() => void onDownloadAndInstall()}
                      className="orca-btn-primary h-8 px-3.5"
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载并更新
                    </button>
                  </>
                )
              ) : (
                <button
                  type="button"
                  onClick={() => void onOpenReleasePage()}
                  className="orca-btn-primary h-8 px-3.5"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  前往下载
                </button>
              ))}

            {status === "downloading" && (
              <button
                type="button"
                onClick={() => void onCancelDownload()}
                className="orca-btn-ghost h-8 px-3 text-[var(--danger)]"
              >
                取消下载
              </button>
            )}

            {status === "verifying" && (
              <button type="button" disabled className="orca-btn-ghost h-8 px-3.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                校验中
              </button>
            )}

            {status === "ready" && (
              <button
                type="button"
                onClick={() =>
                  void onInstall({
                    force:
                      !blockedByOtherInstance &&
                      confirmedActiveWorkCount !== null &&
                      confirmedActiveWorkCount > 0,
                    expectedTag: release?.tagName,
                    expectedSha256: release?.asset?.sha256 ?? undefined,
                  })
                }
                className="orca-btn-primary h-8 px-3.5"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {blockedByOtherInstance
                  ? `重试${installActionLabel(release?.asset?.installKind)}`
                  : confirmedActiveWorkCount !== null && confirmedActiveWorkCount > 0
                  ? `终止并${installActionLabel(release?.asset?.installKind)}`
                  : installActionLabel(release?.asset?.installKind)}
              </button>
            )}

            {status === "installing" && (
              <button type="button" disabled className="orca-btn-primary h-8 px-3.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                安装中
              </button>
            )}

            {status === "error" && (
              <>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onCheckForUpdates()}
                  className="orca-btn-ghost h-8 px-3"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重试
                </button>
                {release && canAutoInstall && (
                  <button
                    type="button"
                    onClick={() => void onDownloadOnly()}
                    className="orca-btn-primary h-8 px-3.5"
                  >
                    <Download className="h-3.5 w-3.5" />
                    重试下载
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
