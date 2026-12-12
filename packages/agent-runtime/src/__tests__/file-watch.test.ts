import { expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { fileWatch } from "../file-watch.js";

it("rejects a stale write after an independent agent changes the file and permits a re-read", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "marisa-watch-"));
  try {
    const record = vi.fn();
    const watch = fileWatch(cwd, record);
    const read = () =>
      watch(createReadToolDefinition(cwd)).execute(
        "read",
        { path: "a" },
        undefined,
        undefined,
        {} as never
      );
    const write = (wrapper: ReturnType<typeof fileWatch>, content: string) =>
      wrapper(createWriteToolDefinition(cwd)).execute(
        "write",
        { path: "a", content },
        undefined,
        undefined,
        {} as never
      );
    await writeFile(join(cwd, "a"), "initial");
    await read();
    await write(fileWatch(cwd, record), "independent");
    await expect(write(watch, "obsolete")).rejects.toThrow("Concurrent file change");
    expect(await readFile(join(cwd, "a"), "utf8")).toBe("independent");
    expect(record).toHaveBeenCalledWith("a", "conflict");
    await read();
    await write(watch, "updated");
    expect(await readFile(join(cwd, "a"), "utf8")).toBe("updated");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
