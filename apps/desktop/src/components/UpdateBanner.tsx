import React from "react";
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  ShieldCheck,
  X,
} from "lucide-react";
import type { UpdateInstallKind, UpdateState } from "@marisa/shared";

interface UpdateBannerProps {
  updateState: UpdateState;
  dismissedTag: string | null;
  onDismiss: (tag: string) => void;
  onOpenModal: () => void;
  onDownloadAndInstall: () => void;
  onInstall: () => void;
  onCancelDownload: () => void;
  onOpenReleasePage: () => void;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function installActionLabel(kind?: UpdateInstallKind): string {
  switch (kind) {
    case "windows_nsis":
    case "windows_msi":
      return "安装并重启";
    case "macos_dmg":
      return "打开安装包";
    case "linux_appimage":
    case "linux_deb":
      return "打开安装包目录";
    default:
      return "打开安装包";
  }
}

export const UpdateBanner: React.FC<UpdateBannerProps> = ({
  updateState,
  dismissedTag,
  onDismiss,
  onOpenModal,
  onDownloadAndInstall,
  onInstall,
  onCancelDownload,
  onOpenReleasePage,
}) => {
  const { status, release, progress, canAutoInstall } = updateState;

  if (
    !release ||
    (status !== "available" &&
      status !== "downloading" &&
      status !== "verifying" &&
      status !== "ready" &&
      status !== "installing")
  ) {
    return null;
  }

  if (status === "available" && dismissedTag === release.tagName) {
    return null;
  }

  const percent =
    progress?.percent !== null && progress?.percent !== undefined
      ? Math.max(0, Math.min(100, Math.round(progress.percent)))
      : null;

  const isReady = status === "ready";
  const bannerTone = isReady
    ? "border-emerald-500/35 bg-emerald-950/35 text-emerald-100"
    : "border-indigo-500/35 bg-indigo-950/40 text-indigo-100";

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-[13px] ${bannerTone}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {status === "downloading" || status === "verifying" || status === "installing" ? (
          <Loader2 className="h-[18px] w-[18px] shrink-0 animate-spin text-indigo-300" />
        ) : isReady ? (
          <CheckCircle2 className="h-[18px] w-[18px] shrink-0 text-emerald-400" />
        ) : (
          <ArrowUpCircle className="h-[18px] w-[18px] shrink-0 text-indigo-400" />
        )}

        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {status === "available" && (
            <>
              <span className="font-medium">
                发现新版本 <span className="font-mono-code">{release.tagName}</span>
              </span>
              {release.prerelease && (
                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-medium text-amber-300">
                  Pre-release
                </span>
              )}
              <span className="text-zinc-300/85">
                （当前 v{updateState.currentVersion}）
              </span>
            </>
          )}

          {status === "downloading" && (
            <>
              <span className="font-medium">
                正在下载 <span className="font-mono-code">{release.tagName}</span>
              </span>
              <span className="font-mono-code text-[12px] text-indigo-200/85">
                {progress
                  ? progress.totalBytes
                    ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}${percent !== null ? ` (${percent}%)` : ""}`
                    : formatBytes(progress.downloadedBytes)
                  : "准备中..."}
              </span>
              <div className="h-1.5 w-28 overflow-hidden rounded-full bg-indigo-950/90">
                <div
                  className={`h-full rounded-full bg-indigo-400 transition-all duration-150 ${
                    percent === null ? "w-1/2 animate-pulse" : ""
                  }`}
                  style={percent !== null ? { width: `${percent}%` } : undefined}
                />
              </div>
            </>
          )}

          {status === "verifying" && (
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck className="h-4 w-4 text-indigo-300" />
              正在校验 <span className="font-mono-code">{release.tagName}</span> SHA-256 完整性...
            </span>
          )}

          {status === "ready" && (
            <span className="font-medium">
              <span className="font-mono-code">{release.tagName}</span> 已下载并通过 SHA-256 校验，可立即更新
            </span>
          )}

          {status === "installing" && (
            <span className="font-medium">
              正在安全关闭会话并启动安装程序，请稍候...
            </span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenModal}
          className="rounded-md border border-white/15 px-2.5 py-1 text-[12.5px] text-zinc-100 transition hover:bg-white/10"
        >
          查看详情
        </button>

        {status === "available" &&
          (canAutoInstall ? (
            <button
              type="button"
              onClick={onDownloadAndInstall}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1 text-[12.5px] font-medium text-white transition hover:bg-indigo-500"
            >
              <Download className="h-4 w-4" />
              立即更新
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenReleasePage}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1 text-[12.5px] font-medium text-white transition hover:bg-indigo-500"
            >
              <ExternalLink className="h-4 w-4" />
              前往 GitHub
            </button>
          ))}

        {status === "downloading" && (
          <button
            type="button"
            onClick={onCancelDownload}
            className="rounded-md border border-rose-400/40 bg-rose-500/15 px-3 py-1 text-[12.5px] text-rose-200 transition hover:bg-rose-500/25"
          >
            取消
          </button>
        )}

        {status === "ready" && (
          <button
            type="button"
            onClick={onInstall}
            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1 text-[12.5px] font-medium text-white transition hover:bg-emerald-500"
          >
            {installActionLabel(release.asset?.installKind)}
          </button>
        )}

        {status === "available" && (
          <button
            type="button"
            onClick={() => onDismiss(release.tagName)}
            title="暂时隐藏此版本提示"
            className="rounded p-1 text-indigo-200/75 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
};
