import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const desktopSrc = path.resolve(import.meta.dirname, "../..");

function listTsxFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      files.push(full);
    }
  }
  return files;
}

describe("native select appearance styles", () => {
  it("disables native WebKit appearance and preserves custom chevron on .orca-input", () => {
    const css = readFileSync(path.join(desktopSrc, "index.css"), "utf8");

    expect(css).toContain("--select-chevron:");
    expect(css).toMatch(/select:not\(\[multiple\]\):not\(\[size\]\)/);
    expect(css).toMatch(/appearance:\s*none;/);
    expect(css).toMatch(/-webkit-appearance:\s*none;/);
    expect(css).toMatch(/box-shadow:\s*none;/);
    expect(css).toMatch(/background-image:\s*var\(--select-chevron\);/);

    const orcaInputBlock = css.match(/\.orca-input\s*\{[^}]*\}/)?.[0] ?? "";
    expect(orcaInputBlock).toContain("background-color: var(--code-bg);");
    expect(orcaInputBlock).not.toMatch(/\bbackground:\s/);
  });

  it("reserves right padding for the custom chevron on every select element", () => {
    const files = listTsxFiles(path.join(desktopSrc, "components"));
    let selectCount = 0;

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const matches = source.matchAll(/<select\b([\s\S]*?)<\/select>/g);
      for (const match of matches) {
        selectCount += 1;
        const body = match[1];
        const optionIndex = body.indexOf("<option");
        const attrs = optionIndex === -1 ? body : body.slice(0, optionIndex);
        const classMatch = attrs.match(/className=(?:"([^"]+)"|\{([^}]+)\})/);
        const classValue = classMatch?.[1] ?? classMatch?.[2] ?? "";

        expect(classValue, `select in ${path.basename(file)} should not use px-*`).not.toMatch(
          /\bpx-/
        );
        expect(
          classValue,
          `select in ${path.basename(file)} should reserve right padding for chevron`
        ).toMatch(/\bpr-|selectField/);
      }
    }

    expect(selectCount).toBeGreaterThan(0);
  });
});
