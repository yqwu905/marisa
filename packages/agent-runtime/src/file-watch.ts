import { realpath, stat } from "node:fs/promises";
import { relative } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resolveToCwd,
  resolveReadPathAsync,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";

// All sessions on a host share the sidecar. Check the version *after*
// approval and serialize competing native writes through the canonical key.
const writers = new Set<string>();
async function version(file: string) {
  try {
    const st = await stat(file, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join("/");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
}
export function fileWatch(cwd: string, report: (path: string, status: string) => void) {
  const seen = new Map<string, string>();
  return <T extends ToolDefinition<any, any, any>>(tool: T): T =>
    ({
      ...tool,
      async execute(id, input, signal, update, ctx) {
        const reading = tool.name === "read";
        const { path: target } = input as { path: string };
        const path = reading ? await resolveReadPathAsync(target, cwd) : resolveToCwd(target, cwd);
        const key = await realpath(path).catch(() => path);
        const state = await version(path);
        const run = () => tool.execute(id, input, signal, update, ctx);
        if (reading) {
          const result = await run();
          if ((await version(path)) === state) seen.set(path, state);
          else seen.set(path, "changed");
          return result;
        }
        const label = relative(cwd, path);
        if (writers.has(key) || (seen.has(path) && seen.get(path) !== state)) {
          report(label, "conflict");
          throw new Error("Concurrent file change: read the latest file before writing again: " + label);
        }
        writers.add(key);
        try {
          const result = await run();
          seen.set(path, await version(path));
          report(label, tool.name);
          return result;
        } catch (e) {
          report(label, "rejected");
          throw e;
        } finally {
          writers.delete(key);
        }
      },
    }) as T;
}
