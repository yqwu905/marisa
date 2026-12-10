import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const stableTag = /^v\d+\.\d+\.\d+$/;
const versionOrder = new Intl.Collator("en", { numeric: true });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

const latest = process.argv[2];
if (latest && git("rev-list", "--count", `${latest}..HEAD`, "--") === "0") {
  process.exit(0);
}

const currentVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
const currentTag = `v${currentVersion.split(/[-+]/, 1)[0]}`;
if (!stableTag.test(currentTag)) throw new Error(`Invalid package version: ${currentVersion}`);

const highestTag = git("tag", "--list", "--sort=-version:refname", "v*")
  .split("\n")
  .find((tag) => stableTag.test(tag));
let nextTag = currentTag;
if (highestTag && versionOrder.compare(currentTag, highestTag) <= 0) {
  const retryingTag = currentTag === highestTag
    && git("rev-parse", `${highestTag}^{commit}`) === git("rev-parse", "HEAD");
  if (!retryingTag) {
    const [major, minor, patch] = highestTag.split(".");
    nextTag = `${major}.${minor}.${BigInt(patch) + 1n}`;
  }
}
const nextVersion = nextTag.slice(1);

function setVersion(path, pattern, version) {
  const original = readFileSync(path, "utf8");
  let found = false;
  const updated = original.replace(pattern, (_match, prefix, suffix) => {
    found = true;
    return `${prefix}${version}${suffix}`;
  });
  if (!found) throw new Error(`Version field not found in ${path}`);
  if (updated !== original) writeFileSync(path, updated);
}

for (const path of [
  "package.json",
  "apps/desktop/package.json",
  "packages/agent-runtime/package.json",
  "packages/shared/package.json",
  "apps/desktop/src-tauri/tauri.conf.json",
]) {
  setVersion(path, /^(  "version": ")[^"]+(".*)$/m, nextVersion);
}

setVersion("apps/desktop/src-tauri/Cargo.toml", /^(version = ")[^"]+(")$/m, nextVersion);
setVersion("apps/desktop/src-tauri/Cargo.lock", /(\[\[package\]\]\nname = "marisa-desktop"\nversion = ")[^"]+(")/, nextVersion);
setVersion(".github/workflows/verify-windows-installer.yml", /^(        default: ")v[^"]+(")$/m, nextTag);

for (const path of [
  "apps/desktop/src/App.tsx",
  "apps/desktop/src/components/SettingsView.tsx",
  "apps/desktop/src/lib/tauri.ts",
]) {
  setVersion(path, /((?:currentVersion: |\?\? )")\d+\.\d+\.\d+(?:[-+][\w.+-]+)?(")/g, nextVersion);
}

console.log(nextTag);
