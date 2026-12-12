import type { FileContentPreview } from "@marisa/shared";
import { invokeCmd } from "./tauri";

const mediaTypes = new Map(Object.entries({
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", apng: "image/apng",
  webp: "image/webp", gif: "image/gif", bmp: "image/bmp", avif: "image/avif",
  ico: "image/x-icon", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm",
  mov: "video/quicktime", ogv: "video/ogg",
}));

function mediaType(path: string) {
  return mediaTypes.get(/\.([^.\/]+)$/.exec(path)?.[1]?.toLowerCase() ?? "");
}

export async function readPreview(folderId: string, relativePath: string) {
  const media = mediaType(relativePath);
  const preview = await invokeCmd("read_file_preview", {
    folderId, relativePath, maxBytes: media ? 0 : 1024 * 1024,
  });
  // For media only the file size is needed before requesting its bytes.
  return media ? { ...preview, isBinary: true, truncated: false } : preview;
}

export function previewKind({ path, truncated, isBinary }: FileContentPreview) {
  if (mediaType(path)) return "media";
  if (truncated || isBinary) return null;
  return textPreviewKind(path);
}

export function textPreviewKind(path: string) {
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(md|markdown|mdown|mkd)$/i.test(path)) return "markdown";
  if (/\.svg$/i.test(path)) return "svg";
  return null;
}

export async function readMedia(
  folderId: string,
  { path, sizeBytes }: FileContentPreview,
  signal: AbortSignal
) {
  const type = mediaType(path);
  if (!type || !sizeBytes) throw new Error("无效的媒体文件");
  if (sizeBytes > 128 * 1024 * 1024) throw new Error("媒体预览上限为 128 MiB");
  const parts: Blob[] = [];
  let offset = 0;
  while (offset < sizeBytes) {
    signal.throwIfAborted();
    const data = await invokeCmd("read_media_chunk", {
      folderId, relativePath: path, offset, sizeBytes,
    });
    signal.throwIfAborted();
    const decoded = atob(data);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    if (!bytes.length || offset + bytes.length > sizeBytes) throw new Error("媒体文件读取失败");
    parts.push(new Blob([bytes]));
    offset += bytes.length;
  }
  return new Blob(parts, { type });
}
