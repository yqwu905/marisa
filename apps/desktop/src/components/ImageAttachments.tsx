import { useRef, useState } from "react";
import { X } from "lucide-react";
import type { PromptImage } from "@marisa/shared";

export const imageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const maxSize = 10 * 1024 * 1024;

export async function readImages(files: File[], previous: PromptImage[]) {
  if (files.some((file) => !imageTypes.includes(file.type)))
    throw new Error("仅支持 PNG、JPEG、WebP、GIF");
  const bytes = files.reduce((sum, file) => sum + Math.ceil(file.size / 3) * 4, 0);
  if (
    files.length + previous.length > 8 ||
    previous.reduce((sum, img) => sum + img.data.length, bytes) > maxSize
  )
    throw new Error("最多 8 张图片，编码后不超过 10 MiB");
  return Promise.all(
    files.map(
      (file) =>
        new Promise<PromptImage>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error("图片读取失败"));
          reader.onload = () =>
            resolve({ type: "image", mimeType: file.type, data: String(reader.result).split(",")[1] });
          reader.readAsDataURL(file);
        })
    )
  );
}

export function ImageStrip({
  images,
  remove,
}: {
  images?: PromptImage[];
  remove?: (index: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState("");
  if (!images?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 p-1">
      {images.map((img, index) => {
        if (!imageTypes.includes(img.mimeType)) return null;
        const src = "data:" + img.mimeType + ";base64," + img.data;
        return (
          <div className="relative" key={index}>
            <button
              type="button"
              onClick={() => {
                setPreview(src);
                dialog.current?.showModal();
              }}
              aria-label={"查看图片 " + (index + 1)}
              className="block rounded-md overflow-hidden border border-[var(--border-card)]"
            >
              <img
                alt={"附件 " + (index + 1)}
                className={remove ? "h-14 w-14 object-cover" : "max-w-full max-h-40 object-contain"}
                src={src}
              />
            </button>
            {remove && (
              <button
                type="button"
                aria-label={"移除图片 " + (index + 1)}
                onClick={() => remove(index)}
                className="absolute -top-1 -right-1 grid h-5 w-5 place-content-center rounded-full border border-[var(--border-card)] bg-[var(--surface)] shadow-sm"
              >
                <X size={12} />
              </button>
            )}
          </div>
        );
      })}
      <dialog
        aria-label="查看图片"
        ref={dialog}
        className="m-auto rounded-xl bg-transparent backdrop:bg-black/60"
        onClick={() => dialog.current?.close()}
        onClose={() => setPreview("")}
      >
        {preview && <img alt="大图" className="max-h-[88vh] max-w-[92vw]" src={preview} />}
      </dialog>
    </div>
  );
}
