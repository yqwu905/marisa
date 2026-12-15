import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const hostOs = process.platform === "win32" ? "windows" : process.platform;
const nativeTarget = `bun-${hostOs}-${process.arch}`;
const explicitTarget = process.argv[2]?.replace(/^--target=/, "");
const target = explicitTarget ?? nativeTarget;

const releases = {
  "bun-darwin-arm64": ["aarch64-apple-darwin", "tar.gz", "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715", "0570263812089120bc2a5d84f9e65cd0c25e4a4d724c80075c357239c74ae904"],
  "bun-darwin-x64": ["x86_64-apple-darwin", "tar.gz", "64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882", "50d30f13fe3d5914b14c4fff5abcbd4d0cdab4b855970a6956f4f006c17117a3"],
  "bun-linux-x64": ["x86_64-unknown-linux-musl", "tar.gz", "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599", "2b6bfaae8c48f12050813c2ffe1884c61ea26e750d803df9c9114550a314cd14"],
  "bun-linux-arm64": ["aarch64-unknown-linux-musl", "tar.gz", "2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e", "996b9b1366433b211cb3bbedba91c9dbce2431842144d925428ead0adf32020b"],
  "bun-windows-x64": ["x86_64-pc-windows-msvc", "zip", "124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a", "318aa2a6fa664325933e81fda60d523fff29444129e91ebf0726b5b3bcd8b059"],
};

if (!Object.hasOwn(releases, target)) throw new Error("Unsupported Bun target: " + target);
const [triple, archiveExt, rgDigest, fdDigest] = releases[target];
const isWindowsTarget = target.startsWith("bun-windows-");
const exeSuffix = isWindowsTarget ? ".exe" : "";

// Bun 1.3 leaves writes to Chromium's debugging pipe pending on Windows (oven-sh/bun#31829).
if (isWindowsTarget) {
  const version = execFileSync("bun", ["--version"], { encoding: "utf8" }).trim();
  const [major, minor] = version.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 4)) {
    throw new Error(`Windows agents require Bun 1.4 or newer for Playwright, found ${version}`);
  }
}

const bin = join(root, "bin");
mkdirSync(bin, { recursive: true });
const stage = mkdtempSync(join(bin, ".build-"));

function helper(repository, version, archive, digest, executable) {
  const pkgPath = join(stage, `${executable}.${archiveExt}`);
  execFileSync("curl", [
    "-fsSL", "--retry", "3", "-o", pkgPath,
    `https://github.com/${repository}/releases/download/${version}/${archive}.${archiveExt}`,
  ], { stdio: "inherit" });
  if (createHash("sha256").update(readFileSync(pkgPath)).digest("hex") !== digest) {
    throw new Error("Checksum mismatch for " + executable);
  }
  const member = `${archive}/${executable}${exeSuffix}`;
  if (archiveExt === "zip") {
    if (process.platform === "win32") {
      execFileSync("tar", ["-xf", pkgPath, "-C", stage, member], { stdio: "inherit" });
    } else {
      execFileSync("unzip", ["-oq", pkgPath, member, "-d", stage], { stdio: "inherit" });
    }
  } else {
    execFileSync("tar", ["-xzf", pkgPath, "-C", stage, member], { stdio: "inherit" });
  }
  return join(stage, archive, executable + exeSuffix);
}

try {
  const sdk = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const photon = createRequire(join(sdk, "index.js")).resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm");
  const files = {
    rg: helper("BurntSushi/ripgrep", "15.1.0", "ripgrep-15.1.0-" + triple.replace("aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu"), rgDigest, "rg"),
    fd: helper("sharkdp/fd", "v10.3.0", "fd-v10.3.0-" + triple, fdDigest, "fd"),
    wasm: photon,
    sdkPackage: resolve(sdk, "../package.json"),
    dark: join(sdk, "modes/interactive/theme/dark.json"),
    light: join(sdk, "modes/interactive/theme/light.json"),
  };
  const entry = join(stage, "entry.ts");
  const imports = Object.entries(files).map(([name, file]) => `import ${name} from ${JSON.stringify(file)} with { type: "file" };`);
  writeFileSync(entry, [
    ...imports,
    'import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";',
    'import { run } from "../../src/main.ts";',
    "registerBunOAuthFlows();",
    `run({ ${Object.keys(files).join(", ")} });`,
  ].join("\n"));
  const outputBase = explicitTarget
    ? target.replace("bun-", "marisa-agent-")
    : "marisa-agent";
  const output = outputBase + exeSuffix;
  const metafile = join(stage, "bundle.json");
  execFileSync("bun", [
    "build", "--compile", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv",
    // The Bun binary uses Bun's own proxy option; undici is only loaded by Node.
    "--external", "undici",
    // Playwright loads this optional adapter only for WebDriver BiDi.
    "--external", "chromium-bidi",
    "--target=" + target, "--metafile=" + metafile, entry, "--outfile", join(stage, output),
  ], { cwd: root, stdio: "inherit" });

  // The pnpm patch makes Playwright's two startup requires static. A test on
  // the build host can otherwise silently read both files from node_modules.
  const { outputs } = JSON.parse(readFileSync(metafile, "utf8"));
  const bundled = Object.values(outputs).flatMap(file => Object.entries(file.inputs ?? {}))
    .filter(([, info]) => info.bytesInOutput > 0)
    .map(([path]) => path.replaceAll("\\", "/"));
  for (const name of ["package.json", "browsers.json"]) {
    if (!bundled.some(path => path.endsWith("/playwright-core/" + name))) {
      throw new Error("Missing bundled playwright-core/" + name + ". Check the playwright-core pnpm patch.");
    }
  }
  renameSync(join(stage, output), join(bin, output));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
