import { chmod, writeFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Writable } from "node:stream";
import pkg from "../package.json" with { type: "json" };

export interface EmbeddedFiles { rg: string; fd: string; wasm: string; sdkPackage: string; dark: string; light: string }

// copyFile delegates to the OS, which cannot open Bun's embedded filesystem.
async function extract(source: string, destination: string) {
  await writeFile(destination, await readFile(source));
}

async function drain(wire: Writable) {
  if (wire.destroyed || wire.writableEnded) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      wire.off("close", done);
      resolve();
    };
    const timer = setTimeout(() => { wire.destroy(); done(); }, 500);
    wire.once("close", done);
    wire.end(done);
  });
}

async function main(files?: EmbeddedFiles) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--version") {
    process.stdout.write(pkg.version + "\n");
    return;
  }
  const mode = args[1];
  if (args.length !== 2 || args[0] !== "--mode" || (mode !== "local-sidecar" && mode !== "remote-agent")) {
    throw new Error("Usage: marisa-agent --mode local-sidecar|remote-agent | --version");
  }
  const writeFrame = process.stdout.write.bind(process.stdout);
  let resetIdle: (() => void) | undefined;
  const wire = new Writable({ write(chunk, _encoding, done) { resetIdle?.(); writeFrame(chunk, done); } });
  // Reserve stdout even for third-party libraries that bypass console.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", error => wire.destroy(error));
  const temporary = mode === "remote-agent" || files ? await mkdtemp(join(tmpdir(), "marisa-agent-")) : undefined;
  if (temporary && mode === "remote-agent") {
    process.env.PI_CODING_AGENT_DIR = temporary;
    process.env.PI_OFFLINE = "1";
  }
  try {
    if (files && temporary) {
      const bin = join(temporary, "bin");
      await mkdir(bin);
      const ext = process.platform === "win32" ? ".exe" : "";
      for (const tool of ["rg", "fd"] as const) {
        const dest = join(bin, tool + ext);
        await extract(files[tool], dest);
        if (process.platform !== "win32") {
          await chmod(dest, 0o700);
        }
      }
      process.env.PATH = bin + delimiter + (process.env.PATH ?? "");
      process.env.PI_PACKAGE_DIR = temporary;
      await mkdir(join(temporary, "theme"));
      await Promise.all([
        extract(files.dark, join(temporary, "theme/dark.json")),
        extract(files.light, join(temporary, "theme/light.json")),
        extract(files.sdkPackage, join(temporary, "package.json")),
        extract(files.wasm, join(temporary, "photon_rs_bg.wasm")),
      ]);
      // Pi's compiled image loader resolves Photon relative to process.cwd().
      // Actual tool working directories come from session.open.
      process.chdir(temporary);
    }
    const { SessionHub } = await import("./session-hub.js");
    const { RpcTransport } = await import("./rpc-transport.js");
    const timeout = Number(process.env.MARISA_HOST_CALLBACK_TIMEOUT_MS);
    const transport = new RpcTransport(process.stdin, wire, {
      callbackTimeoutMs: Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : undefined,
    });
    const hub = new SessionHub(mode, transport);
    const stop = () => transport.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    let timer: NodeJS.Timeout | undefined;
    try {
      if (mode === "local-sidecar") {
        let timeout = 300;
        try {
          const settings = JSON.parse(await readFile(join(homedir(), ".marisa", "settings.json"), "utf8"));
          timeout = settings.sidecarIdleTimeoutSec ?? timeout;
        } catch { /* An unconfigured workbench uses the default. */ }
        timeout = Number(process.env.MARISA_SIDECAR_IDLE_TIMEOUT_SEC ?? timeout);
        if (Number.isFinite(timeout) && timeout > 0) {
          resetIdle = () => {
            clearTimeout(timer);
            timer = setTimeout(() => { if (hub.idle) stop(); else resetIdle?.(); }, timeout * 1000);
          };
          process.stdin.on("data", resetIdle);
          resetIdle();
        }
      }
      await transport.disconnected;
    } finally {
      clearTimeout(timer);
      if (resetIdle) process.stdin.off("data", resetIdle);
      resetIdle = undefined;
      await hub.shutdown();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await drain(wire);
    }
  } finally {
    if (temporary) {
      try {
        process.chdir(tmpdir());
      } catch { /* Best-effort unlock cwd before cleanup on Windows. */ }
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

export function run(files?: EmbeddedFiles) {
  main(files).then(() => process.exit(0), error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
