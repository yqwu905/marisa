import { describe, expect, it, vi } from "vitest";
import { previewKind, readMedia, readPreview } from "../filePreview";
import { invokeCmd } from "../tauri";

vi.mock("../tauri", () => ({ invokeCmd: vi.fn() }));

const file = { path: "docs/a.MP4", content: "", isBinary: true, truncated: false, sizeBytes: 4 };

describe("file previews", () => {
  it.each([
    ["docs/A.HTML", "html"], ["a.htm", "html"], ["README.md", "markdown"],
    ["readme.markdown", "markdown"], ["pic.svg", "svg"], ["a.mp4.txt", null],
  ])("chooses a renderer for %s", (path, expected) => {
    const text = { ...file, path, isBinary: false };
    expect(previewKind(text)).toBe(expected);
    expect(previewKind({ ...text, truncated: true })).toBeNull();
    expect(previewKind({ ...text, isBinary: true })).toBeNull();
  });

  it("uses metadata for images and videos without exposing partial text", async () => {
    for (const path of ["a.PNG", "a.jpeg", "a.webp", "a.webm", "a.MP4"]) {
      vi.mocked(invokeCmd).mockResolvedValueOnce({ ...file, path, isBinary: false, truncated: true });
      const result = await readPreview("folder", path);
      expect(invokeCmd).toHaveBeenLastCalledWith("read_file_preview", {
        folderId: "folder", relativePath: path, maxBytes: 0,
      });
      expect(result).toMatchObject({ isBinary: true, truncated: false });
      expect(previewKind(result)).toBe("media");
    }
  });

  it("assembles binary chunks using byte offsets", async () => {
    vi.mocked(invokeCmd).mockResolvedValueOnce("AP8=").mockResolvedValueOnce("AQI=");
    const blob = await readMedia("folder", file, new AbortController().signal);
    expect(blob.type).toBe("video/mp4");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1, 2]));
    expect(invokeCmd).toHaveBeenLastCalledWith("read_media_chunk", {
      folderId: "folder", relativePath: file.path, offset: 2, sizeBytes: 4,
    });
  });

  it("stops on cancellation, oversized media or a premature end", async () => {
    const controller = new AbortController();
    const read = (sizeBytes = 4) => readMedia("folder", { ...file, sizeBytes }, controller.signal);
    vi.mocked(invokeCmd).mockClear().mockResolvedValueOnce("");
    await expect(read()).rejects.toThrow("读取失败");
    await expect(read(129 * 1024 * 1024)).rejects.toThrow("128 MiB");
    controller.abort();
    await expect(read()).rejects.toThrow();
    expect(invokeCmd).toHaveBeenCalledTimes(1);
  });
});
