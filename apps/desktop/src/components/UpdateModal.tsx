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
    repository,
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            {status === "ready" || status === "up_to_date" ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            ) : status === "error" ? (
              <AlertTriangle className="h-4 w-4 text-rose-400" />
            ) : (
              <ArrowUpCircle className="h-4 w-4 text-indigo-400" />
            )}
            <h2 className="text-[14.5px] font-semibold text-zinc-100">
              软件更新
            </h2>
            <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono-code text-[10.5px] text-zinc-400">
              {repository}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-[12.5px]">
          {/* Version summary card */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-zinc-800 px-2 py-0.5 font-mono-code text-[12px] text-zinc-200">
                v{currentVersion}
              </span>
              {release && (
                <>
                  <ArrowRight className="h-3.5 w-3.5 text-zinc-500" />
                  <span className="rounded-md bg-indigo-500/20 px-2 py-0.5 font-mono-code text-[12px] font-semibold text-indigo-300">
                    {release.tagName}
                  </span>
                  {release.prerelease && (
                    <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                      Pre-release
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="text-[11px] text-zinc-500">
              上次检查：{formatDateTime(lastCheckedAt)}
            </div>
          </div>

          {/* Checking / Up-to-date / Idle states when no release */}
          {!release && status === "checking" && (
            <div className="flex items-center gap-2.5 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-5 text-zinc-300">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在连接 GitHub Releases 检测最新版本...
            </div>
          )}

          {!release && status === "up_to_date" && (
            <div className="flex items-center gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-950/20 px-4 py-4 text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <div>
                <div className="font-medium">当前已是最新版本</div>
                <div className="mt-0.5 text-[11.5px] text-emerald-200/70">
                  Marisa v{currentVersion} 已与 GitHub 最新发布保持一致。
                </div>
              </div>
            </div>
          )}

          {!release && status === "idle" && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-4 text-zinc-400">
              点击下方「检查更新」即可从 GitHub Releases 获取最新安装包与发布说明。
            </div>
          )}

          {/* Error banner */}
          {status === "error" && error && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-950/35 px-3.5 py-3 text-[12px] text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div className="min-w-0 break-words">
                <div className="font-medium">更新过程中发生错误</div>
                <div className="mt-0.5 text-rose-200/85">{error}</div>
              </div>
            </div>
          )}

          {/* Release details */}
          {release && (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-zinc-300">
                    {release.name || release.tagName}
                  </span>
                  {release.publishedAt && (
                    <span className="text-[11px] text-zinc-500">
                      发布于 {formatDateTime(release.publishedAt)}
                    </span>
                  )}
                </div>
                <div className="max-h-56 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 text-[12px]">
                  <LightweightMarkdown
                    content={release.notes?.trim() || "本次发布未附带更新说明。"}
                  />
                </div>
              </div>

              {/* Asset & SHA-256 details */}
              <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/45 p-3.5 text-[12px]">
                {release.asset ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono-code text-zinc-200" title={release.asset.name}>
                        {release.asset.name}
                      </span>
                      <span className="shrink-0 font-mono-code text-[11px] text-zinc-400">
                        {formatBytes(release.asset.sizeBytes)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      {release.asset.sha256 ? (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            sha256Verified ? "text-emerald-300" : "text-zinc-400"
                          }`}
                          title={release.asset.sha256}
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {sha256Verified ? "已通过 SHA-256 校验" : "SHA-256"}：
                          <span className="font-mono-code">
                            {shortHash(release.asset.sha256)}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-amber-300">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          该发布未附带 SHA-256 校验摘要，请前往 GitHub 手动确认后下载
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="text-[11.5px] text-zinc-400">
                    当前系统平台在该 Release 中未匹配到自动安装包，可点击左下角按钮前往 GitHub Release 页面手动下载。
                  </div>
                )}
              </div>
            </>
          )}

          {/* Download / Verify / Install progress */}
          {(status === "downloading" ||
            status === "verifying" ||
            status === "installing") && (
            <div className="space-y-2 rounded-xl border border-indigo-500/30 bg-indigo-950/25 p-3.5">
              <div className="flex items-center justify-between text-[12px]">
                <span className="inline-flex items-center gap-2 font-medium text-indigo-200">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                  {status === "downloading" && "正在下载安装包..."}
                  {status === "verifying" && "正在校验文件 SHA-256 完整性..."}
                  {status === "installing" && "正在关闭会话并启动安装程序..."}
                </span>
                {status === "downloading" && progress && (
                  <span className="font-mono-code text-[11px] text-indigo-200/80">
                    {progress.totalBytes
                      ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}${percent !== null ? ` (${percent}%)` : ""}`
                      : formatBytes(progress.downloadedBytes)}
                  </span>
                )}
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-900">
                <div
                  className={`h-full rounded-full bg-indigo-500 transition-all duration-150 ${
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

          {/* Other Marisa instance guard notice */}
          {blockedByOtherInstance && status === "ready" && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-950/30 px-3.5 py-2.5 text-[11.5px] text-rose-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              <span>
                检测到另一个 Marisa 窗口正在运行。为避免安装程序强制关闭其他窗口中的终端或会话，请先关闭其他
                Marisa 实例后再重试安装。
              </span>
            </div>
          )}

          {/* Active session / cross-project work safety notice */}
          {!blockedByOtherInstance &&
            (activeSessionCount > 0 ||
              (confirmedActiveWorkCount !== null && confirmedActiveWorkCount > 0)) &&
            release &&
            canAutoInstall &&
            (status === "available" || status === "ready") && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-950/25 px-3.5 py-2.5 text-[11.5px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>
                  {confirmedActiveWorkCount !== null && confirmedActiveWorkCount > 0 ? (
                    <>
                      后台检测到全部项目共有 <strong>{confirmedActiveWorkCount}</strong>{" "}
                      个活跃 Agent 会话或终端正在运行。确认后将终止这些会话/终端并退出重启
                      Marisa，请确认是否立即继续。
                    </>
                  ) : (
                    <>
                      检测到当前项目有 <strong>{activeSessionCount}</strong> 个活跃 Agent
                      会话。安装更新将先停止本地 Sidecar 与 SSH 隧道并退出 Marisa
                      {status === "available"
                        ? "（点击下载后仅完成下载校验，等待你手动确认后再重启安装）。"
                        : "（点击安装前会先核对全部项目的活跃会话与终端数量）。"}
                    </>
                  )}
                </span>
              </div>
            )}
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 px-5 py-3.5 text-[12px]">
          <button
            type="button"
            onClick={() => void onOpenReleasePage()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700/90 px-3 py-1.5 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            在 GitHub 查看
          </button>

          <div className="flex items-center gap-2">
            {(status === "idle" || status === "up_to_date") && (
              <>
                <button
                  type="button"
                  onClick={() => void onCheckForUpdates()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 font-medium text-white transition hover:bg-indigo-500"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  检查更新
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-zinc-300 hover:bg-zinc-800"
                >
                  关闭
                </button>
              </>
            )}

            {status === "checking" && (
              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg bg-zinc-800 px-3.5 py-1.5 text-zinc-400"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                检查中...
              </button>
            )}

            {status === "available" &&
              (canAutoInstall ? (
                activeSessionCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => void onDownloadOnly()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 font-medium text-white transition hover:bg-indigo-500"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载更新包
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void onDownloadOnly()}
                      className="rounded-lg border border-zinc-700 px-3 py-1.5 text-zinc-200 transition hover:bg-zinc-800"
                    >
                      仅下载
                    </button>
                    <button
                      type="button"
                      onClick={() => void onDownloadAndInstall()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 font-medium text-white transition hover:bg-indigo-500"
                    >
                      <Download className="h-3.5 w-3.5" />
                      立即下载并更新
                    </button>
                  </>
                )
              ) : (
                <button
                  type="button"
                  onClick={() => void onOpenReleasePage()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 font-medium text-white transition hover:bg-indigo-500"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  前往 GitHub 下载
                </button>
              ))}

            {status === "downloading" && (
              <button
                type="button"
                onClick={() => void onCancelDownload()}
                className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3.5 py-1.5 text-rose-200 transition hover:bg-rose-500/25"
              >
                取消下载
              </button>
            )}

            {status === "verifying" && (
              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg bg-zinc-800 px-3.5 py-1.5 text-zinc-400"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                校验中...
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
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 font-medium text-white transition hover:bg-emerald-500"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {blockedByOtherInstance
                  ? `重试${installActionLabel(release?.asset?.installKind)}`
                  : confirmedActiveWorkCount !== null && confirmedActiveWorkCount > 0
                    ? `确认终止全部并${installActionLabel(release?.asset?.installKind)}`
                    : `立即${installActionLabel(release?.asset?.installKind)}`}
              </button>
            )}

            {status === "installing" && (
              <button
                type="button"
                disabled
                className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg bg-emerald-900/50 px-4 py-1.5 text-emerald-200"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在启动安装...
              </button>
            )}

            {status === "error" && (
              <>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onCheckForUpdates()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1.5 text-zinc-200 transition hover:bg-zinc-800"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新检查
                </button>
                {release && canAutoInstall && (
                  <button
                    type="button"
                    onClick={() => void onDownloadOnly()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 font-medium text-white transition hover:bg-indigo-500"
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
