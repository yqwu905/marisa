import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { FileContentPreview } from "@marisa/shared";
import { MarkdownRenderer } from "../lib/markdown";
import { previewKind, readMedia } from "../lib/filePreview";
import { HtmlPreview } from "./HtmlPreview";

interface PreviewProps {
  folderId: string;
  preview: FileContentPreview;
  active?: boolean;
}

export function FilePreview(props: PreviewProps) {
  const { preview } = props;
  switch (previewKind(preview)) {
    case "html":
      return <HtmlPreview content={preview.content} />;
    case "markdown":
      return (
        <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg)] p-4">
          <MarkdownRenderer content={preview.content} className="mx-auto max-w-4xl" />
        </div>
      );
    case "svg":
    case "media":
      return <MediaPreview {...props} />;
    default:
      return null;
  }
}

function MediaPreview({ folderId, preview, active = true }: PreviewProps) {
  const [source, setSource] = useState<{ url: string; video: boolean }>();
  const [error, setError] = useState("");
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!active) player.current?.pause();
  }, [active]);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setSource(undefined);
    setError("");
    const load = async () => {
      const blob = previewKind(preview) === "svg"
        ? new Blob([preview.content], { type: "image/svg+xml" })
        : await readMedia(folderId, preview, controller.signal);
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSource({ url, video: blob.type.startsWith("video/") });
    };
    void load().catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [folderId, preview]);

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden text-xs text-[var(--fg-3)]">
      {error ? <span role="alert">{error}</span> : !source ? (
        <Loader2 className="h-5 w-5 animate-spin" />
      ) : source.video ? (
        <video
          ref={player}
          className="h-full w-full bg-black object-contain"
          controls playsInline src={source.url}
          onError={() => setError("无法播放此视频")}
        />
      ) : (
        <img
          className="max-h-full max-w-full object-contain"
          src={source.url} alt={preview.path}
          onError={() => setError("无法显示此图片")}
        />
      )}
    </div>
  );
}
