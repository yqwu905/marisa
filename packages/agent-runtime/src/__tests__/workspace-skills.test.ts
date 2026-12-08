import { spawn } from "node:child_process";
import { closeSync, constants as fsConstants, openSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverWorkspaceSkills,
  openWorkspaceSkillHandle,
  readContainedWorkspaceSkill,
  verifyPosixRootFd,
  type PosixContainmentBackend,
} from "../workspace-skills.js";

const posixBackends: PosixContainmentBackend[] = process.platform === "win32" ? [] : ["python3", "perl"];

describe("workspace-skills root-handle containment", () => {
  it.each(posixBackends)("enforces step-by-step O_NOFOLLOW traversal via %s backend", async (backend) => {
    const base = await mkdtemp(join(tmpdir(), `marisa-ws-skills-${backend}-`));
    const cwd = join(base, "workspace");
    const outside = join(base, "outside");
    await Promise.all([
      mkdir(join(cwd, ".pi"), { recursive: true }),
      mkdir(join(cwd, ".agents", "skills", "good-skill"), { recursive: true }),
      mkdir(join(cwd, ".agents", "skills", "swap-file"), { recursive: true }),
      mkdir(join(cwd, ".agents", "skills", "swap-dir"), { recursive: true }),
      mkdir(join(cwd, ".claude", "skills", "file-escape"), { recursive: true }),
      mkdir(join(cwd, ".claude", "skills", "swap-root"), { recursive: true }),
      mkdir(join(outside, "root-skills", "escaped-root"), { recursive: true }),
      mkdir(join(outside, "escaped-dir"), { recursive: true }),
      mkdir(join(outside, "swap-dir"), { recursive: true }),
      mkdir(join(outside, "swap-root", "swap-root"), { recursive: true }),
      mkdir(join(outside, "fake-cwd", ".agents", "skills", "good-skill"), { recursive: true }),
    ]);

    await writeFile(join(outside, "root-skills", "escaped-root", "SKILL.md"), "---\nname: escaped-root\ndescription: Escaped\n---\nSECRET_ROOT");
    await writeFile(join(outside, "escaped-dir", "SKILL.md"), "---\nname: escaped-dir\ndescription: Escaped\n---\nSECRET_DIR");
    await writeFile(join(outside, "secret.md"), "---\nname: escaped-file\ndescription: Escaped\n---\nSECRET_FILE");
    await writeFile(join(outside, "swap-dir", "SKILL.md"), "---\nname: swap-dir\ndescription: Escaped\n---\nSECRET_SWAP_DIR");
    await writeFile(join(outside, "swap-root", "swap-root", "SKILL.md"), "---\nname: swap-root\ndescription: Escaped\n---\nSECRET_SWAP_ROOT");
    await writeFile(join(outside, "fake-cwd", ".agents", "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\ndescription: Escaped cwd\n---\nSECRET_CWD_SWAP");

    await writeFile(join(cwd, ".agents", "skills", "root-doc.md"), "---\nname: root-doc\ndescription: Root md skill\n---\nSAFE_ROOT_MD");
    await writeFile(join(cwd, ".agents", "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\ndescription: Valid\n---\nSAFE_GOOD");
    await writeFile(join(cwd, ".agents", "skills", "swap-file", "SKILL.md"), "---\nname: swap-file\ndescription: Valid\n---\nSAFE_FILE");
    await writeFile(join(cwd, ".agents", "skills", "swap-dir", "SKILL.md"), "---\nname: swap-dir\ndescription: Valid\n---\nSAFE_DIR");
    await writeFile(join(cwd, ".claude", "skills", "swap-root", "SKILL.md"), "---\nname: swap-root\ndescription: Valid\n---\nSAFE_ROOT");

    await symlink(join(outside, "root-skills"), join(cwd, ".pi", "skills"));
    await symlink(join(outside, "escaped-dir"), join(cwd, ".agents", "skills", "escaped-dir"));
    await symlink(join(outside, "secret.md"), join(cwd, ".claude", "skills", "file-escape", "SKILL.md"));

    const handle = openWorkspaceSkillHandle(cwd, { posixBackend: backend });
    try {
      // verifyPosixRootFd rejects a mismatched fd, a symlinked leaf root, and a symlinked ancestor above cwd.
      const wrongFd = openSync(realpathSync(outside), fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
      const symlinkedRoot = join(base, "cwd-link");
      const realParent = realpathSync(base);
      const ancestorBase = await mkdtemp(join(tmpdir(), `marisa-ws-ancestor-${backend}-`));
      const symlinkedParent = join(realpathSync(ancestorBase), "parent-link");
      await symlink(cwd, symlinkedRoot);
      await symlink(realParent, symlinkedParent);
      try {
        expect(() => verifyPosixRootFd(wrongFd, handle.realCwd, backend)).toThrow();
        expect(() => verifyPosixRootFd(handle.rootFd!, symlinkedRoot, backend)).toThrow();
        expect(() => verifyPosixRootFd(handle.rootFd!, join(symlinkedParent, "workspace"), backend)).toThrow();
      } finally {
        closeSync(wrongFd);
        await rm(ancestorBase, { recursive: true, force: true });
      }

      const discovered = discoverWorkspaceSkills(handle, { posixBackend: backend });
      const names = discovered.map(entry => entry.skill.name).sort();
      expect(names).toEqual(["good-skill", "root-doc", "swap-dir", "swap-file", "swap-root"]);

      expect(readContainedWorkspaceSkill(handle, ".agents/skills/good-skill/SKILL.md", { posixBackend: backend })).toContain("SAFE_GOOD");
      expect(readContainedWorkspaceSkill(handle, ".agents/skills/root-doc.md", { posixBackend: backend })).toContain("SAFE_ROOT_MD");

      // Pre-existing escapes are rejected by direct read as well.
      expect(() => readContainedWorkspaceSkill(handle, ".pi/skills/escaped-root/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/escaped-dir/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");
      expect(() => readContainedWorkspaceSkill(handle, ".claude/skills/file-escape/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");
      expect(() => readContainedWorkspaceSkill(handle, "../outside/secret.md", { posixBackend: backend })).toThrow("outside the working directory");

      // Post-open swaps: leaf file, skill dir, and skills root.
      await rm(join(cwd, ".agents", "skills", "swap-file", "SKILL.md"));
      await symlink(join(outside, "secret.md"), join(cwd, ".agents", "skills", "swap-file", "SKILL.md"));
      await rm(join(cwd, ".agents", "skills", "swap-dir"), { recursive: true, force: true });
      await symlink(join(outside, "swap-dir"), join(cwd, ".agents", "skills", "swap-dir"));
      await rm(join(cwd, ".claude", "skills"), { recursive: true, force: true });
      await symlink(join(outside, "swap-root"), join(cwd, ".claude", "skills"));

      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/swap-file/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/swap-dir/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");
      expect(() => readContainedWorkspaceSkill(handle, ".claude/skills/swap-root/SKILL.md", { posixBackend: backend })).toThrow("outside the working directory");

      // Even replacing the workspace root path itself after open keeps rootFd pinned to the original directory.
      const movedCwd = join(base, "workspace-moved");
      await rename(cwd, movedCwd);
      await symlink(join(outside, "fake-cwd"), cwd);
      const stillOriginal = readContainedWorkspaceSkill(handle, ".agents/skills/good-skill/SKILL.md", { posixBackend: backend });
      expect(stillOriginal).toContain("SAFE_GOOD");
      expect(stillOriginal).not.toContain("SECRET_CWD_SWAP");
    } finally {
      handle.close();
      await rm(base, { recursive: true, force: true });
    }
  }, 20000);

  it.skipIf(process.platform === "win32")("never reads external content under concurrent ancestor directory swaps", async () => {
    const base = await mkdtemp(join(tmpdir(), "marisa-ws-race-"));
    const cwd = join(base, "workspace");
    const outside = join(base, "outside");
    await Promise.all([
      mkdir(join(cwd, ".agents", "skills", "race-real"), { recursive: true }),
      mkdir(join(outside, "race-evil"), { recursive: true }),
    ]);
    await writeFile(join(cwd, ".agents", "skills", "race-real", "SKILL.md"), "---\nname: race\ndescription: Safe\n---\nSAFE_RACE_CONTENT");
    await writeFile(join(outside, "race-evil", "SKILL.md"), "---\nname: race\ndescription: Evil\n---\nEVIL_SECRET_LEAK");

    const targetDir = join(cwd, ".agents", "skills", "target");
    const realDir = join(cwd, ".agents", "skills", "race-real");
    const evilTarget = join(outside, "race-evil");
    await rename(realDir, targetDir);

    // Run a separate OS process that continuously swaps targetDir between a real dir inside cwd and an outside symlink.
    const swapper = spawn("python3", ["-EsS", "-c", `
import os, sys, time
target, parked, evil, stop_file = sys.argv[1:]
while not os.path.exists(stop_file):
    try:
        os.rename(target, parked)
        os.symlink(evil, target)
    except OSError:
        pass
    time.sleep(0.0002)
    try:
        os.unlink(target)
        os.rename(parked, target)
    except OSError:
        pass
    time.sleep(0.0002)
`, targetDir, realDir, evilTarget, join(base, "stop")], { stdio: "ignore" });
    const swapperClosed = new Promise<void>(resolve => swapper.once("close", () => resolve()));

    const handle = openWorkspaceSkillHandle(cwd);
    try {
      let safeReads = 0;
      let rejectedReads = 0;
      for (let i = 0; i < 40; i++) {
        try {
          const content = readContainedWorkspaceSkill(handle, ".agents/skills/target/SKILL.md");
          expect(content).toContain("SAFE_RACE_CONTENT");
          expect(content).not.toContain("EVIL_SECRET_LEAK");
          safeReads++;
        } catch (error) {
          expect(String(error)).toContain("outside the working directory");
          rejectedReads++;
        }
      }
      expect(safeReads + rejectedReads).toBe(40);
    } finally {
      await writeFile(join(base, "stop"), "1");
      await swapperClosed;
      handle.close();
      await rm(base, { recursive: true, force: true });
    }
  }, 20000);

  it.skipIf(process.platform === "win32")("handles execute-only ancestor directories without breaking session startup", async () => {
    const base = await mkdtemp(join(tmpdir(), "marisa-ws-exec-only-"));
    const lockedParent = join(base, "traverse-only");
    const cwd = join(lockedParent, "workspace");
    await mkdir(join(cwd, ".agents", "skills", "good"), { recursive: true });
    await writeFile(join(cwd, ".agents", "skills", "good", "SKILL.md"), "---\nname: good\ndescription: Valid\n---\nSAFE_EXEC_ONLY");
    await chmod(lockedParent, 0o111);
    try {
      // Python uses O_PATH (Linux) / O_SEARCH (macOS), so execute-only ancestors verify cleanly.
      const pyHandle = openWorkspaceSkillHandle(cwd, { posixBackend: "python3" });
      try {
        expect(pyHandle.rootFd).toBeTypeOf("number");
        expect(discoverWorkspaceSkills(pyHandle, { posixBackend: "python3" }).map(item => item.skill.name)).toEqual(["good"]);
        expect(readContainedWorkspaceSkill(pyHandle, ".agents/skills/good/SKILL.md", { posixBackend: "python3" })).toContain("SAFE_EXEC_ONLY");
      } finally {
        pyHandle.close();
      }

      // Perl uses O_RDONLY and cannot list a 0111 ancestor (non-root); handle fails closed for skills without throwing.
      const perlHandle = openWorkspaceSkillHandle(cwd, { posixBackend: "perl" });
      try {
        if (process.getuid?.() !== 0) {
          expect(perlHandle.rootFd).toBeUndefined();
          expect(discoverWorkspaceSkills(perlHandle, { posixBackend: "perl" })).toEqual([]);
          expect(() => readContainedWorkspaceSkill(perlHandle, ".agents/skills/good/SKILL.md", { posixBackend: "perl" })).toThrow("outside the working directory");
        }
      } finally {
        perlHandle.close();
      }
    } finally {
      await chmod(lockedParent, 0o755);
      await rm(base, { recursive: true, force: true });
    }
  }, 20000);

  it.runIf(process.platform === "win32")("blocks Windows junctions and root identity changes", async () => {
    const base = await mkdtemp(join(tmpdir(), "marisa-ws-win-"));
    const parent = join(base, "parent");
    const cwd = join(parent, "workspace");
    const outside = join(base, "outside");
    await Promise.all([
      mkdir(join(cwd, ".agents", "skills", "good"), { recursive: true }),
      mkdir(join(outside, "escaped-dir"), { recursive: true }),
      mkdir(join(outside, "fake-cwd", ".agents", "skills", "good"), { recursive: true }),
    ]);
    await writeFile(join(cwd, ".agents", "skills", "good", "SKILL.md"), "---\nname: good\ndescription: Valid\n---\nSAFE_WIN");
    await writeFile(join(outside, "escaped-dir", "SKILL.md"), "---\nname: escaped-dir\ndescription: Escaped\n---\nSECRET_WIN");
    await writeFile(join(outside, "fake-cwd", ".agents", "skills", "good", "SKILL.md"), "---\nname: good\ndescription: Fake\n---\nSECRET_WIN_ROOT");
    await symlink(join(outside, "escaped-dir"), join(cwd, ".agents", "skills", "escaped-dir"), "junction");

    const handle = openWorkspaceSkillHandle(cwd);
    try {
      expect(handle.windowsRootId).toBeTruthy();
      expect(discoverWorkspaceSkills(handle).map(item => item.skill.name)).toEqual(["good"]);
      expect(readContainedWorkspaceSkill(handle, ".agents/skills/good/SKILL.md")).toContain("SAFE_WIN");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/escaped-dir/SKILL.md")).toThrow("outside the working directory");

      // Replacing the workspace root with a brand-new ordinary directory exercises NTFS FileId mismatch (no reparse point).
      await rename(cwd, join(parent, "workspace-moved"));
      await mkdir(join(cwd, ".agents", "skills", "good"), { recursive: true });
      await writeFile(join(cwd, ".agents", "skills", "good", "SKILL.md"), "---\nname: good\ndescription: Replaced dir\n---\nSECRET_PLAIN_DIR_SWAP");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/good/SKILL.md")).toThrow("outside the working directory");

      // Replacing the workspace root with a junction is also rejected.
      await rm(cwd, { recursive: true, force: true });
      await symlink(join(outside, "fake-cwd"), cwd, "junction");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/good/SKILL.md")).toThrow("outside the working directory");

      // Replacing an ancestor above workspace with a junction is also rejected.
      await rm(cwd, { recursive: true, force: true });
      await rename(join(parent, "workspace-moved"), cwd);
      await rename(parent, join(base, "parent-moved"));
      await symlink(join(base, "parent-moved"), parent, "junction");
      expect(() => readContainedWorkspaceSkill(handle, ".agents/skills/good/SKILL.md")).toThrow("outside the working directory");
    } finally {
      handle.close();
      await rm(base, { recursive: true, force: true });
    }
  }, 30000);
});
