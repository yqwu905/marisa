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
      return "安装并重启桌面端";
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

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-[12.5px] text-[var(--fg)]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {status === "downloading" ||
        status === "verifying" ||
        status === "installing" ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--info)]" />
        ) : isReady ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />
        ) : (
          <ArrowUpCircle className="h-4 w-4 shrink-0 text-[var(--info)]" />
        )}

        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {status === "available" && (
            <>
              <span className="font-medium">
                新版本 <span className="font-mono-code">{release.tagName}</span>
              </span>
              {release.prerelease && (
                <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warning-text)]">
                  Pre-release
                </span>
              )}
            </>
          )}

          {status === "downloading" && (
            <>
              <span className="font-medium">
                下载 <span className="font-mono-code">{release.tagName}</span>
              </span>
              <span className="font-mono-code text-[11.5px] text-[var(--fg-3)]">
                {progress
                  ? progress.totalBytes
                    ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}${percent !== null ? ` (${percent}%)` : ""}`
                    : formatBytes(progress.downloadedBytes)
                  : "…"}
              </span>
              <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--surface-2)]">
                <div
                  className={`h-full rounded-full bg-[var(--primary)] transition-all duration-150 ${
                    percent === null ? "w-1/2 animate-pulse" : ""
                  }`}
                  style={percent !== null ? { width: `${percent}%` } : undefined}
                />
              </div>
            </>
          )}

          {status === "verifying" && (
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--info)]" />
              校验 <span className="font-mono-code">{release.tagName}</span>
            </span>
          )}

          {status === "ready" && (
            <span className="font-medium text-[var(--success-text)]">
              <span className="font-mono-code">{release.tagName}</span> 已就绪
            </span>
          )}

          {status === "installing" && (
            <span className="font-medium">正在启动安装…</span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenModal}
          className="orca-btn-ghost h-7 px-2.5 text-[12px]"
        >
          详情
        </button>

        {status === "available" &&
          (canAutoInstall ? (
            <button
              type="button"
              onClick={onDownloadAndInstall}
              className="orca-btn-primary h-7 px-3 text-[12px]"
            >
              <Download className="h-3.5 w-3.5" />
              更新
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenReleasePage}
              className="orca-btn-primary h-7 px-3 text-[12px]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              GitHub
            </button>
          ))}

        {status === "downloading" && (
          <button
            type="button"
            onClick={onCancelDownload}
            className="orca-btn-ghost h-7 px-2.5 text-[12px] text-[var(--danger)]"
          >
            取消
          </button>
        )}

        {status === "ready" && (
          <button
            type="button"
            onClick={onInstall}
            className="orca-btn-primary h-7 px-3 text-[12px]"
          >
            {installActionLabel(release.asset?.installKind)}
          </button>
        )}

        {status === "available" && (
          <button
            type="button"
            onClick={() => onDismiss(release.tagName)}
            aria-label="关闭更新提示"
            className="orca-icon-btn h-7 w-7"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};
